import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelSpec,ModelStreamRequest} from '@agent-os/contracts';
import type {z} from 'zod';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {latestGeneration,supersedes,type ModelTierEntry} from '../../apps/control/src/model-tiers.ts';
import {pickTierModel,type RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {pickChildModel,defaultSubagentModels} from '../../apps/control/src/native-subagent-models.ts';
import {EscalationMemory,attemptsOf,escalationFile,learnedFile,modelEscalationSettingRows,raiseEffort,reportsFailure,rungAt,rungEffort,rungIndex,stageOf,startTier,taskKind,ModelEscalation,defaultModelEscalation} from '../../apps/control/src/native-model-escalation.ts';
import {childLine,RunFold} from '../../apps/control/src/discord-live.ts';
import {attemptLabel} from '../../apps/web/src/agent-chat-model.ts';
import {buildRunTree,retrySummary} from '../../apps/web/src/task-console-model.ts';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

/*
 * Model escalation (2026-12-19, owner request: older generations are not picked automatically; children start at the lowest tier;
 * a failure raises the effort first, then the tier). Fake connection ids, no real accounts.
 */

const A='11111111-1111-4111-8111-11111111aaaa',B='22222222-2222-4222-8222-22222222bbbb';
const SUB='33333333-3333-4333-8333-33333333cccc',KEY='44444444-4444-4444-8444-44444444dddd';
const entry=(id:string,price?:{input:number;output:number}):ModelTierEntry=>({id,provider:'anthropic',family:'fake',tier:'light',score:50,...price?{price}:{},basis:'fake',source:'claude-overview'});

describe('older generations',()=>{
 it('keeps only the newest of a family at the same price, and an older one that is meaningfully cheaper',()=>{
  // Same price ($8/$40): GPT-6.3 Astra supersedes 6.2 Astra. Haiku 4.5 is dearer than Haiku 5.5: gone too.
  expect(latestGeneration([{id:'gpt-6.2-astra'},{id:'gpt-6.3-astra'}]).map(model=>model.id)).toEqual(['gpt-6.3-astra']);
  expect(latestGeneration([{id:'claude-haiku-4-5'},{id:'claude-haiku-5-5'},{id:'claude-sonnet-5'}]).map(model=>model.id)).toEqual(['claude-haiku-5-5','claude-sonnet-5']);
  // An older version at least 20 % cheaper (input+output) stays; less than 20 %, or a price not known, does not.
  expect(supersedes(entry('fake-2',{input:1,output:5}),entry('fake-1',{input:0.8,output:4}))).toBe(false);
  expect(supersedes(entry('fake-2',{input:1,output:5}),entry('fake-1',{input:0.9,output:4.5}))).toBe(true);
  expect(supersedes(entry('fake-2'),entry('fake-1',{input:0.1,output:0.5}))).toBe(true);
  // Another family, an older "newer" and the model itself never supersede.
  expect(supersedes({...entry('fake-2'),family:'other'},entry('fake-1'))).toBe(false);
  expect(supersedes(entry('fake-1'),entry('fake-2'))).toBe(false);
  // A model the table does not list keeps the rankTierModels rule: nothing is dropped for it.
  expect(latestGeneration([{id:'claude-opus-6'},{id:'claude-opus-5-5'}]).map(model=>model.id)).toEqual(['claude-opus-6','claude-opus-5-5']);
 });

 it('drops an older generation within one billing kind only, so a subscription keeps its own model',()=>{
  const both:RouterConnection={id:KEY,providerId:'openai',status:'configured',methodId:'api-key',models:[{id:'gpt-6.2-astra'},{id:'gpt-6.3-astra'}]};
  expect(pickTierModel([both],both,'frontier')?.model).toBe('gpt-6.3-astra');
  // The subscription lists only 6.2, the API key 6.3: a subscription run still moves to 6.2 (subscriptions first).
  const sub:RouterConnection={id:SUB,providerId:'openai',status:'configured',methodId:'oauth',models:[{id:'gpt-6.2-astra'},{id:'gpt-6-astra'},{id:'gpt-6.2-sol'}]};
  const key:RouterConnection={...both,models:[{id:'gpt-6.3-astra'}]};
  expect(pickTierModel([sub,key],sub,'frontier')).toMatchObject({connectionId:SUB,model:'gpt-6.2-astra'});
  // Child candidates: each provider's newest of the tier. OpenAI has no heavy model: its frontier Astra fills in only when no other
  // provider offers a heavy one (Astra costs twice Opus), as the only provider it is the heavy candidate.
  const claude:RouterConnection={id:A,providerId:'anthropic',status:'configured',methodId:'oauth',models:[{id:'claude-opus-5'},{id:'claude-opus-5-5'},{id:'claude-fable-5-2'}]};
  const options={tier:'heavy' as const,setting:{...defaultSubagentModels,mode:'ordered' as const},open:()=>true,load:new Map(),rotation:new Map()};
  const sol:RouterConnection={...sub,models:[...sub.models,{id:'gpt-6.2-sol'}]};
  expect(pickChildModel([claude,sol],{own:claude,...options})?.candidates.map(item=>item.model)).toEqual(['claude-opus-5-5','gpt-6.2-sol']);
  // Never Astra in place of a heavy model (owner, 2026-12-26).
  expect(pickChildModel([{...sub,models:[{id:'gpt-6.2-astra'}]}],{own:sub,...options})).toBeNull();
 });
});

describe('the ladder',()=>{
 it('raises the effort to high, then up to the model\'s highest level, and knows each rung',()=>{
  const all=['off','minimal','low','medium','high','xhigh'] as const;
  expect([raiseEffort('low',all),raiseEffort('medium',all),raiseEffort('high',all),raiseEffort('xhigh',all)]).toEqual(['high','high','xhigh',null]);
  // A model whose highest level is high: one effort step, then the next tier.
  expect([raiseEffort('low',['low','medium','high']),raiseEffort('high',['low','medium','high'])]).toEqual(['high',null]);
  expect(raiseEffort('off',['off'])).toBeNull();
  expect([rungEffort({tier:'light',stage:0},all),rungEffort({tier:'heavy',stage:0},all),rungEffort({tier:'heavy',stage:1},all),rungEffort({tier:'heavy',stage:2},all)]).toEqual(['low','medium','high','xhigh']);
  expect([stageOf('low',all),stageOf('high',all),stageOf('xhigh',all),stageOf('high',['low','high'])]).toEqual([0,1,2,2]);
  expect(rungAt(rungIndex({tier:'standard',stage:0})-1)).toEqual({tier:'light',stage:2});
  expect(taskKind({role:'coding',agent:'Reviewer'})).toBe('coding|agent:reviewer|auto');
  expect([reportsFailure('FAILED: no access'),reportsFailure('**FAILED**: x'),reportsFailure('All tests passed; nothing FAILED: ok')]).toEqual([true,true,false]);
  expect([startTier(defaultModelEscalation),attemptsOf(defaultModelEscalation),startTier(ModelEscalation.parse({mode:'fixed'})),attemptsOf(ModelEscalation.parse({mode:'fixed'}))]).toEqual(['light',6,'standard',3]);
 });

 it('learns the rung a task kind needed, starts there, and tests one lower after a streak or a week',async()=>{
  const files=new Map<string,string>();
  const store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  const setting=ModelEscalation.parse({deloadAfter:2,deloadDays:7});
  const memory=new EscalationMemory(store),base={tier:'light' as const,stage:0},kind='task|-|auto',now=Date.parse('2026-12-19T00:00:00Z');
  expect(await memory.start(kind,base,setting,now)).toEqual({rung:base,deload:false});
  // A success on sonnet at medium: the next child starts there.
  await memory.finished(kind,base,{tier:'standard',stage:0},true,false,setting,now);
  expect(await memory.start(kind,base,setting,now+1000)).toMatchObject({rung:{tier:'standard',stage:0},deload:false});
  // A failed run teaches nothing.
  await memory.finished(kind,base,{tier:'frontier',stage:2},false,false,setting,now);
  expect((await memory.entries())[kind]).toMatchObject({tier:'standard',stage:0,streak:1});
  // Two successes in a row there: the next one tests one rung lower (light at its highest effort).
  await memory.finished(kind,base,{tier:'standard',stage:0},true,false,setting,now+2000);
  expect(await memory.start(kind,base,setting,now+3000)).toEqual({rung:{tier:'light',stage:2},learned:{tier:'standard',stage:0},deload:true});
  // The test failed and the run climbed back: the learned rung holds and the streak starts again.
  await memory.finished(kind,base,{tier:'standard',stage:0},true,true,setting,now+4000);
  expect(await memory.start(kind,base,setting,now+5000)).toMatchObject({rung:{tier:'standard',stage:0},deload:false});
  // A week later the lighter rung is tested again; this time it holds, and the record moves down.
  const week=now+4000+7*86_400_000;
  expect(await memory.start(kind,base,setting,week)).toMatchObject({rung:{tier:'light',stage:2},deload:true});
  await memory.finished(kind,base,{tier:'light',stage:2},true,true,setting,week);
  expect(await memory.start(kind,base,setting,week+1000)).toMatchObject({rung:{tier:'light',stage:2},deload:false});
  // Back at the default rung: nothing is kept. It was written to the private store.
  await memory.finished(kind,base,{tier:'light',stage:0},true,false,setting,week+2000);
  expect((await memory.entries())[kind]).toBeUndefined();
  expect(JSON.parse(files.get(learnedFile)!)).toEqual({});
  // fixed and learn:false never learn.
  await memory.finished(kind,base,{tier:'heavy',stage:0},true,false,ModelEscalation.parse({mode:'fixed'}),week);
  await memory.finished(kind,base,{tier:'heavy',stage:0},true,false,ModelEscalation.parse({learn:false}),week);
  expect((await memory.entries())[kind]).toBeUndefined();
 });

 it('reads and writes agent.modelEscalation',async()=>{
  const files=new Map<string,string>();
  const row=modelEscalationSettingRows({get:async(name)=>files.get(name),set:async(name,value)=>{files.set(name,value);}})[0]!;
  expect(await row.read()).toBe('progressive');
  await row.write(row.parse('fixed'));
  expect(await row.read()).toBe('fixed');
  await row.write(row.parse({maxAttempts:8}));
  expect(await row.read()).toMatchObject({mode:'progressive',maxAttempts:8});
  expect(JSON.parse(files.get(escalationFile)!)).toMatchObject({maxAttempts:8});
  expect(()=>row.parse({mode:'fast'})).toThrow(/형식/);
  await row.write(row.parse('progressive'));
  expect(files.get(escalationFile)).toBe('{}');
 });
});

describe('showing the ladder',()=>{
 it('reads the optional ladder of run.retry in the chat card, the retry line and the Discord child line',()=>{
  const ladder='haiku·low → effort high → sonnet·medium',payload={attempt:3,of:6,model:'claude-sonnet-5-5',effort:'medium',tier:'standard',change:'model',ladder};
  expect(retrySummary(payload)).toBe('🔁 재시도 3/6 · claude-sonnet-5-5 · effort medium · standard · 사다리 '+ladder);
  expect(attemptLabel({model:'claude-sonnet-5-5',effort:'medium',tier:'standard',attempt:3,of:6,ladder})).toBe('claude-sonnet-5-5 · medium · standard · 사다리 '+ladder+' · 시도 3/6');
  // An older event without it reads as before.
  expect(retrySummary({attempt:2,model:'claude-haiku-5-5'})).toBe('🔁 재시도 2 · claude-haiku-5-5');
  const runId='55555555-5555-4555-8555-555555555555',fold=new RunFold(runId,'task');
  const event=(type:string,body:Record<string,unknown>)=>({seq:1,sessionId:runId,runId,parentRunId:null,role:'task',type,payload:body,createdAt:new Date().toISOString()}) as unknown as NativeEvent;
  fold.apply(event('run.started',{model:'claude-haiku-5-5'}));
  fold.apply(event('run.retry',payload));
  expect(fold.failover).toBe('🪜 '+ladder);
  expect(childLine({fold,index:1,threadId:null,title:'로그인 버그'})).toContain('\n-# 🪜 '+ladder);
  expect(buildRunTree).toBeTypeOf('function');
 });

 it('shows how the start model was chosen from the task on the chat card (optional field auto of run.started)',()=>{
  const auto='자동: 난이도 moderate · 중요도 high → sonnet·high';
  expect(attemptLabel({model:'claude-sonnet-5-5',effort:'high',tier:'standard',auto})).toBe('claude-sonnet-5-5 · high · standard · '+auto);
  // An older event without it reads as before.
  expect(attemptLabel({model:'claude-sonnet-5-5',effort:'high',tier:'standard'})).toBe('claude-sonnet-5-5 · high · standard');
 });
});

const spec=(id:string,name:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name,reasoning:true});
const claude=[spec('claude-haiku-4-5','Claude Haiku 4.5'),spec('claude-haiku-5-5','Claude Haiku 5.5'),spec('claude-sonnet-5-5','Claude Sonnet 5.5'),spec('claude-opus-5-5','Claude Opus 5.5'),spec('claude-fable-5-2','Claude Fable 5.2')];
const now=Date.now();
const inDays=(days:number)=>Math.round(now/1000+days*86400);
const usage=(sevenDayResetDays:number)=>({account:{state:'ok',usage:{checkedAt:new Date(now).toISOString(),fiveHour:{usedPercent:10,resetsAt:inDays(0.1)},sevenDay:{usedPercent:10,resetsAt:inDays(sevenDayResetDays)}}}});
const connection=(id:string,label:string,extra:Partial<RouterConnection>={}):RouterConnection=>({id,label,providerId:'anthropic',status:'configured',models:claude.map(({id,name})=>({id,name})),...extra});
const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');

