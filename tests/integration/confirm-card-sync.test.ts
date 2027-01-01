import {formsFile} from '../../apps/control/src/discord-forms.ts';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import type {NativeQuestion,NativeRun,NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {permissionCardChoices} from '@agent-os/contracts/tool-permissions';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {ControlGeneration} from '../../apps/control/src/control-generation.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {ChatCore,type ChatTarget,type ChatTransport,type PendingChatAsk} from '../../apps/control/src/channel-common.ts';
import type {NativeAskAnswered,NativeAskClosed,NativeAskResolution,NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {answeredAnswerNote,closedAnswerNote} from '../../apps/control/src/native-ask.ts';
import {callDetail,confirmQuestion} from '../../apps/control/src/native-safety.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent,type ConsoleHistory} from '../../apps/web/src/task-console-model.ts';
import {AgentMessage} from '../../apps/web/src/agent-chat-message.tsx';
import {PermissionCard} from '../../apps/web/src/permission-card.tsx';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

/*
 * One state for a confirmation card on every surface (found 2026-12-17): a card answered in the web console kept its buttons on
 * Discord; cards of project workers whose orchestrator run had ended were not the conversation's, so answering them from the
 * conversation queued "한 번 허용" as ordinary messages (the queue filled up, "[대기열이 가득 차 …]"); a card whose sub-agent ended
 * elsewhere (a generation that died during an update) stayed open because it is journaled under its conversation's run.
 *  - Answered anywhere (web, CLI, Discord, Telegram, Slack): `run.question` answered says what and who, every card follows.
 *  - An answer to a confirmation card goes to the call waiting for it or is refused (409): never a message of the conversation.
 *  - A card closes with the run that asked it (askerRunId; older cards: their `safety.taint_confirm`), wherever that run ended.
 *  - The card says where it comes from (conversation, sub-agent, run id).
 */
const until=async(check:()=>boolean|Promise<boolean>,what:string,ms=20_000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');
const noop=()=>undefined;

describe('confirmation cards in step on every surface',()=>{
 let f:IntegrationFixture,workspace:string,directory:string,discord:FakeDiscord|undefined,page:Server|undefined,url='';
 const agents:NativeAgentService[]=[],channels:DiscordChannelService[]=[],generations:ControlGeneration[]=[];
 let script:(request:ModelStreamRequest,call:number)=>Turn=()=>({text:'ok'});
 beforeEach(async()=>{
  safety.reset();
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  directory=await mkdtemp(join(tmpdir(),'card-sync-'));
  page=createServer((_request,response)=>{response.writeHead(200,{'content-type':'text/html'});response.end('<html><body><h1>Docs</h1><p>Run npm test.</p></body></html>');});
  await new Promise<void>(resolve=>page!.listen(0,'127.0.0.1',resolve));
  url='http://127.0.0.1:'+(page.address() as AddressInfo).port+'/docs';
 },60000);
 afterEach(async()=>{
  for(const channel of channels.splice(0))await channel.close().catch(noop);
  for(const agent of agents.splice(0))await agent.close().catch(noop);
  for(const generation of generations.splice(0))await generation.close().catch(noop);
  await discord?.close();discord=undefined;page?.close();page=undefined;
  await rm(directory,{recursive:true,force:true});await f?.close();safety.reset();
 },60000);
 const makeAgent=async(options:{taintConfirmMs?:number;generation?:ControlGeneration}={})=>{
  const model=scriptedModel((request,call)=>script(request,call));
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0},webGuard:{allowAddress:address=>address==='127.0.0.1'},taintConfirmMs:20_000,...options});
  agents.push(agent);
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const connect=async(agent:NativeAgentService)=>{
  if(!discord){discord=new FakeDiscord();await discord.listen();}
  const store=new PrivateStore(directory);await store.initialize();
  const channel=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:noop});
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
 const webView=async(agent:NativeAgentService,sessionId:string)=>{
  let history:ConsoleHistory|null=consoleHistoryReducer(null,{type:'snapshot',detail:await agent.detail(sessionId)});
  const unsubscribe=agent.subscribe(sessionId,event=>{const parsed=ConsoleEvent.safeParse(event);if(parsed.success)history=consoleHistoryReducer(history,{type:'event',event:parsed.data});});
  return {roots:()=>buildRunTree(history!),stop:unsubscribe};
 };
 const eventsOf=async(sessionId:string,type:string)=>(await f.db.sql`SELECT run_id,payload FROM native_events WHERE session_id=${sessionId} AND type=${type} ORDER BY seq`).map(row=>({runId:String(row.run_id),payload:(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as Record<string,unknown>}));
 const allEvents=async(sessionId:string,type:string)=>(await f.db.sql`SELECT run_id,session_id,payload FROM native_events WHERE type=${type} AND session_id IN (SELECT id FROM native_sessions WHERE id=${sessionId} OR parent_session_id=${sessionId}) ORDER BY seq`).map(row=>({runId:String(row.run_id),sessionId:String(row.session_id),payload:(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as Record<string,unknown>}));
 const runCount=async(sessionId:string)=>Number((await f.db.sql`SELECT count(*)::int AS n FROM native_runs WHERE session_id=${sessionId}`)[0]!.n);
 const answerOf=(question:NativeQuestion,choice:string)=>'질문: '+question.question+'\n답변: '+choice;
 const cardOnDiscord=(question:NativeQuestion)=>[...discord!.messages.entries()].find(([,message])=>JSON.stringify(message.body).includes(question.question.slice(0,40)));
 const render=(view:ReturnType<typeof buildRunTree>[number],live=true)=>renderToStaticMarkup(createElement(AgentMessage,{view,nowMs:Date.now(),onCancel:noop,onOpenSession:noop,onOpenSources:noop,...live?{live:{send:noop,answered:new Set<string>(),sending:false,error:'',uncertain:false}}:{}}));
 /** A conversation whose run reads a web page, then runs `command` (a card); the model then says what came back. */
 const readThenRun=(command:string,trigger='문서 읽고')=>(request:ModelStreamRequest)=>{
  const results=toolResults(request);
  if(!userTexts(request).some(text=>text.includes(trigger)))return {text:'받음'};
  if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
  if(results.length===1)return {tools:[{name:'exec',args:{command}}]};
  return {text:'결과: '+results.at(-1)!.text.slice(0,80)};
 };

 it.each(['before','during'] as const)('tarsus-discord-card: web answers %s posting the buttons',async phase=>{
  script=readThenRun('npm test');
  const agent=await makeAgent();await connect(agent);
  const session=await conversation(agent),hold=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>();
  discord!.beforeRest=async(method,path,body)=>{
   if(phase==='before'?method==='GET'&&path==='/channels/'+CHANNEL:method==='POST'&&path==='/channels/'+CHANNEL+'/messages'&&JSON.stringify(body).includes('[안전 확인 ')){
    entered.resolve();await hold.promise;
   }
  };
  const run=await agent.submit(session.id,{message:'문서 읽고',idempotencyKey:'web-race-'+phase});
  try{
   await Promise.race([entered.promise,agent.completion(run.runId,AbortSignal.timeout(15_000)).then(()=>{throw new Error('run finished before posting');})]);
   // The channel is looked up at other times too: the gate is held until the question is journaled.
   await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='asked'),'the journaled question');
   const ask=(await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='asked')!.payload;
   const question=ask.ask as NativeQuestion;
   await agent.submit(session.id,{message:answerOf(question,'한 번 허용'),idempotencyKey:'web-answer-'+phase});
   expect(await agent.askResolution(String(ask.askId))).toMatchObject({state:'answered',answer:'한 번 허용'});
   hold.resolve();
   await agent.completion(run.runId,AbortSignal.timeout(30_000));
   if(phase==='during')await until(()=>discord!.edits.some(edit=>JSON.stringify(edit.body).includes('✅ **소유자**: 한 번 허용')&&!((edit.body.components as unknown[]|undefined)?.length)),'in-flight card settled');
   else{
    await until(()=>discord!.requests.some(request=>request.method==='POST'&&JSON.stringify(request.body)?.includes('결과:')),'run posted its result');
    expect(discord!.requests.some(request=>request.method==='POST'&&JSON.stringify(request.body)?.includes(question.question.slice(0,40)))).toBe(false);
   }
  }finally{hold.resolve();discord!.beforeRest=undefined;}
 },60000);

 it('tarsus-discord-restart: an answer while Discord is down settles the persisted card on startup',async()=>{
  script=readThenRun('npm test');
  const agent=await makeAgent(),channel=await connect(agent),session=await conversation(agent);
  const run=await agent.submit(session.id,{message:'문서 읽고',idempotencyKey:'restart-card'});
  await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='asked'),'card journal');
  const ask=(await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='asked')!.payload;
  const question=ask.ask as NativeQuestion;
  await until(()=>channel.forms.open().some(form=>!!form.messageId)&&!!cardOnDiscord(question),'posted card');
  const cardId=cardOnDiscord(question)![0];
  await until(async()=>!!(await channel.store.get(formsFile))?.includes(cardId),'saved card');
  await channel.close();
  await agent.submit(session.id,{message:answerOf(question,'한 번 허용'),idempotencyKey:'restart-answered'});
  await agent.completion(run.runId,AbortSignal.timeout(30_000));await agent.close();
  const restarted=await makeAgent();
  expect(await restarted.askResolution(String(ask.askId))).toMatchObject({state:'answered',answer:'한 번 허용'});
  await connect(restarted);
  await until(()=>discord!.edits.some(edit=>edit.message===cardId&&JSON.stringify(edit.body).includes('✅ **소유자**: 한 번 허용')&&!((edit.body.components as unknown[]|undefined)?.length)),'persisted buttons settled');
 },60000);

 it('answered in the web console: the Discord card shows "✅ 소유자: 한 번 허용" without buttons, with where it comes from; the web card too',async()=>{
  script=readThenRun('npm test');
  const agent=await makeAgent();
  await connect(agent);
  const session=await conversation(agent);
  const run=await agent.submit(session.id,{message:'문서 읽고 테스트 (웹)',idempotencyKey:'web-1'});
  await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='asked'),'the card');
  const asked=(await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='asked')!;
  const question=asked.payload.ask as NativeQuestion;
  expect(asked.payload.askerRunId).toBe(run.runId);
  expect(String(asked.payload.source)).toMatch(/^대화 「.+」 · 실행 [0-9a-f]{8}$/);
  await until(()=>!!cardOnDiscord(question),'the Discord card');
  const [cardId,card]=cardOnDiscord(question)!;
  const embed=(card.body.embeds as {author?:{name:string}}[])[0]!;
  expect(embed.author?.name).toBe('📍 '+String(asked.payload.source));
  const runsBefore=await runCount(session.id);
  // The owner answers in the web console: straight to the waiting call.
  const accepted=await agent.submit(session.id,{message:answerOf(question,'한 번 허용'),idempotencyKey:'web-1-answer'});
  expect(accepted).toMatchObject({runId:run.runId,steered:true});
  await until(()=>discord!.edits.some(edit=>edit.message===cardId&&Array.isArray(edit.body.components)&&(edit.body.components as unknown[]).length===0),'the Discord card answered');
  const edited=discord!.edits.filter(edit=>edit.message===cardId).at(-1)!.body as {embeds:{description:string;author?:{name:string}}[]};
  expect(edited.embeds[0]!.description).toContain('✅ **소유자**: 한 번 허용');
  expect(edited.embeds[0]!.author?.name).toContain('📍 대화 「');
  expect((await agent.completion(run.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  expect(await runCount(session.id)).toBe(runsBefore);
  const answered=(await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='answered')!;
  expect(answered.payload).toMatchObject({delivered:'run',intoRunId:run.runId,answer:'한 번 허용',answeredBy:'소유자'});
  // The same request again is the same answer; another answer to it is refused, nothing is queued.
  expect(await agent.submit(session.id,{message:answerOf(question,'한 번 허용'),idempotencyKey:'web-1-answer'})).toMatchObject({runId:run.runId});
  await expect(agent.submit(session.id,{message:answerOf(question,'한 번 허용'),idempotencyKey:'web-1-again'})).rejects.toMatchObject({code:'question_answered',status:409});
  expect(await runCount(session.id)).toBe(runsBefore);
  // Answered: the card leaves the channel, the journal keeps it (below).
  await until(()=>discord!.deleted.some(item=>item.message===cardId),'the answered card deleted');
  // A late click on the Discord card hears it was answered.
  const button=(card.body.components as {components:{custom_id:string}[]}[])[0]!.components[0]!.custom_id;
  discord!.interact(3,cardId,{custom_id:button,component_type:2});
  await until(()=>discord!.callbacks.some(item=>JSON.stringify(item.body).includes(answeredAnswerNote)),'the late click told');
  // The web card: who chose what, and no buttons.
  const view=await webView(agent,session.id);
  const root=view.roots().find(item=>item.run.id===run.runId)!;
  expect(Object.values(root.asks??{})[0]).toMatchObject({state:'answered',answer:'한 번 허용',by:'소유자',source:asked.payload.source});
  const html=render(root);
  expect(html).toContain('✅ 소유자: 한 번 허용 · ▶ 실행됨');
  expect(html).not.toContain('perm-card-once');
  expect(html).toContain('perm-card-source');
  view.stop();
 },90000);

 it('answered on Discord: the web view shows who chose what, and the card takes no second answer',async()=>{
  script=readThenRun('npm run build');
  const agent=await makeAgent();
  await connect(agent);
  const session=await conversation(agent);
  const run=await agent.submit(session.id,{message:'문서 읽고 빌드 (웹)',idempotencyKey:'web-2'});
  const view=await webView(agent,session.id);
  await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='asked'),'the card');
  const question=(await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='asked')!.payload.ask as NativeQuestion;
  await until(()=>!!cardOnDiscord(question),'the Discord card');
  const [cardId,card]=cardOnDiscord(question)!;
  const button=(card.body.components as {components:{custom_id:string}[]}[])[0]!.components[0]!.custom_id;
  discord!.interact(3,cardId,{custom_id:button,component_type:2});
  await until(()=>Object.values(view.roots().find(item=>item.run.id===run.runId)?.asks??{}).some(ask=>ask.state==='answered'),'the web card answered');
  const ask=Object.values(view.roots().find(item=>item.run.id===run.runId)!.asks!)[0]!;
  expect(ask).toMatchObject({state:'answered',answer:'한 번 허용',delivered:'run'});
  expect(ask.by).toBeTruthy();
  expect((await agent.completion(run.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  await expect(agent.submit(session.id,{message:answerOf(question,'한 번 허용'),idempotencyKey:'web-2-late'})).rejects.toMatchObject({code:'question_answered'});
  expect((await eventsOf(session.id,'run.steered')).filter(event=>String(event.payload.text).startsWith('질문:'))).toEqual([]);
  view.stop();
 },90000);

 describe('a project worker that outlives its orchestrator run (step O2)',()=>{
  /** The orchestrator reads a page and hands work to a worker; the worker runs a command after `ready` (a card), then finishes. */
  const worker=(ready:Promise<void>|undefined,mainWaits?:Promise<void>)=>(request:ModelStreamRequest)=>{
   const results=toolResults(request);
   if(isChild(request)){
    if(!results.length)return {...ready?{hold:ready}:{},tools:[{name:'exec',args:{command:'npm run lint'}}]};
    return {text:'작업자 끝'};
   }
   if(!userTexts(request).some(text=>text.includes('맡겨')))return {text:'받음'};
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   if(results.length===1)return {tools:[{name:'spawn_agent',args:{role:'task',task:'린트 돌리기'}}]};
   return {...mainWaits?{hold:mainWaits}:{},text:'맡겼습니다'};
  };
  const project=(agent:NativeAgentService,sessionId:string)=>{agent.projects={prompt:async()=>'',tier:()=>null,workerLimit:()=>null,isProject:id=>id===sessionId,wakeable:()=>false,maxRuns:()=>4};};

  it('asked after the orchestrator run ended: the card is the conversation\'s, the web answer reaches the worker\'s call, nothing is queued',async()=>{
   let release!:()=>void;const ready=new Promise<void>(resolve=>{release=resolve;});
   script=worker(ready);
   const agent=await makeAgent();
   const answeredTold:NativeAskAnswered[]=[];agent.onAskAnswered(item=>answeredTold.push(item));
   const session=await agent.createSession({title:'프로젝트 대화'});
   project(agent,session.id);
   const run=await agent.submit(session.id,{message:'일 맡겨',idempotencyKey:'p1'});
   expect((await agent.completion(run.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
   release();
   await until(async()=>(await allEvents(session.id,'run.question')).some(event=>event.payload.state==='asked'),'the worker card');
   const asked=(await allEvents(session.id,'run.question')).find(event=>event.payload.state==='asked')!;
   const question=asked.payload.ask as NativeQuestion,workerRun=String(asked.payload.askerRunId);
   expect(String(asked.payload.source)).toContain('하위 에이전트 「');
   expect(String(asked.payload.source)).toContain(workerRun.slice(0,8));
   // The conversation's view shows the worker's card below the orchestrator's answer.
   const view=await webView(agent,session.id);
   const html=render(view.roots().find(item=>item.run.id===run.runId)!);
   expect(html).toContain('도구 실행 확인');
   expect(html).toContain(workerRun.slice(0,8));
   expect(html).toContain('perm-card-once');
   view.stop();
   const runsBefore=await runCount(session.id);
   const accepted=await agent.submit(session.id,{message:answerOf(question,'한 번 허용'),idempotencyKey:'p1-answer'});
   expect(accepted).toMatchObject({runId:workerRun,steered:true});
   await until(async()=>(await allEvents(session.id,'safety.taint_confirm')).some(event=>event.payload.state==='approved'),'approved in the worker');
   expect(await runCount(session.id)).toBe(runsBefore);
   expect(answeredTold.map(item=>item.answer)).toEqual(['한 번 허용']);
   // Once the worker ended, its card takes no answer and no message is queued.
   await until(async()=>(await f.db.sql`SELECT state FROM native_runs WHERE id=${workerRun}`)[0]!.state==='succeeded','the worker done');
   await expect(agent.submit(session.id,{message:answerOf(question,'한 번 허용'),idempotencyKey:'p1-late'})).rejects.toMatchObject({status:409});
   expect(await runCount(session.id)).toBe(runsBefore);
  },90000);

  it('asked while the orchestrator run works: its end does not close the card, the answer still reaches the worker',async()=>{
   let asked!:()=>void;const shown=new Promise<void>(resolve=>{asked=resolve;});
   script=worker(undefined,shown);
   const agent=await makeAgent();
   agent.onAsked(()=>asked());
   const closed:NativeAskClosed[]=[];agent.onAskClosed(item=>closed.push(item));
   const session=await agent.createSession({title:'프로젝트 대화'});
   project(agent,session.id);
   const run=await agent.submit(session.id,{message:'일 맡겨',idempotencyKey:'p2'});
   expect((await agent.completion(run.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
   const card=(await allEvents(session.id,'run.question')).find(event=>event.payload.state==='asked')!;
   // Journaled under the orchestrator run, asked by the worker; still open after the orchestrator ended.
   expect(card.runId).toBe(run.runId);
   await new Promise(resolve=>setTimeout(resolve,300));
   expect(closed).toEqual([]);
   const accepted=await agent.submit(session.id,{message:answerOf(card.payload.ask as NativeQuestion,'한 번 허용'),idempotencyKey:'p2-answer'});
   expect(accepted.runId).toBe(String(card.payload.askerRunId));
   // Taken by the worker's call at once (the orchestrator's end used to drop the call's waiter: it then ran out of time).
   await until(async()=>(await allEvents(session.id,'safety.taint_confirm')).some(event=>event.payload.state==='approved'),'approved in the worker',5_000);
  },90000);
 });

 it('a card left waiting without its call (the run that asked is gone): the answer closes it and is refused; "항상 허용" adds no rule',async()=>{
  script=()=>({text:'받음'});
  const agent=await makeAgent();
  const closed:NativeAskClosed[]=[];agent.onAskClosed(item=>closed.push(item));
  const session=await agent.createSession({title:'남은 카드'});
  const first=await agent.submit(session.id,{message:'안녕',idempotencyKey:'s1'});
  await agent.completion(first.runId,AbortSignal.timeout(30_000));
  // As the old answers found them: waiting in memory, nobody waits for them (its sub-agent ended long ago).
  const question=confirmQuestion('신뢰할 수 없는 외부 내용(이 작업을 맡긴 상위 실행이 읽은 외부 내용)을 읽은 뒤의 실행입니다. exec 명령을 실행할까요?','call-stale',{rules:'exec(npm run lint:*)',scopes:['session','global']},callDetail('exec',{command:'npm run lint'}));
  agent.questions.add({runId:first.runId,sessionId:session.id,toolCallId:'call-stale',question,requester:null,askerRunId:randomUUID()});
  const runsBefore=await runCount(session.id);
  await expect(agent.submit(session.id,{message:answerOf(question,'항상 허용 · 전역'),idempotencyKey:'s1-a'})).rejects.toMatchObject({code:'question_closed',status:409});
  expect(closed.map(item=>item.note)).toEqual(['⏹ 작업이 끝나 더 이상 필요 없음']);
  await expect(agent.submit(session.id,{message:answerOf(question,'한 번 허용'),idempotencyKey:'s1-b'})).rejects.toMatchObject({code:'question_closed'});
  expect(await runCount(session.id)).toBe(runsBefore);
  expect(await agent.toolRules.list()).toEqual([]);
  expect((await eventsOf(session.id,'run.question')).map(event=>event.payload.state)).toEqual(['closed']);
  // A card nobody knows at all ("[안전 확인 …]" not in memory nor in the journal) is not a message either.
  const unknown=confirmQuestion('exec 명령을 실행할까요?','call-unknown',null,callDetail('exec',{command:'ls'}));
  await expect(agent.submit(session.id,{message:answerOf(unknown,'한 번 허용'),idempotencyKey:'s1-c'})).rejects.toMatchObject({code:'question_closed'});
  expect(await runCount(session.id)).toBe(runsBefore);
 },60000);

 it('a sub-agent cut off with a generation that died (an update): its old card, journaled under the conversation\'s run that still works, is closed',async()=>{
  const generation=new ControlGeneration(f.db,{id:'gen-new-0002',version:'2',root:'/fake/new',port:1,pid:process.pid},'active',f.store);
  generations.push(generation);await generation.start();
  script=()=>({text:'받음'});
  const agent=await makeAgent({generation});
  await connect(agent);
  const session=await conversation(agent);
  const closed:NativeAskClosed[]=[];agent.onAskClosed(item=>closed.push(item));
  // The conversation's run goes on (here, the active generation); its sub-agent worked in the old generation, now dead, and had
  // asked a card for the conversation (as before askerRunId: only its safety.taint_confirm names it). It was resumed with a new run id.
  const root=randomUUID(),child=randomUUID(),resumed=randomUUID(),sub=randomUUID(),askId='q-old001',now=new Date().toISOString();
  await f.db.sql`INSERT INTO native_runs(owner_generation,id,session_id,role,prompt,prompt_hash,state,started_at) VALUES('gen-new-0002',${root},${session.id},'main','계속',${'0'.repeat(64)},'running',${now})`;
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${sub},'보고 경로 작업','console',${session.id})`;
  await f.db.sql`INSERT INTO native_runs(owner_generation,id,session_id,parent_run_id,role,prompt,prompt_hash,state,started_at) VALUES('gen-old-0002',${child},${sub},${root},'coding','작업',${'0'.repeat(64)},'running',${now})`;
  const question=confirmQuestion('신뢰할 수 없는 외부 내용(이 작업을 맡긴 상위 실행이 읽은 외부 내용)을 읽은 뒤의 실행입니다. exec 명령을 실행할까요?','call-old',{rules:'exec(npx tsc:*)',scopes:['session','global']},callDetail('exec',{command:'npx tsc --noEmit'}));
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${session.id},${root},'run.question',${JSON.stringify({askId,state:'asked',toolCallId:'call-old',ask:question})})`;
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${sub},${child},'safety.taint_confirm',${JSON.stringify({state:'asked',tool:'exec',askId})})`;
  // Shown on Discord as the old generation did.
  await (agent as unknown as {announceAsk:(run:{id:string;sessionId:string},ask:unknown,text:string,askId:string)=>Promise<void>}).announceAsk({id:root,sessionId:session.id},question,question.question,askId);
  await until(()=>!!cardOnDiscord(question),'the old card on Discord');
  const [cardId]=cardOnDiscord(question)!;
  await f.db.sql`INSERT INTO native_runs(owner_generation,id,session_id,parent_run_id,role,prompt,prompt_hash,state,started_at) VALUES('gen-new-0002',${resumed},${sub},${root},'coding','이어서',${'0'.repeat(64)},'running',${now})`;
  // The active generation ends what the dead one left: the sub-agent, and with it the card it asked (the conversation's run still works).
  await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.askId===askId&&event.payload.state==='closed'),'the old card closed',10_000);
  expect((await f.db.sql`SELECT state FROM native_runs WHERE id=${child}`)[0]!.state).toBe('interrupted');
  expect((await f.db.sql`SELECT state FROM native_runs WHERE id=${root}`)[0]!.state).toBe('running');
  expect(closed.map(item=>item.askId)).toContain(askId);
  await until(()=>discord!.edits.some(edit=>edit.message===cardId&&Array.isArray(edit.body.components)&&(edit.body.components as unknown[]).length===0),'the Discord card closed');
  const runsBefore=await runCount(session.id);
  await expect(agent.submit(session.id,{message:answerOf(question,'항상 허용 · 전역'),idempotencyKey:'old-late'})).rejects.toMatchObject({code:'question_closed'});
  expect(await runCount(session.id)).toBe(runsBefore);
  expect(await agent.toolRules.list()).toEqual([]);
  await f.db.sql`UPDATE native_runs SET state='succeeded',finished_at=${new Date().toISOString()} WHERE id IN (${root},${resumed})`;
 },90000);

 it('Telegram and Slack (ChatCore): a card answered elsewhere shows the answer and who chose it; a late click hears it was answered',async()=>{
  let answered:((item:NativeAskAnswered)=>void)|undefined,closedListener:((item:NativeAskClosed)=>void)|undefined;
  const agentStub={onAskAnswered:(listener:(item:NativeAskAnswered)=>void)=>{answered=listener;return noop;},onAskClosed:(listener:(item:NativeAskClosed)=>void)=>{closedListener=listener;return noop;}} as unknown as NativeChannelGateway;
  const updates:{token:string;change:{answer?:string;note?:string}}[]=[];
  const transport={platform:'telegram',signal:()=>new AbortController().signal,lane:()=>({run:<T>(job:()=>Promise<T>)=>job()}),postAsk:async(ask:PendingChatAsk)=>'m-'+ask.token,
   updateAsk:async(ask:PendingChatAsk,change:{answer?:string;note?:string})=>{updates.push({token:ask.token,change});},report:noop,redact:(value:string)=>value} as unknown as ChatTransport;
  const core=new ChatCore(agentStub,transport);
  const target:ChatTarget={chatId:'chat-1',ref:'telegram:chat-1',dm:true} as ChatTarget;
  const question=confirmQuestion('exec 명령을 실행할까요?','call-tg',null,callDetail('exec',{command:'npm test'}));
  await core.postAsk(target,randomUUID(),question,question.question,true,'q-tg0001');
  await core.postAsk(target,randomUUID(),question,question.question,true,'q-tg0002');
  answered!({askId:'q-tg0001',runId:randomUUID(),sessionId:randomUUID(),answer:'한 번 허용',by:'소유자'});
  closedListener!({askId:'q-tg0002',runId:randomUUID(),sessionId:randomUUID(),note:'⏹ 작업이 끝나 더 이상 필요 없음'});
  await new Promise(resolve=>setTimeout(resolve,10));
  expect(updates.map(item=>item.change)).toEqual([{answer:'소유자: 한 번 허용 · ▶ 실행됨'},{note:'⏹ 작업이 끝나 더 이상 필요 없음'}]);
  expect(await core.askAction(updates[0]!.token,'chat-1',{id:'u1'},{kind:'option',index:0},'k1')).toEqual({note:answeredAnswerNote});
  expect(await core.askAction(updates[1]!.token,'chat-1',{id:'u1'},{kind:'option',index:0},'k2')).toEqual({note:closedAnswerNote});
 });

 it.each(['slack','telegram'] as const)('tarsus-%s-card: skips an answered send, settles an in-flight send, and restores after restart',async platform=>{
  const saved=new Map<string,string>(),store={get:async(name:string)=>saved.get(name),setAtomic:async(name:string,value:string)=>{saved.set(name,value);}};
  const answers=new Map<string,NativeAskResolution>(),listeners=new Set<(item:NativeAskAnswered)=>void>();
  const agent={askResolution:async(id:string)=>answers.get(id)??null,onAskAnswered:(listener:(item:NativeAskAnswered)=>void)=>{listeners.add(listener);return ()=>listeners.delete(listener);}} as unknown as NativeChannelGateway;
  const target={chatId:'test-chat',ref:platform+':test-chat',dm:true},runId=randomUUID(),question=confirmQuestion('test?','tarsus-chat');
  const resolve=(askId:string,emit=false)=>{const item={state:'answered' as const,askId,runId,sessionId:randomUUID(),answer:'한 번 허용',by:'소유자'};answers.set(askId,item);if(emit)for(const listener of listeners)listener(item);};
  const hold=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>(),posts:string[]=[],edits:string[]=[];
  const transport={platform,signal:()=>new AbortController().signal,lane:()=>({run:<T>(job:()=>Promise<T>)=>job()}),postAsk:async(ask:PendingChatAsk)=>{
   posts.push(ask.askId!);if(ask.askId==='in-flight'){entered.resolve();await hold.promise;}return 'm-'+ask.askId;
  },updateAsk:async(ask:PendingChatAsk,change:{answer?:string})=>{edits.push(ask.messageId+':'+change.answer);},report:noop,redact:(value:string)=>value} as unknown as ChatTransport;
  const core=new ChatCore(agent,transport,{askStore:store});
  resolve('before');await core.postAsk(target,runId,question,'',true,'before');expect(posts).toEqual([]);
  const pending=core.postAsk(target,runId,question,'',true,'in-flight');await entered.promise;
  resolve('in-flight',true);hold.resolve();await pending;
  expect(edits).toContain('m-in-flight:소유자: 한 번 허용 · ▶ 실행됨');
  await core.postAsk(target,runId,question,'',true,'restart');await core.stopAskSync();
  resolve('restart');await new ChatCore(agent,transport,{askStore:store}).restoreAsks();
  expect(posts).toEqual(['in-flight','restart']);expect(edits).toContain('m-restart:소유자: 한 번 허용 · ▶ 실행됨');
 });

 it('web: a settled card has no buttons; an event after a sub-agent ended does not make it "작업 중" again',()=>{
  const question=confirmQuestion('exec 명령을 실행할까요?','call-w',{rules:'exec(npm test:*)',scopes:['session','global']},callDetail('exec',{command:'npm test'}));
  const choices=permissionCardChoices(question)!;
  const settled=renderToStaticMarkup(createElement(PermissionCard,{question,choices,sending:false,error:'',status:'⏹ 작업이 끝나 더 이상 필요 없음',source:'대화 「테스트」 · 하위 에이전트 「린트」 0123abcd'}));
  expect(settled).not.toContain('perm-card-actions');
  expect(settled).toContain('⏹ 작업이 끝나 더 이상 필요 없음');
  expect(settled).toContain('📍 대화 「테스트」 · 하위 에이전트 「린트」 0123abcd');
  const open=renderToStaticMarkup(createElement(PermissionCard,{question,choices,sending:false,error:'',onAnswer:noop,status:'⏳ 답을 기다립니다'}));
  expect(open).toContain('perm-card-once');
  // A conversation view that knows the parent run but not its long-finished sub-agent: the sub-agent's worktree is removed later.
  const at='2026-12-17T10:00:00.000Z',session=randomUUID(),parent=randomUUID(),child=randomUUID(),sub=randomUUID();
  const run:NativeRun={id:parent,sessionId:session,parentRunId:null,role:'main',prompt:'일 맡겨',state:'succeeded',finalText:'맡겼습니다',errorCode:null,errorMessage:null,model:'m',totalTokens:0,turns:1,createdAt:at,startedAt:at,finishedAt:at,attachments:[]};
  const detail:NativeSessionDetail={session:{id:session,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at,updatedAt:at},runs:[run],events:[],lastSeq:10,truncated:false};
  let history=consoleHistoryReducer(null,{type:'snapshot',detail});
  for(const [seq,type,payload] of [[11,'run.worktree',{id:child,state:'removed',mode:'copy',branch:null,cwd:'/tmp/x',files:0,insertions:0,deletions:0}],[12,'session.titled',{title:'린트',final:true}],[13,'run.question',{askId:'q-x',state:'closed',note:'⏹'}]] as const){
   const event=ConsoleEvent.safeParse({seq,sessionId:sub,runId:child,parentRunId:parent,role:'coding',type,payload,at});
   if(event.success)history=consoleHistoryReducer(history,{type:'event',event:event.data});
  }
  expect(history!.lastSeq).toBeGreaterThan(10);
  expect(history!.runs.has(child)).toBe(false);
  expect(buildRunTree(history!)[0]!.children).toEqual([]);
 });
});
