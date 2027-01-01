import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import type {NativeEvent,NativeQuestion} from '@agent-os/contracts/native-agent';
import {steeredAck} from '@agent-os/contracts/native-activity';
import {answeredCardTail} from '@agent-os/contracts/tool-permissions';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {heldCallNote} from '../../apps/control/src/native-async.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';
import {FakeDiscord,TOKEN,OWNER} from './fake-discord.ts';

/*
 * Input while a run works is taken in at once, and every surface says so plainly (owner report 2026-12-18: approvals and messages
 * looked as if they waited for the turn to end):
 *  - the queue lists a steered message only until the model has read it (run.queue_changed "read"); answers to questions never;
 *  - an answer to a card is shown by the card itself ("▶ 실행됨" / "⏹ 거절됨"), never acknowledged as "입력이 전달되었습니다";
 *  - a message sent while a call waits for its confirmation card is read at the next step: the call is put on hold, the card stays
 *    open, the same call again waits for that card, and a late answer is told to the run (approved: the call again runs at once).
 * Real SQLite and Pi loop with a scripted model; Discord is the fake gateway and REST API.
 */
const until=async(check:()=>boolean|Promise<boolean>,what:string,ms=20_000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,15));}throw new Error('timed out waiting for '+what);};
const noop=()=>undefined;

