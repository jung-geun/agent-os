import {describe,expect,it} from 'vitest';
import {AccountBalancer,accountTier,accountWeights,balancerSettingRows,smoothPick,urgency} from '../../apps/control/src/native-account-balancer.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';

/*
 * Subscriptions first, API keys after (2026-12-13), the subscription end date and the owner's capacity override.
 * The owner's real case: OpenAI had a subscription (Prolite, 7d 91% left) and an API key, and the API key was "다음 실행".
 */
const now=Date.UTC(2026,11,13,12,0);
const at=(hours:number)=>Math.round(now/1000+hours*3600);
const models=[{id:'gpt-6.2',name:'GPT-6.2'}];
const sub=(id:string,label:string,{five,seven=10,fiveReset=2,sevenReset=72,plan}:{five?:number;seven?:number;fiveReset?:number;sevenReset?:number;plan?:{name?:string;detail?:string}}={}):RouterConnection=>({
 id,label,providerId:'openai',status:'configured',models,methodId:'oauth',...plan?{plan}:{},
 account:{state:'ok',usage:{checkedAt:new Date(now).toISOString(),...five===undefined?{}:{fiveHour:{usedPercent:five,resetsAt:at(fiveReset),windowSeconds:18000}},sevenDay:{usedPercent:seven,resetsAt:at(sevenReset),windowSeconds:604800}}},
});
const api=(id:string,label='OpenAI api'):RouterConnection=>({id,label,providerId:'openai',status:'configured',models,methodId:'api-key'});
const S1='11111111-1111-4111-8111-111111111111',S2='22222222-2222-4222-8222-222222222222',K1='33333333-3333-4333-8333-333333333333',K2='44444444-4444-4444-8444-444444444444';
const share=(rows:ReturnType<typeof accountWeights>,id:string)=>rows.find(row=>row.connectionId===id)!;

