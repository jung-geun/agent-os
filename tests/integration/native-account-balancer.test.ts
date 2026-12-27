import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelSpec,ModelStreamRequest} from '@agent-os/contracts';
import type {z} from 'zod';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {AccountBalancer,accountWeights,allBlockedNotice,balancerFile,balancerSettingRows,planMultiplier,retryAfterSeconds,smoothPick} from '../../apps/control/src/native-account-balancer.ts';
import {quotaFailure,type RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222',C='33333333-3333-4333-8333-333333333333';
const spec=(id:string,name:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name,provider:'anthropic',api:'anthropic-messages',reasoning:true});
const claude=[spec('claude-haiku-5-5','Claude Haiku 5.5'),spec('claude-sonnet-5-5','Claude Sonnet 5.5'),spec('claude-opus-5-5','Claude Opus 5.5')];
const now=Date.now();
const at=(hours:number)=>Math.round(now/1000+hours*3600);
/** A Claude account with a 5h and a 7d window (used %, hours to reset); both reset at the same moments unless given. */
const account=(id:string,label:string,{five=10,seven=10,fiveReset=2,sevenReset=72,extra={}}:{five?:number;seven?:number;fiveReset?:number;sevenReset?:number;extra?:Partial<RouterConnection>}={}):RouterConnection=>({
 id,label,providerId:'anthropic',status:'configured',models:claude.map(({id,name})=>({id,name})),
 account:{state:'ok',usage:{checkedAt:new Date(now).toISOString(),fiveHour:{usedPercent:five,resetsAt:at(fiveReset),windowSeconds:18000},sevenDay:{usedPercent:seven,resetsAt:at(sevenReset),windowSeconds:604800}}},...extra,
});
const opus={connectionId:A,model:'claude-opus-5-5'};
/** The worker's form of Anthropic's 429 (provider-errors.ts formatProviderFailure), with the category as the code. */
const rateLimited=(seconds=4021,text='rate limited'):Turn=>({fail:{message:'rate_limit_error (429): '+text+' (retry after '+seconds+'s)',code:'rate_limited'}});

describe('account balancer: weights',()=>{
 it('weighs each account by plan, quota left, reset time, the owner\'s weight, errors and load',()=>{
  const max=account(A,'Claude Max 20x · a@example.com'),team=account(B,'Claude Team 5x · b@example.com');
  expect([planMultiplier(max),planMultiplier(team),planMultiplier(account(C,'Claude Pro')),planMultiplier({...account(C,'x'),plan:{name:'Claude Max',known:true}}),planMultiplier(account(C,'someone'))]).toEqual([20,5,1,5,null]);
  const [a,b]=accountWeights([max,team],{now});
  // Same usage and resets: only the plan differs, so the shares are 20:5.
  expect(a!.factors.plan/b!.factors.plan).toBe(4);
  expect([a!.share,b!.share]).toEqual([80,20]);
  // Headroom follows the tighter window: 5h at 90% used leaves 0.8·0.1 + 0.2·mean(0.1, 0.9) = 0.18.
  const [tight]=accountWeights([account(A,'A',{five:90})],{now});
  expect(tight!.factors.headroom).toBeCloseTo(0.18,5);
  // A 7-day window that resets in 6 hours with 60% left is spent first (urgency up to 2).
  const [soon,late]=accountWeights([account(A,'A',{seven:40,sevenReset:6}),account(B,'B',{seven:40,sevenReset:160})],{now});
  expect(soon!.factors.urgency).toBeGreaterThan(1.5);
  expect(late!.factors.urgency).toBeLessThan(1.1);
  expect(soon!.weight).toBeGreaterThan(late!.weight);
  // The owner's weight multiplies; recent errors, slow first tokens and runs in progress lower the weight.
  const [manual,plain]=accountWeights([account(A,'A'),account(B,'B')],{now,manual:{[A]:3}});
  expect(manual!.weight/plain!.weight).toBeCloseTo(3,5);
  const [sick,well]=accountWeights([account(A,'A'),account(B,'B')],{now,health:new Map([[A,{errors:2,ttftMs:8000}],[B,{errors:0,ttftMs:2000}]])});
  expect(sick!.factors.health).toBeCloseTo(0.5*0.5,5);
  expect(well!.factors.health).toBe(1);
  const [busy,idle]=accountWeights([account(A,'A'),account(B,'B')],{now,inflight:new Map([[A,3]])});
  expect(busy!.factors.load).toBe(0.25);
  expect(busy!.weight/idle!.weight).toBeCloseTo(0.25,5);
 });

 it('gives spent, cooling and switched-off accounts no weight',()=>{
  const rows=accountWeights([account(A,'A',{five:99,fiveReset:1.5}),account(B,'B'),account(C,'C'),{...account('44444444-4444-4444-8444-444444444444','D'),account:{state:'rejected'}}],{now,cooling:new Map([[B,now+60_000]]),manual:{[C]:0}});
  expect(rows.map(row=>[row.blocked,row.weight])).toEqual([['exhausted',0],['cooling',0],['manual',0],['quarantined',0]]);
  expect(rows[0]!.recoverAt).toBe(at(1.5)*1000);
  expect(rows[1]!.recoverAt).toBe(now+60_000);
  // A window whose reset has passed counts as full again.
  expect(accountWeights([account(A,'A',{five:99,fiveReset:-0.1})],{now})[0]!.blocked).toBeNull();
 });
});

