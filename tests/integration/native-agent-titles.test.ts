import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {clipTitle,taskTitle,tidyTitle} from '../../apps/control/src/native-title.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import type {ModelStreamRequest} from '@agent-os/contracts';
import type {NativeEffort} from '@agent-os/contracts/native-agent';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';

describe('sub-session titles: heuristic',()=>{
 it('leaves out the working directory, environment and context in front of the task',()=>{
  const task='Working directory: /Users/me/Library/Application Support/AgentOS/native-workspace/agentos-next\n\nYou work in a private working copy of AgentOS (TypeScript monorepo: apps/control = Fastify server). Never touch the running install.\n\nOwner\'s requests (Korean, paraphrased):\n1) 하위 에이전트 이름을 바꾸기. 나머지 설명';
  expect(taskTitle(task)).toBe('하위 에이전트 이름을 바꾸기');
  expect(taskTitle('Context: AgentOS runs on a Mac mini.\nIt has many parts.\n\nGOAL (owner): Discord 쓰레드 이름 정리\n\nDetails follow')).toBe('Discord 쓰레드 이름 정리');
  expect(taskTitle('## Task\nFix the login bug in auth.ts. Then run the tests.')).toBe('Fix the login bug in auth.ts');
  expect(taskTitle('cwd: /tmp/x\n- **Find** the cheapest flights from Seoul to Tokyo next week and list five options')).toBe('Find the cheapest flights from Seoul to…');
  expect(taskTitle('조사 작업')).toBe('조사 작업');
  expect(taskTitle('Working directory: /tmp/x')).toBe('하위 에이전트 작업');
  expect(Array.from(taskTitle('가'.repeat(200))).length).toBeLessThanOrEqual(40);
 });
 it('cuts without splitting a character and tidies what a model wrote',()=>{
  expect(clipTitle('😀'.repeat(50),10)).toBe('😀'.repeat(9)+'…');
  expect(tidyTitle('"로그인 버그 수정."\n두 번째 줄')).toBe('로그인 버그 수정');
  expect(tidyTitle('제목: **항공권 조사**')).toBe('항공권 조사');
 });
});

const light={...nativeSpec,id:'claude-haiku-5-5',name:'Fixture Haiku',reasoning:true,efforts:['off','low','medium','high'] as NativeEffort[],cost:{input:0.1,output:0.5,cacheRead:0,cacheWrite:0}};

