import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import Fastify,{type FastifyInstance} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {SqliteDatabase} from '../../packages/db/src/sqlite.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

/**
 * A long conversation like the owner's (a Discord channel used for weeks): hundreds of messages, hundreds of tool calls with results
 * of up to the recorded 2000 characters, thousands of streamed steps, sub-agents with their own sub-sessions, questions, compactions,
 * and other conversations around it in the same journal. Written straight into the SQLite file (one transaction), so a test can
 * build it in a second or two; the service reads it like any recorded history.
 */
export interface ChatLoadShape {
 /** Main runs (owner messages) of the conversation. */runs:number;
 /** Tool calls spread over them. */tools:number;
 /** Streamed reply chunks per run. */deltas:number;
 /** Sub-agents (each in its own sub-session) and the steps each records. */children:number;childEvents:number;
 /** Other conversations in the same journal, and the steps each records. */others:number;otherEvents:number;
 /** Messages in the transcript file the context panel reads. */transcript:number;
}
export const ownerSizedChat:ChatLoadShape={runs:300,tools:400,deltas:16,children:24,childEvents:260,others:40,otherEvents:2500,transcript:600};

export const perfChat:ChatLoadShape={runs:2000,tools:2000,deltas:15,children:24,childEvents:260,others:4,otherEvents:2500,transcript:2400};

const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
const lorem='이 단락은 긴 대화의 답변을 흉내 낸 텍스트입니다. 코드와 설명, 목록과 표가 섞여 있습니다. ';
const text=(chars:number,seed:number)=>{let out='';while(out.length<chars)out+=lorem+seed+' ';return out.slice(0,chars);};
const markdown=(chars:number,seed:number)=>'## 결과 '+seed+'\n\n- 항목 하나\n- 항목 둘\n\n```ts\nconst value='+seed+';\n```\n\n'+text(chars,seed);

export interface SeededChat {sessionId:string;mainRuns:number;events:number;childSessions:string[];firstRunId:string}