describe('account balancer: choosing',()=>{
 it('spreads picks by smooth weighted round-robin: a fixed order and the exact proportions',async()=>{
  // nginx's classic example: weights 5, 1, 1 give a a b a c a a.
  const state=new Map<string,number>(),order:string[]=[];
  for(let index=0;index<7;index++)order.push(smoothPick(state,[{id:'a',weight:5},{id:'b',weight:1},{id:'c',weight:1}])!);
  expect(order.join(' ')).toBe('a a b a c a a');
  expect(smoothPick(new Map(),[{id:'a',weight:0}])).toBeNull();
  // Through the balancer: a Max 20x and a Team 5x account with the same usage get 80% and 20% of 1000 new runs.
  const balancer=new AccountBalancer({now:()=>now,settings:{mode:'weighted'}});
  const list=[account(A,'Max 20x'),account(B,'Team 5x')],counts=new Map<string,number>();
  const first:string[]=[];
  for(let index=0;index<1000;index++){const picked=(await balancer.pick(list,opus))!;counts.set(picked.connection.id,(counts.get(picked.connection.id)??0)+1);if(index<5)first.push(picked.connection.label!);}
  expect([counts.get(A),counts.get(B)]).toEqual([800,200]);
  expect(first).toEqual(['Max 20x','Max 20x','Team 5x','Max 20x','Max 20x']);
 });

 it('skips spent and cooling accounts, and with all blocked uses the one that recovers soonest and says so',async()=>{
  const balancer=new AccountBalancer({now:()=>now});
  const list=[account(A,'A',{five:99,fiveReset:3}),account(B,'B'),account(C,'C',{seven:100,sevenReset:30})];
  balancer.cooling.set(B,now+60*60_000);
  // B (cooling one hour) recovers before A (3 h) and C (30 h).
  const picked=(await balancer.pick(list,opus))!;
  expect(picked).toMatchObject({reason:'fallback',allBlocked:{recoverAt:now+60*60_000}});
  expect(picked.connection.id).toBe(B);
  expect(allBlockedNotice(picked)).toContain('B');
  // Once B is back it takes every run, and A and C none.
  balancer.cooling.delete(B);
  for(let index=0;index<5;index++)expect((await balancer.pick(list,opus))!.connection.id).toBe(B);
  expect(await balancer.other(list,opus,B)).toBeNull();
  expect(await balancer.exhaustedNote(list,opus)).toMatch(/ KST/);
  expect(await balancer.exhaustedNote([account(A,'A',{five:99})],opus)).toMatch(/전환할 다른 계정이 없습니다/);
  // Switched off by the owner (0): only used when nothing else can serve.
  const off=new AccountBalancer({now:()=>now,settings:{weights:{[A]:0}}});
  for(let index=0;index<4;index++)expect((await off.pick([account(A,'A'),account(B,'B')],opus))!.connection.id).toBe(B);
 });

 it('rests a rate-limited account for its Retry-After, and never shortens a rest',()=>{
  const message='모델 공급자 오류: Anthropic 사용량·속도 제한(429, rate_limit_error) — 4021초 뒤 다시 시도하거나 다른 계정을 쓰세요. [provider_rate_limited · rate limited (retry after 4021s)]';
  expect(retryAfterSeconds(message)).toBe(4021);
  expect(retryAfterSeconds('Retry-After: 30')).toBe(30);
  expect(retryAfterSeconds('429 Too Many Requests')).toBeNull();
  const balancer=new AccountBalancer({now:()=>now});
  balancer.cool(A,message,15*60_000);
  // A later, shorter rest never shortens the one already set.
  balancer.cool(A,'429',15*60_000);
  expect(balancer.cooling.get(A)).toBe(now+4021_000);
  // The run's real error code and text count as a quota failure.
  expect(quotaFailure('anything','provider_rate_limited')).toBe(true);
  expect(quotaFailure(message,'service_unavailable')).toBe(true);
 });

 it('spreads runs that work at the same time and keeps a running run on its account',async()=>{
  const balancer=new AccountBalancer({now:()=>now,settings:{mode:'weighted'}}),alive=new Set<string>();
  const list=[account(A,'A'),account(B,'B'),account(C,'C')];
  const pick=async(runId:string,sticky?:string)=>{alive.add(runId);return (await balancer.pick(list,opus,{runId,sticky,alive:id=>alive.has(id)}))!.connection.id;};
  // Three runs at once on three equal accounts: one each.
  const three=[await pick('r1'),await pick('r2'),await pick('r3')];
  expect(new Set(three).size).toBe(3);
  // A running run keeps its account (prompt cache) while it can serve, even when others look better.
  expect(await pick('r1',three[0])).toBe(three[0]);
  // Its account cools down after a 429: the run moves.
  balancer.cooling.set(three[0]!,now+60_000);
  expect(await pick('r1',three[0])).not.toBe(three[0]);
  // A conversation's next run keeps its last account while its weight is at least half the best one's.
  const affine=new AccountBalancer({now:()=>now,settings:{mode:'weighted'}}),pair=[account(A,'A'),account(B,'B',{five:60})];
  expect((await affine.pick(pair,opus,{session:'s1'}))!.connection.id).toBe(A);
  affine.cooling.set(A,now+1000);
  expect((await affine.pick(pair,opus,{session:'s1'}))!.connection.id).toBe(B);
  affine.cooling.delete(A);
  // B (5h window 60% used) still has more than half of A's weight: the conversation stays on B.
  expect((await affine.pick(pair,opus,{session:'s1'}))).toMatchObject({reason:'affinity',connection:{id:B}});
  // Much lower (5h 90% used): it moves back to the better account.
  const drained=[account(A,'A'),account(B,'B',{five:90})];
  expect(await affine.pick(drained,opus,{session:'s1'})).toMatchObject({reason:'weighted',connection:{id:A}});
  // Finished runs no longer count as load.
  alive.clear();
  const load=await balancer.weigh(list,opus,{alive:id=>alive.has(id)});
  expect(load.accounts.every(row=>row.factors.load===1)).toBe(true);
 });

 it('keeps the older priority order as a setting, and stores the mode and weights',async()=>{
  const store=new Map<string,string>(),backend={get:async(name:string)=>store.get(name),set:async(name:string,value:string)=>{store.set(name,value);}};
  const balancer=new AccountBalancer({store:backend,now:()=>now});
  expect(await balancer.settings()).toEqual({mode:'drain',weights:{},accounts:{}});
  const list=[account(A,'Max 20x · a@example.com',{sevenReset:100}),account(B,'Team 5x · b@example.com',{sevenReset:20})];
  const models={connections:async()=>({items:list})};
  const [mode,weights]=balancerSettingRows(balancer,models);
  expect(mode!.key).toBe('models.balancer');
  await mode!.write(mode!.parse('priority'));
  // priority: the account whose quota period ends first (B) takes every run, as before.
  for(let index=0;index<3;index++)expect((await balancer.pick(list,opus))!.connection.id).toBe(B);
  expect((await balancer.weigh(list,opus)).accounts.map(row=>row.share)).toEqual([0,100]);
  await weights!.write(await weights!.parse({'b@example.com':0,[A]:4}));
  expect(JSON.parse(store.get(balancerFile)!)).toEqual({mode:'priority',weights:{[B]:0,[A]:4},accounts:{}});
  expect(await weights!.read()).toEqual([{connectionId:A,label:'Max 20x · a@example.com',weight:4},{connectionId:B,label:'Team 5x · b@example.com',weight:0}]);
  // B is switched off, so even priority uses A.
  expect((await balancer.pick(list,opus))!.connection.id).toBe(A);
  await expect(weights!.parse({'example.com':1})).rejects.toThrow(/여러 개/);
  await expect(weights!.parse({[A]:11})).rejects.toThrow(/0~10/);
  expect(()=>mode!.parse('random')).toThrow(/weighted 또는 priority/);
  // null goes back to the default.
  await weights!.write(await weights!.parse({[A]:null}));
  expect((await balancer.settings()).weights).toEqual({[B]:0});
 });
});

