import {mkdir} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelSpec,ModelStreamRequest} from '@agent-os/contracts';
import type {z} from 'zod';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

/*
 * What a run does with each kind of 429 / 529 (docs/rate-limits.md), with a fake provider that answers what the provider worker hands
 * to Control: the worker's failure text and code, and the facts beside it. Only the service is used, so this file also runs on a
 * version without the feature (where it fails).
 */
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222',KEY='55555555-5555-4555-8555-555555555555';
const opus='claude-opus-5-5',sonnet='claude-sonnet-5-5';
const spec=(id:string,name:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name,provider:'anthropic',api:'anthropic-messages',reasoning:true});
const claude=[spec('claude-haiku-5-5','Claude Haiku 5.5'),spec(sonnet,'Claude Sonnet 5.5'),spec(opus,'Claude Opus 5.5')];
const connection=(id:string,methodId='oauth'):RouterConnection=>({id,label:methodId==='oauth'?'Claude '+id[0]:'API key',providerId:'anthropic',methodId,status:'configured',models:claude.map(({id:model,name})=>({id:model,name}))});
type Facts=Record<string,unknown>;
type Answer=Turn|{refuse:Facts;/** How long the provider takes to refuse. */afterMs?:number};
const unified=(claim:string,resetAt:number,status='rejected')=>({'anthropic-ratelimit-unified-status':status,'anthropic-ratelimit-unified-representative-claim':claim,'anthropic-ratelimit-unified-reset':String(Math.round(resetAt/1000))});
const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');

