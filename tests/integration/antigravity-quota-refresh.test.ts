import {chmod,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {AntigravityUsage} from '@agent-os/contracts/antigravity-gemini';
import {AntigravityModelConnectionService} from '../../apps/control/src/antigravity-model-connections.ts';
import {usageHold} from '../../apps/control/src/antigravity-gemini.ts';

/*
 * The automatic reading of the Antigravity CLI's quota against a FAKE `agy` shell script (the real CLI is never run here) and a clock of
 * its own. What the script answers goes through marker files; every start of it leaves its first argument in calls.txt.
 */
const fakeAgy=`#!/bin/sh
d="\${0%/*}"
echo "$1" >> "$d/calls.txt"
case "$1" in
 --version) echo "1.6.4"; exit 0;;
 login) if [ -f "$d/signed-out" ]; then echo "Error: not signed in; run 'agy login' to sign in" >&2; exit 1; fi; exit 0;;
 models) echo gemini-3.5-pro; exit 0;;
 usage) if [ -f "$d/hang" ]; then : > "$d/hanging"; /bin/sleep 30; fi
  if [ -f "$d/slow" ]; then /bin/sleep 0.5; fi
  if [ -f "$d/usage-error" ]; then /bin/cat "$d/usage-error" >&2; exit 1; fi
  /bin/cat "$d/usage.json"; exit 0;;
esac
echo '{"event":"result","result":{"status":"SUCCESS","response":"안녕하세요"}}'
`;
const minute=60_000,hour=60*minute;
let dir:string,root:string,clock:number,service:AntigravityModelConnectionService,id:string;
const authority=()=>({signal:new AbortController().signal,assertCurrent:async()=>undefined});
const make=(binaryPath=join(dir,'agy'))=>new AntigravityModelConnectionService(join(root,'model-providers'),{antigravity:{binaryPath,home:root,pathEnv:dir,now:()=>clock}});
const mark=(name:string,text='')=>writeFile(join(dir,name),text),unmark=(name:string)=>rm(join(dir,name),{force:true});
/** What `agy usage --json` 1.6.4 answers, with the envelope and account fields that must not be read. */
const quota=(week=0.982,five=0.999,fiveResetsIn=4*hour)=>mark('usage.json',JSON.stringify({status:'SUCCESS',usage:{total_tokens:0},num_turns:0,account:{email:'hidden@example.invalid'},command:{name:'usage',data:{groups:[
 {name:'Gemini Models',description:'free words',buckets:[{name:'Weekly Limit Remaining',window:'weekly',remaining_fraction:week,reset_time:new Date(clock+76*hour).toISOString(),email:'hidden@example.invalid'},{name:'Five Hour Limit Remaining',window:'5h',remaining_fraction:five,reset_time:new Date(clock+fiveResetsIn).toISOString()}]},
 {name:'Claude and GPT models',buckets:[{name:'Weekly Limit Remaining',window:'weekly',remaining_fraction:1},{name:'Five Hour Limit Remaining',window:'5h',remaining_fraction:1}]}]}}}));
/** What was run since the last look. */
const calls=async()=>{const text=await readFile(join(dir,'calls.txt'),'utf8').catch(()=>'');await unmark('calls.txt');return text.split('\n').filter(Boolean);};
const kept=async()=>((await service.connections()).items.find(item=>item.id===id) as unknown as {antigravityUsage?:AntigravityUsage}|undefined)?.antigravityUsage;
const refresh=()=>service.refreshStoredUsage(id);

beforeEach(async()=>{
 dir=await mkdtemp(join(tmpdir(),'tarsus-agy-fake-'));root=await mkdtemp(join(tmpdir(),'tarsus-agy-root-'));clock=Date.parse('2026-12-27T03:00:00.000Z');
 await writeFile(join(dir,'agy'),fakeAgy);await chmod(join(dir,'agy'),0o755);await mkdir(join(root,'model-providers'),{recursive:true});await quota();
 service=make();id=(await service.connectAntigravity({})).status.connection!.id;await calls();
});
afterEach(async()=>{await service.close();await rm(dir,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});

describe('the automatic quota reading of the Antigravity CLI',()=>{
 it('reads when nothing is stored, then not again until the reading is ten minutes old',async()=>{
  expect(await refresh()).toBe(true);
  expect(await calls()).toEqual(['login','usage']);
  const first=await kept();
  expect(first).toMatchObject({available:true,checkedAt:new Date(clock).toISOString()});
  expect(first!.lines[0]).toMatch(/^Gemini Models › Weekly Limit Remaining \(weekly\): 98\.2% 남음 · 초기화 /);
  expect(JSON.stringify(first)).not.toMatch(/hidden@|free words|SUCCESS/);
  clock+=10*minute;expect(await refresh()).toBe(false);expect(await calls()).toEqual([]);
  await quota(0.5);clock+=1000;expect(await refresh()).toBe(true);
  expect(await calls()).toEqual(['login','usage']);
  expect((await kept())!.lines[0]).toContain('50% 남음');
 });
 it('reads once more as soon as a window was reset since, not over and over while the CLI repeats the old time',async()=>{
  await quota(0.9,0.02,3*minute);await refresh();await calls();
  clock+=2*minute;expect(await refresh()).toBe(false);
  clock+=2*minute;expect(await refresh()).toBe(true);
  expect(await calls()).toEqual(['login','usage']);
  clock+=minute;expect(await refresh()).toBe(false);expect(await calls()).toEqual([]);
 });
 it('runs nothing without a connection, for another id, or without the CLI',async()=>{
  expect(await service.refreshStoredUsage('99999999-9999-4999-8999-999999999999')).toBe(false);
  const none=make(join(dir,'missing'));
  try{expect(await none.refreshStoredUsage(id)).toBe(false);}finally{await none.close();}
  expect(await kept()).toBeUndefined();
  await service.disconnect(id,authority());
  expect(await refresh()).toBe(false);
  expect(await calls()).toEqual([]);
 });
 it('waits longer after each failure, keeps the last good reading for its hour, and says why after that',async()=>{
  await refresh();await calls();const good=await kept();
  await mark('usage-error','Error: could not connect: ECONNREFUSED');
  const ran:number[]=[];
  for(let at=1;at<=200;at++){clock+=minute;if(await refresh())ran.push(at);if(at===50)expect(await kept()).toEqual(good);}
  // Due after 10 minutes, then 10, 20, 40 and at most 60 minutes apart.
  expect(ran).toEqual([11,21,41,81,141]);
  expect((await calls()).filter(call=>call==='usage')).toHaveLength(ran.length);
  expect(await kept()).toMatchObject({available:false,lines:[],reason:expect.stringContaining('네트워크')});
  // The owner's 새로고침 does not wait, and a reading that works ends the back-off.
  await unmark('usage-error');
  expect(await service.usage(id,authority())).toMatchObject({antigravityUsage:{available:true}});
  await mark('usage-error','Error: could not connect: ECONNREFUSED');clock+=11*minute;
  expect(await refresh()).toBe(true);clock+=usageHold.firstMs;expect(await refresh()).toBe(true);
 });
 it('asks a signed-out CLI only for its login state, once in hours, until a login is seen',async()=>{
  await refresh();await calls();await mark('signed-out');
  clock+=11*minute;expect(await refresh()).toBe(true);
  // Never `agy usage` or `agy login` by itself: those would open a browser.
  expect(await calls()).toEqual(['login']);
  expect(await kept()).toMatchObject({available:false,reason:'로그인 필요 — 터미널에서 agy login'});
  for(let at=0;at<35;at++){clock+=10*minute;expect(await refresh()).toBe(false);}
  expect(await calls()).toEqual([]);
  clock+=10*minute;expect(await refresh()).toBe(true);expect(await calls()).toEqual(['login']);
  // An explicit login status check notices recovery; the next background tick can read.
  await unmark('signed-out');clock+=11*minute;expect(await refresh()).toBe(false);
  expect((await service.status()).probe.login).toBe('ok');await calls();
  expect(await refresh()).toBe(true);
  expect(await calls()).toEqual(['login','usage']);expect(await kept()).toMatchObject({available:true});
 });
 it('holds back as long when only the quota command refuses the login, until a reply works',async()=>{
  await mark('usage-error',"Error: not signed in; run 'agy login'");
  expect(await refresh()).toBe(true);await calls();
  clock+=hour;expect((await service.status()).probe.login).toBe('ok');await calls();
  expect(await refresh()).toBe(false);expect(await calls()).toEqual([]);
  await unmark('usage-error');
  for await(const _event of service.antigravity.stream({modelId:'gemini-3.5-pro',context:{messages:[{role:'user',content:'hi'}]}}));
  await calls();
  expect(await refresh()).toBe(true);expect(await kept()).toMatchObject({available:true});
 });
 it('shares one run between views and the owner\'s 새로고침',async()=>{
  await mark('slow');
  const [,,manual]=await Promise.all([refresh(),refresh(),service.usage(id,authority()),refresh()]);
  expect(manual).toMatchObject({antigravityUsage:{available:true}});
  expect((await calls()).filter(call=>call==='usage')).toHaveLength(1);
 });
 it('undoes neither a rename nor a disconnect made while it ran',async()=>{
  await mark('slow');
  let running=refresh();await service.rename(id,{name:'내 Gemini'},authority());expect(await running).toBe(true);
  expect((await service.connections()).items.find(item=>item.id===id)).toMatchObject({label:'내 Gemini',antigravityUsage:{available:true}});
  clock+=11*minute;
  running=refresh();await service.disconnect(id,authority());await running;
  expect((await service.connections()).items.some(item=>item.providerId==='antigravity-cli')).toBe(false);
 });
 it('tarsus-quota-leader: polls without views and stops with its generation',async()=>{
  let owner=false;
  const follower=new AntigravityModelConnectionService(join(root,'model-providers'),{antigravity:{binaryPath:join(dir,'agy'),home:root,pathEnv:dir,now:()=>clock,canReadQuota:()=>owner}});
  try{
   const errors:unknown[]=[];
   follower.antigravity.startUsagePolling(error=>errors.push(error),10);
   await expect(follower.usage(id,authority())).rejects.toMatchObject({status:503});
   expect(await calls()).toEqual([]);
   owner=true;
   await expect.poll(kept).toMatchObject({checkedAt:new Date(clock).toISOString()});
   expect(await calls()).toEqual(['login','usage']);
   clock+=11*minute;await mark('hang');
   await expect.poll(async()=>(await readdir(dir)).includes('hanging')).toBe(true);
   owner=false;await follower.antigravity.stopUsagePolling();
   expect((await kept())?.checkedAt).not.toBe(new Date(clock).toISOString());
   expect(errors).toEqual([]);
  }finally{await follower.close();}
 });
 it('tarsus-quota-login: keeps the six-hour hold across generations',async()=>{
  await mark('signed-out');expect(await refresh()).toBe(true);await calls();
  const next=make();
  try{
   clock+=usageHold.loginMs-1;
   expect(await next.refreshStoredUsage(id)).toBe(false);expect(await calls()).toEqual([]);
   clock++;expect(await next.refreshStoredUsage(id)).toBe(true);expect(await calls()).toEqual(['login']);
  }finally{await next.close();}
 });
 it('ends with Control: the process stops, nothing of it is stored, and none starts after',async()=>{
  await mark('hang');
  const running=refresh();
  await expect.poll(async()=>(await readdir(dir)).includes('hanging'),{timeout:5000}).toBe(true);
  const started=Date.now();await service.close();
  expect(await running).toBe(false);
  expect(Date.now()-started).toBeLessThan(10_000);
  expect((await service.antigravity.connection())!.usage).toBeUndefined();
  await calls();clock+=hour;
  expect(await service.antigravity.refreshUsage()).toBe(false);expect(await calls()).toEqual([]);
 });
});
