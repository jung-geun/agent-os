import {describe,expect,it} from 'vitest';
import {AccountBalancer,accountTier} from '../../apps/control/src/native-account-balancer.ts';
import {fallbackChain,NativeFailover,type FailoverHost,type FailoverRun} from '../../apps/control/src/native-failover.ts';
import {billingNote,defaultSubagentModels,pickChildModel} from '../../apps/control/src/native-subagent-models.ts';
import {spentWindows,type RouterConnection} from '../../apps/control/src/native-model-router.ts';

const now=Date.now();
const window=(usedPercent:number,reset=600)=>({usedPercent,resetsAt:(now+reset*1000)/1000});
const reading=(windows:Record<string,ReturnType<typeof window>>,status?:string)=>({usage:{checkedAt:new Date(now-1000).toISOString(),...windows,...status?{status}:{}}});
const account=(id:string,providerId:string,methodId:string,models:string[],account?:RouterConnection['account']):RouterConnection=>({id,providerId,methodId,status:'configured',models:models.map(id=>({id})),...account?{account}:{}});

function router(list:RouterConnection[],target:{connectionId:string;model:string},permission:boolean,hooks:Pick<FailoverHost,'refreshQuota'|'childAllowsApi'>={}){
 const cooling=new Map<string,number>(),accounts=new AccountBalancer({now:()=>now,cooling}),events:Record<string,unknown>[]=[];
 const failover=new NativeFailover({connections:async()=>list,fallbacks:()=>permission?[target]:undefined,binding:async()=>null,defaultBinding:()=>null,emit:async(_run,_type,payload)=>events.push(payload),cooling,coolingMs:60000,accounts,compact:()=>false,...hooks});
 return {accounts,failover,events};
}
const run=(connectionId:string,model:string):FailoverRun=>({id:'run',sessionId:'session',parentId:null,role:'main',requested:{connectionId,model},controller:new AbortController(),cancelled:false,shuttingDown:false,closing:false});

