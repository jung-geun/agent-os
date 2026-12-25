import {withFileLock} from '../../apps/control/src/native-agent-tools.ts';
import {loadavg} from 'node:os';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {handoffNotice,steeredAck,steeredLine} from '@agent-os/contracts/native-activity';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {asyncLimits,Attention,BackgroundJobs,interruptedNote} from '../../apps/control/src/native-async.ts';
import {RunFold,renderActivity} from '../../apps/control/src/discord-live.ts';
import {applyEvent,emptyChat} from '../../scripts/agentos-cli/chat-model.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {chatAnswersFile} from '../../apps/control/src/native-chat-answer.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * Human in the loop (native-async.ts Attention): a message sent while the run works is read at its next step. Calls that only wait
 * return at once, a long foreground exec moves to a background job (it goes on, its result comes later), a quick one just finishes,
 * and stopping is still the cancel path.
 */
describe('a user message while a tool call is in progress',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close().catch(()=>undefined);await f?.close();},60000);
 async function make(model:ReturnType<typeof scriptedModel>){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 const send=(service:NativeAgentService,sessionId:string,message:string)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()});
 const finish=(service:NativeAgentService,runId:string)=>service.completion(runId,AbortSignal.timeout(30_000));
 const until=async(check:()=>boolean|Promise<boolean>,what:string,ms=10_000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw new Error('timed out waiting for '+what);};
 /** Events as they arrive, each with the time it arrived. */
 const watch=(service:NativeAgentService,sessionId:string)=>{const live:(NativeEvent&{seen:number})[]=[];service.subscribe(sessionId,event=>live.push({...event,seen:Date.now()}));return live;};
 const started=(live:NativeEvent[],name:string)=>live.some(event=>event.type==='tool.start'&&event.payload.name===name);
 const resultOf=(live:(NativeEvent&{seen:number})[],name:string)=>live.find(event=>event.type==='tool.result'&&event.payload.name===name);
 const lastResult=(request:ModelStreamRequest,name:string)=>toolResults(request).filter(item=>item.name===name).at(-1)?.text??'';
 const hasMessage=(request:ModelStreamRequest,text:string)=>userTexts(request).some(item=>item.includes(text));
 const jobOf=(text:string)=>/백그라운드 job (j-[0-9a-f]{6})/.exec(text)?.[1];

 it('moves a long exec to a background job within a second, reads the message next and still gets the output later',async()=>{
  let job='';
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'exec',args:{command:'echo 시작; sleep 3; echo 나중-출력'}}]};
   if(call===1){job=jobOf(lastResult(request,'exec'))??'';return {text:'메시지 반영: '+(hasMessage(request,'neo 연결 확인했어')?'예':'아니오'),tools:[{name:'jobs',args:{action:'wait',id:job,timeoutMs:20000}}]};}
   return {text:'최종: '+lastResult(request,'jobs')};
  });
  const service=await make(model),session=await service.createSession({}),live=watch(service,session.id);
  const accepted=await send(service,session.id,'점검 돌려줘');
  await until(()=>started(live,'exec'),'exec to start');
  await new Promise(resolve=>setTimeout(resolve,300));
  const sentAt=Date.now();
  expect((await send(service,session.id,'neo 연결 확인했어')).steered).toBe(true);
  await until(()=>!!resultOf(live,'exec'),'the exec call to return');
  // The call returned within a second of the message, long before the command ended.
  expect(resultOf(live,'exec')!.seen-sentAt).toBeLessThan(1000);
  await until(()=>model.requests.length>=2,'the next request');
  expect(job).toMatch(/^j-/);
  expect(lastResult(model.requests[1]!,'exec')).toContain('사용자 메시지가 도착해 이 명령을 백그라운드 job '+job+'로 넘겼습니다');
  // The next request already carries the message.
  expect(hasMessage(model.requests[1]!,'neo 연결 확인했어')).toBe(true);
  const handed=live.filter(event=>event.type==='run.job').map(event=>event.payload);
  expect(handed[0]).toMatchObject({jobId:job,tool:'exec',state:'running',handedOff:true});
  const result=await finish(service,accepted.runId);
  // The command went on in the background: its whole output, the part after the handoff too, came with jobs wait.
  expect(result.finalText).toContain('시작');
  expect(result.finalText).toContain('나중-출력');
  expect(result.finalText).toContain(job+'  succeeded');
 },40_000);

 it.each([false,true])('times owner input through handoff, a still-open sibling tool, provider and first visible token (releasable prefix: %s)',async(long)=>{
  const sibling=Promise.withResolvers<void>(),provider=Promise.withResolvers<void>();
  const lock=withFileLock(join(workspace,'sibling.txt'),()=>sibling.promise);
  // Long enough for the normal streaming mask to release a safe prefix before stream end.
  const reply=long?'updated: '+'safe streaming words '.repeat(64).trimEnd():'updated',times:Record<string,number>={};
  const visible=(e:NativeEvent)=>e.type==='message.delta'&&(long?String(e.payload.text).startsWith('updated: '):e.payload.text==='updated');
  const model=scriptedModel((request,call)=>{
   if(call===0)return {tools:[{name:'exec',args:{command:'echo begin; sleep 3; echo end'}},{name:'write_file',args:{path:'sibling.txt',content:'ok'}}]};
   times.modelRequest=Date.now();return {hold:provider.promise,text:hasMessage(request,'change direction')?reply:'missing',afterText:provider.promise.then(()=>new Promise<void>(r=>setTimeout(r,400)))};
  });
  try{
   const service=await make(model),session=await service.createSession({}),live=watch(service,session.id);
   const run=await send(service,session.id,'work');await until(()=>started(live,'exec')&&started(live,'write_file'),'parallel tools');
   times.receipt=Date.now();expect((await send(service,session.id,'change direction')).steered).toBe(true);times.accepted=Date.now();
   await until(()=>!!resultOf(live,'exec'),'exec handoff');expect(live.some(e=>e.type==='run.job'&&e.payload.handedOff===true)).toBe(true);
   expect(model.requests.length).toBe(1);expect(resultOf(live,'write_file')).toBeUndefined();
   await new Promise(r=>setTimeout(r,160));sibling.resolve();await lock;
   await until(()=>!!times.modelRequest,'request with steer');await new Promise(r=>setTimeout(r,160));times.providerToken=Date.now();provider.resolve();
   await until(()=>live.some(visible),'visible reply');
   times.steered=live.find(e=>e.type==='run.steered')!.seen;times.handoff=resultOf(live,'exec')!.seen;times.siblingResult=resultOf(live,'write_file')!.seen;times.visible=live.find(visible)!.seen;
   const outcome=await finish(service,run.runId);expect(outcome.state).toBe('succeeded');expect(live.filter(e=>e.type==='message.delta').map(e=>e.payload.text).join('')).toBe(reply);
   if(process.env.AGENTOS_STEER_BENCH)console.log('STEER_MS',JSON.stringify({load:loadavg(),ms:Object.fromEntries(Object.entries(times).map(([key,value])=>[key,value-times.receipt!]))}));
  }finally{sibling.resolve();provider.resolve();await lock;}
 },30000);

 it('with the delay guard disabled, still hands off exec sleep 30 on steer and keeps the job',async()=>{
  await f.store.set('native-blocking-guard.txt','off');
  const model=scriptedModel((request,call):Turn=>call===0?{tools:[{name:'exec',args:{command:'sleep 30'}}]}:call===1?{tools:[{name:'jobs',args:{action:'list'}}]}:{text:'목록: '+lastResult(request,'jobs')});
  const service=await make(model),session=await service.createSession({}),live=watch(service,session.id);
  const accepted=await send(service,session.id,'오래 기다려');
  await until(()=>started(live,'exec'),'exec to start');
  await new Promise(resolve=>setTimeout(resolve,200));
  const sentAt=Date.now();
  await send(service,session.id,'그만 기다리고 이거 먼저 해');
  await until(()=>!!resultOf(live,'exec'),'the exec call to return');
  expect(resultOf(live,'exec')!.seen-sentAt).toBeLessThan(1000);
  const result=await finish(service,accepted.runId);
  // Still running when the agent listed its jobs. Since 0.1.44 (detached waits) a job still running when the run ends is not cancelled
  // with it: it goes on and reports to the conversation when it ends (docs/detached-waits.md).
  expect(result.finalText).toMatch(/j-[0-9a-f]{6} {2}running {2}exec "sleep 30"/);
  const states=(await service.detail(session.id)).events.filter(event=>event.type==='run.job').map(event=>event.payload.state);
  expect(states[0]).toBe('running');
  expect(states).not.toContain('cancelled');
 },40_000);

 it('lets a quick command finish as it is',async()=>{
  const model=scriptedModel((request,call):Turn=>call===0?{tools:[{name:'exec',args:{command:'sleep 0.2; echo 빠른-출력'}}]}:{text:'결과: '+lastResult(request,'exec')});
  const service=await make(model),session=await service.createSession({}),live=watch(service,session.id);
  const accepted=await send(service,session.id,'빨리 확인해');
  await until(()=>started(live,'exec'),'exec to start');
  await send(service,session.id,'그리고 이것도');
  const result=await finish(service,accepted.runId);
  expect(result.finalText).toContain('빠른-출력');
  expect(result.finalText).not.toContain('백그라운드 job');
  expect(live.some(event=>event.type==='run.job')).toBe(false);
  expect(model.requests.some(request=>hasMessage(request,'그리고 이것도'))).toBe(true);
 },30_000);

 it('ends jobs wait at once',async()=>{
  let job='';
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'exec',args:{command:'sleep 30',background:true}}]};
   if(call===1){job=/background job (j-[0-9a-f]{6})/.exec(lastResult(request,'exec'))![1]!;return {tools:[{name:'jobs',args:{action:'wait',id:job,timeoutMs:60000}}]};}
   return {text:'대기 결과: '+lastResult(request,'jobs')+' / 메시지: '+(hasMessage(request,'새 요청')?'있음':'없음'),tools:call===2?[{name:'jobs',args:{action:'cancel',id:job}}]:[]};
  });
  const service=await make(model),session=await service.createSession({}),live=watch(service,session.id);
  const accepted=await send(service,session.id,'기다려');
  await until(()=>started(live,'jobs'),'jobs wait to start');
  const sentAt=Date.now();
  await send(service,session.id,'새 요청');
  await until(()=>!!resultOf(live,'jobs'),'jobs wait to return');
  expect(resultOf(live,'jobs')!.seen-sentAt).toBeLessThan(500);
  await until(()=>model.requests.length>=3,'the next request');
  expect(lastResult(model.requests[2]!,'jobs')).toContain(interruptedNote);
  expect(lastResult(model.requests[2]!,'jobs')).toContain(job+'  running');
  expect(hasMessage(model.requests[2]!,'새 요청')).toBe(true);
  await finish(service,accepted.runId);
 },30_000);

 it('ends ask_wait at once for a message that is no answer (agent.chatAnswersQuestions off)',async()=>{
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'ask_user',args:{question:'어느 서버?',kind:'text',wait:false}}]};
   if(call===1)return {tools:[{name:'ask_wait',args:{timeoutMs:60000}}]};
   return {text:'대기 결과: '+lastResult(request,'ask_wait')};
  });
  const service=await make(model),session=await service.createSession({}),live=watch(service,session.id);
  // A plain message is no answer with agent.chatAnswersQuestions off (on, it answers the question: native-chat-answer.test.ts).
  await f.store.set(chatAnswersFile,JSON.stringify({enabled:false}));
  const accepted=await send(service,session.id,'물어보고 해');
  await until(()=>started(live,'ask_wait'),'ask_wait to start');
  const sentAt=Date.now();
  await send(service,session.id,'질문은 됐고 다른 거 먼저');
  await until(()=>!!resultOf(live,'ask_wait'),'ask_wait to return');
  expect(resultOf(live,'ask_wait')!.seen-sentAt).toBeLessThan(500);
  const result=await finish(service,accepted.runId);
  expect(result.finalText).toContain('No answer yet');
  expect(result.finalText).toContain(interruptedNote);
  expect(hasMessage(model.requests[2]!,'질문은 됐고 다른 거 먼저')).toBe(true);
 },30_000);

 it('ends wait_agent at once; the child goes on',async()=>{
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');
  const model=scriptedModel((request):Turn=>{
   if(isChild(request))return {hold,text:'하위 완료'};
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'조사'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!,timeoutMs:60000}}]};
   if(results.filter(item=>item.name==='wait_agent').length===1){release();return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!,timeoutMs:20000}}]};}
   return {text:'끝'};
  });
  const service=await make(model),session=await service.createSession({}),live=watch(service,session.id);
  const accepted=await send(service,session.id,'맡겨');
  await until(()=>started(live,'wait_agent'),'wait_agent to start');
  const sentAt=Date.now();
  await send(service,session.id,'방향 바꿔');
  await until(()=>!!resultOf(live,'wait_agent'),'wait_agent to return');
  expect(resultOf(live,'wait_agent')!.seen-sentAt).toBeLessThan(500);
  await finish(service,accepted.runId);
  const waited=model.requests.filter(request=>!isChild(request)).find(request=>toolResults(request).filter(item=>item.name==='wait_agent').length===1)!;
  expect(lastResult(waited,'wait_agent')).toContain(interruptedNote);
  expect(hasMessage(waited,'방향 바꿔')).toBe(true);
 },30_000);

 it('still cancels on stop: nothing moves to the background',async()=>{
  await f.store.set('native-blocking-guard.txt','off'); // this test needs the real sleep (the guard refuses a bare `sleep 30`)
  const model=scriptedModel((_request,call):Turn=>call===0?{tools:[{name:'exec',args:{command:'sleep 30'}}]}:{text:'안 와야 함'});
  const service=await make(model),session=await service.createSession({}),live=watch(service,session.id);
  const accepted=await send(service,session.id,'오래 돌려');
  await until(()=>started(live,'exec'),'exec to start');
  const stoppedAt=Date.now();
  await service.cancel(accepted.runId);
  const result=await finish(service,accepted.runId);
  expect(result.state).toBe('cancelled');
  expect(Date.now()-stoppedAt).toBeLessThan(5000);
  expect(live.some(event=>event.type==='run.job')).toBe(false);
 },30_000);

 it('does the same in a sub-agent that gets a message from its own post',async()=>{
  const isMain=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You are AgentOS Agent');
  let childCalls=0,mainSession='';
  const model=scriptedModel((request):Turn=>{
   if(!isMain(request)){
    childCalls++;
    if(childCalls===1)return {tools:[{name:'exec',args:{command:'sleep 30'}}]};
    return {text:'하위: '+(hasMessage(request,'직접 지시했습니다')?'지시 받음':'지시 없음')+' / '+lastResult(request,'exec').slice(0,60)};
   }
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'로그 정리'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!,timeoutMs:20000}}]};
   return {text:'끝'};
  });
  const service=await make(model),session=await service.createSession({});mainSession=session.id;
  const live=watch(service,session.id);
  const accepted=await send(service,session.id,'정리 맡겨');
  const subSession=async()=>{const [row]=await f.db.sql`SELECT id FROM native_sessions WHERE parent_session_id=${mainSession}`;return row?String(row.id):null;};
  await until(async()=>childCalls===1&&!!await subSession(),'the child to start');
  const sub=(await subSession())!,childLive=watch(service,sub);
  await until(()=>live.some(event=>event.type==='tool.start'&&event.payload.name==='exec')||childLive.some(event=>event.type==='tool.start'),'the child exec to start',5000).catch(()=>undefined);
  await new Promise(resolve=>setTimeout(resolve,300));
  const sentAt=Date.now();
  expect(await service.childMessage({sessionId:sub,message:'에러 로그만 남겨',idempotencyKey:'discord:hitl',origin:{kind:'guild',channelId:'6161616161',guildId:'31313131',userId:'123456789'}})).toMatchObject({mode:'steered'});
  await until(()=>childCalls>=2,'the child to read the message');
  expect(Date.now()-sentAt).toBeLessThan(1500);
  await finish(service,accepted.runId);
  const child=model.requests.filter(request=>!isMain(request))[1]!;
  expect(hasMessage(child,'에러 로그만 남겨')).toBe(true);
  expect(lastResult(child,'exec')).toContain('사용자 메시지가 도착해 이 명령을 백그라운드 job');
 },40_000);
});

