import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService,checkpointAnswers,checkpointNote} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,userTexts} from './native-model.ts';

/** A main run stops at a checkpoint and asks whether to continue; frequent checkpoints offer to raise the stretch for good. */
describe('turn checkpoints of a main run',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await f.close();},60000);
 const make=async(model:ReturnType<typeof scriptedModel>,turns:number,extra:{childDigestMs?:number}={})=>{
  await f.store.set('native-agent-turns.json',JSON.stringify({turns,checkpoints:[]}));
  agent=new NativeAgentService(f.db,{...extra,home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 /** A model that never finishes on its own: every turn lists the workspace again. */
 const endless=()=>scriptedModel(()=>({tools:[{name:'list_dir',args:{path:'.'}}]}));

 it('stops after the stretch with a question instead of failing, warns a few turns ahead, and continues after "계속"',async()=>{
  const model=endless(),service=await make(model,10);
  const session=await service.createSession({});
  const first=await service.submit(session.id,{message:'오래 걸리는 일',idempotencyKey:'a'});
  const done=await service.completion(first.runId);
  expect(done.state).toBe('succeeded');
  expect(model.requests).toHaveLength(10);
  expect(done.ask?.options?.map(option=>option.label)).toEqual([checkpointAnswers.go(10),checkpointAnswers.stop]);
  expect(done.ask?.question).toContain('10턴');
  // The agent was told before the end, so it can reach a stable point.
  expect(userTexts(model.requests[9]!).some(text=>text.includes('[AgentOS] 이번 작업 구간이 곧 끝납니다'))).toBe(true);
  const second=await service.submit(session.id,{message:checkpointAnswers.go(10),idempotencyKey:'b'});
  await service.completion(second.runId);
  const resumed=model.requests[10]!;
  // The next run continues the same conversation, and the agent reads what the owner chose.
  expect(userTexts(resumed).some(text=>text.includes('오래 걸리는 일'))).toBe(true);
  expect(userTexts(resumed).at(-1)).toContain('소유자가 계속하라고 답했습니다');
 },60000);

 it('offers to raise the stretch for good when checkpoints come often, and keeps the choice',async()=>{
  const model=endless(),service=await make(model,10);
  const session=await service.createSession({});
  let ask;
  for(let index=0;index<3;index++){
   const run=await service.submit(session.id,{message:index?checkpointAnswers.go(10):'시작',idempotencyKey:'k'+index});
   ask=(await service.completion(run.runId)).ask;
  }
  expect(ask?.options?.map(option=>option.label).slice(0,2)).toEqual([checkpointAnswers.raise(20),checkpointAnswers.unlimited]);
  expect(ask?.question).toContain('최근 24시간에 3번');
  const raised=await service.submit(session.id,{message:checkpointAnswers.raise(20),idempotencyKey:'raise'});
  const before=model.requests.length;
  const next=await service.completion(raised.runId);
  expect(model.requests.length-before).toBe(20);
  expect(next.ask?.options?.map(option=>option.label)).toEqual([checkpointAnswers.go(20),checkpointAnswers.stop]);
  expect(JSON.parse(await f.store.get('native-agent-turns.json')??'{}')).toMatchObject({turns:20});
 },60000);

 it('a run that finishes within the stretch never asks',async()=>{
  const model=scriptedModel((_request,call)=>call<3?{tools:[{name:'list_dir',args:{path:'.'}}]}:{text:'끝'}),service=await make(model,10);
  const session=await service.createSession({});
  const run=await service.submit(session.id,{message:'짧은 일',idempotencyKey:'s'});
  const done=await service.completion(run.runId);
  expect(done).toMatchObject({state:'succeeded',finalText:'끝',ask:null});
 },60000);

 it('asks at the token budget even while a child still works (instead of failing), and tells the next run which children stopped',async()=>{
  const never=new Promise<void>(()=>{});
  await f.store.set('native-detached-children.json','off'); // Legacy checkpoint stops children with the parent.
  let spawned='';
  const model=scriptedModel((request,call)=>{
   if(!systemPromptOf(request).startsWith('You are AgentOS Agent'))return {hold:never};
   if(call===0)return {tools:[{name:'spawn_agent',args:{role:'task',task:'GOAL: 오래 걸리는 조사',tier:'light'}}]};
   const spawn=/agent ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(JSON.stringify(request.context))?.[1];
   if(spawn)spawned=spawn;
   // Each wait wakes up with a large uncached context, as when the provider's cache expired during a long wait.
   return {input:900_000,tools:[{name:'wait_agent',args:{runId:spawned,timeoutMs:1000}}]};
  });
  const service=await make(model,50);
  const session=await service.createSession({});
  const run=await service.submit(session.id,{message:'큰 일',idempotencyKey:'big'});
  const done=await service.completion(run.runId);
  expect(done.errorMessage??'').toBe('');
  expect(done.state).toBe('succeeded');
  expect(done.ask?.question).toContain('토큰 한도에 도달했습니다');
  expect(done.ask?.question).toContain('하위 에이전트 1개는 멈췄고');
  // The agent was told to collect its children once the soft checkpoint was put off.
  expect(model.requests.some(request=>userTexts(request).some(text=>text.includes('하위 에이전트가 아직 일하고 있어')))).toBe(true);
  const next=await service.submit(session.id,{message:checkpointAnswers.go(50),idempotencyKey:'go'});
  await service.completion(next.runId).catch(()=>undefined);
  const resumed=model.requests.filter(request=>systemPromptOf(request).startsWith('You are AgentOS Agent')).find(request=>userTexts(request).at(-1)?.includes(checkpointAnswers.go(50)));
  expect(userTexts(resumed!).at(-1)).toContain('오래 걸리는 조사');
 },60000);

 it('asks the provider to keep the prompt cache for an hour on main runs only',async()=>{
  const model=scriptedModel((request,call)=>!systemPromptOf(request).startsWith('You are AgentOS Agent')?{text:'자식 끝'}:call===0?{tools:[{name:'spawn_agent',args:{role:'task',task:'짧은 일',tier:'light'}}]}:{text:'끝'}),service=await make(model,50);
  const session=await service.createSession({});
  const run=await service.submit(session.id,{message:'캐시',idempotencyKey:'c'});
  await service.completion(run.runId);await service.whenIdle();
  // The child runs on after the main run ended (it never waited); its first request may come after whenIdle.
  for(let i=0;i<400&&!model.requests.some(request=>systemPromptOf(request).startsWith('You are a task agent'));i++)await new Promise(resolve=>setTimeout(resolve,25));
  const main=model.requests.filter(request=>systemPromptOf(request).startsWith('You are AgentOS Agent'));
  const child=model.requests.filter(request=>systemPromptOf(request).startsWith('You are a task agent'));
  expect(main.every(request=>request.options.cacheRetention==='long')).toBe(true);
  expect(child.length).toBeGreaterThan(0);
  expect(child.every(request=>request.options.cacheRetention===undefined)).toBe(true);
 },60000);

 it('stops asking by turns once the owner chose no limit, and keeps that choice',async()=>{
  const model=scriptedModel((_request,call)=>call<25?{tools:[{name:'list_dir',args:{path:'.'}}]}:{text:'다 했습니다'}),service=await make(model,10);
  const session=await service.createSession({});
  const first=await service.submit(session.id,{message:checkpointAnswers.unlimited,idempotencyKey:'u'});
  const done=await service.completion(first.runId);
  expect(done).toMatchObject({state:'succeeded',finalText:'다 했습니다',ask:null});
  expect(service.turnLimit()).toEqual({turns:10,unlimited:true});
  expect(JSON.parse(await f.store.get('native-agent-turns.json')??'{}')).toMatchObject({unlimited:true});
 },60000);

 it('moves a file written with the old default of 50 to the new default of 100',async()=>{
  await f.store.set('native-agent-turns.json',JSON.stringify({turns:50,checkpoints:[]}));
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(()=>({text:'x'})).api,store:f.store,audit:async()=>{}});
  agent=service;await service.start();
  expect(service.turnLimit()).toEqual({turns:100,unlimited:false});
 },60000);

 it('tells a working parent when a child finishes, so it need not sit in wait_agent, and shows a running child\'s progress',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  let childId='';
  const model=scriptedModel((request,call)=>{
   if(!systemPromptOf(request).startsWith('You are AgentOS Agent'))return {hold:gate,text:'조사 결과: 42'};
   if(call===0)return {tools:[{name:'spawn_agent',args:{role:'task',task:'GOAL: 숫자 조사',tier:'light'}}]};
   childId||=/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(JSON.stringify(userTexts(request))+JSON.stringify(request.context))?.[1]??'';
   const said=userTexts(request).some(text=>text.includes('[AgentOS] 하위 에이전트'));
   if(said)return {text:'알림 받음'};
   // The call index counts every request, the child's too: the parent lets the child finish on its own next turn.
   release();
   return {hold:new Promise(resolve=>setTimeout(resolve,30)),tools:[{name:'list_dir',args:{path:'.'}}]};
  });
  const service=await make(model,50);
  const session=await service.createSession({});
  const run=await service.submit(session.id,{message:'병렬',idempotencyKey:'p'});
  const done=await service.completion(run.runId);
  expect(done.errorMessage??'').toBe('');
  expect(done.finalText).toBe('알림 받음');
  const notice=model.requests.flatMap(request=>userTexts(request)).find(text=>text.includes('[AgentOS] 하위 에이전트'));
  expect(notice).toContain('끝났습니다');
  expect(notice).toContain('조사 결과: 42');
 },60000);

 it('tells a main run how its working children are doing every few minutes, only when something changed',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((request,call)=>{
   if(!systemPromptOf(request).startsWith('You are AgentOS Agent'))return {hold:gate,text:'조사 끝'};
   if(call===0)return {tools:[{name:'spawn_agent',args:{role:'task',task:'GOAL: 긴 조사',tier:'light'}}]};
   const texts=userTexts(request);
   if(texts.some(text=>text.includes('끝났습니다')))return {text:'모두 끝'};
   if(texts.some(text=>text.includes('[AgentOS] 하위 에이전트 상태')))release();
   return {hold:new Promise(resolve=>setTimeout(resolve,40)),tools:[{name:'list_dir',args:{path:'.'}}]};
  });
  const service=await make(model,200,{childDigestMs:100});
  const session=await service.createSession({});
  const run=await service.submit(session.id,{message:'병렬 조사',idempotencyKey:'d'});
  const done=await service.completion(run.runId);
  expect(done.errorMessage??'').toBe('');
  expect(done.finalText).toBe('모두 끝');
  const digests=[...new Set(model.requests.flatMap(request=>userTexts(request)).filter(text=>text.includes('[AgentOS] 하위 에이전트 상태')))];
  expect(digests.length).toBeGreaterThanOrEqual(1);
  expect(digests[0]).toContain('1개 작업 중');
  expect(digests[0]).toContain('기다리기만 하지 말고');
  // The same status is not repeated every tick.
  expect(digests.length).toBeLessThanOrEqual(3);
 },60000);

 it('tells the agent what the owner chose',()=>{
  expect(checkpointNote(checkpointAnswers.stop)).toContain('멈추라고');
  expect(checkpointNote(checkpointAnswers.raise(100))).toContain('계속하라고');
  expect(checkpointNote('다른 말')).toBe('');
 });
});
