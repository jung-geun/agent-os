import {describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AccountBalancer,balancerFile,balancerSettingRows,drainModeFile} from '../../apps/control/src/native-account-balancer.ts';
import {usageOverview,usagesText} from '../../apps/control/src/native-model-overview.ts';
import {NativeUsages} from '@agent-os/contracts/native-agent';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';

const hour=3_600_000,at=Date.parse('2026-12-26T00:00:00Z');
const opus='claude-opus-5-5',fable='claude-fable-5-6',choice={connectionId:'a',model:opus};
const window=(usedPercent:number,until:number)=>({usedPercent,resetsAt:(at+until*hour)/1000});
const account=(id:string,windows:Record<string,ReturnType<typeof window>>={},methodId='oauth'):RouterConnection=>({
 id,label:id,providerId:'anthropic',methodId,status:'configured',models:[{id:opus},{id:fable}],
 account:{usage:{checkedAt:new Date(at).toISOString(),...windows}},
});
const A=account('a',{fiveHour:window(60,1)}),B=account('b',{fiveHour:window(20,4)});
const memory=()=>{const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};};

describe('tarsus-drain native account selection',()=>{
 it('picks the fastest drain by default and reports why, without percentage shares',async()=>{
  const balancer=new AccountBalancer({now:()=>at}),list=[B,A];
  expect(await balancer.pick(list,choice)).toMatchObject({mode:'drain',reason:'drain',connection:{id:'a'}});
  const settings=await balancer.settings();
  const usages=NativeUsages.parse(usageOverview(list,{now:at,balance:requested=>balancer.weighWith(settings,list,requested)}));
  const a=usages.providers[0]?.accounts.find(row=>row.connectionId==='a');
  expect(a).toMatchObject({preferred:true,why:'5시간 한도 1시간 뒤 초기화, 40% 남음 · 먼저 씀'});
  expect(a).not.toHaveProperty('share');
  expect(usagesText(usages)).toContain('40% 남음 · 먼저 씀');
  expect(usagesText(usages)).not.toContain('분배');
 });

 it('keeps an Anthropic conversation warm since its last response, but ranks again when idle',async()=>{
  let now=at;
  const balancer=new AccountBalancer({now:()=>now});
  const initial=[account('a',{sevenDay:window(20,100)}),account('b',{sevenDay:window(20,120)})];
  const changed=[initial[0]!,account('b',{sevenDay:window(20,24)})];
  expect((await balancer.pick(initial,choice,{session:'s',runId:'run'}))?.connection.id).toBe('a');
  now+=2*hour; // long tool loop on the original account
  balancer.used('run','s','a');
  now+=hour-1;
  expect(await balancer.pick(changed,choice,{session:'s'})).toMatchObject({reason:'affinity',connection:{id:'a'}});
  expect((await balancer.pick(changed,choice,{session:'new'}))?.connection.id).toBe('b');
  now+=hour;
  expect(await balancer.pick(changed,choice,{session:'s'})).toMatchObject({reason:'drain',connection:{id:'b'}});
 });

 it('keeps ten simultaneous children on the top account and advances to the next rank during rest',async()=>{
  const balancer=new AccountBalancer({now:()=>at});
  const list=[B,A,account('c',{fiveHour:window(75,2)})];
  const picks=await Promise.all(Array.from({length:10},(_,i)=>balancer.pick(list,choice,{runId:'child-'+i,alive:()=>true})));
  expect(picks.map(pick=>pick?.connection.id)).toEqual(Array(10).fill('a'));
  balancer.cooling.set('a',at+60_000);
  expect((await balancer.pick(list,choice,{runId:'child-10'}))?.connection.id).toBe('b');
  expect((await balancer.other(list,choice,'a'))?.id).toBe('b');
 });

 it('honors 먼저 쓰기 before rank and affinity but after an active run',async()=>{
  const id='22222222-2222-4222-8222-222222222222',chosen={...B,id};
  const balancer=new AccountBalancer({now:()=>at,settings:{weights:{[id]:0},accounts:{[id]:{tier:'last'}}}});
  const list=[A,chosen];
  await balancer.pick(list,choice,{session:'s',runId:'active'});
  await balancer.setFirst(chosen,{connectionId:id,duration:'manual'});
  expect(await balancer.pick(list,choice,{session:'s',runId:'active'})).toMatchObject({reason:'sticky',connection:{id:'a'}});
  expect(await balancer.pick(list,choice,{session:'s',runId:'next'})).toMatchObject({reason:'first',connection:{id}});
  balancer.cooling.set(id,at+60_000);
  expect((await balancer.pick(list,choice,{session:'s',runId:'new'}))?.connection.id).toBe('a');
 });

 it('keeps model-scoped usage local, blocks an expired account, and does not open paid fallback',async()=>{
  const balancer=new AccountBalancer({now:()=>at});
  const scoped=account('a',{fiveHour:window(60,1),fiveHourFable:window(90,0.01)}),key=account('key',{},'api-key');
  const list=[key,B,scoped];
  expect((await balancer.pick(list,choice))?.connection.id).toBe('a');
  expect((await balancer.pick(list,{...choice,model:fable}))?.connection.id).toBe('b');
  expect((await balancer.pick(list,{...choice,connectionId:'key'}))?.connection.id).toBe('key');
  await balancer.update({accounts:{a:{endsAt:new Date(at).toISOString()}},weights:{b:0}});
  expect((await balancer.pick(list,choice))?.connection.id).toBe('b');
  expect((await balancer.weigh(list,choice)).accounts.find(row=>row.connectionId==='a')?.blocked).toBe('expired');
 });

 it('round-trips drain and weights through v0.1.58 reading and rewriting the shared file',async()=>{
  // v0.1.58 BalancerSettings: its closed mode enum rejects the entire file if it sees drain.
  const old=z.object({mode:z.enum(['weighted','priority']).default('weighted'),weights:z.record(z.string().min(1).max(100),z.number().min(0).max(10)).default({}),
   accounts:z.record(z.string().min(1).max(100),z.object({capacity:z.number().min(0.1).max(100).optional(),endsAt:z.string().datetime({offset:true}).optional(),tier:z.enum(['auto','last']).optional()})).default({})});
  const store=memory(),read=()=>new AccountBalancer({store});
  const original={mode:'priority',weights:{a:4,b:0},accounts:{a:{capacity:5}}} as const;
  await store.set(balancerFile,JSON.stringify(original));
  expect(await read().settings()).toEqual(original);
  const balancer=read(),[mode]=balancerSettingRows(balancer,{connections:async()=>({items:[A,B]})});
  await mode.write(mode.parse(' Drain '));
  const oldRead=old.parse(JSON.parse(store.files.get(balancerFile)!));
  expect(oldRead).toEqual(original);
  expect(store.files.get(drainModeFile)).toBe('"drain"');
  await store.set(balancerFile,JSON.stringify({...oldRead,weights:{...oldRead.weights,a:6}}));
  expect(await read().settings()).toEqual({...original,mode:'drain',weights:{a:6,b:0}});
  await read().update({mode:'weighted'});
  expect(await read().settings()).toEqual({...original,mode:'weighted',weights:{a:6,b:0}});
  expect(old.parse(JSON.parse(store.files.get(balancerFile)!)).weights).toEqual({a:6,b:0});
 });
});