describe('runs and provider rate limits',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(decide:(request:ModelStreamRequest,served:{connectionId:string;model:string},call:number)=>Answer,{accounts=[connection(A)],fallbacks=[]}:{accounts?:RouterConnection[];fallbacks?:{connectionId:string;model:string}[]}={}){
  const served:{connectionId:string;model:string;at:number;refused:boolean;child:boolean}[]=[];
  // Per request: several may be under way at once.
  const refusals=new WeakMap<ModelStreamRequest,Facts>();
  let current={connectionId:'',model:''};
  const base=scriptedModel(request=>{
   const answer=decide(request,current,served.length-1);
   if(!('refuse' in answer))return answer;
   const refusal:Facts={at:Date.now(),status:429,headers:{},headersSeen:true,...answer.refuse};
   refusals.set(request,refusal);
   served.at(-1)!.refused=true;
   const overloaded=refusal.status===529;
   return {...answer.afterMs?{hold:delay(answer.afterMs)}:{},fail:overloaded?{message:'overloaded_error (529): overloaded',code:'overloaded'}:{message:'rate_limit_error (429): rate limited',code:'rate_limited'}};
  },claude);
  const api:NativeModels={
   connections:async()=>({items:accounts}),models:async()=>({items:claude}),
   async *streamApproved(connectionId,modelId,request,authority,limit){
    current={connectionId,model:modelId};
    if(!systemPromptOf(request).startsWith('You write the title'))served.push({...current,at:Date.now(),refused:false,child:isChild(request)});
    for await(const event of base.api.streamApproved(connectionId,modelId,request,authority,limit)){const refusal=refusals.get(request);yield event.type==='error'&&refusal?{...event,error:{...event.error as object,rateLimit:refusal}} as typeof event:event;}
   },
  };
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{backoffMs:[0]}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId:A,model:opus,restrictToWorkspace:false,fallbacks});
  const session=await service.createSession({});
  const ask=async(message:string)=>service.completion((await service.submit(session.id,{message,idempotencyKey:message})).runId,AbortSignal.timeout(60_000));
  const eventsOf=async(type:string)=>(await service.detail(session.id)).events.filter(event=>event.type===type).map(event=>event.payload);
  const usable=async(connectionId:string,model:string)=>(await service.balancer.weigh(accounts,{connectionId,model})).accounts.find(row=>row.connectionId===connectionId)!;
  return {service,served,session,ask,eventsOf,usable};
 }

 it('burst: sends the same request again after exactly the provider\'s wait, on the same account, and never calls the allowance used up',async()=>{
  const {served,session,ask,eventsOf,usable}=await make((_request,_served,call)=>call===0?{refuse:{retryAfterMs:1200,errorCode:'ramp_limit_exceeded'}}:{text:'됐습니다'},{accounts:[connection(A),connection(KEY,'api-key')],fallbacks:[{connectionId:KEY,model:opus}]});
  expect(await ask('안녕')).toMatchObject({state:'succeeded',finalText:'됐습니다'});
  expect(served.map(item=>[item.connectionId,item.model])).toEqual([[A,opus],[A,opus]]);
  const waited=served[1]!.at-served[0]!.at;
  expect(waited).toBeGreaterThanOrEqual(1190);expect(waited).toBeLessThan(4000);
  const retries=await eventsOf('run.retry');
  expect(retries).toMatchObject([{change:'retry',kind:'burst',model:opus}]);
  expect(String(retries[0]!.reason)).toContain('사용량 소진 아님');
  expect(await eventsOf('run.failover')).toEqual([]);
  // The answer after the wait ends the rest.
  expect(await usable(A,opus)).toMatchObject({blocked:null});
  // The facts are in the journal's usage record; the transcript has none of them.
  const rows=await f.db.sql`SELECT payload FROM native_events WHERE session_id=${session.id} AND type='model.usage' ORDER BY seq`;
  expect(rows.map(row=>(row.payload as {rateLimit?:unknown}).rateLimit).filter(Boolean)).toMatchObject([{kind:'burst',status:429,retryAfterMs:1200,errorCode:'ramp_limit_exceeded',route:'login',concurrent:1}]);
 },60000);

 it('burst: without a wait from the provider a short one of ours, only for that model on that account',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const {served,ask,usable}=await make((_request,_served,call)=>call===0?{refuse:{}}:{hold:gate,text:'됐습니다'});
  const answer=ask('안녕');
  await expect.poll(()=>served[0]?.refused,{timeout:20_000}).toBe(true);
  await expect.poll(async()=>(await usable(A,opus)).blocked,{timeout:5000}).toBe('cooling');
  const row=await usable(A,opus);
  expect(row.recoverAt!-Date.now()).toBeLessThan(3000);
  expect(row.why).toMatch(/Opus 5\.5 순간 요청 제한 → .+까지/);
  expect((await usable(A,sonnet)).blocked).toBeNull();
  release();
  expect(await answer).toMatchObject({state:'succeeded'});
  expect(served.map(item=>item.connectionId)).toEqual([A,A]);
 },60000);

 it('burst that goes on: another sign-in after the waits, never the pay-per-use key the owner allowed',async()=>{
  const {served,ask,eventsOf}=await make((_request,current)=>current.connectionId===A?{refuse:{retryAfterMs:20}}:{text:'다른 구독이 끝냄'},{accounts:[connection(A),connection(B),connection(KEY,'api-key')],fallbacks:[{connectionId:KEY,model:opus}]});
  const result=await ask('안녕');
  expect(result).toMatchObject({state:'succeeded',finalText:'다른 구독이 끝냄'});
  const first=served.findIndex(item=>item.connectionId===B);
  // Whichever sign-in was asked first, the refusing one gets its waits before the run moves.
  if(served[0]!.connectionId===A)expect(first).toBe(4);
  expect(served.some(item=>item.connectionId===KEY)).toBe(false);
  if(served[0]!.connectionId===A)expect((await eventsOf('run.retry')).at(-1)).toMatchObject({change:'account',kind:'burst'});
 },60000);

 it('burst with a single sign-in: gives up after its bounded waits without the allowed key, and says what it was',async()=>{
  const {served,ask}=await make(()=>({refuse:{retryAfterMs:1}}),{accounts:[connection(A),connection(KEY,'api-key')],fallbacks:[{connectionId:KEY,model:opus}]});
  const pace=services.at(-1)!.balancer as unknown as {limits?:{pacer:{enter:unknown}}};
  // The spacing has its own test; here only the bounds matter.
  if(pace.limits)pace.limits.pacer.enter=async()=>()=>undefined;
  const result=await ask('안녕');
  expect(result.state).toBe('failed');
  expect(served.every(item=>item.connectionId===A)).toBe(true);
  expect(served).toHaveLength(9);
  expect(result.errorMessage).toContain('순간 요청 제한');
  expect(result.errorMessage).toContain('다 쓴 것은 아니');
 },60000);

 it('model family limit: only that family rests, until the reported reset',async()=>{
  const reset=Date.now()+3*3600_000;
  const {served,ask,usable}=await make((_request,current)=>current.model===opus?{refuse:{headers:unified('seven_day_opus',reset)}}:{text:'소네트'},{fallbacks:[{connectionId:A,model:sonnet}]});
  expect(await ask('안녕')).toMatchObject({state:'succeeded',finalText:'소네트'});
  expect(served.map(item=>[item.connectionId,item.model])).toEqual([[A,opus],[A,sonnet]]);
  const row=await usable(A,opus);
  expect(row.blocked).toBe('cooling');
  expect(Math.abs(row.recoverAt!-reset)).toBeLessThan(1500);
  expect(row.why).toMatch(/Opus 모델 한도 소진/);
  expect(await usable(A,sonnet)).toMatchObject({blocked:null});
  expect((await usable(A,sonnet)).why).toContain('Opus 모델 한도 소진');
 },60000);

 it('spent window: the whole account rests until the reported reset',async()=>{
  const reset=Date.now()+5*3600_000;
  const {served,ask,usable}=await make((_request,current)=>current.connectionId===A?{refuse:{headers:unified('five_hour',reset),retryAfterMs:reset-Date.now()}}:{text:'B'},{accounts:[connection(A),connection(B)]});
  expect(await ask('안녕')).toMatchObject({state:'succeeded'});
  if(served[0]!.connectionId!==A)await ask('또');
  for(const model of [opus,sonnet]){
   const row=await usable(A,model);
   expect(row.blocked).toBe('cooling');expect(Math.abs(row.recoverAt!-reset)).toBeLessThan(1500);
   expect(row.why).toContain('계정 사용량 한도 소진');
  }
  // One refusal is enough: nothing was waited out on A.
  expect(served.filter(item=>item.connectionId===A&&item.refused)).toHaveLength(1);
 },60000);

 it('team limit and spend cap: named as such, and a spend cap is not tried again',async()=>{
  const team=await make(()=>({refuse:{hint:'team',retryAfterMs:7200_000}}));
  const shared=await team.ask('안녕');
  expect(shared).toMatchObject({state:'failed'});
  expect(shared.errorMessage).toContain('팀 공용 한도');
  expect((await team.usable(A,sonnet)).why).toContain('팀 공용 한도 소진');
  const spend=await make(()=>({refuse:{errorCode:'enforced_spend_limit_reached'}}));
  const capped=await spend.ask('안녕');
  expect(capped).toMatchObject({state:'failed'});
  expect(capped.errorMessage).toContain('지출 한도');
  expect(spend.served).toHaveLength(1);
 },60000);

 it('overload: a transient failure of the provider; the account does not rest',async()=>{
  const {served,ask,eventsOf,usable}=await make((_request,_served,call)=>call<2?{refuse:{status:529,errorType:'overloaded_error',retryAfterMs:300}}:{text:'됐습니다'});
  expect(await ask('안녕')).toMatchObject({state:'succeeded'});
  expect(served).toHaveLength(3);
  expect(served[1]!.at-served[0]!.at).toBeGreaterThanOrEqual(290);
  expect(await eventsOf('run.retry')).toMatchObject([{kind:'transient',change:'retry'},{kind:'transient',change:'retry'}]);
  expect((await usable(A,opus)).blocked).toBeNull();
 },60000);

 it('unknown 429: a short first rest for that model, not fifteen minutes for the account',async()=>{
  // An answer that says nothing but 429, not known to be a throttle: the refusal came inside a stream, so missing headers prove nothing.
  const {ask,usable}=await make((_request,current)=>current.connectionId===A?{refuse:{headersSeen:false}}:{text:'B'},{accounts:[connection(A),connection(B)]});
  for(const text of ['하나','둘','셋'])expect(await ask(text)).toMatchObject({state:'succeeded'});
  const row=await usable(A,opus);
  expect(row.blocked).toBe('cooling');
  expect(row.recoverAt!-Date.now()).toBeLessThanOrEqual(30_000);
  expect((await usable(A,sonnet)).blocked).toBeNull();
 },60000);

 it('ten children started together: a burst limit holds them back a moment, then all finish on the account without a step of their ladders',async()=>{
  // The provider lets three requests in per second and answers the rest with a burst refusal.
  const let_in:number[]=[];
  const {served,ask,session,service}=await make(request=>{
   if(isChild(request)){
    const now=Date.now();
    if(let_in.filter(at=>now-at<1000).length>=3)return {refuse:{retryAfterMs:1000},afterMs:200};
    let_in.push(now);
    return {hold:delay(200),text:'child done'};
   }
   const results=toolResults(request);
   if(!results.length)return {tools:Array.from({length:10},(_,index)=>({name:'spawn_agent',args:{role:'task',task:'일 '+index,tier:'heavy'}}))};
   const ids=results.filter(item=>item.name==='spawn_agent').map(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]).filter((id):id is string=>!!id);
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:ids,timeoutMs:50000}}]};
   return {text:'all done'};
  },{accounts:[connection(A),connection(KEY,'api-key')],fallbacks:[{connectionId:KEY,model:opus}]});
  expect(await ask('나눠서 해')).toMatchObject({state:'succeeded'});
  const children=served.filter(item=>item.child);
  expect(children.filter(item=>!item.refused)).toHaveLength(10);
  expect(children.every(item=>item.connectionId===A&&item.model===opus)).toBe(true);
  // Spaced after the first refusals: each child is refused at most about once, not again and again.
  expect(children.filter(item=>item.refused).length).toBeLessThanOrEqual(10);
  const retries=(await service.detail(session.id)).events.filter(event=>event.type==='run.retry').map(event=>event.payload);
  expect(retries.length).toBeGreaterThan(0);
  expect(retries.every(item=>item.kind==='burst'&&item.change==='retry')).toBe(true);
  // Each refusal is on record with the company it was in: they were on their way together.
  const rows=await f.db.sql`SELECT payload FROM native_events WHERE type='model.usage' ORDER BY seq`;
  const refused=rows.map(row=>(row.payload as {rateLimit?:{kind:string;concurrent:number}}).rateLimit).filter(item=>!!item);
  expect(refused).toHaveLength(children.filter(item=>item.refused).length);
  expect(Math.max(...refused.map(item=>item.concurrent))).toBeGreaterThan(1);
 },90000);

 it('without a burst nothing is spaced',async()=>{
  const {served,ask}=await make(request=>{
   if(isChild(request))return {text:'child done'};
   const results=toolResults(request);
   if(!results.length)return {tools:Array.from({length:6},(_,index)=>({name:'spawn_agent',args:{role:'task',task:'일 '+index,tier:'heavy'}}))};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:results.map(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]).filter((id):id is string=>!!id),timeoutMs:20000}}]};
   return {text:'all done'};
  });
  expect(await ask('나눠서 해')).toMatchObject({state:'succeeded'});
  const at=served.filter(item=>item.child).map(item=>item.at);
  expect(at).toHaveLength(6);
  expect(Math.max(...at)-Math.min(...at)).toBeLessThan(2000);
 },60000);
});
