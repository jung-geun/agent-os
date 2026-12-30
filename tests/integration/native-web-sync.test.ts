import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRun,NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {budgets,NativeAgentService,questionText} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {ControlGeneration,type NativeGenerationHooks} from '../../apps/control/src/control-generation.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {closedAnswerNote} from '../../apps/control/src/native-ask.ts';
import {callDetail,confirmQuestion} from '../../apps/control/src/native-safety.ts';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent,type ConsoleHistory} from '../../apps/web/src/task-console-model.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

/*
 * What Discord does in a conversation shows in the web console as it is (found 2026-12-17: messages a long run took from Discord
 * showed as runs "대기 중" that never ended, sub-agents long finished as "작업 중", and confirmation cards of runs that had ended kept
 * their buttons, a late click going into the conversation as an ordinary message).
 *  - The snapshot always carries the run working now, also when a continuation after a restart sorts it far back (its created_at is
 *    the stopped run's), and the web never draws a run it only knows from a step as a waiting run of its own.
 *  - The session list says what works now, and sub-agents that ended (done, failed, out of time, cut off by a restart) say so.
 *  - Cards close when the time is up, and cards left open by a run that ended elsewhere (an older version, another generation, before
 *    a restart) close as soon as that is known: their Discord card loses its buttons and a late answer is refused, not steered.
 */
