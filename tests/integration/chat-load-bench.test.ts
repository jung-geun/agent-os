import Fastify,{type FastifyInstance} from 'fastify';
import {mkdir,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {buildRunTree,consoleHistoryReducer,parseSessionDetail} from '../../apps/web/src/task-console-model.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';
import {countSql,perfChat,seedLongChat,type SeededChat} from './chat-load-fixture.ts';

/**
 * Measures what opening a long conversation in the agent chat costs, request by request (server time, response size, SQL statements),
 * plus the web's own parsing and folding of the snapshot. Not part of the normal suite: run with CHAT_LOAD_BENCH=<label>; the table
 * is printed and written to /tmp/chat-load-bench-<label>-server.md. The regression bounds live in chat-load.test.ts.
 */
const label=process.env.CHAT_LOAD_BENCH;
describe.skipIf(!label)('chat load bench',()=>{
 let f:IntegrationFixture,app:FastifyInstance,service:NativeAgentService,base:string,seeded:SeededChat;
 let firstModel=0,acceptedAt=0;
 beforeAll(async()=>{
  f=await integrationFixture();
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  const began=performance.now();
  seeded=await seedLongChat(f.config.databasePath,f.config.home,perfChat);
  console.log('seeded',seeded.events,'events in the conversation in',Math.round(performance.now()-began),'ms');
  const model=scriptedModel(()=>{if(!firstModel)firstModel=performance.now();return {text:'ok'};},[{...nativeSpec,contextWindow:30_000_000}]);
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const owner=async()=>f.owner;
  registerNativeAgentRoutes(app,{agent:service,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  base=await app.listen({host:'127.0.0.1',port:0});
 },300_000);
 afterAll(async()=>{await service?.close();await app?.close();await f?.close();},60_000);

 /** One GET: wall time, bytes, statements. */
 const measure=async(path:string)=>{
  const began=performance.now();
  const {result,statements,sqlMs,slowest}=await countSql(async()=>{const response=await fetch(base+path);const body=await response.text();if(!response.ok)throw new Error(path+' '+response.status+' '+body.slice(0,200));return body;});
  return {ms:performance.now()-began,bytes:Buffer.byteLength(result),statements,sqlMs,slowest:slowest[0],body:result};
 };
 /** SSE: time until `ready`, and (with untilQuiet) until the replay went quiet. */
 const stream=async(path:string,untilQuiet:boolean)=>{
  const controller=new AbortController(),began=performance.now();
  return countSql(async()=>{
   const response=await fetch(base+path,{signal:controller.signal});
   const reader=response.body!.getReader(),decoder=new TextDecoder();
   let buffer='',ready=0,frames=0,bytes=0;
   try{
    for(;;){
     const next=await Promise.race([reader.read(),new Promise<undefined>(resolve=>setTimeout(()=>resolve(undefined),ready?300:20_000))]);
     if(!next||next.done)break;
     bytes+=next.value.byteLength;buffer+=decoder.decode(next.value,{stream:true});
     for(let end=buffer.indexOf('\n\n');end>=0;end=buffer.indexOf('\n\n')){const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);if(frame.startsWith('event: ready'))ready=performance.now()-began;else if(frame.startsWith('event: native'))frames++;}
     if(ready&&!untilQuiet)break;
    }
   }finally{controller.abort();}
   return {ready,frames,bytes,ms:performance.now()-began};
  });
 };

 it('measures opening the conversation',async()=>{
  const id=seeded.sessionId,rows:string[][]=[];
  const add=(name:string,runs:{ms:number;bytes:number;statements:number;sqlMs:number;slowest?:{sql:string;ms:number}}[])=>{
   const sorted=[...runs].sort((a,b)=>a.ms-b.ms),median=sorted[Math.floor(sorted.length/2)]!,first=runs[0]!;
   rows.push([name,first.ms.toFixed(0),median.ms.toFixed(0),(median.bytes/1024).toFixed(1),String(median.statements),median.sqlMs.toFixed(0),median.slowest?median.slowest.ms.toFixed(0)+' ms: '+median.slowest.sql.slice(0,90):'']);
  };
  const paths:[string,string][]=[
   ['GET /sessions (목록)','/api/native-agent/sessions'],
   ['GET /native-agent?sessionId (상태)','/api/native-agent?sessionId='+id],
   ['GET /sessions/:id (스냅샷, 기본)','/api/native-agent/sessions/'+id],
   ...(process.env.CHAT_LOAD_PAGED?[['GET /sessions/:id?limit=… (첫 페이지)','/api/native-agent/sessions/'+id+'?'+process.env.CHAT_LOAD_PAGED] as [string,string]]:[]),
   ['GET /sessions/:id/context (컨텍스트 패널)','/api/native-agent/sessions/'+id+'/context'],
   ['GET /sessions/:id/permission-mode','/api/native-agent/sessions/'+id+'/permission-mode'],
  ];
  let detailBody='',pagedBody='';
  for(const [name,path] of paths){
   const runs=[];
   for(let i=0;i<4;i++){const value=await measure(path);runs.push(value);if(name.includes('기본'))detailBody=value.body;if(name.includes('첫 페이지'))pagedBody=value.body;}
   add(name,runs);
  }
  const detail=JSON.parse(detailBody) as {lastSeq:number};
  const ready=[];for(let i=0;i<3;i++){const {result,statements,sqlMs,slowest}=await stream('/api/native-agent/sessions/'+id+'/events?after='+detail.lastSeq,false);ready.push({ms:result.ready,bytes:result.bytes,statements,sqlMs,slowest:slowest[0]});}
  add('SSE /events?after=lastSeq (ready까지)',ready);
  const replay=await stream('/api/native-agent/sessions/'+id+'/events?after=0',true);
  rows.push(['SSE /events?after=0 (전체 재생, 참고)',replay.result.ms.toFixed(0),'',(replay.result.bytes/1024).toFixed(1),String(replay.statements),replay.sqlMs.toFixed(0),replay.result.frames+' frames']);
  const exported=await measure('/api/native-agent/sessions/'+id+'/export?format=md');
  rows.push(['GET /export?format=md (참고)',exported.ms.toFixed(0),'',(exported.bytes/1024).toFixed(1),String(exported.statements),exported.sqlMs.toFixed(0),'']);
  // The web's own work on the snapshot it gets: parse, keep, fold into run views.
  const web=(body:string)=>{
   const began=performance.now();
   const parsed=parseSessionDetail(JSON.parse(body));
   const history=consoleHistoryReducer(null,{type:'snapshot',detail:parsed})!;
   const tree=buildRunTree(history);
   return {ms:performance.now()-began,runs:tree.length,steps:tree.reduce((sum,view)=>sum+view.timeline.length,0)};
  };
  for(const [name,body] of [['웹 파싱+접기 (기본 스냅샷)',detailBody],['웹 파싱+접기 (첫 페이지)',pagedBody]] as const){
   if(!body)continue;
   const times=[0,1,2].map(()=>web(body)),last=times.at(-1)!;
   rows.push([name,times[0]!.ms.toFixed(0),times[1]!.ms.toFixed(0),'','','',last.runs+' runs, '+last.steps+' steps']);
  }
  const transcript=service as unknown as {loadTranscript:(id:string)=>Promise<unknown[]>;saveTranscript:(id:string,messages:unknown[])=>Promise<void>};
  const reads:number[]=[],writes:number[]=[],starts:number[]=[];
  const originalRead=transcript.loadTranscript.bind(service),originalWrite=transcript.saveTranscript.bind(service);
  transcript.loadTranscript=async id=>{const began=performance.now();try{return await originalRead(id);}finally{if(id===seeded.sessionId)reads.push(performance.now()-began);}};
  transcript.saveTranscript=async(id,messages)=>{const began=performance.now();try{await originalWrite(id,messages);}finally{if(id===seeded.sessionId)writes.push(performance.now()-began);}};
  const stop=service.subscribe(id,event=>{if(event.type==='run.queued')acceptedAt=performance.now();});
  const file=join(f.config.home,'native-agent','sessions',id+'.json'),size=(await stat(file)).size;
  for(let i=0;i<4;i++){
   firstModel=0;acceptedAt=0;
   const {runId}=await service.submit(id,{message:'Continue the benchmark '+i,idempotencyKey:'long-chat-perf-'+i});
   expect((await service.completion(runId)).state).toBe('succeeded');
   expect(firstModel).toBeGreaterThan(acceptedAt);expect(acceptedAt).toBeGreaterThan(0);
   starts.push(firstModel-acceptedAt);
  }
  stop();expect(reads.length).toBeGreaterThanOrEqual(4);expect(writes.length).toBeGreaterThanOrEqual(4);
  for(const [name,times] of [['loadTranscript',reads],['Accepted (run.queued) → first model request',starts],['saveTranscript',writes]] as const){
   const sorted=[...times].sort((a,b)=>a-b);
   rows.push([name,times[0]!.toFixed(1),sorted[Math.floor(sorted.length/2)]!.toFixed(1),(size/1024).toFixed(1),'','','n='+times.length]);
  }
  const table=['| 요청 | 첫 ms | 중앙 ms | KB | SQL 수 | SQL ms | 가장 느린 SQL / 비고 |','|---|---:|---:|---:|---:|---:|---|',...rows.map(row=>'| '+row.join(' | ')+' |')].join('\n');
  const note='대화: 메인 실행 '+seeded.mainRuns+', 하위 세션 '+seeded.childSessions.length+', 대화 이벤트 '+seeded.events+' (저널 전체에는 다른 대화 '+perfChat.others+'개 포함)\n\n'+table+'\n';
  console.log(note);
  await writeFile('/tmp/chat-load-bench-'+label+'-server.md',note);
  expect(rows.length).toBeGreaterThan(3);
 },600_000);
});
