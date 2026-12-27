import {describe,expect,it} from 'vitest';
import {RateLimitFacts} from '@agent-os/contracts/rate-limit';
import {NativeModelUsage} from '@agent-os/contracts/native-stats';
import {readRateLimitFacts,rateLimitFactsOf} from '../../packages/providers/src/rate-limit-facts.ts';
import {classifyProviderError} from '../../packages/providers/src/provider-errors.ts';
import {classifyLimitText,classifyRateLimit,limitSentence,rateLimitFile,readRests,restText,type LimitContext} from '../../apps/control/src/rate-limits.ts';
import {RequestPacer} from '../../apps/control/src/request-pacer.ts';
import {AccountBalancer,accountTier,BalancerSettings} from '../../apps/control/src/native-account-balancer.ts';
import {availability} from '../../apps/control/src/native-subagent-models.ts';
import {modelUsage} from '../../apps/control/src/native-stats.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';

const now=Date.parse('2026-12-26T12:00:00Z'),opus='claude-opus-5-6',sonnet='claude-sonnet-5-6';
const seconds=(at:number)=>String(Math.round(at/1000));
/** The facts of one HTTP answer, as the provider worker reads them. */
const answer=(status:number,headers:Record<string,string>,body:unknown={type:'error',error:{type:'rate_limit_error',message:'Error'}})=>readRateLimitFacts(status,new Headers(headers),JSON.stringify(body),now);
const login:LimitContext={provider:'anthropic',login:true,model:opus},key:LimitContext={...login,login:false};
const anthropicBody=(code?:string,message='x')=>({type:'error',error:{type:'rate_limit_error',message,...code?{details:{error_code:code}}:{}}});