const until=async(check:()=>boolean|Promise<boolean>,what:string,ms=40_000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
const isChild=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>systemPromptOf(request).includes('agent started by AgentOS Agent');

describe('web console in step with Discord',()=>{
 let f:IntegrationFixture,workspace:string,directory:string,discord:FakeDiscord|undefined,page:Server|undefined,url='';
 const agents:NativeAgentService[]=[],channels:DiscordChannelService[]=[],generations:ControlGeneration[]=[];
 let script:(request:Parameters<Parameters<typeof scriptedModel>[0]>[0],call:number)=>Turn=()=>({text:'ok'});
 beforeEach(async()=>{
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  directory=await mkdtemp(join(tmpdir(),'web-sync-'));
  page=createServer((_request,response)=>{response.writeHead(200,{'content-type':'text/html'});response.end('<html><body><h1>Docs</h1><p>Run npm test.</p></body></html>');});
  await new Promise<void>(resolve=>page!.listen(0,'127.0.0.1',resolve));
  url='http://127.0.0.1:'+(page.address() as AddressInfo).port+'/docs';
 },60000);
 afterEach(async()=>{
  for(const channel of channels.splice(0))await channel.close().catch(()=>undefined);
  for(const agent of agents.splice(0))await agent.close().catch(()=>undefined);
  for(const generation of generations.splice(0))await generation.close().catch(()=>undefined);
  await discord?.close();discord=undefined;page?.close();page=undefined;
  await rm(directory,{recursive:true,force:true});await f?.close();
 },60000);
 const makeAgent=async(options:{taintConfirmMs?:number;generation?:NativeGenerationHooks}={})=>{
  const model=scriptedModel((request,call)=>script(request,call));
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0},webGuard:{allowAddress:address=>address==='127.0.0.1'},...options});
  agents.push(agent);
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return {agent,model};
 };
 /** The Discord channel of `agent` (its forms are kept in `directory`, as Control keeps them across restarts). */
 const connect=async(agent:NativeAgentService)=>{
  if(!discord){discord=new FakeDiscord();await discord.listen();}
  const store=new PrivateStore(directory);await store.initialize();
  const channel=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:()=>{}});
  channels.push(channel);
  await channel.start();await channel.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>channel.status().state==='ready','discord ready');
  return channel;
 };
 /** The Discord conversation, started by a message in the channel. */
 const conversation=async(agent:NativeAgentService)=>{
  discord!.message('안녕');
  await until(async()=>(await agent.listSessions()).items.some(item=>item.channel==='discord'),'discord conversation');
  await agent.whenIdle();
  await until(async()=>(await f.db.sql`SELECT count(*)::int AS n FROM native_runs WHERE state IN ('queued','running')`)[0]!.n===0,'first answer');
  return (await agent.listSessions()).items.find(item=>item.channel==='discord')!;
 };
 /** The web console's view of a conversation: its snapshot, then the live events (agent-chat-session.ts). */
 const webView=async(agent:NativeAgentService,sessionId:string,adjust?:(detail:NativeSessionDetail)=>NativeSessionDetail)=>{
  const detail=await agent.detail(sessionId);
  let history:ConsoleHistory|null=consoleHistoryReducer(null,{type:'snapshot',detail:adjust?adjust(detail):detail});
  const unsubscribe=agent.subscribe(sessionId,event=>{const parsed=ConsoleEvent.safeParse(event);if(parsed.success)history=consoleHistoryReducer(history,{type:'event',event:parsed.data});});
  return {roots:()=>buildRunTree(history!),reload:async()=>{history=consoleHistoryReducer(history,{type:'snapshot',detail:await agent.detail(sessionId)});},history:()=>history!,stop:unsubscribe};
 };
 const eventsOf=async(sessionId:string,type:string)=>(await f.db.sql`SELECT run_id,payload FROM native_events WHERE session_id=${sessionId} AND type=${type} ORDER BY seq`).map(row=>({runId:String(row.run_id),payload:(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as Record<string,unknown>}));
 const lastState=async(agent:NativeAgentService,sessionId:string)=>(await agent.listSessions()).items.find(item=>item.id===sessionId)?.lastState;

 it('a message from Discord steered into a long conversation\'s working run shows inside that run, never as a run "대기 중" of its own',async()=>{
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  script=request=>{
   const texts=userTexts(request),results=toolResults(request);
   if(!texts.some(text=>text.includes('긴 작업')))return {text:'받음'};
   if(!results.length)return {hold:held,tools:[{name:'list_dir',args:{path:'.'}}]};
   return {text:'끝: '+(texts.some(text=>text.includes('추가 지시입니다'))?'추가 지시 반영':'없음')};
  };
  const {agent}=await makeAgent();
  await connect(agent);
  const session=await conversation(agent);
  discord!.message('긴 작업 해줘');
  await until(async()=>(await f.db.sql`SELECT id FROM native_runs WHERE session_id=${session.id} AND state='running'`).length===1,'the run to work');
  const [working]=await f.db.sql`SELECT id FROM native_runs WHERE session_id=${session.id} AND state='running'`;
  const runId=String(working!.id);
  // A long conversation: 210 later runs, and the working run is a continuation that took the created_at of the run it continues.
  for(let index=0;index<210;index++)await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,finished_at) VALUES(${randomUUID()},${session.id},'main',${'옛 메시지 '+index},${'0'.repeat(64)},'succeeded',${new Date().toISOString()})`;
  await f.db.sql`UPDATE native_runs SET created_at='2026-01-01T00:00:00.000Z' WHERE id=${runId}`;
  const detail=await agent.detail(session.id);
  expect(detail.runs.map(run=>run.id)).toContain(runId);
  // The view of the web console, and one a server without the fix gave (the working run missing from the snapshot).
  const view=await webView(agent,session.id),blind=await webView(agent,session.id,value=>({...value,runs:value.runs.filter(run=>run.id!==runId)}));
  expect(await lastState(agent,session.id)).toBe('running');
  discord!.message('추가 지시입니다');
  await until(async()=>(await eventsOf(session.id,'run.steered')).some(event=>event.payload.text==='추가 지시입니다'),'the steer');
  await until(()=>view.roots().some(root=>root.timeline.some(step=>step.kind==='owner'&&step.text==='추가 지시입니다')),'the steer in the web view');
  for(const roots of [view.roots(),blind.roots()]){
   const shown=roots.find(root=>root.timeline.some(step=>step.kind==='owner'&&step.text==='추가 지시입니다'))!;
   expect(shown.run.id).toBe(runId);
   expect(shown.run.state).toBe('running');
   expect(roots.filter(root=>root.run.state==='queued')).toEqual([]);
  }
  // Not queued as a run of its own: nothing waits in the conversation.
  expect((await f.db.sql`SELECT count(*)::int AS n FROM native_runs WHERE session_id=${session.id} AND state='queued'`)[0]!.n).toBe(0);
  release();
  const done=await agent.completion(runId,AbortSignal.timeout(20_000));
  expect(done).toMatchObject({state:'succeeded',finalText:'끝: 추가 지시 반영'});
  await until(()=>view.roots().find(root=>root.run.id===runId)?.run.state==='succeeded','the end in the web view');
  // A view that missed the end (its stream came back later) takes it from the next snapshot.
  const late=await webView(agent,session.id,value=>({...value,runs:value.runs.map(run=>run.id===runId?{...run,state:'running',finishedAt:null}:run)}));
  expect(late.roots().find(root=>root.run.id===runId)!.run.state).toBe('running');
  const ahead=late.history();
  late.stop();
  const merged=consoleHistoryReducer({...ahead,lastSeq:ahead.lastSeq+100},{type:'snapshot',detail:await agent.detail(session.id)})!;
  expect(merged.runs.get(runId)!.state).toBe('succeeded');
  expect(await lastState(agent,session.id)).toBe('succeeded');
  view.stop();blind.stop();
 },90000);

 it('the web model: a run known only from a step is working, and a snapshot behind the stream still moves it on, never back',()=>{
  const session='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',known='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a01',steered='bbbbbbbb-0f3b-4f43-8f1d-6b2f0e6f9a02',queued='cccccccc-0f3b-4f43-8f1d-6b2f0e6f9a03',at='2026-12-17T08:23:28.000Z';
  const run=(id:string,patch:Partial<NativeRun>={}):NativeRun=>({id,sessionId:session,parentRunId:null,role:'main',prompt:'지시',state:'succeeded',finalText:'끝',errorCode:null,errorMessage:null,model:'m',totalTokens:0,turns:0,createdAt:at,startedAt:at,finishedAt:at,attachments:[],...patch});
  const event=(seq:number,runId:string,type:NativeEvent['type'],payload:Record<string,unknown>)=>ConsoleEvent.parse({seq,sessionId:session,runId,parentRunId:null,role:'main',type,payload,at});
  const detail=(runs:NativeRun[],lastSeq:number):NativeSessionDetail=>({session:{id:session,title:'t',channel:'discord',externalRef:'1',parentSessionId:null,connectionId:null,model:null,createdAt:at,updatedAt:at},runs,events:[],lastSeq,truncated:false});
  let history=consoleHistoryReducer(null,{type:'snapshot',detail:detail([run(known)],10)});
  history=consoleHistoryReducer(history,{type:'event',event:event(11,steered,'run.steered',{text:'질문: 계속?\n답변: 한 번 허용',sender:'owner'})});
  history=consoleHistoryReducer(history,{type:'event',event:event(12,queued,'run.queued',{position:1})});
  const roots=buildRunTree(history!);
  expect(roots.find(root=>root.run.id===steered)!.run.state).toBe('running');
  expect(roots.find(root=>root.run.id===queued)!.run.state).toBe('queued');
  // The snapshot read before the last step: the run that took the message ended meanwhile, the queued one started.
  history=consoleHistoryReducer(history,{type:'snapshot',detail:detail([run(known),run(steered,{prompt:'원래 지시',finishedAt:'2026-12-17T09:00:00.000Z'}),run(queued,{prompt:'다음',state:'running',finalText:null,finishedAt:null})],11)});
  expect(history!.runs.get(steered)).toMatchObject({state:'succeeded',prompt:'원래 지시',finalText:'끝'});
  expect(history!.runs.get(queued)).toMatchObject({state:'running',prompt:'다음'});
  // Never back: an older snapshot that still says running leaves an ended run ended.
  history=consoleHistoryReducer(history,{type:'event',event:event(13,queued,'run.finished',{state:'failed',totalTokens:1,turns:1})});
  history=consoleHistoryReducer(history,{type:'snapshot',detail:detail([run(queued,{prompt:'다음',state:'running',finalText:null,finishedAt:null})],12)});
  expect(history!.runs.get(queued)!.state).toBe('failed');
 });

 it('sub-agents in the session list: done, stopped at the time limit, and cut off by a restart say so once they ended',async()=>{
  const child=budgets.child as {timeoutMs:number},before=child.timeoutMs;
  child.timeoutMs=1500;
  let hang!:()=>void;const hanging=new Promise<void>(resolve=>{hang=resolve;});
  try{
   script=request=>{
    const results=toolResults(request),texts=userTexts(request);
    if(isChild(request)){
     if(texts.some(text=>text.includes('느린 일')))return {hold:hanging,text:'안 끝남'};
     return {text:'하위 완료'};
    }
    if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'빠른 일 하기'}},{name:'spawn_agent',args:{role:'task',task:'느린 일 하기'}}]};
    const ids=results.filter(item=>item.name==='spawn_agent').map(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]);
    if(results.length===2)return {tools:ids.map(id=>({name:'wait_agent',args:{runId:id,timeoutMs:60000}}))};
    return {text:'정리 끝'};
   };
   const {agent}=await makeAgent();
   const session=await agent.createSession({title:'하위 에이전트'});
   const accepted=await agent.submit(session.id,{message:'둘 맡겨',idempotencyKey:'c1'});
   await until(async()=>(await agent.listSessions()).items.filter(item=>item.parentSessionId===session.id).length===2,'two sub-sessions');
   expect((await agent.completion(accepted.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
   const subs=(await agent.listSessions()).items.filter(item=>item.parentSessionId===session.id);
   const listed=await Promise.all(subs.map(async item=>{const [row]=await f.db.sql`SELECT prompt,state FROM native_runs WHERE session_id=${item.id}`;return {id:item.id,kind:String(row!.prompt).includes('느린')?'slow':'quick',list:item.lastState,row:String(row!.state)};}));
   expect(Object.fromEntries(listed.map(item=>[item.kind,{list:item.list,row:item.row}]))).toEqual({quick:{list:'succeeded',row:'succeeded'},slow:{list:'interrupted',row:'interrupted'}}); // resumable since #20 (docs/task-pipeline.md)
   // A sub-agent still working when Control stops: the next start ends it, and the list says so.
   const slow=listed.find(item=>item.kind==='slow')!;
   const [parent]=await f.db.sql`SELECT parent_run_id,role FROM native_runs WHERE session_id=${slow.id}`;
   await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,started_at) VALUES(${randomUUID()},${slow.id},${parent!.parent_run_id},${parent!.role},'이어서',${'0'.repeat(64)},'running',${new Date().toISOString()})`;
   expect(await lastState(agent,slow.id)).toBe('running');
   const {agent:next}=await makeAgent();
   expect(await lastState(next,slow.id)).toBe('interrupted');
  }finally{child.timeoutMs=before;hang();}
 },90000);

 it('a card nobody answers in time closes on Discord too; a late click and a late typed answer run nothing',async()=>{
  script=request=>{
   const results=toolResults(request),texts=userTexts(request);
   if(!texts.some(text=>text.includes('문서 읽고')))return {text:'받음'};
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   if(results.length===1)return {tools:[{name:'exec',args:{command:'npm test'}}]};
   return {text:'결과: '+results.at(-1)!.text.slice(0,120)};
  };
  const {agent}=await makeAgent({taintConfirmMs:800});
  // The owner in Discord is a manager: their run asks on a card instead of refusing the command.
  agent.discordManager=()=>true;
  await connect(agent);
  const session=await conversation(agent);
  discord!.message('문서 읽고 테스트 돌려');
  await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='asked'),'the card');
  const asked=(await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='asked')!;
  const question=asked.payload.ask as {question:string};
  const posted=()=>[...discord!.messages.entries()].find(([,message])=>JSON.stringify(message.body).includes(question.question.slice(0,40)));
  await until(()=>!!posted(),'the Discord card');
  const [cardId,card]=posted()!;
  const button=(card.body.components as {components:{custom_id:string}[]}[])[0]!.components[0]!.custom_id;
  await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='closed'),'closed in time');
  expect(String((await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='closed')!.payload.note)).toContain('시간 안에 답이 없어');
  await until(()=>discord!.edits.some(edit=>edit.message===cardId&&Array.isArray(edit.body.components)&&(edit.body.components as unknown[]).length===0),'the Discord card closed');
  await agent.whenIdle();
  const runs=async()=>Number((await f.db.sql`SELECT count(*)::int AS n FROM native_runs WHERE session_id=${session.id}`)[0]!.n);
  const before=await runs();
  discord!.interact(3,cardId,{custom_id:button,component_type:2});
  await until(()=>discord!.callbacks.some(item=>JSON.stringify(item.body).includes(closedAnswerNote)),'the late click refused');
  discord!.message('질문: '+question.question+'\n답변: 한 번 허용');
  await until(()=>discord!.in(CHANNEL).some(message=>message.content.includes(closedAnswerNote)),'the late typed answer refused');
  expect(await runs()).toBe(before);
  expect((await eventsOf(session.id,'run.steered')).filter(event=>String(event.payload.text).startsWith('질문:'))).toEqual([]);
 },90000);

 /** A card as an older version (or another generation) left it: asked by `runId`, posted on Discord, never closed in the journal. */
 const leaveCard=async(agent:NativeAgentService,sessionId:string,runId:string,command:string)=>{
  const toolCallId='call-'+randomUUID().slice(0,8),askId='q-'+randomUUID().slice(0,6);
  const question=confirmQuestion('외부 웹 페이지를 읽은 뒤 exec 명령을 실행할까요?',toolCallId,{rules:'exec(npx tsc:*)',scopes:['session','global']},callDetail('exec',{command,timeoutMs:400000}));
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${sessionId},${runId},'run.question',${JSON.stringify({askId,state:'asked',toolCallId,ask:question})})`;
  // Shown on Discord as that process did (NativeAgentService.announceAsk → the channel's live card).
  await (agent as unknown as {announceAsk:(run:{id:string;sessionId:string},ask:unknown,text:string,askId:string)=>Promise<void>}).announceAsk({id:runId,sessionId},question,questionText(question),askId);
  await until(()=>[...discord!.messages.values()].some(message=>JSON.stringify(message.body).includes(question.question.slice(0,30))),'the old card on Discord');
  const [cardId]=[...discord!.messages.entries()].find(([,message])=>JSON.stringify(message.body).includes(question.question.slice(0,30)))!;
  return {askId,question,cardId};
 };
 const closedOnDiscord=(cardId:string)=>discord!.edits.some(edit=>edit.message===cardId&&Array.isArray(edit.body.components)&&(edit.body.components as unknown[]).length===0);

 it('a card left open by a run that ended elsewhere (its sub-agent succeeded meanwhile): a late answer closes it and is refused, not steered',async()=>{
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  script=request=>userTexts(request).some(text=>text.includes('계속 일'))&&!toolResults(request).length?{hold:held,tools:[{name:'list_dir',args:{path:'.'}}]}:{text:'받음'};
  const {agent}=await makeAgent();
  await connect(agent);
  const session=await conversation(agent);
  // The run that asked: ended in another process, which never closed its card.
  const asker=randomUUID();
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,started_at) VALUES(${asker},${session.id},'main','하위 에이전트로 빌드',${'0'.repeat(64)},'running',${new Date().toISOString()})`;
  const {askId,question,cardId}=await leaveCard(agent,session.id,asker,'cd /tmp/work && npx tsc --noEmit && npx vite build');
  await f.db.sql`UPDATE native_runs SET state='succeeded',finished_at=${new Date().toISOString()} WHERE id=${asker}`;
  // Meanwhile the conversation works on something else: before the fix the answer went into this run as a message.
  discord!.message('계속 일해');
  await until(async()=>(await f.db.sql`SELECT id FROM native_runs WHERE session_id=${session.id} AND state='running' AND id<>${asker}`).length===1,'another run working');
  discord!.message('질문: '+question.question+'\n답변: 한 번 허용');
  await until(()=>discord!.in(CHANNEL).some(message=>message.content.includes(closedAnswerNote)),'the late answer refused');
  expect((await eventsOf(session.id,'run.steered')).filter(event=>String(event.payload.text).startsWith('질문:'))).toEqual([]);
  expect((await eventsOf(session.id,'run.question')).filter(event=>event.payload.askId===askId).map(event=>event.payload.state)).toEqual(['asked','closed']);
  await until(()=>closedOnDiscord(cardId),'the Discord card closed');
  release();
 },90000);

 it('after a restart: a card whose run the restart ended closes on Discord when the channel connects, and stays closed after the next restart',async()=>{
  script=()=>({text:'받음'});
  const first=await makeAgent();
  const firstChannel=await connect(first.agent);
  const session=await conversation(first.agent);
  const asker=randomUUID();
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,started_at) VALUES(${asker},${session.id},'main','빌드',${'0'.repeat(64)},'running',${new Date().toISOString()})`;
  const {askId,question,cardId}=await leaveCard(first.agent,session.id,asker,'npx tsc --noEmit');
  // Control stops (the card is still open on Discord) and starts again.
  await firstChannel.close();channels.splice(channels.indexOf(firstChannel),1);
  await first.agent.close();agents.splice(agents.indexOf(first.agent),1);
  const second=await makeAgent();
  expect((await f.db.sql`SELECT state FROM native_runs WHERE id=${asker}`)[0]!.state).toBe('interrupted');
  expect((await eventsOf(session.id,'run.question')).filter(event=>event.payload.askId===askId).map(event=>event.payload.state)).toEqual(['asked','closed']);
  // The start closed it before any channel listened: the channel learns it when it connects.
  await connect(second.agent);
  await until(()=>closedOnDiscord(cardId),'the Discord card closed after the restart');
  discord!.message('질문: '+question.question+'\n답변: 한 번 허용');
  await until(()=>discord!.in(CHANNEL).filter(message=>message.content.includes(closedAnswerNote)).length===1,'the late answer refused');
  // Once more: memory forgot it, the journal still says closed.
  await second.agent.close();agents.splice(agents.indexOf(second.agent),1);
  const third=await makeAgent();
  await expect(third.agent.submitExternal({channel:'discord',externalRef:CHANNEL,title:'t',message:'질문: '+question.question+'\n답변: 한 번 허용',idempotencyKey:'late-3',origin:{kind:'guild',channelId:CHANNEL,userId:OWNER}})).rejects.toMatchObject({code:'question_closed'});
  expect((await eventsOf(session.id,'run.steered')).filter(event=>String(event.payload.text).startsWith('질문:'))).toEqual([]);
 },90000);

 it('generation mode: the card of a run a dead generation left is closed by the active one, and told to the channels',async()=>{
  const generation=new ControlGeneration(f.db,{id:'gen-new-0001',version:'2',root:'/fake/new',port:1,pid:process.pid},'active',f.store);
  generations.push(generation);await generation.start();
  script=()=>({text:'받음'});
  const {agent}=await makeAgent({generation});
  const closed:{askId:string;note:string}[]=[];
  agent.onAskClosed(item=>closed.push(item));
  const session=await agent.createSession({title:'세대'});
  const asker=randomUUID(),askId='q-dead01';
  await f.db.sql`INSERT INTO native_runs(owner_generation,id,session_id,role,prompt,prompt_hash,state,started_at) VALUES('gen-old-0001',${asker},${session.id},'main','빌드',${'0'.repeat(64)},'running',${new Date().toISOString()})`;
  const question=confirmQuestion('exec 명령을 실행할까요?','call-dead',null,callDetail('exec',{command:'npm run build'}));
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${session.id},${asker},'run.question',${JSON.stringify({askId,state:'asked',toolCallId:'call-dead',ask:question})})`;
  await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.askId===askId&&event.payload.state==='closed'),'closed by the active generation',10_000);
  expect((await f.db.sql`SELECT state FROM native_runs WHERE id=${asker}`)[0]!.state).toBe('interrupted');
  expect(closed.map(item=>item.askId)).toContain(askId);
  await expect(agent.submit(session.id,{message:'질문: '+question.question+'\n답변: 한 번 허용',idempotencyKey:'late-gen'})).rejects.toMatchObject({code:'question_closed'});
 },60000);
 it('generation mode: a message the other generation took although its answer was lost is not queued again, and such a queued copy ends unrun',async()=>{
  script=()=>({text:'받음'});
  let session='',working='';
  // The other generation steers the message into its run (the journal has it), then its answer never arrives (out of time).
  const hooks:NativeGenerationHooks={id:'gen-me-0001',alive:async()=>new Set(['gen-me-0001','gen-other-01']),activeId:async()=>'gen-me-0001',draining:()=>false,isActive:()=>true,
   forwardCancel:async()=>null,
   forwardSteer:async(_owner,input)=>{
    await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${input.sessionId},${working},'run.steered',${JSON.stringify({text:input.message,key:input.key,hash:'x'})})`;
    throw new DOMException('The operation was aborted due to timeout','TimeoutError');
   }};
  const {agent}=await makeAgent({generation:hooks});
  session=(await agent.createSession({title:'세대 간'})).id;working=randomUUID();
  await f.db.sql`INSERT INTO native_runs(owner_generation,id,session_id,role,prompt,prompt_hash,state,started_at) VALUES('gen-other-01',${working},${session},'main','긴 작업',${'0'.repeat(64)},'running',${new Date().toISOString()})`;
  const accepted=await agent.submit(session,{message:'추가 지시입니다',idempotencyKey:'discord:m1'});
  expect(accepted).toMatchObject({runId:working,steered:true});
  expect((await f.db.sql`SELECT count(*)::int AS n FROM native_runs WHERE session_id=${session} AND state='queued'`)[0]!.n).toBe(0);
  // A copy queued before this fix (or when the journal caught up only later) ends without running once it would start.
  const copy=randomUUID();
  await f.db.sql`INSERT INTO native_runs(owner_generation,id,session_id,role,idempotency_key,prompt,prompt_hash,state) VALUES('gen-me-0001',${copy},${session},'main','discord:m1','추가 지시입니다',${'0'.repeat(64)},'queued')`;
  expect(await lastState(agent,session)).toBe('running');
  await f.db.sql`UPDATE native_runs SET state='succeeded',finished_at=${new Date().toISOString()} WHERE id=${working}`;
  await until(async()=>(await f.db.sql`SELECT state FROM native_runs WHERE id=${copy}`)[0]!.state==='cancelled','the copy to end',10_000);
  expect((await f.db.sql`SELECT error_code FROM native_runs WHERE id=${copy}`)[0]!.error_code).toBe('already_delivered');
 },60000);
});