describe('sub-session titles from the small model',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await f.close();},60000);
 const make=async(model:ReturnType<typeof scriptedModel>,more:{onError?:(error:unknown)=>void;titleRefreshMs?:number}={})=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},...more});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const until=async(check:()=>Promise<boolean>,what:string)=>{for(let attempt=0;attempt<400;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw new Error('timed out waiting for '+what);};
 const task='Working directory: /Users/me/project\n\nYou work in a private working copy of the project.\n\nGOAL (owner): 로그인 버그 고치기';
 /** The main agent starts one child with `task`, waits for it and answers; the child answers `childTurn`. */
 const parentAndChild=(childTurn:Turn|((request:ModelStreamRequest)=>Turn))=>(request:ModelStreamRequest):Turn=>{
  // The child is told apart by its system prompt: the parent also reads the task's title, e.g. in the note that the child finished.
  if(systemPromptOf(request).startsWith('You are a coding agent'))return typeof childTurn==='function'?childTurn(request):childTurn;
  const results=toolResults(request);
  if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',task}}]};
  if(results.length===1)return {tools:[{name:'wait_agent',args:{runId:/Started \w+ agent ([0-9a-f-]{36})/.exec(results[0]!.text)?.[1]??''}}]};
  return {text:'다 했습니다'};
 };
 const childSession=async(service:NativeAgentService)=>(await service.listSessions()).items.find(item=>item.parentSessionId!==null);
 const childTitles=async(service:NativeAgentService,sessionId:string)=>{const sub=await childSession(service);return sub?(await service.detail(sessionId)).events.filter(event=>event.type==='session.titled'&&event.sessionId===sub.id).map(event=>event.payload):[];};
 /** A small model that reasons: Haiku-like, cheaper than the conversation's model, and able to switch reasoning off. */
 const own={...nativeSpec,cost:{input:3,output:15,cacheRead:0,cacheWrite:0}};

 it('titles a sub-session at once from its task, then by the model as it starts, then from its answer when it finished',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(parentAndChild({text:'auth.ts의 토큰 만료 검사를 고쳤습니다.'}),[nativeSpec,light],request=>{
   const system=systemPromptOf(request);
   if(system.includes('has finished'))return {text:'"토큰 만료 버그 수정."'};
   if(system.includes('sub-agent'))return {hold:gate,text:'로그인 버그 수정'};
   return {text:'자동 제목'};
  });
  const service=await make(model),session=await service.createSession({});
  const {runId}=await service.submit(session.id,{message:'버그 고쳐줘',idempotencyKey:'t1'});
  // Before the model answers, the sub-session already has a short title from its task, without the boilerplate.
  await until(async()=>(await childSession(service))!==undefined,'sub-session');
  expect((await childSession(service))!.title).toBe('로그인 버그 고치기');
  try{
   await until(async()=>model.titleRequests.some(request=>systemPromptOf(request).includes('handed to a sub-agent')),'held child title');
   expect(await service.completion(runId,AbortSignal.timeout(3_000))).toMatchObject({state:'succeeded',finalText:'다 했습니다'});
   expect((await childSession(service))?.lastState).toBe('succeeded');
   expect((await childSession(service))?.title).toBe('로그인 버그 고치기');
  }finally{release();}
  await service.whenIdle();
  const sub=(await childSession(service))!;
  expect(sub.title).toBe('토큰 만료 버그 수정');
  // Each title is an event of the sub-session (the console list refreshes on it); the last one is marked final, for Discord.
  const titled=(await service.detail(session.id)).events.filter(event=>event.type==='session.titled'&&event.sessionId===sub.id).map(event=>event.payload);
  expect(titled).toEqual([{title:'로그인 버그 수정'},{title:'토큰 만료 버그 수정',final:true}]);
  // The model was asked about the task (start) and about the task with the answer (end).
  const childTitleRequests=model.titleRequests.filter(request=>systemPromptOf(request).includes('sub-agent'));
  expect(childTitleRequests).toHaveLength(2);
  expect(JSON.stringify(childTitleRequests[0])).toContain('로그인 버그 고치기');
  expect(JSON.stringify(childTitleRequests[1])).toContain('토큰 만료 검사를 고쳤습니다');
  // The main conversation is still titled the usual way.
  expect((await service.getSession(session.id)).title).toBe('자동 제목');
 });

 it('keeps the heuristic title and finishes the run normally when the title model fails',async()=>{
  const model=scriptedModel(parentAndChild({text:'고쳤습니다'}),[nativeSpec,light],request=>systemPromptOf(request).includes('sub-agent')?{fail:{message:'title model down',code:'x'}}:{text:'자동 제목'});
  const service=await make(model),session=await service.createSession({});
  const result=await service.completion((await service.submit(session.id,{message:'버그 고쳐줘',idempotencyKey:'t2'})).runId,AbortSignal.timeout(20_000));
  expect(result).toMatchObject({state:'succeeded',finalText:'다 했습니다'});
  await service.whenIdle();
  const sub=(await childSession(service))!;
  expect(sub.title).toBe('로그인 버그 고치기');
  expect(sub.lastState).toBe('succeeded');
  const titled=(await service.detail(session.id)).events.filter(event=>event.type==='session.titled'&&event.sessionId===sub.id).map(event=>event.payload);
  expect(titled).toEqual([{title:'로그인 버그 고치기',final:true}]);
 });

 it('titles a sub-session as it starts with a reasoning small model: reasoning off and room for the title',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(parentAndChild({hold:gate,text:'고쳤습니다'}),[own,light],request=>{
   // What a reasoning model does with 80 output tokens and its default reasoning: it thinks them away and writes no text.
   if(request.options.reasoning!==undefined||(request.options.maxTokens??0)<=80)return {thinking:'제목을 생각하는 중…'};
   return {thinking:'짧게',text:systemPromptOf(request).includes('sub-agent')?'로그인 버그 수정':'자동 제목'};
  });
  const service=await make(model),session=await service.createSession({});
  const {runId}=await service.submit(session.id,{message:'버그 고쳐줘',idempotencyKey:'r1'});
  // The model's title lands while the child still works (its reply is held), not only when it finished.
  await until(async()=>(await childSession(service))?.title==='로그인 버그 수정','model title at start');
  expect(await childTitles(service,session.id)).toEqual([{title:'로그인 버그 수정'}]);
  const asked=model.titleRequests.find(request=>systemPromptOf(request).includes('handed to a sub-agent'))!;
  expect(asked.options).toEqual({maxTokens:200});
  expect(model.titleModels.every(id=>id===light.id)).toBe(true);
  release();
  await service.completion(runId,AbortSignal.timeout(20_000));await service.whenIdle();
 });

 it('asks a model that cannot switch reasoning off at its lowest level, with room to think',async()=>{
  const thinker={...light,efforts:['low','medium','high'] as NativeEffort[]};
  const model=scriptedModel(()=>({text:'답'}),[own,thinker]);
  const service=await make(model),session=await service.createSession({});
  await service.completion((await service.submit(session.id,{message:'안녕',idempotencyKey:'r2'})).runId,AbortSignal.timeout(20_000));await service.whenIdle();
  expect(model.titleRequests[0]!.options).toEqual({maxTokens:2048,reasoning:'low'});
 });

 it('keeps both existing titles when the light model answers nothing, with no main-model fallback',async()=>{
  const problems:string[]=[];
  const model=scriptedModel(parentAndChild({text:'고쳤습니다'}),[own,light],()=>({thinking:'생각만 하고 끝'}));
  const service=await make(model,{onError:error=>problems.push(String(error))}),session=await service.createSession({title:'기존 제목'});
  await service.completion((await service.submit(session.id,{message:'버그 고쳐줘',idempotencyKey:'r3'})).runId,AbortSignal.timeout(20_000));await service.whenIdle();
  expect(await childTitles(service,session.id)).toEqual([{title:'로그인 버그 고치기',final:true}]);
  expect((await service.getSession(session.id)).title).toBe('기존 제목');
  expect(new Set(model.titleModels)).toEqual(new Set([light.id]));
  expect(problems.filter(problem=>problem.includes('제목 모델'))).toEqual([expect.stringContaining('only reasoning')]);
 });

 it('skips title generation without a light model',async()=>{
  const model=scriptedModel(()=>({text:'답'}),[own]);
  const service=await make(model),session=await service.createSession({title:'기존 제목'});
  await service.completion((await service.submit(session.id,{message:'안녕',idempotencyKey:'no-light'})).runId);
  await service.whenIdle();
  expect(model.titleRequests).toHaveLength(0);
  expect((await service.getSession(session.id)).title).toBe('기존 제목');
 });

 it('finishes both queued runs before the delayed title; a same-text manual title wins',async()=>{
  let releaseTitle!:()=>void,releaseMain!:()=>void;
  const titleGate=new Promise<void>(resolve=>{releaseTitle=resolve;}),mainGate=new Promise<void>(resolve=>{releaseMain=resolve;});
  const model=scriptedModel((_request,call)=>call===0?{hold:mainGate,text:'첫 답'}:{text:'다음 답'},[own,light],()=>({hold:titleGate,text:'늦은 제목'}));
  const stream=model.api.streamApproved,mainModels:string[]=[];
  model.api.streamApproved=(id,chosen,request,authority,limit)=>{
   if(!systemPromptOf(request).startsWith('You write the title'))mainModels.push(chosen);
   return stream(id,chosen,request,authority,limit);
  };
  const service=await make(model),session=await service.createSession({title:'기존 제목'});
  try{
   const first=await service.submit(session.id,{message:'첫 요청',idempotencyKey:'t-held'});
   await until(async()=>model.titleRequests.length===1,'held conversation title');
   const second=await service.submit(session.id,{message:'다음 요청',idempotencyKey:'t-next',queueMode:'followUp'});
   releaseMain();
   expect(await service.completion(first.runId,AbortSignal.timeout(3_000))).toMatchObject({state:'succeeded',finalText:'첫 답'});
   expect(await service.completion(second.runId,AbortSignal.timeout(3_000))).toMatchObject({state:'succeeded',finalText:'다음 답'});
   expect(model.titleModels).toEqual([light.id]);
   expect(mainModels).toEqual([own.id,own.id]);
   expect(await service.setSessionTitle(session.id,'기존 제목')).toMatchObject({changed:false,kept:true});
  }finally{releaseMain();releaseTitle();}
  await service.whenIdle();
  expect(model.titleRequests).toHaveLength(1);
  expect((await service.getSession(session.id)).title).toBe('기존 제목');
  expect((await service.detail(session.id)).events.filter(event=>event.type==='session.titled').map(event=>event.payload)).toEqual([{title:'기존 제목',manual:true}]);
 });

 it('keeps a title chosen before the first run, even without a manual event yet',async()=>{
  const model=scriptedModel(()=>({text:'답'}),[own,light]);
  const service=await make(model),session=await service.createSession({});
  expect(await service.setSessionTitle(session.id,'실행 전 제목')).toMatchObject({kept:true});
  await service.completion((await service.submit(session.id,{message:'안녕',idempotencyKey:'manual-first'})).runId);
  await service.whenIdle();
  expect(model.titleRequests).toHaveLength(0);
  expect((await service.getSession(session.id)).title).toBe('실행 전 제목');
 });

 it('retitles a working sub-session from its first todo list, while it still works',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const child=(request:ModelStreamRequest):Turn=>toolResults(request).length?{hold:gate,text:'고쳤습니다'}:{tools:[{name:'todo_write',args:{todos:[{content:'auth.ts 토큰 검사 읽기',status:'in_progress'},{content:'만료 검사 고치기',status:'pending'}]}}]};
  const model=scriptedModel(parentAndChild(child),[nativeSpec,light],request=>{
   const system=systemPromptOf(request);
   if(system.includes('working on'))return {text:JSON.stringify(request).includes('auth.ts 토큰 검사 읽기')?'토큰 검사 코드 분석':'?'};
   if(system.includes('has finished'))return {text:'토큰 만료 버그 수정'};
   if(system.includes('sub-agent'))return {text:'로그인 버그 수정'};
   return {text:'자동 제목'};
  });
  const service=await make(model),session=await service.createSession({});
  const {runId}=await service.submit(session.id,{message:'버그 고쳐줘',idempotencyKey:'r4'});
  await until(async()=>(await childSession(service))?.title==='토큰 검사 코드 분석','title from the todo list');
  expect(await childTitles(service,session.id)).toEqual([{title:'로그인 버그 수정'},{title:'토큰 검사 코드 분석'}]);
  release();
  await service.completion(runId,AbortSignal.timeout(20_000));await service.whenIdle();
  expect(await childTitles(service,session.id)).toEqual([{title:'로그인 버그 수정'},{title:'토큰 검사 코드 분석'},{title:'토큰 만료 버그 수정',final:true}]);
 });

 it('refreshes a working sub-session\'s title now and then only when its work moved on, within the cap',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const child=(request:ModelStreamRequest):Turn=>toolResults(request).length?{hold:gate,text:'고쳤습니다'}:{text:'먼저 auth.ts의 만료 검사를 살펴봅니다.',tools:[{name:'list_dir',args:{}}]};
  const model=scriptedModel(parentAndChild(child),[nativeSpec,light],request=>{
   const system=systemPromptOf(request);
   if(system.includes('working on'))return {text:'만료 검사 살펴보기'};
   if(system.includes('sub-agent'))return {text:'로그인 버그 수정'};
   return {text:'자동 제목'};
  });
  const service=await make(model,{titleRefreshMs:60}),session=await service.createSession({});
  const {runId}=await service.submit(session.id,{message:'버그 고쳐줘',idempotencyKey:'r5'});
  await until(async()=>(await childSession(service))?.title==='만료 검사 살펴보기','refreshed title');
  // Many refresh ticks later, nothing new happened in the child: no further title requests.
  await new Promise(resolve=>setTimeout(resolve,500));
  expect(model.titleRequests.filter(request=>systemPromptOf(request).includes('working on'))).toHaveLength(1);
  release();
  await service.completion(runId,AbortSignal.timeout(20_000));await service.whenIdle();
  const calls=model.titleRequests.filter(request=>systemPromptOf(request).includes('sub-agent')).length;
  expect(calls).toBeLessThanOrEqual(6);
 });
});