describe('child agents climbing the ladder',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 interface Served {connectionId:string;model:string;child:boolean}
 /** The main agent spawns each of `spawns` in turn (waiting for it); `child` decides each child request. */
 async function make(child:(served:Served,request:ModelStreamRequest)=>Turn,spawns:Record<string,unknown>[],{accounts=[connection(A,'A',usage(5))],escalation}:{accounts?:RouterConnection[];escalation?:unknown}={}){
  const served:Served[]=[];
  let current={connectionId:'',model:''};
  const base=scriptedModel(request=>{
   if(isChild(request))return child({...current,child:true},request);
   const results=toolResults(request),waits=results.filter(item=>item.name==='wait_agent').length,started=results.filter(item=>item.name==='spawn_agent');
   if(started.length===waits&&waits<spawns.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'일 '+(waits+1),...spawns[waits]}}]};
   if(started.length>waits){const id=/agent ([0-9a-f-]{36})/.exec(started.at(-1)!.text)![1]!;return {tools:[{name:'wait_agent',args:{runId:id,timeoutMs:20000}}]};}
   return {text:results.filter(item=>item.name==='wait_agent').map(item=>item.text).join('\n---\n')};
  },claude);
  const api:NativeModels={
   connections:async()=>({items:accounts}),models:async()=>({items:claude}),usage:async()=>({}),
   async *streamApproved(connectionId,modelId,request,authority,limit){
    current={connectionId,model:modelId};
    if(!systemPromptOf(request).startsWith('You write the title'))served.push({connectionId,model:modelId,child:isChild(request)});
    yield* base.api.streamApproved(connectionId,modelId,request,authority,limit);
   },
  };
  if(escalation!==undefined)await f.store.set(escalationFile,JSON.stringify(escalation));
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId:A,model:'claude-opus-5-5',restrictToWorkspace:false});
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'나눠서',idempotencyKey:'e-'+Math.random()});
  const result=await service.completion(accepted.runId,AbortSignal.timeout(30_000));
  const detail=await service.detail(session.id);
  const retries=detail.events.filter(event=>event.type==='run.retry').map(event=>event.payload);
  const spawned=detail.events.filter(event=>event.type==='tool.result'&&event.payload.name==='spawn_agent').map(event=>String(event.payload.summary));
  return {result,served:served.filter(item=>item.child),retries,spawned,children:detail.runs.filter(run=>run.parentRunId===accepted.runId)};
 }

 it('starts a child without a tier at light (newest Haiku), raising effort before the tier and the tier before effort again',async()=>{
  // Fails until Opus: haiku low → high → xhigh → sonnet medium → high → xhigh → opus medium (8 attempts allowed).
  const {result,served,retries,spawned}=await make(item=>item.model==='claude-opus-5-5'?{text:'done on opus'}:{fail:{message:'tool loop broke',code:'internal'}},[{}],{escalation:{maxAttempts:8}});
  expect(result.finalText).toContain('done on opus');
  expect(served.map(item=>item.model)).toEqual(['claude-haiku-5-5','claude-haiku-5-5','claude-haiku-5-5','claude-sonnet-5-5','claude-sonnet-5-5','claude-sonnet-5-5','claude-opus-5-5']);
  expect(retries.map(item=>item.change+':'+item.effort)).toEqual(['effort:high','effort:xhigh','model:medium','effort:high','effort:xhigh','model:medium']);
  expect(retries.at(-1)).toMatchObject({attempt:7,of:8,tier:'heavy',ladder:'haiku·low → effort high → effort xhigh → sonnet·medium → effort high → effort xhigh → opus·medium'});
  expect(spawned[0]).toMatch(/claude-haiku-5-5 .*light, effort low, ladder starts at light, effort then tier on failure, 8 attempts/);
 });

 it('climbs when a child reports its own failure, and the next child of the kind starts at the learned rung',async()=>{
  const {served,retries,children}=await make((item,request)=>{
   const text=JSON.stringify(request.context);
   // The first task reports failure on Haiku and succeeds on Sonnet; the second must start on Sonnet.
   if(text.includes('일 1'))return item.model==='claude-haiku-5-5'?{text:'FAILED: 권한이 없어 끝내지 못했습니다.'}:{text:'done'};
   return {text:'second done on '+item.model};
  },[{},{}]);
  expect(served.map(item=>item.model)).toEqual(['claude-haiku-5-5','claude-haiku-5-5','claude-haiku-5-5','claude-sonnet-5-5','claude-sonnet-5-5']);
  expect(retries[0]).toMatchObject({change:'effort',reason:expect.stringContaining('끝내지 못했다고 보고')});
  expect(children.map(child=>child.state)).toEqual(['succeeded','succeeded']);
 });

 it('keeps a model named exactly and only raises its effort',async()=>{
  const {served,retries,children}=await make(()=>({fail:{message:'tool loop broke',code:'internal'}}),[{model:'claude-sonnet-5-5'}]);
  expect(served.map(item=>item.model)).toEqual(['claude-sonnet-5-5','claude-sonnet-5-5','claude-sonnet-5-5']);
  expect(retries.map(item=>item.change)).toEqual(['effort','effort']);
  expect(children[0]!.state).toBe('failed');
 });

 it('moves a child out of quota to another account instead of climbing',async()=>{
  // The first account the child lands on is out of quota; the other serves.
  let spent:string|undefined;
  const {served,retries,children}=await make(item=>{spent??=item.connectionId;return item.connectionId===spent?{fail:{message:'429 rate_limit_error: usage limit reached',code:'rate_limited'}}:{text:'served by the other account'};},[{}],{accounts:[connection(A,'A',usage(5)),connection(B,'B',usage(1))]});
  expect(served.map(item=>item.model)).toEqual(['claude-haiku-5-5','claude-haiku-5-5']);
  expect(served[1]!.connectionId).not.toBe(served[0]!.connectionId);
  expect(retries.length).toBeGreaterThan(0);
  expect(retries.every(item=>item.change==='account')).toBe(true);
  expect(children[0]!.state).toBe('succeeded');
 });

 it('picks the start from the task when no model or tier is named, and says why (tier "auto" is the same)',async()=>{
  const none=await make(()=>({text:'ok'}),[{}]);
  expect(none.served.map(item=>item.model)).toEqual(['claude-haiku-5-5']);
  expect(none.spawned[0]).toMatch(/자동: 난이도 trivial · 중요도 normal → haiku·low/);
  const auto=await make(()=>({text:'ok'}),[{tier:'auto'}]);
  expect(auto.spawned[0]).toMatch(/자동: 난이도 trivial · 중요도 normal → haiku·low/);
  // A hard, critical task starts higher: opus at its start effort (never at once on its highest effort or on frontier), without climbing
  // through haiku and sonnet.
  const hard=await make(()=>({text:'ok'}),[{role:'coding',task:'인증 모듈 보안 감사를 해서 취약점을 찾아줘'}]);
  expect(hard.served.map(item=>item.model)).toEqual(['claude-opus-5-5']);
  expect(hard.spawned[0]).toMatch(/자동: 난이도 hard · 중요도 critical → opus·/);
  const started=hard.children.length;expect(started).toBe(1);
 });

 it('keeps a named model or tier but advises when the task needs far less; respectExplicit false uses the judgement instead',async()=>{
  const named=await make(()=>({text:'ok'}),[{model:'claude-opus-5-5'},{tier:'heavy'},{model:'claude-sonnet-5-5'}]);
  expect(named.served.map(item=>item.model)).toEqual(['claude-opus-5-5','claude-opus-5-5','claude-sonnet-5-5']);
  expect(named.spawned[0]).toMatch(/이 작업은 trivial\/normal로 판정됨 — haiku부터 시작을 권장\(지정 유지\)/);
  expect(named.spawned[1]).toMatch(/이 작업은 trivial\/normal로 판정됨 — haiku부터 시작을 권장\(지정 유지\)/);
  // One step above the judged tier is no advice.
  expect(named.spawned[2]).not.toMatch(/판정됨/);
  const ignored=await make(()=>({text:'ok'}),[{model:'claude-opus-5-5'},{tier:'frontier'}],{escalation:{respectExplicit:false}});
  expect(ignored.served.map(item=>item.model)).toEqual(['claude-haiku-5-5','claude-haiku-5-5']);
  expect(ignored.spawned[0]).toMatch(/자동: 난이도 trivial · 중요도 normal → haiku·low \(지정 claude-opus-5-5 대신 판정 사용\)/);
 });

 it('merges a learned rung with the judged one by taking the higher',async()=>{
  // The first task needs Sonnet (Haiku reports FAILED); the second of the same kind and difficulty starts there, not at the judged Haiku.
  const {served}=await make((item,request)=>{
   if(JSON.stringify(request.context).includes('일 1'))return item.model==='claude-haiku-5-5'?{text:'FAILED: 어렵습니다.'}:{text:'done'};
   return {text:'second'};
  },[{},{}]);
  expect(served.slice(-1)[0]!.model).toBe('claude-sonnet-5-5');
  expect(served.length).toBe(5);
 });

 it('behaves as before with agent.modelEscalation "fixed": standard by default, effort once, then one tier, three attempts',async()=>{
  const fixed=await make(()=>({fail:{message:'tool loop broke',code:'internal'}}),[{}],{escalation:{mode:'fixed'}});
  // Sonnet (standard, medium) → Sonnet high → Opus; heavy is the top of the old ladder.
  expect(fixed.served.map(item=>item.model)).toEqual(['claude-sonnet-5-5','claude-sonnet-5-5','claude-opus-5-5']);
  expect(fixed.retries).toMatchObject([{attempt:2,of:3,change:'effort',effort:'high'},{attempt:3,of:3,change:'model',model:'claude-opus-5-5'}]);
  expect(fixed.spawned[0]).not.toMatch(/ladder/);
 });
});