describe('native quota routing (offline mixed providers)',()=>{
 it.each(['drain','weighted','priority'] as const)('%s requires permission and live evidence, not a cooldown, weight or failed reading',async mode=>{
  for(const [provider,model] of [['openai','gpt-6.2-sol'],['google','gemini-3.8-flash'],['anthropic','claude-sonnet-5-5']] as const){
   const a=account('a',provider,'oauth',[model],reading({fiveHour:window(100)}));
   const b=account('b',provider,'oauth',[model]);
   const key=account('key',provider,'api-key',[model]);
   const target={connectionId:key.id,model};
   const list=[key,a,b];
   const {accounts,failover,events}=router(list,target,true);
   await accounts.update({mode});
   expect((await accounts.pick(list,{connectionId:a.id,model}))?.connection.id).toBe('b');
   expect((await accounts.pick(list,target))?.connection.id).toBe('key');
   await accounts.update({weights:{b:0}});
   accounts.cool('b','429 too many requests',60000,model,'provider_rate_limited');
   for(const evidence of [undefined,reading({fiveHour:window(99)}),reading({fiveHour:window(100)},'error'),reading({fiveHour:window(100,-1)})]){
    if(evidence)b.account=evidence;else delete b.account;
    const attempt=run(a.id,model);
    await failover.prepare(attempt);
    expect(attempt.requested?.connectionId).toBe('a');
    expect(await accounts.other(list,attempt.requested!,'a')).toBeNull();
   }
   b.account=reading({fiveHour:window(100)});
   const without=run(a.id,model);
   await router(list,target,false).failover.prepare(without);
   expect(without.requested?.connectionId).toBe('a');
   const withPermission=run(a.id,model);
   await failover.prepare(withPermission);
   expect(withPermission.requested).toEqual(target);
   expect(events).toMatchObject([{kind:'quota',reason:expect.stringContaining('소진 확인')}]);
   const pinned=run(a.id,model);
   pinned.requested={...pinned.requested!,pinned:true,pinnedBilling:accountTier(a)};
   expect(await failover.recover(pinned,{state:'failed',errorCode:'rate_limited',errorMessage:'weekly quota exhausted'})).toBe(false);
  }
 });

 it('applies family-specific windows and cooling only to Fable; shared windows apply to Opus too',async()=>{
  const fable='claude-fable-5-6',opus='claude-opus-5-5';
  const a=account('a','anthropic','oauth',[fable,opus],reading({sevenDayFable:window(100),sevenDay:window(12)}));
  const {accounts}=router([a],{connectionId:a.id,model:opus},false);
  expect(await accounts.servable([a],{connectionId:a.id,model:fable})).toBe(false);
  expect(await accounts.servable([a],{connectionId:a.id,model:opus})).toBe(true);
  accounts.cool(a.id,'429 Fable quota exhausted',60000,fable,'rate_limited');
  expect(accounts.quotaConfirmed(a,opus)).toBe(false);
  expect(await accounts.servable([a],{connectionId:a.id,model:opus})).toBe(true);
  a.account=reading({seven_day_fable:window(100),fiveHour:window(100)});
  expect(spentWindows(a,fable,now)).toHaveLength(2);
  expect(spentWindows(a,opus,now)).toHaveLength(1);
  expect(await accounts.servable([a],{connectionId:a.id,model:opus})).toBe(false);
 });
 it('uses refreshed evidence on the initial pick and does not override a child API prohibition',async()=>{
  const model='claude-sonnet-5-5';
  const sub=account('sub','anthropic','oauth',[model]);
  const key=account('key','anthropic','api-key',[model]);
  const target={connectionId:key.id,model};
  const {failover}=router([sub,key],target,true,{
   refreshQuota:async()=>{sub.account=reading({fiveHour:window(100)});return true;},
   childAllowsApi:async()=>false,
  });
  const child={...run(sub.id,model),role:'task' as const};
  await failover.prepare(child);
  expect(child.requested?.connectionId).toBe(sub.id);
  const main=run(sub.id,model);
  await failover.prepare(main);
  expect(main.requested).toEqual(target);
 });

 it('never extends a confirmed limit with a longer generic cooldown',()=>{
  const model='claude-sonnet-5-5',sub=account('sub','anthropic','oauth',[model]);
  let at=now;
  const accounts=new AccountBalancer({now:()=>at});
  accounts.cool(sub.id,'429 too many requests; Retry-After: 3600',60000,model,'provider_rate_limited');
  accounts.cool(sub.id,'weekly quota exhausted',60000,model,'provider_rate_limited');
  expect(accounts.quotaConfirmed(sub,model)).toBe(true);
  at+=61000;
  expect(accounts.quotaConfirmed(sub,model)).toBe(false);
 });

 it('picks subscribed Opus before paid Fable for a named automatic model',()=>{
  const fable='claude-fable-5-6',opus='claude-opus-5-5';
  const sub=account('sub','anthropic','oauth',[fable,opus],reading({sevenDayFable:window(100)}));
  const key=account('key','anthropic','api-key',[fable]);
  const picked=pickChildModel([sub,key],{own:sub,model:fable,tier:'frontier',setting:defaultSubagentModels,open:candidate=>candidate.connectionId===key.id||candidate.model===opus,load:new Map(),rotation:new Map()});
  expect(picked?.binding).toEqual({connectionId:sub.id,model:opus});
  expect(billingNote(picked!)).toContain('Fable 사용량 한도 소진 확인');
 });

});

describe('automatic fallback and billing kinds',()=>{
 const sonnet='claude-sonnet-5-6',gpt='gpt-6.2-sol';
 const start={connectionId:'broken',model:sonnet};
 it('keeps API-key installs falling back between their keys',()=>{
  const list=[account('broken','anthropic','api-key',[sonnet]),account('other','anthropic','api-key',[sonnet,'claude-opus-5-6']),account('cross','openai','api-key',[gpt])];
  expect(fallbackChain(list,start).map(item=>item.connectionId)).toContain('cross');
 });
 it('never adds another provider\'s paid key while a sign-in is connected',()=>{
  const list=[account('broken','anthropic','oauth',[sonnet]),account('paid','openai','api-key',[gpt])];
  expect(fallbackChain(list,start)).toEqual([]);
 });
 it('a run already on a key stays allowed to use another key of the same provider',()=>{
  const list=[account('broken','anthropic','api-key',[sonnet]),account('key2','anthropic','api-key',[sonnet,'claude-sonnet-5-5']),account('signin','openai','oauth',[gpt]),account('paid','openai','api-key',[gpt])];
  const picked=fallbackChain(list,start).map(item=>item.connectionId);
  expect(picked).toContain('signin');expect(picked).not.toContain('paid');
 });
});