describe('account tiers',()=>{
 it('tells subscriptions from API keys',()=>{
  expect(accountTier(api(K1))).toBe('api');
  expect(accountTier(sub(S1,'owner@example.com'))).toBe('subscription');
  expect(accountTier({id:K2,label:'Gemini',providerId:'google',status:'configured',models:[]})).toBe('api');
  expect(accountTier({id:K2,label:'x',providerId:'anthropic',status:'configured',models:[],methodId:'import-oauth'})).toBe('subscription');
  expect(accountTier(sub(S1,'a'),{tier:'last'})).toBe('subscription');
 });
 it('uses the subscription and keeps the API key in reserve while the subscription can serve (the owner\'s OpenAI case)',()=>{
  const rows=accountWeights([api(K1),sub(S1,'owner@example.com',{seven:9,sevenReset:142,plan:{name:'ChatGPT Prolite'}})],{now});
  expect(share(rows,S1).share).toBe(100);
  expect(share(rows,K1)).toMatchObject({share:0,blocked:'reserve',tier:'api'});
  expect(share(rows,K1).why).toContain('구독을 다 쓴 뒤');
 });
 it('moves to the API keys only when every subscription is out, and spreads over them; back to the subscription after its reset',()=>{
  const near=sub(S1,'a',{five:99,fiveReset:1});
  expect(share(accountWeights([near,api(K1)],{now}),K1).blocked).toBe('reserve');
  const spent=sub(S1,'a',{five:100,fiveReset:1});
  const rows=accountWeights([spent,api(K1),api(K2)],{now});
  expect(share(rows,S1).blocked).toBe('exhausted');
  expect(share(rows,K1).share+share(rows,K2).share).toBeCloseTo(100,0);
  expect(share(rows,K1).share).toBeGreaterThan(0);
  const later=accountWeights([spent,api(K1),api(K2)],{now:now+2*3600_000});
  expect(share(later,S1).share).toBe(100);
  expect(share(later,K1).blocked).toBe('reserve');
 });
 it('weighs subscriptions by plan size and what is left; a nearly spent 5h window rests the account even with a full week',()=>{
  // The owner's Claude: Max 20x (7d 19% used, resets in 3d 22h) and Team 5x (5h 69% used in 1h 8m, 7d 68% used in 1d 14h).
  const max=sub(S1,'owner@example.com',{seven:19,sevenReset:94,plan:{name:'Claude Max',detail:'20x'}});
  const team=sub(S2,'team-owner@example.org',{five:69,fiveReset:1.13,seven:68,sevenReset:38,plan:{name:'Claude Team',detail:'5x'}});
  const rows=accountWeights([max,team],{now});
  expect(share(rows,S1).share).toBeGreaterThan(85);
  expect(share(rows,S2).share).toBeGreaterThan(0);
  const tired=accountWeights([max,sub(S2,'t',{five:97,seven:5,plan:{detail:'5x'}})],{now});
  expect(share(tired,S2).share).toBeLessThan(5);
 });
 it('spends a subscription that ends before its week resets first, and not at all after the end date',()=>{
  const a=sub(S1,'a',{seven:20,sevenReset:120}),b=sub(S2,'b',{seven:20,sevenReset:120});
  const even=accountWeights([a,b],{now});
  expect(share(even,S1).share).toBeCloseTo(share(even,S2).share,0);
  const ending={[S1]:{endsAt:new Date(now+10*3600_000).toISOString()}};
  expect(urgency(a,now,now+10*3600_000)).toBeGreaterThan(urgency(a,now));
  const soon=accountWeights([a,b],{now,options:ending});
  expect(share(soon,S1).share).toBeGreaterThan(share(soon,S2).share);
  const after=accountWeights([a,b],{now:now+11*3600_000,options:ending});
  expect(share(after,S1)).toMatchObject({share:0,blocked:'expired'});
  expect(share(after,S1).why).toBe('구독 기간 끝남');
 });
 it('lets the owner set the capacity and push an account to the last tier',()=>{
  const a=sub(S1,'a'),b=sub(S2,'b');
  const rows=accountWeights([a,b],{now,options:{[S1]:{capacity:1},[S2]:{capacity:3}}});
  expect(share(rows,S2).share).toBeCloseTo(75,0);
  const last=accountWeights([a,b],{now,options:{[S2]:{tier:'last'}}});
  expect(share(last,S2)).toMatchObject({blocked:'reserve',tier:'subscription'});
  expect(share(accountWeights([sub(S1,'a',{five:100}),b,api(K1)],{now,options:{[S2]:{tier:'last'}}}),S2).share).toBe(100);
 });
 it('round-robin over the subscription tier follows the weights (1000 picks within ±2%)',()=>{
  const rows=accountWeights([sub(S1,'a',{plan:{detail:'20x'}}),sub(S2,'b',{plan:{detail:'5x'}}),api(K1)],{now});
  const state=new Map<string,number>(),count=new Map<string,number>();
  for(let index=0;index<1000;index++){const id=smoothPick(state,rows.map(row=>({id:row.connectionId,weight:row.weight})))!;count.set(id,(count.get(id)??0)+1);}
  expect(Math.abs((count.get(S1)??0)/10-share(rows,S1).share)).toBeLessThanOrEqual(2);
  expect(count.get(K1)??0).toBe(0);
 });
 it('stores and reads account options through models.accountOptions',async()=>{
  const files=new Map<string,string>(),balancer=new AccountBalancer({store:{get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}},now:()=>now});
  const row=balancerSettingRows(balancer,{connections:async()=>({items:[{id:S1,label:'owner@example.com',status:'configured'}]})}).find(item=>item.key==='models.accountOptions')!;
  const parsed=await row.parse({'owner':{capacity:20,endsAt:'2026-12-20T00:00:00+09:00'}});
  await row.write(parsed);
  expect((await balancer.settings()).accounts[S1]).toEqual({capacity:20,endsAt:'2026-12-20T00:00:00+09:00'});
  await expect(row.parse({'owner':{capacity:500}})).rejects.toThrow(/capacity/);
  await row.write(await row.parse({'owner':null}));
  expect((await balancer.settings()).accounts[S1]).toBeUndefined();
 });
});