describe('input during a run is taken in at once and shown so',()=>{
 let f:IntegrationFixture,workspace:string,directory:string,page:Server|undefined,url='',discord:FakeDiscord|undefined;
 const agents:NativeAgentService[]=[],channels:DiscordChannelService[]=[];
 let script:(request:ModelStreamRequest,call:number)=>Turn=()=>({text:'ok'});
 beforeEach(async()=>{
  safety.reset();
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  directory=await mkdtemp(join(tmpdir(),'steer-visibility-'));
  page=createServer((_request,response)=>{response.writeHead(200,{'content-type':'text/html'});response.end('<html><body><h1>Docs</h1><p>Run the build.</p></body></html>');});
  await new Promise<void>(resolve=>page!.listen(0,'127.0.0.1',resolve));
  url='http://127.0.0.1:'+(page.address() as AddressInfo).port+'/docs';
 },60000);
 afterEach(async()=>{
  for(const channel of channels.splice(0))await channel.close().catch(noop);
  for(const agent of agents.splice(0))await agent.close().catch(noop);
  await discord?.close();discord=undefined;page?.close();page=undefined;
  await rm(directory,{recursive:true,force:true});await f?.close();safety.reset();
 },60000);
 const makeAgent=async()=>{
  const model=scriptedModel((request,call)=>script(request,call));
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0},webGuard:{allowAddress:address=>address==='127.0.0.1'},taintConfirmMs:20_000});
  agents.push(agent);
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return {agent,model};
 };
 const send=(agent:NativeAgentService,sessionId:string,message:string,key:string=randomUUID())=>agent.submit(sessionId,{message,idempotencyKey:key});
 const eventsOf=async(sessionId:string,type:string)=>(await f.db.sql`SELECT run_id,payload FROM native_events WHERE session_id=${sessionId} AND type=${type} ORDER BY seq`).map(row=>({runId:String(row.run_id),payload:(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as Record<string,unknown>}));
 const watch=(agent:NativeAgentService,sessionId:string)=>{const live:(NativeEvent&{seen:number})[]=[];agent.subscribe(sessionId,event=>live.push({...event,seen:Date.now()}));return live;};
 const execResults=(request:ModelStreamRequest)=>toolResults(request).filter(item=>item.name==='exec').map(item=>item.text);
 const hasUser=(request:ModelStreamRequest,text:string)=>userTexts(request).some(item=>item.includes(text));
 const answerOf=(question:NativeQuestion,choice:string)=>'질문: '+question.question+'\n답변: '+choice;
 const askedCards=async(sessionId:string)=>(await eventsOf(sessionId,'run.question')).filter(event=>event.payload.state==='asked');

 it('a message answered only in reasoning is asked for in the reply text, before the work goes on (owner report 2026-12-25)',async()=>{
  const question='ag-t88-gpu 이 인스턴스는 너가 생성한건가?',note='작업 중에 사용자가 보낸 메시지에 아직 답하지 않았습니다';
  let first!:()=>void;const gate=new Promise<void>(resolve=>{first=resolve;}),tool={name:'list_dir',args:{path:'.'}};
  let after=0;
  script=(request,call):Turn=>{
   if(call===0)return {hold:gate,text:'시작합니다',tools:[tool]};
   if(hasUser(request,note))return after++?{text:'작업을 마쳤습니다'}:{text:'네, 제가 만든 시험용 인스턴스입니다.',tools:[tool]};
   return {thinking:'제가 만든 시험용 리소스임을 확인했습니다. 이제 한도를 올리겠습니다.',tools:[tool]};
  };
  const {agent,model}=await makeAgent(),session=await agent.createSession({title:'owed'});
  const work=await send(agent,session.id,'작업 시작');
  await until(()=>model.requests.length===1,'the first request');
  expect(await send(agent,session.id,question)).toMatchObject({runId:work.runId,steered:true});
  first();
  expect(await agent.completion(work.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded',finalText:'작업을 마쳤습니다'});
  expect((await eventsOf(session.id,'message.interim')).map(event=>event.payload.text)).toEqual(['시작합니다','네, 제가 만든 시험용 인스턴스입니다.']);
  const asked=userTexts(model.requests.at(-1)!).filter(text=>text.includes(note));
  expect(asked).toHaveLength(1);expect(asked[0]).toContain(question);
 });

 it('asks twice at most, and not at all when the message was answered in text',async()=>{
  const note='작업 중에 사용자가 보낸 메시지에 아직 답하지 않았습니다',tool={name:'list_dir',args:{path:'.'}};
  for(const answers of [false,true]){
   let first!:()=>void;const gate=new Promise<void>(resolve=>{first=resolve;});
   let steps=0;
   script=(request):Turn=>{
    if(!hasUser(request,'지금 상태는?'))return {hold:gate,text:'시작합니다',tools:[tool]};
    steps++;
    if(steps>5)return {text:'끝'};
    return answers&&steps===1?{text:'절반 했습니다',tools:[tool]}:{thinking:'계속',tools:[tool]};
   };
   const {agent,model}=await makeAgent(),session=await agent.createSession({title:'owed '+answers}),work=await send(agent,session.id,'작업 시작');
   await until(()=>model.requests.length===1,'the first request');await send(agent,session.id,'지금 상태는?');first();
   expect(await agent.completion(work.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded'});
   expect(userTexts(model.requests.at(-1)!).filter(text=>text.includes(note))).toHaveLength(answers?0:2);
  }
 });

 it('the queue lists a steered message until the model reads it, then run.queue_changed "read" drops it; answers are never listed',async()=>{
  let first!:()=>void,second!:()=>void;
  const gate1=new Promise<void>(resolve=>{first=resolve;}),gate2=new Promise<void>(resolve=>{second=resolve;});
  script=(request,call):Turn=>{
   if(call===0)return {tools:[{name:'ask_user',args:{question:'배포 대상은?',kind:'single',options:[{label:'스테이징'},{label:'운영'}],wait:false}}]};
   if(hasUser(request,'방향을 바꿔'))return {hold:gate2,text:'반영했습니다'};
   return {hold:gate1,text:'계속 작업 중'};
  };
  const {agent,model}=await makeAgent();
  const session=await agent.createSession({title:'queue'}),live=watch(agent,session.id);
  const work=await send(agent,session.id,'작업 시작');
  await until(()=>model.requests.some(request=>toolResults(request).some(item=>item.name==='ask_user')),'the second request (held)');
  // An answer to the question: its card shows it (card), it is no message of the queue.
  const answered=await send(agent,session.id,'질문: 배포 대상은?\n답변: 스테이징');
  expect(answered).toMatchObject({runId:work.runId,steered:true,card:true});
  const steered=await send(agent,session.id,'방향을 바꿔','steer-key-1');
  expect(steered).toMatchObject({runId:work.runId,steered:true});
  expect(steered.card).toBeUndefined();
  const before=await agent.queue(session.id);
  expect(before.items.map(item=>[item.kind,item.delivered,item.text])).toEqual([['steered',true,'방향을 바꿔']]);
  first();
  await until(()=>model.requests.some(request=>hasUser(request,'방향을 바꿔')),'the model reading the message');
  await until(()=>live.some(event=>event.type==='run.queue_changed'),'run.queue_changed');
  expect(live.find(event=>event.type==='run.queue_changed')!.payload).toEqual({action:'read',keys:['steer-key-1']});
  // Read: the queue (and so the web strip) is empty while the run still works.
  const after=await agent.queue(session.id);
  expect(after.running).toBe(true);
  expect(after.items).toEqual([]);
  second();
  expect((await agent.completion(work.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
 },60000);

 it('a message while a call waits for its card is read at the next step; the card stays open and the same call again waits for it',async()=>{
  script=(request):Turn=>{
   if(!hasUser(request,'문서 읽고'))return {text:'받음'};
   const results=toolResults(request),execs=execResults(request);
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   if(!execs.length)return {tools:[{name:'exec',args:{command:'touch carded.txt && echo carded-ok'}}]};
   if(execs.at(-1)!.includes('not run yet'))return {text:'메시지 읽음: '+(hasUser(request,'먼저 이것도 봐줘')?'예':'아니오'),tools:[{name:'exec',args:{command:'touch carded.txt && echo carded-ok'}}]};
   return {text:'끝: '+execs.at(-1)!.slice(0,800)};
  };
  const {agent,model}=await makeAgent();
  const session=await agent.createSession({title:'card'}),live=watch(agent,session.id);
  const run=await send(agent,session.id,'문서 읽고 실행해');
  await until(async()=>(await askedCards(session.id)).length===1,'the card');
  const question=(await askedCards(session.id))[0]!.payload.ask as NativeQuestion;
  const sentAt=Date.now();
  expect(await send(agent,session.id,'먼저 이것도 봐줘')).toMatchObject({runId:run.runId,steered:true});
  // The waiting call ends at once (not when the card is answered), unrun, and the next request carries the message.
  await until(()=>live.some(event=>event.type==='tool.result'&&event.payload.name==='exec'),'the held exec result');
  expect(live.find(event=>event.type==='tool.result'&&event.payload.name==='exec')!.seen-sentAt).toBeLessThan(2000);
  await until(()=>model.requests.some(request=>execResults(request).some(text=>text.includes('not run yet'))),'the next request');
  const next=model.requests.find(request=>execResults(request).some(text=>text.includes('not run yet')))!;
  expect(hasUser(next,'먼저 이것도 봐줘')).toBe(true);
  expect(execResults(next)[0]).toContain(heldCallNote);
  // The same call again waits for the same card: no second card, and the card was never closed.
  await until(async()=>(await eventsOf(session.id,'safety.taint_confirm')).filter(event=>event.payload.state==='asked').length===2,'the call asking again');
  expect((await eventsOf(session.id,'safety.taint_confirm')).map(event=>event.payload.state)).toEqual(['asked','held','asked']);
  expect(await askedCards(session.id)).toHaveLength(1);
  expect((await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='closed')).toBe(false);
  expect(await send(agent,session.id,answerOf(question,'한 번 허용'))).toMatchObject({runId:run.runId,steered:true,card:true});
  const result=await agent.completion(run.runId,AbortSignal.timeout(30_000));
  expect(result.state).toBe('succeeded');
  expect(result.finalText).toContain('carded-ok');
  // Neither the message (read) nor the card answer is left in the queue.
  expect((await agent.queue(session.id)).items).toEqual([]);
 },60000);

 it('a late answer to a held card is told to the run: approved, the same call runs at once without another card; refused, it stays undone',async()=>{
  let release!:()=>void;const late=new Promise<void>(resolve=>{release=resolve;});
  let command='touch late.txt && echo late-ok';
  script=(request):Turn=>{
   if(!hasUser(request,'문서 읽고'))return {text:'받음'};
   const results=toolResults(request),execs=execResults(request);
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   if(!execs.length)return {tools:[{name:'exec',args:{command}}]};
   const last=execs.at(-1)!;
   // Held: the model looks at something else first (its request held until the card has been answered), then calls it again once told.
   if(last.includes('not run yet')&&!hasUser(request,'보류했던 확인 카드'))return {hold:late,tools:[{name:'list_dir',args:{path:'.'}}]};
   if(last.includes('not run yet'))return {tools:[{name:'exec',args:{command}}]};
   return {text:'끝: '+last.slice(0,800)};
  };
  const {agent}=await makeAgent();
  for(const [choice,expected] of [['한 번 허용','late-ok'],['거절','did not approve']] as const){
   const session=await agent.createSession({title:'late '+choice}),live=watch(agent,session.id);
   command=choice==='거절'?'touch refused.txt && echo refused-run':'touch late.txt && echo late-ok';
   const run=await send(agent,session.id,'문서 읽고 실행해');
   await until(async()=>(await askedCards(session.id)).length===1,'the card');
   const question=(await askedCards(session.id))[0]!.payload.ask as NativeQuestion;
   await send(agent,session.id,'잠깐, 다른 것부터');
   await until(()=>live.some(event=>event.type==='tool.result'&&event.payload.name==='exec'),'the held exec result');
   // Nothing waits for the card now: the answer is recorded and told to the run.
   expect(await send(agent,session.id,answerOf(question,choice))).toMatchObject({runId:run.runId,steered:true,card:true});
   release();
   const result=await agent.completion(run.runId,AbortSignal.timeout(30_000));
   expect(result.state).toBe('succeeded');
   expect(result.finalText).toContain(expected);
   expect(await askedCards(session.id)).toHaveLength(1);
   const states=(await eventsOf(session.id,'safety.taint_confirm')).map(event=>[event.payload.state,event.payload.held??false]);
   expect(states).toEqual([['asked',false],['held',false],[choice==='거절'?'refused':'approved',true]]);
   if(choice==='거절')expect(result.finalText).not.toMatch(/^refused-run$/m);
  }
 },90000);

 it('a message already waiting unread holds a call that needs a card before any card is shown',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  script=(request):Turn=>{
   if(!hasUser(request,'문서 읽고'))return {text:'받음'};
   const results=toolResults(request),execs=execResults(request);
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   // The message arrives while this reply streams: its exec needs a card, but the message comes first.
   if(!execs.length)return {hold:gate,tools:[{name:'exec',args:{command:'touch first.txt && echo first'}}]};
   return {text:'결과: '+execs.at(-1)!.slice(0,800)+' / 메시지: '+(hasUser(request,'이걸 먼저')?'예':'아니오')};
  };
  const {agent,model}=await makeAgent();
  const session=await agent.createSession({title:'early'});
  const run=await send(agent,session.id,'문서 읽고 실행해');
  await until(()=>model.requests.some(request=>toolResults(request).some(item=>item.name==='web_fetch')),'the held reply');
  await send(agent,session.id,'이걸 먼저');
  release();
  const result=await agent.completion(run.runId,AbortSignal.timeout(30_000));
  expect(result.finalText).toContain('No confirmation card was shown');
  expect(result.finalText).toContain('메시지: 예');
  expect(await askedCards(session.id)).toEqual([]);
 },60000);

 it('Discord: a click on a confirmation card gets no "입력이 전달되었습니다" reply; its footer says ▶ 실행됨 or ⏹ 거절됨',async()=>{
  expect(answeredCardTail({question:'[안전 확인 abcdef] exec'},'한 번 허용')).toBe('▶ 실행됨');
  expect(answeredCardTail({question:'[안전 확인 abcdef] exec',options:[{label:'항상 허용 · 이 대화'}]},'항상 허용 · 이 대화')).toBe('▶ 실행됨');
  expect(answeredCardTail({question:'[안전 확인 abcdef] exec'},'거절')).toBe('⏹ 거절됨');
  expect(answeredCardTail({question:'[안전 확인 abcdef] exec'},'위험해 보여요')).toBe('⏹ 거절됨');
  expect(answeredCardTail({question:'[안전 확인 abcdef] exec'},'중단')).toBe('⏹ 중단됨');
  expect(answeredCardTail({question:'배포 대상은?'},'운영')).toBe('↪ 작업에 전달됨');
  // Both rounds are one Discord conversation: each round (a message) reads the page, then runs its command.
  script=(request):Turn=>{
   const round=userTexts(request).filter(text=>text.includes('문서 읽고')).length,execs=execResults(request);
   if(!round)return {text:'받음'};
   if(toolResults(request).filter(item=>item.name==='web_fetch').length<round)return {tools:[{name:'web_fetch',args:{url}}]};
   if(execs.length<round)return {tools:[{name:'exec',args:{command:'touch discord-'+round+'.txt && echo discord-card-'+round}}]};
   return {text:'끝: '+execs.at(-1)!.slice(0,800)};
  };
  const {agent}=await makeAgent();
  // The Discord user is a manager (the app wires this to the channel's managers): its run may run commands after a card.
  agent.discordManager=userId=>userId===OWNER;
  discord=new FakeDiscord();await discord.listen();
  const store=new PrivateStore(directory);await store.initialize();
  const channel=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:noop});
  channels.push(channel);
  await channel.start();await channel.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],managerUserIds:[OWNER]});
  await until(()=>channel.status().state==='ready','discord ready');
  for(const [label,tail] of [['한 번 허용','▶ 실행됨'],['거절','⏹ 거절됨']] as const){
   const before=(await f.db.sql`SELECT count(*)::int AS n FROM native_events WHERE type='run.question' AND json_extract(payload,'$.state')='asked'`)[0]!.n as number;
   discord.message('문서 읽고 실행해 ('+label+')');
   await until(async()=>(await f.db.sql`SELECT count(*)::int AS n FROM native_events WHERE type='run.question' AND json_extract(payload,'$.state')='asked'`)[0]!.n===before+1,'the card');
   const [row]=await f.db.sql`SELECT session_id,run_id,payload FROM native_events WHERE type='run.question' AND json_extract(payload,'$.state')='asked' ORDER BY seq DESC LIMIT 1`;
   const question=((typeof row!.payload==='string'?JSON.parse(row!.payload):row!.payload) as {ask:NativeQuestion}).ask;
   const cardOf=()=>[...discord!.messages.entries()].find(([,message])=>JSON.stringify(message.body).includes(question.question.slice(0,40))&&JSON.stringify(message.body).includes('custom_id'));
   await until(()=>!!cardOf(),'the Discord card');
   const [cardId,card]=cardOf()!;
   const button=(card.body.components as {components:{custom_id?:string;label?:string}[]}[]).flatMap(item=>item.components).find(item=>item.label===label)!;
   const posted=discord.messages.size,callbacks=discord.callbacks.length;
   discord.interact(3,cardId,{custom_id:button.custom_id,component_type:2});
   await until(()=>discord!.callbacks.length>callbacks,'the click answered');
   const updated=discord.callbacks.at(-1)!.body;
   expect(updated.type).toBe(7);
   expect(JSON.stringify(updated.data)).toContain(tail);
   expect(JSON.stringify(updated.data)).not.toContain('작업에 전달됨');
   const result=await agent.completion(String(row!.run_id),AbortSignal.timeout(30_000));
   expect(result.state).toBe('succeeded');
   if(label==='한 번 허용')expect(result.finalText).toContain('discord-card-1');
   else expect(result.finalText).not.toContain('discord-card-2\n');
   await agent.whenIdle();
   await new Promise(resolve=>setTimeout(resolve,400));
   // No reply said the click "went in as input": the card is the answer.
   const replies=[...discord.messages.values()].slice(posted);
   expect(replies.some(message=>message.content.includes(steeredAck)||message.content.includes('입력이 전달되었습니다'))).toBe(false);
   await agent.whenIdle();
  }
 },120000);
});