/** Seeds the conversation (and the others around it) into the database at `path`, and its transcript under `home`. */
export async function seedLongChat(path:string,home:string,shape:ChatLoadShape=ownerSizedChat):Promise<SeededChat>{
 const db=new DatabaseSync(path);
 db.exec('PRAGMA busy_timeout=5000');
 const start=Date.now()-5*24*3600_000;
 let clock=start;
 const at=()=>new Date(clock+=200).toISOString();
 const insertSession=db.prepare('INSERT INTO native_sessions(id,title,channel,external_ref,parent_session_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
 const insertRun=db.prepare('INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,final_text,model,total_tokens,turns,created_at,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
 const insertEvent=db.prepare('INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES(?,?,?,?,?)');
 let events=0;
 const event=(session:string,run:string,type:string,payload:unknown)=>{insertEvent.run(session,run,type,JSON.stringify(payload),at());if(session===sessionId||childSessions.includes(session))events++;};
 const sessionId=randomUUID(),childSessions:string[]=[];
 let firstRunId='';
 const origin={kind:'guild',channelId:'1234567890123',channelName:'에이전트',guildId:'9876543210987',guildName:'홈',userId:'1112223334445',userName:'owner'};
 /** One owner message and the agent's answer: queue, start, reasoning, streamed reply, tool calls, usage, final, end. */
 const mainRun=(session:string,index:number,tools:number,deltas:number,others=false)=>{
  const run=randomUUID(),prompt=(others?'다른 대화 ':'')+'질문 '+index+': '+text(200,index),final=markdown(others?400:1500,index),created=at();
  insertRun.run(run,session,null,'main',prompt,hash(prompt),'succeeded',final,'fixture-native',20000+index,3,created,created,new Date(clock+5000).toISOString());
  event(session,run,'run.queued',{position:0,sender:'owner',origin});
  event(session,run,'run.started',{model:'fixture-native',effort:'high'});
  event(session,run,'message.thinking',{text:text(300,index)});
  event(session,run,'message.thinking',{text:text(200,index),final:true});
  for(let t=0;t<tools;t++){
   const id='call_'+index+'_'+t,big=(index+t)%3===0;
   event(session,run,'tool.start',{toolCallId:id,name:t%2?'read_file':'exec',input:big?{command:'cat file',truncated:text(4000,t)}:{command:'ls -la '+t}});
   event(session,run,'model.usage',{source:'run',model:'fixture-native',tokens:1000});
   event(session,run,'tool.result',{toolCallId:id,name:t%2?'read_file':'exec',isError:false,durationMs:120,summary:big?text(2000,t):'ok '+t,...t%5===0?{sources:[{url:'https://example.com/'+t,title:'출처 '+t}]}:{}});
   event(session,run,'run.usage',{contextTokens:50000+index*100,contextWindow:200000,totalTokens:20000+index,turns:t+1});
  }
  event(session,run,'message.interim',{text:'도구를 실행했습니다 '+index});
  for(let d=0;d<deltas;d++)event(session,run,'message.delta',{text:text(90,d)});
  event(session,run,'message.final',{text:final});
  event(session,run,'run.finished',{state:'succeeded',totalTokens:20000+index,turns:3});
  return run;
 };
 db.exec('BEGIN');
 try{
  // Other conversations first and in between, so the conversation's steps are spread through the journal like the owner's.
  for(let o=0;o<shape.others;o++){
   const other=randomUUID();insertSession.run(other,'다른 대화 '+o,'console',null,null,at(),at());
   const perRun=Math.max(1,Math.round(shape.otherEvents/40));
   for(let r=0;r*perRun<shape.otherEvents;r++)mainRun(other,r,2,Math.max(0,perRun-15),true);
  }
  const created=at();
  insertSession.run(sessionId,'긴 Discord 대화','discord','1234567890123',null,created,created);
  const toolsPer=Math.floor(shape.tools/shape.runs),extraTools=shape.tools-toolsPer*shape.runs;
  const childEvery=Math.max(1,Math.floor(shape.runs/Math.max(1,shape.children)));
  let child=0;
  for(let index=0;index<shape.runs;index++){
   const run=mainRun(sessionId,index,toolsPer+(index<extraTools?1:0),shape.deltas);
   if(!firstRunId)firstRunId=run;
   if(index%50===10)event(sessionId,run,'run.compacted',{summarizedMessages:120,contextBefore:160000,contextAfter:30000,contextWindow:200000,trigger:'auto'});
   if(index%40===5){
    event(sessionId,run,'tool.start',{toolCallId:'ask_'+index,name:'ask_user',input:{question:'계속할까요?'}});
    event(sessionId,run,'run.question',{askId:'a'+index,state:'asked',toolCallId:'ask_'+index,ask:{question:'계속할까요?',options:[{label:'예'},{label:'아니요'}]}});
    event(sessionId,run,'run.question',{askId:'a'+index,state:'answered',delivered:'run'});
   }
   if(child<shape.children&&index%childEvery===childEvery-1){
    const sub=randomUUID(),childRun=randomUUID(),task='하위 작업 '+child;childSessions.push(sub);
    insertSession.run(sub,task,'console',null,sessionId,at(),at());
    insertRun.run(childRun,sub,run,'task',task,hash(task),'succeeded',markdown(600,child),'fixture-native',5000,4,at(),at(),at());
    event(sub,childRun,'run.started',{model:'fixture-native'});
    for(let e=0;e<Math.floor((shape.childEvents-3)/3);e++){
     const id='child_'+child+'_'+e;
     event(sub,childRun,'tool.start',{toolCallId:id,name:'exec',input:{command:'echo '+e}});
     event(sub,childRun,'tool.result',{toolCallId:id,name:'exec',isError:false,durationMs:30,summary:text(e%4===0?1500:60,e)});
     event(sub,childRun,'message.delta',{text:text(60,e)});
    }
    event(sub,childRun,'message.final',{text:markdown(600,child)});
    event(sub,childRun,'run.finished',{state:'succeeded',totalTokens:5000,turns:4});
    child++;
   }
  }
  db.prepare('UPDATE native_sessions SET updated_at=? WHERE id=?').run(at(),sessionId);
  db.exec('COMMIT');
 }catch(error){db.exec('ROLLBACK');throw error;}
 db.close();
 // The transcript the next run starts from (and the context panel measures): user messages, tool calls and their results (some of tens of KB).
 const messages:unknown[]=[];
 for(let index=0;messages.length<shape.transcript;index++){
  messages.push({role:'user',content:[{type:'text',text:'질문 '+index+': '+text(200,index)}],timestamp:start+index});
  const id='tc_'+index;
  messages.push({role:'assistant',content:[{type:'text',text:text(300,index)},{type:'toolCall',id,name:'exec',arguments:{command:'cat big-'+index}}],api:'anthropic-messages',provider:'anthropic',model:'fixture-native',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'toolUse',timestamp:start+index});
  messages.push({role:'toolResult',toolCallId:id,toolName:'exec',content:[{type:'text',text:text(index%4===0?30000:1500,index)}],isError:false,timestamp:start+index});
  messages.push({role:'assistant',content:[{type:'text',text:markdown(1200,index)}],api:'anthropic-messages',provider:'anthropic',model:'fixture-native',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:start+index});
 }
 const dir=join(home,'native-agent','sessions');await mkdir(dir,{recursive:true});
 await writeFile(join(dir,sessionId+'.json'),JSON.stringify(messages));
 return {sessionId,mainRuns:shape.runs,events,childSessions,firstRunId};
}

// Keep the HTTP wall-clock measurement, but attribute statements to the request's async chain.
// The owner dashboard backfill on its own timer can run on the same connection during a request.
const requestSql=new AsyncLocalStorage<boolean>();
/** Counts and times SQL while `work` runs, optionally only from requests on the fixture server. */
export async function countSql<T>(work:()=>Promise<T>,requestOnly=false):Promise<{result:T;statements:number;sqlMs:number;slowest:{sql:string;ms:number}[]}>{
 const proto=SqliteDatabase.prototype as unknown as {statement:(tr:{parts:unknown[]},...rest:unknown[])=>unknown};
 const original=proto.statement;
 let statements=0,sqlMs=0;const seen:{sql:string;ms:number}[]=[];
 proto.statement=function(this:unknown,tr:{parts:unknown[]},...rest:unknown[]){
  if(requestOnly&&!requestSql.getStore())return original.call(this,tr,...rest);
  const began=performance.now();
  try{return original.call(this,tr,...rest);}
  finally{const ms=performance.now()-began;statements++;sqlMs+=ms;seen.push({sql:tr.parts.filter(part=>typeof part==='string').join('?').replace(/\s+/g,' ').slice(0,140),ms});}
 };
 try{
  const result=await work();
  return {result,statements,sqlMs,slowest:seen.sort((a,b)=>b.ms-a.ms).slice(0,3)};
 }finally{proto.statement=original;}
}

export interface ChatLoadServer {f:IntegrationFixture;app:FastifyInstance;service:NativeAgentService;base:string;seeded:SeededChat;requests:ReturnType<typeof scriptedModel>['requests'];close:()=>Promise<void>}
/** A fixture with the long conversation seeded, its agent service and the agent routes on a local port. */
export async function chatLoadServer(shape:ChatLoadShape=ownerSizedChat):Promise<ChatLoadServer>{
 const f=await integrationFixture();
 const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
 const seeded=await seedLongChat(f.config.databasePath,f.config.home,shape);
 const model=scriptedModel(()=>({text:'ok'}));
 const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
 await service.start();
 await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
 const app=Fastify();
 app.addHook('onRequest',(_request,_reply,done)=>requestSql.run(true,done));
 app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
  throw error;
 });
 const owner=async()=>f.owner;
 registerNativeAgentRoutes(app,{agent:service,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
 const base=await app.listen({host:'127.0.0.1',port:0});
 return {f,app,service,base,seeded,requests:model.requests,close:async()=>{await service.close();await app.close();await f.close();}};
}

/** The statements (as bound, with their values) run by requests on the fixture server. */
export async function boundSql<T>(work:()=>Promise<T>):Promise<{result:T;statements:{sql:string;params:unknown[]}[]}>{
 const proto=SqliteDatabase.prototype as unknown as {bind:(...args:unknown[])=>{sql:string;params:unknown[]}};
 const original=proto.bind,statements:{sql:string;params:unknown[]}[]=[];
 proto.bind=function(this:unknown,...args:unknown[]){const bound=original.apply(this,args);if(requestSql.getStore())statements.push(bound);return bound;};
 try{return {result:await work(),statements};}finally{proto.bind=original;}
}
/** The query plan lines of `sql` in the database at `path` that read a whole table instead of searching an index. */
export function fullScans(path:string,sql:string,params:unknown[]):string[]{
 const db=new DatabaseSync(path,{readOnly:true});
 try{
  const rows=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...params as (string|number|null)[]) as {detail:string}[];
  return rows.map(row=>row.detail).filter(detail=>/^SCAN /.test(detail)&&!/USING (COVERING )?INDEX|CONSTANT ROW|SUBQUERY|LIST SUBQUERY/.test(detail));
 }finally{db.close();}
}