describe('rate limits: facts',()=>{
 it('keeps codes, times and allowlisted headers, never the body or another header',()=>{
  const facts=answer(429,{'retry-after':'12','x-should-retry':'true','anthropic-ratelimit-requests-remaining':'0','anthropic-ratelimit-requests-reset':'2026-12-26T12:00:20Z',
   authorization:'Bearer sk-ant-oat01-fixture-LEAK','set-cookie':'session=LEAK','request-id':'req_LEAK','anthropic-organization-id':'org-LEAK'},anthropicBody('ramp_limit_exceeded','prompt LEAK sk-ant-LEAK'));
  expect(facts).toEqual({at:now,status:429,retryAfterMs:12_000,errorCode:'ramp_limit_exceeded',errorType:'rate_limit_error',shouldRetry:true,headersSeen:true,
   headers:{'retry-after':'12','x-should-retry':'true','anthropic-ratelimit-requests-remaining':'0','anthropic-ratelimit-requests-reset':'2026-12-26T12:00:20Z'}});
  expect(JSON.stringify(facts)).not.toContain('LEAK');
  // A value that is no plain number, word or time is dropped; an HTTP date is a wait too.
  expect(answer(429,{'anthropic-ratelimit-unified-status':'<b>x</b>'}).headers).toEqual({});
  expect(answer(429,{'retry-after':new Date(now+30_000).toUTCString()}).retryAfterMs).toBe(30_000);
  expect(readRateLimitFacts(429,new Headers(),'<html>Too Many Requests</html>',now)).toEqual({at:now,status:429,headersSeen:true,headers:{}});
 });
 it('takes only a refusal\'s own facts, and builds them from the SDK\'s fields when no HTTP answer said it',()=>{
  const seen=answer(429,{'retry-after':'5'}),limited={errorMessage:'429: rate limited; Retry-After: 30 seconds',errorCode:'usage_limit_reached',errorBody:JSON.stringify({error:{type:'usage_limit_reached',resets_at:(now+3600_000)/1000}})};
  expect(rateLimitFactsOf(limited,classifyProviderError(limited),seen,now)).toBe(seen);
  expect(rateLimitFactsOf(limited,classifyProviderError(limited),undefined,now)).toMatchObject({status:429,headersSeen:false,errorCode:'usage_limit_reached',retryAfterMs:30_000,resetsAt:now+3600_000});
  const bad={errorMessage:'400 {"type":"error","error":{"type":"invalid_request_error","message":"x"}}'};
  expect(rateLimitFactsOf(bad,classifyProviderError(bad),seen,now)).toBeUndefined();
 });
 it('reads a reached spend cap as billing, both the 429 and the owner\'s own 400',()=>{
  expect(classifyProviderError({errorMessage:'429 '+JSON.stringify(anthropicBody('enforced_spend_limit_reached','You have reached your API usage limits'))})).toMatchObject({type:'billing_error',status:429});
  expect(classifyProviderError({errorMessage:'400 '+JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.'}})})).toMatchObject({type:'billing_error',status:400,reason:'spend limit reached'});
 });
});

describe('rate limits: classes',()=>{
 const reset=now+4*3600_000,unified=(claim:string,status='rejected')=>({'anthropic-ratelimit-unified-status':status,'anthropic-ratelimit-unified-representative-claim':claim,'anthropic-ratelimit-unified-reset':seconds(reset)});
 it.each<[string,RateLimitFacts,LimitContext,Record<string,unknown>]>([
  ['ramp limit',answer(429,{'retry-after':'7'},anthropicBody('ramp_limit_exceeded')),login,{kind:'burst',until:now+7000,confirmed:false}],
  ['a throttle without the plan\'s headers (sign-in)',answer(429,{}),login,{kind:'burst',confirmed:false}],
  ['per-minute limit of a key',answer(429,{'retry-after':'20','anthropic-ratelimit-requests-remaining':'0'}),key,{kind:'burst',until:now+20_000}],
  ['an empty bucket without retry-after: its own reset',answer(429,{'anthropic-ratelimit-input-tokens-remaining':'0','anthropic-ratelimit-input-tokens-reset':new Date(now+9000).toISOString()}),key,{kind:'burst',until:now+9000}],
  ['the plan allows it, still refused',answer(429,unified('five_hour','allowed')),login,{kind:'burst'}],
  ['5-hour window',answer(429,{...unified('five_hour'),'retry-after':'14400'}),login,{kind:'window',until:reset,confirmed:true}],
  ['weekly window',answer(429,unified('seven_day')),login,{kind:'window',until:reset,confirmed:true}],
  ['Opus limit',answer(429,unified('seven_day_opus')),login,{kind:'model',family:'opus',until:reset,confirmed:true}],
  ['team limit by its claim',answer(429,unified('team_seven_day')),login,{kind:'team',until:reset}],
  ['team limit by the message',answer(429,{'retry-after':'600'},anthropicBody(undefined,'Your team\'s shared weekly limit is reached')),login,{kind:'team',until:now+600_000}],
  ['spend cap',answer(429,{},anthropicBody('enforced_spend_limit_reached')),key,{kind:'spend',confirmed:false}],
  ['overload',answer(529,{'retry-after':'3'},{type:'error',error:{type:'overloaded_error',message:'Overloaded'}}),login,{kind:'overload'}],
  ['a bare 429 of a key',answer(429,{}),key,{kind:'unknown',confirmed:false}],
  ['an unexplained long wait is honoured but not called a burst',answer(429,{'retry-after':'3600'}),key,{kind:'unknown',until:now+3600_000}],
  ['ChatGPT usage limit',answer(429,{},{error:{type:'usage_limit_reached',plan_type:'plus',resets_at:reset/1000}}),{provider:'openai',login:true},{kind:'window',until:reset,confirmed:true}],
  ['ChatGPT usage limit by its headers',answer(429,{'x-codex-secondary-used-percent':'100','x-codex-secondary-reset-at':seconds(reset),'x-codex-primary-used-percent':'40'},{error:{type:'usage_limit_reached'}}),{provider:'openai',login:true},{kind:'window',until:reset}],
  ['OpenAI per-minute limit',answer(429,{},{error:{code:'rate_limit_exceeded',type:'tokens',message:'Please try again in 6s'}}),{provider:'openai',login:false},{kind:'burst'}],
  ['OpenAI without credit',answer(429,{},{error:{code:'insufficient_quota',type:'insufficient_quota'}}),{provider:'openai',login:false},{kind:'spend'}],
  ['Gemini per minute',answer(429,{},{error:{code:429,status:'RESOURCE_EXHAUSTED',details:[{violations:[{quotaId:'GenerateRequestsPerMinutePerProjectPerModel-FreeTier'}]},{retryDelay:'31s'}]}}),{provider:'google',login:false,model:'gemini-4-neon'},{kind:'burst',until:now+31_000}],
  ['Gemini per day',answer(429,{},{error:{code:429,status:'RESOURCE_EXHAUSTED',details:[{violations:[{quotaId:'GenerateRequestsPerDayPerProjectPerModel-FreeTier'}]}]}}),{provider:'google',login:false,model:'gemini-4-neon'},{kind:'model',family:'gemini-4-neon'}],
  ['Gemini that says neither',answer(429,{},{error:{code:429,status:'RESOURCE_EXHAUSTED'}}),{provider:'google',login:true},{kind:'unknown'}],
 ])('%s',(_name,facts,context,expected)=>{expect(classifyRateLimit(facts,context)).toMatchObject(expected);});

 it('falls back to the fixed words of a text without facts',()=>{
  const text=(message:string,code?:string,model=opus)=>classifyLimitText(message,code,{model},now);
  expect(text('rate_limit_error (429): rate limited (retry after 30s)','rate_limited')).toEqual({kind:'burst',confirmed:false,until:now+30_000});
  expect(text('rate_limit_error (429): rate limited')).toEqual({kind:'unknown',confirmed:false});
  expect(text('429 rate_limit_error: usage limit reached')).toMatchObject({kind:'window',confirmed:false});
  expect(text('weekly quota exhausted')).toMatchObject({kind:'window',confirmed:true});
  expect(text('429 quota exhausted',undefined,'claude-fable-5-6')).toMatchObject({kind:'model',family:'fable'});
  expect(text('rate_limit_error (429): quota or rate limit exhausted (RESOURCE_EXHAUSTED)')).toMatchObject({kind:'unknown'});
  expect(text('billing_error (400): credit balance too low')).toMatchObject({kind:'spend'});
 });
 it('says the kind, the model and the time in Korean, and never calls a burst a used-up allowance',()=>{
  const line=restText({kind:'burst',model:opus,until:now+12_000},now);
  expect(line).toBe('Opus 5.6 순간 요청 제한 → 오후 09:00:12까지 잠시 쉼 (사용량 소진 아님)');
  expect(restText({kind:'model',family:'opus',until:now+30*3600_000},now)).toMatch(/^Opus 모델 한도 소진 → 12\. 28\. .+까지 이 모델만 쉼$/);
  expect(restText({kind:'team',until:now+3600_000},now)).toContain('팀 공용 한도 소진');
  expect(limitSentence({kind:'burst',confirmed:false,until:now+7000},{provider:'Anthropic',model:opus,now})).toBe('Anthropic Opus 5.6 순간 요청 제한 — 짧은 시간에 요청이 몰렸습니다. 사용량을 다 쓴 것은 아니며 7초 뒤 다시 시도하면 됩니다.');
 });
 it('keeps the class with the usage record, which an older reader still accepts',()=>{
  const facts=answer(429,{},anthropicBody('ramp_limit_exceeded'));
  const usage=modelUsage({source:'title',connectionId:'a',model:opus,message:{provider:'anthropic',stopReason:'error',errorMessage:'rate_limit_error (429): rate limited',rateLimit:facts}});
  expect(usage).toMatchObject({errorCode:'provider_rate_limited',rateLimit:{kind:'burst',errorCode:'ramp_limit_exceeded'}});
  // A record of a newer version with a class this one does not know loses only that field.
  expect(NativeModelUsage.parse({...usage,rateLimit:{...facts,kind:'new-kind'}}).rateLimit).toBeUndefined();
 });
});

const account=(id:string,methodId='oauth'):RouterConnection=>({id,providerId:'anthropic',methodId,status:'configured',models:[{id:opus},{id:sonnet}]});
describe('rate limits: what rests',()=>{
 const make=(store?:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>})=>{const clock={now},balancer=new AccountBalancer({now:()=>clock.now,random:()=>0.5,...store?{store}:{}});return {clock,balancer};};
 const report={model:opus,provider:'anthropic',login:true,fallbackMs:15*60_000};
 it('grows an own wait only when the limit is met again after it, and starts over after a success',()=>{
  const {clock,balancer}=make(),burst=()=>balancer.limited('a',{...report,facts:{...answer(429,{}),at:clock.now}}).waitMs;
  expect(burst()).toBe(2000);
  // Nine more requests that were already on their way: the same burst.
  for(let index=0;index<9;index++)expect(burst()).toBeLessThanOrEqual(2000);
  const waits:number[]=[];
  for(let index=0;index<6;index++){clock.now=balancer.restingUntil('a',opus)+1;waits.push(burst());}
  expect(waits).toEqual([4000,8000,16_000,32_000,60_000,60_000]);
  expect(balancer.restingUntil('a',sonnet)).toBe(0);
  clock.now=balancer.restingUntil('a',opus)+1;
  balancer.observe({connectionId:'a',model:opus,stopReason:'stop',durationMs:0});
  expect(burst()).toBe(2000);
 });
 it('rests an unexplained refusal 30 s first, then longer, and never past 15 minutes on its own',()=>{
  const {clock,balancer}=make(),waits:number[]=[];
  for(let index=0;index<7;index++){waits.push(balancer.limited('a',{...report,message:'rate_limit_error (429): rate limited'}).waitMs/1000);clock.now=balancer.restingUntil('a',opus)+1;}
  expect(waits).toEqual([30,60,120,240,480,900,900]);
 });
 it('an answer to a request sent before the refusal does not end the rest; one sent after it does',()=>{
  const {clock,balancer}=make();
  balancer.limited('a',{...report,facts:answer(429,{'retry-after':'60'})});
  clock.now+=5000;
  balancer.observe({connectionId:'a',model:opus,stopReason:'stop',durationMs:20_000});
  expect(balancer.restingUntil('a',opus)).toBe(now+60_000);
  balancer.observe({connectionId:'a',model:opus,stopReason:'toolUse',durationMs:1000});
  expect(balancer.restingUntil('a',opus)).toBe(0);
 });
 it('a burst is no evidence for a paid key; a reported spent window is',async()=>{
  const {balancer}=make(),list=[account('a'),account('key','api-key')];
  balancer.limited('a',{...report,facts:answer(429,{'retry-after':'60'})});
  expect(balancer.quotaConfirmed(list[0]!,opus)).toBe(false);
  expect((await balancer.weigh(list,{connectionId:'key',model:opus,billingRoute:'api'})).accounts.map(row=>row.connectionId)).toEqual(['key']);
  expect(await balancer.other(list,{connectionId:'a',model:opus},'a')).toBeNull();
  balancer.limited('a',{...report,facts:answer(429,{'anthropic-ratelimit-unified-status':'rejected','anthropic-ratelimit-unified-representative-claim':'five_hour','anthropic-ratelimit-unified-reset':seconds(now+3600_000)})});
  expect(balancer.quotaConfirmed(list[0]!,sonnet)).toBe(true);
 });
 it('a burst of seconds is no reason to give a new sub-agent another model',()=>{
  const {balancer}=make(),item=account('a'),settings=BalancerSettings.parse({}),open=(model:string)=>availability(choice=>balancer.weighWith(settings,[item],choice).accounts).open({connectionId:'a',model,billing:accountTier(item)} as never);
  balancer.limited('a',{...report,facts:answer(429,{'retry-after':'20'})});
  expect(balancer.weighWith(settings,[item],{connectionId:'a',model:opus}).accounts[0]).toMatchObject({blocked:'cooling',brief:true});
  expect(open(opus)).toBe(true);
  balancer.limited('a',{...report,model:sonnet,message:'rate_limit_error (429): rate limited'});
  expect(open(sonnet)).toBe(false);
 });
 it('a newer reading that shows room lifts a spent window (a bigger plan, a reset by the provider)',async()=>{
  const {clock,balancer}=make(),item=account('a');
  balancer.limited('a',{...report,facts:answer(429,{'anthropic-ratelimit-unified-status':'rejected','anthropic-ratelimit-unified-representative-claim':'seven_day','anthropic-ratelimit-unified-reset':seconds(now+5*86400_000)})});
  expect((await balancer.weigh([item],{connectionId:'a',model:opus})).accounts[0]!.blocked).toBe('cooling');
  clock.now+=10*60_000;
  item.account={state:'ok',usage:{checkedAt:new Date(clock.now-1000).toISOString(),sevenDay:{usedPercent:3,resetsAt:(now+5*86400_000)/1000}}} as RouterConnection['account'];
  expect((await balancer.weigh([item],{connectionId:'a',model:opus})).accounts[0]!.blocked).toBeNull();
 });
 it('two generations share the rests; damage, an unknown class and an unknown format are read safely',async()=>{
  const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  const old=make(store),next=make(store),weigh=async(side:typeof old,model=opus)=>{side.clock.now+=1100;return (await side.balancer.weigh([account('a')],{connectionId:'a',model})).accounts[0]!;};
  old.balancer.limited('a',{...report,facts:answer(429,{'retry-after':'120'})});
  await old.balancer.limits.settled();
  expect(await weigh(next)).toMatchObject({blocked:'cooling',recoverAt:now+120_000});
  expect((await weigh(next)).why).toContain('순간 요청 제한');
  expect((await weigh(next,sonnet)).blocked).toBeNull();
  // The new generation adds one of its own; the old one's row stays, and a success seen by one side ends it for both.
  next.balancer.limited('b',{...report,facts:answer(429,{'retry-after':'120'})});
  await next.balancer.limits.settled();
  expect(readRests(files.get(rateLimitFile),now).size).toBe(2);
  next.balancer.observe({connectionId:'a',model:opus,stopReason:'stop',durationMs:0});
  await next.balancer.limits.settled();
  expect((await weigh(old)).blocked).toBeNull();
  for(const damaged of ['{','null','[]','{"v":9,"rests":"x"}','{"rests":[1,{"key":"a"}]}']){
   files.set(rateLimitFile,damaged);
   expect((await weigh(make(store))).blocked).toBeNull();
  }
  files.set(rateLimitFile,JSON.stringify({v:2,rests:[{key:'a#'+opus,connectionId:'a',kind:'lunar',at:now,until:now+60_000,strikes:1,confirmed:false,extra:1}]}));
  expect(await weigh(make(store))).toMatchObject({blocked:'cooling',why:expect.stringContaining('원인 미상')});
 });
});

describe('rate limits: spacing',()=>{
 it('spaces nothing before a burst, one by one after it, and closes the gap with successes',async()=>{
  const pacer=new RequestPacer(),started=Date.now(),leave=await Promise.all(Array.from({length:10},()=>pacer.enter('a',opus)));
  expect(Date.now()-started).toBeLessThan(200);
  expect(pacer.concurrent('a',opus)).toBe(10);
  for(const done of leave)done();
  expect(pacer.concurrent('a',opus)).toBe(0);
  const until=Date.now()+300;
  for(let index=0;index<10;index++)pacer.burst('a',opus,until);
  expect(pacer.gap('a',opus)).toBe(2000);
  const at:number[]=[];
  await Promise.all([0,1].map(async()=>{const done=await pacer.enter('a',opus);at.push(Date.now());done();}));
  expect(at[0]!).toBeGreaterThanOrEqual(until-5);
  expect(at[1]!-at[0]!).toBeGreaterThanOrEqual(1900);
  // Another model of the account is not held back.
  const other=Date.now();(await pacer.enter('a',sonnet))();expect(Date.now()-other).toBeLessThan(100);
  // Requests that already queue go sooner as the ones before them succeed, not at the time they were first given.
  const queued=Promise.all([0,1,2].map(()=>pacer.enter('a',opus))),from=Date.now();
  for(let index=0;index<3;index++)pacer.success('a',opus);
  for(const done of await queued)done();
  expect(Date.now()-from).toBeLessThan(1500);
  pacer.success('a',opus);
  expect(pacer.gap('a',opus)).toBe(0);
 });
 it('widens after another burst, eases a ramp limit at most once a minute, and stops waiting when the run is cancelled',async()=>{
  const clock={now},pacer=new RequestPacer(()=>clock.now);
  pacer.burst('a',opus,now+1000,true);
  clock.now+=2000;pacer.success('a',opus);pacer.success('a',opus);
  expect(pacer.gap('a',opus)).toBe(2000);
  clock.now+=60_000;pacer.success('a',opus);pacer.success('a',opus);
  expect(pacer.gap('a',opus)).toBe(1000);
  pacer.burst('a',opus,clock.now+60_000);
  expect(pacer.gap('a',opus)).toBe(2000);
  const controller=new AbortController(),waiting=pacer.enter('a',opus,controller.signal);
  controller.abort(new Error('취소됨'));
  await expect(waiting).rejects.toThrow('취소됨');
  expect(pacer.concurrent('a',opus)).toBe(0);
 });
});