describe('conversation titles while it goes on',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await f.close();},60000);
 const until=async(check:()=>Promise<boolean>,what:string)=>{for(let attempt=0;attempt<400;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw new Error('timed out waiting for '+what);};

 it('is titled from its first message before the answer, kept while the topic stays and retitled when it moves on',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  let topic='KEEP';
  const model=scriptedModel((_request,call)=>call===0?{hold:gate,text:'첫 답'}:{text:'답'},[nativeSpec,light],request=>{
   if(systemPromptOf(request).includes('KEEP'))return {text:topic};
   return {text:'채팅 읽기 확인'};
  });
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const service=agent;
  const accepted=await service.submitExternal({channel:'discord',externalRef:'chan-9',title:'아아 채팅이 읽히나?',message:'아아 채팅이 읽히나?',idempotencyKey:'c1'});
  // Named by the model while the first answer is still being written.
  await until(async()=>(await service.listSessions()).items[0]?.title==='채팅 읽기 확인','title from the first message');
  expect((await service.listSessions()).items[0]?.lastState).toBe('running');
  release();
  await service.completion(accepted.runId,AbortSignal.timeout(20_000));await service.whenIdle();
  const titles=async()=>(await service.detail((await service.listSessions()).items[0]!.id)).events.filter(event=>event.type==='session.titled').map(event=>event.payload.title);
  // After the first answer the model is asked whether the title still fits; KEEP leaves it (checked below).
  expect(await titles()).toEqual(['채팅 읽기 확인']);
  const send=async(message:string,key:string)=>{await service.completion((await service.submitExternal({channel:'discord',externalRef:'chan-9',title:'',message,idempotencyKey:key})).runId,AbortSignal.timeout(20_000));await service.whenIdle();};
  const checks=()=>model.titleRequests.filter(request=>systemPromptOf(request).includes('KEEP')).length;
  await until(async()=>checks()===1,'check after the first answer');
  // The second run is not checked (every second run is); the third is, and the topic moved on.
  topic='"배포 스크립트 수정."';
  await send('배포 스크립트 좀 고쳐줘','c2');
  expect(checks()).toBe(1);
  await send('배포 스크립트에 롤백도 넣어줘','c3');
  // The check runs after the run settled (in the background), so it is waited for.
  await until(async()=>checks()===2,'check after the third run');
  expect(JSON.stringify(model.titleRequests.at(-1))).toContain('현재 제목: 채팅 읽기 확인');
  expect(JSON.stringify(model.titleRequests.at(-1))).toContain('롤백');
  await until(async()=>(await titles()).length===2,'new title');
  expect(await titles()).toEqual(['채팅 읽기 확인','배포 스크립트 수정']);
  // The same title again is no change and no event.
  topic='배포 스크립트 수정';
  await send('하나 더','c4');await send('또 하나','c5');
  await until(async()=>checks()===3,'check after the fifth run');
  await service.whenIdle();
  expect(await titles()).toEqual(['채팅 읽기 확인','배포 스크립트 수정']);
 });
 it('keeps a title chosen by the agent for its requester (or by a person in a chat thread): no automatic title replaces it, and channels hear of it',async()=>{
  const model=scriptedModel((request,call)=>{
   if(call===0)return {tools:[{name:'rename_conversation',args:{title:'  "배포 계획"  '}}]};
   return {text:toolResults(request).length?'제목을 바꿨습니다':'답'};
  },[nativeSpec,light],()=>({text:'자동 제목'}));
  // rename_conversation is an optional tool (native-prompt.ts); loaded from the start here, as agent.eagerTools does.
  await writeEagerTools(f.store,['rename_conversation']);
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const service=agent,heard:{title:string;manual:boolean;externalRef:string|null}[]=[];
  service.onTitled(item=>heard.push({title:item.title,manual:item.manual,externalRef:item.externalRef}));
  const session=await service.createSession({});
  await service.completion((await service.submit(session.id,{message:'배포 계획 이름으로 바꿔줘',idempotencyKey:'t1'})).runId,AbortSignal.timeout(20_000));await service.whenIdle();
  const title=async()=>(await service.getSession(session.id)).title;
  // The web owner's request: the tool renamed it (quotes tidied by nothing: the title is taken as written, trimmed).
  expect(await title()).toBe('"배포 계획"');
  expect(heard.some(item=>item.manual&&item.title==='"배포 계획"')).toBe(true);
  // Later automatic titles (after every answer) leave it alone.
  await service.completion((await service.submit(session.id,{message:'다른 이야기',idempotencyKey:'t2'})).runId,AbortSignal.timeout(20_000));await service.whenIdle();
  await service.completion((await service.submit(session.id,{message:'또 다른 이야기',idempotencyKey:'t3'})).runId,AbortSignal.timeout(20_000));await service.whenIdle();
  expect(await title()).toBe('"배포 계획"');
  // A person renames the chat thread of a Discord conversation: it becomes the title, found by the thread's id.
  const accepted=await service.submitExternal({channel:'discord',externalRef:'6161616161',title:'1',message:'아아',idempotencyKey:'d1'});
  await service.completion(accepted.runId,AbortSignal.timeout(20_000));await service.whenIdle();
  const before=heard.length;
  expect(await service.renameSession({channel:'discord',externalRef:'6161616161',title:'내가 정한 제목'})).toEqual({found:true,changed:true});
  expect(await service.renameSession({channel:'discord',externalRef:'7777777777',title:'없는 스레드'})).toEqual({found:false,changed:false});
  expect(heard.slice(before)).toEqual([{title:'내가 정한 제목',manual:true,externalRef:'6161616161'}]);
  const discordSession=(await service.listSessions()).items.find(item=>item.externalRef==='6161616161')!;
  expect(discordSession.title).toBe('내가 정한 제목');
  await service.completion((await service.submitExternal({channel:'discord',externalRef:'6161616161',title:'',message:'이어서',idempotencyKey:'d2'})).runId,AbortSignal.timeout(20_000));await service.whenIdle();
  expect((await service.getSession(discordSession.id)).title).toBe('내가 정한 제목');
 });
});
