import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {planAvailability,quotaLabel,resetIn,subscriptionPlans,windowName} from '../../apps/web/src/subscription-plans.ts';

interface Entry {id:string;auth:{id:string;label:string;kind:string}[]}
// The server exposes `auth` of the bundled provider metadata as `authMethods`; plans must resolve against the real file.
const entries=JSON.parse(readFileSync(new URL('../../packages/providers/src/provider-auth-metadata.json',import.meta.url),'utf8')) as Entry[];
const catalog=entries.map(entry=>({id:entry.id,authMethods:entry.auth}));

describe('subscription plan presets',()=>{
 it('resolve to a subscription login in the real provider catalog, so a catalog rename shows up here',()=>{
  expect(subscriptionPlans.map(plan=>plan.label)).toEqual(['Claude 구독','ChatGPT · Codex 구독']);
  for(const plan of subscriptionPlans){
   const availability=planAvailability(plan,catalog);
   expect(availability.reason,plan.id).toBeNull();
   expect(availability.logins.length+Number(availability.browserSignIn),plan.id).toBeGreaterThan(0);
  }
 });
 it('offers Codex through a device code first and the browser login second',()=>{
  const codex=subscriptionPlans.find(plan=>plan.id==='chatgpt-codex')!;
  expect(planAvailability(codex,catalog).logins.map(login=>login.methodId)).toEqual(['device-code','oauth']);
 });
 it('never turns an API-key method into a subscription login',()=>{
  const apiOnly=[{id:'anthropic',authMethods:[{id:'setup-token',label:'x',kind:'api_key'}]}];
  const codex=subscriptionPlans.find(plan=>plan.id==='chatgpt-codex')!;
  expect(planAvailability(codex,[{id:'openai',authMethods:[{id:'oauth',label:'x',kind:'api_key'}]}])).toMatchObject({logins:[],reason:expect.stringContaining('더 이상')});
  // Claude keeps AgentOS's own browser sign-in, but the catalog's setup-token is not offered as a subscription login.
  expect(planAvailability(subscriptionPlans.find(plan=>plan.id==='claude')!,apiOnly)).toMatchObject({logins:[],browserSignIn:true,reason:null});
 });
 it('reports an unknown provider and a catalog that has not loaded instead of offering a login',()=>{
  const claude=subscriptionPlans.find(plan=>plan.id==='claude')!;
  expect(planAvailability(claude,[]).reason).toContain('카탈로그에 없습니다');
  expect(planAvailability(claude,undefined).reason).toContain('불러오는 중');
 });
 it('keeps only the methods the catalog still has, in the plan order',()=>{
  const codex=subscriptionPlans.find(plan=>plan.id==='chatgpt-codex')!;
  const partial=[{id:'openai',authMethods:[{id:'oauth',label:'o',kind:'oauth'},{id:'api-key',label:'k',kind:'api_key'}]}];
  expect(planAvailability(codex,partial).logins.map(login=>login.methodId)).toEqual(['oauth']);
 });
 it('has one Claude entry for Max, Ultra and Team, because the account tells them apart',()=>{
  expect(subscriptionPlans.filter(plan=>plan.providerId==='anthropic')).toHaveLength(1);
  const claude=subscriptionPlans.find(plan=>plan.id==='claude')!;
  expect(planAvailability(claude,catalog)).toMatchObject({browserSignIn:true,logins:[{methodId:'setup-token'}]});
 });
});

describe('quota label',()=>{
 const now=Date.UTC(2026,11,6,13,0,0);
 const inMinutes=(minutes:number)=>(now+minutes*60000)/1000;
 it('shows both windows with the time left, as the provider reported them',()=>{
  expect(quotaLabel({checkedAt:'x',fiveHour:{usedPercent:6,resetsAt:inMinutes(4*60+1)},sevenDay:{usedPercent:21,resetsAt:inMinutes(38*60)},status:'allowed'},now)).toBe('5h 6% (4시간 1분 후 초기화) · 7d 21% (1일 14시간 후 초기화)');
 });
 it('says nothing without a reading, omits a missing window and flags a status that is not allowed',()=>{
  expect(quotaLabel(undefined,now)).toBe('');
  expect(quotaLabel({checkedAt:'x',sevenDay:{usedPercent:100},status:'rejected'},now)).toBe('7d 100% · 상태 rejected');
 });
 it('does not claim a countdown for a reset time that has already passed',()=>{
  expect(quotaLabel({checkedAt:'x',fiveHour:{usedPercent:10,resetsAt:inMinutes(-20)}},now)).toBe('5h 10% (초기화 시각 지남)');
 });
 it('counts down in the largest two units and never goes negative',()=>{
  expect(resetIn(inMinutes(42),now)).toBe('42분');
  expect(resetIn(inMinutes(60),now)).toBe('1시간 0분');
  expect(resetIn(inMinutes(-5),now)).toBe('0분');
 });
});


describe('quota window names',()=>{
 it('names a window by the length the provider reported, else by the default',()=>{
  expect(windowName({usedPercent:1,windowSeconds:18000},'x')).toBe('5시간');
  expect(windowName({usedPercent:1,windowSeconds:604800},'x')).toBe('7일');
  expect(windowName({usedPercent:1,windowSeconds:10800},'x')).toBe('3시간');
  expect(windowName({usedPercent:1},'5시간')).toBe('5시간');
  expect(windowName({usedPercent:1,windowSeconds:900},'x')).toBe('15분');
 });
});