describe('account balancer: runs',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');
 /** Claude accounts only; every model request records which account served it and whether a child sent it. */
 async function make(decide:(request:ModelStreamRequest,served:{connectionId:string;model:string})=>Turn,accounts:RouterConnection[]){
  const served:{connectionId:string;model:string;child:boolean}[]=[];
  let current={connectionId:'',model:''};
  const base=scriptedModel(request=>decide(request,current),claude);
  const api:NativeModels={
   connections:async()=>({items:accounts}),
   models:async()=>({items:claude}),
   async *streamApproved(connectionId,modelId,request,authority,limit){
    current={connectionId,model:modelId};
    if(!systemPromptOf(request).startsWith('You write the title'))served.push({connectionId,model:modelId,child:isChild(request)});
    yield* base.api.streamApproved(connectionId,modelId,request,authority,limit);
   },
  };
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{backoffMs:[0]}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId:A,model:'claude-opus-5-5',restrictToWorkspace:false});
  return {service,served};
 }
 const ask=async(service:NativeAgentService,sessionId:string,message:string)=>service.completion((await service.submit(sessionId,{message,idempotencyKey:message})).runId,AbortSignal.timeout(20_000));
 const eventsOf=async(service:NativeAgentService,sessionId:string,type:string)=>(await service.detail(sessionId)).events.filter(event=>event.type===type).map(event=>event.payload);

 it('moves a run hit by a 429 in the middle to another account in the same run and finishes there',async()=>{
  // Max 20x (A) takes the run first; after one tool turn its next request gets Anthropic's 429 with Retry-After 4021 s.
  const {service,served}=await make((request,current)=>{
   if(current.connectionId===A)return toolResults(request).length?rateLimited():{tools:[{name:'list_dir',args:{path:'.'}}]};
   return {text:'B가 이어서 끝냄'};
  },[account(A,'Claude Max 20x · a@example.com'),account(B,'Claude Team 5x · b@example.com')]);
  const session=await service.createSession({});
  const started=Date.now();
  const result=await ask(service,session.id,'목록을 보고 정리해');
  expect(result).toMatchObject({state:'succeeded',finalText:'B가 이어서 끝냄'});
  expect(served.map(item=>item.connectionId)).toEqual([A,A,B]);
  // One run: the tool ran once, the account switch is a retry of that run, and the transcript went along.
  const runs=(await service.detail(session.id)).runs;
  expect(runs).toHaveLength(1);
  expect(await eventsOf(service,session.id,'tool.start')).toHaveLength(1);
  expect(await eventsOf(service,session.id,'run.retry')).toMatchObject([{change:'account',kind:'quota',connectionLabel:'Claude Team 5x · b@example.com',fromConnectionLabel:'Claude Max 20x · a@example.com'}]);
  // Opus rests on A for the Retry-After (≈ 4021 s); a refusal that does not say why is not held against A's other models.
  const until=service.balancer.restingUntil(A,'claude-opus-5-5');
  expect(service.balancer.restingUntil(A,'claude-sonnet-5-5')).toBe(0);
  expect(until).toBeGreaterThanOrEqual(started+4021_000);
  expect(until).toBeLessThan(Date.now()+4021_000+1000);
  // The next run goes to B straight away (A is cooling).
  await ask(service,session.id,'계속');
  expect(served.at(-1)!.connectionId).toBe(B);
 },30000);

 it('fails only when no account is left, and says so with the soonest recovery',async()=>{
  const {service,served}=await make((request,current)=>toolResults(request).length||current.connectionId===B?rateLimited(current.connectionId===A?4021:7200,'usage limit reached'):{tools:[{name:'list_dir',args:{path:'.'}}]},
   [account(A,'Claude Max 20x · a@example.com'),account(B,'Claude Team 5x · b@example.com')]);
  const session=await service.createSession({});
  const result=await ask(service,session.id,'목록');
  expect(result.state).toBe('failed');
  // A (tool turn, 429) → B (429) → nothing: the other Claude models share the spent accounts, so they are not tried.
  expect(served.map(item=>[item.connectionId,item.model])).toEqual([[A,'claude-opus-5-5'],[A,'claude-opus-5-5'],[B,'claude-opus-5-5']]);
  const run=(await service.detail(session.id)).runs.at(-1)!;
  expect(run.errorMessage).toMatch(/retry after 7200s/);
  expect(run.errorMessage).toMatch(/ KST/);
  expect(await eventsOf(service,session.id,'run.failover')).toEqual([]);
  // A new run while both rest: the one that recovers first (A, 4021 s) is tried, with a notice.
  served.length=0;
  await ask(service,session.id,'다시');
  expect(served[0]!.connectionId).toBe(A);
  expect(await eventsOf(service,session.id,'run.failover')).toMatchObject([{kind:'quota',text:expect.stringContaining('Claude Max 20x')}]);
 },30000);

 it('tries the nearest other model when a refusal does not say the account is used up',async()=>{
  const {service,served}=await make((_request,current)=>current.model==='claude-opus-5-5'?rateLimited():{text:'Sonnet이 이어서 끝냄'},
   [account(A,'Claude Max 20x · a@example.com'),account(B,'Claude Team 5x · b@example.com')]);
  const session=await service.createSession({});
  expect(await ask(service,session.id,'목록')).toMatchObject({state:'succeeded',finalText:'Sonnet이 이어서 끝냄'});
  // Both accounts refuse Opus first; only then a weaker model.
  expect(served.slice(0,2).map(item=>item.model)).toEqual(['claude-opus-5-5','claude-opus-5-5']);
  expect(new Set(served.slice(0,2).map(item=>item.connectionId))).toEqual(new Set([A,B]));
  expect(served.slice(2).map(item=>item.model)).toEqual(['claude-sonnet-5-5']);
 },30000);

 it('spreads new runs over the accounts by weight',async()=>{
  const {service,served}=await make(()=>({text:'ok'}),[account(A,'Claude Max 20x · a@example.com'),account(B,'Claude Team 5x · b@example.com')]);
  await service.balancer.update({mode:'weighted'});
  // Ten new conversations (no prompt cache to keep): 8 to Max 20x, 2 to Team 5x.
  for(let index=0;index<10;index++)await ask(service,(await service.createSession({})).id,'질문 '+index);
  const counts=[A,B].map(id=>served.filter(item=>item.connectionId===id).length);
  expect(counts).toEqual([8,2]);
  // /usages shows the same shares.
  const usages=(await service.sideCommand({message:'/usages',sessionId:(await service.createSession({})).id})).usages!;
  // (First-token times of the fake model differ by milliseconds; the latency factor's slack keeps that from moving the shares.)
  const [max,team]=usages.providers[0]!.accounts;
  expect(max!.share).toBeCloseTo(80,0);
  expect(team!.share).toBeCloseTo(20,0);
  // One conversation keeps the account of its last run (its transcript may still be cached there) while that account is good enough…
  const session=await service.createSession({});
  served.length=0;
  for(let index=0;index<4;index++)await ask(service,session.id,'이어서 '+index);
  expect(new Set(served.map(item=>item.connectionId)).size).toBe(1);
  // …and moves when it cannot serve (here: it cools down after a rate-limit error).
  const kept=served[0]!.connectionId;
  service.balancer.cooling.set(kept,Date.now()+60_000);
  await ask(service,session.id,'또');
  expect(served.at(-1)!.connectionId).not.toBe(kept);
 },30000);

 it('does not pile the main run and its sub-agents onto one account',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  let childCalls=0;
  const {service,served}=await make(request=>{
   if(isChild(request)){if(++childCalls===3)release();return {hold:gate,text:'child done'};}
   const results=toolResults(request);
   if(!results.length)return {tools:[1,2,3].map(index=>({name:'spawn_agent',args:{role:'task',task:'일 '+index,tier:'heavy'}}))};
   if(!results.some(item=>item.name==='wait_agent')){
    const ids=results.filter(item=>item.name==='spawn_agent').map(item=>/agent ([0-9a-f-]{36})/.exec(item.text)![1]!);
    return {tools:[{name:'wait_agent',args:{runIds:ids,timeoutMs:20000}}]};
   }
   return {text:'all done'};
  },[account(A,'Claude Max 20x · a@example.com'),account(B,'Claude Max 20x · b@example.com')]);
  await service.balancer.update({mode:'weighted'});
  const session=await service.createSession({});
  expect((await ask(service,session.id,'나눠서 해')).state).toBe('succeeded');
  const main=served.find(item=>!item.child)!.connectionId,children=served.filter(item=>item.child).map(item=>item.connectionId);
  expect(children).toHaveLength(3);
  // Four runs on two equal accounts at the same time: two each (before, all four went to one account).
  const all=[main,...children];
  expect([A,B].map(id=>all.filter(item=>item===id).length)).toEqual([2,2]);
 },30000);
});