describe('what the surfaces say',()=>{
 it('says what a steered message does from the tools running as it arrives',()=>{
  expect(steeredLine([])).toBe('↪ 새 메시지를 받았습니다 · 다음 단계에서 바로 반영합니다');
  expect(steeredLine(['exec'])).toBe('↪ 새 메시지를 받았습니다 · 진행 중인 명령은 오래 걸리면 백그라운드로 넘기고 바로 반영합니다');
  expect(steeredLine(['wait_agent'])).toBe('↪ 새 메시지를 받았습니다 · 기다리던 도구를 멈추고 바로 반영합니다');
  expect(steeredLine(['write_file'])).toBe('↪ 새 메시지를 받았습니다 · 지금 단계가 끝나는 대로 반영합니다');
  expect(steeredAck.startsWith('✅ 입력이 전달되었습니다.')).toBe(true);
 });
 it('shows a handed-off command in the Discord live view and the terminal chat',()=>{
  const event=(seq:number,type:NativeEvent['type'],payload:Record<string,unknown>):NativeEvent=>({seq,type,payload,runId:'r1',sessionId:'s1',parentRunId:null,role:'main',at:new Date().toISOString()} as unknown as NativeEvent);
  const fold=new RunFold('r1','main');
  fold.apply(event(1,'run.started',{}));
  fold.apply(event(2,'tool.start',{name:'exec',toolCallId:'c1',input:{command:'sleep 480; ssh neo'}}));
  fold.apply(event(3,'run.job',{jobId:'j-abc123',tool:'exec',label:'exec "sleep 480; ssh neo"',toolCallId:'c1',state:'running',handedOff:true}));
  fold.apply(event(4,'tool.result',{name:'exec',toolCallId:'c1'}));
  const notice=handoffNotice('exec "sleep 480; ssh neo"','j-abc123');
  expect(notice).toBe('⏩ 메시지가 도착해 진행 중이던 exec "sleep 480; ssh neo"을(를) 백그라운드 작업 j-abc123(으)로 넘기고 메시지를 반영합니다');
  expect(renderActivity(fold,4000)).toMatch(/^-# ⏩ 메시지가 도착해 진행 중이던 .*백그라운드 작업 j-abc123\(으\)로 넘기고 메시지를 반영합니다$/m);
  expect(fold.asyncLine).toBe('⏳ 백그라운드 작업 1');
  const chat=emptyChat('s1');
  applyEvent(chat,event(3,'run.job',{jobId:'j-abc123',label:'exec "sleep 480; ssh neo"',state:'running',handedOff:true}));
  expect(chat.runs[0]!.items).toEqual([{kind:'notice',text:notice,tone:'muted'}]);
 });
 it('keeps the job limits: no handoff when no job may start, the call then goes on in the foreground',async()=>{
  const attention=new Attention(),jobs=new BackgroundJobs({signal:new AbortController().signal,deliver:()=>true,changed:()=>undefined,attention});
  let finishLong!:()=>void;
  const long={name:'exec',label:'exec',description:'',parameters:{type:'object',properties:{}},execute:async()=>{await new Promise<void>(resolve=>{finishLong=resolve;});return {content:[{type:'text' as const,text:'긴 출력'}],details:null};}};
  const hold={...long,execute:async(_id:string,_args:unknown,signal?:AbortSignal)=>{await new Promise(resolve=>signal?.addEventListener('abort',resolve,{once:true}));return {content:[{type:'text' as const,text:'멈춤'}],details:null};}};
  const holder=jobs.wrap(hold as never);
  for(let index=0;index<asyncLimits.runningJobs;index++)await holder.execute('h'+index,{background:true} as never);
  const call=jobs.wrap(long as never).execute('x',{} as never);
  attention.fire();
  await new Promise(resolve=>setTimeout(resolve,asyncLimits.handoffGraceMs+200));
  finishLong();
  expect((await call).content).toEqual([{type:'text',text:'긴 출력'}]);
  expect(jobs.list().filter(job=>job.handedOff)).toEqual([]);
  jobs.close();
 });
});
