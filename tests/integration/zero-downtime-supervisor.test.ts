import {mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AutomationService} from '../../apps/control/src/automation.ts';
import {EffectorFence,isLeaderProcess,leadership} from '../../apps/control/src/control-generation.ts';
import {OperatorService} from '../../apps/control/src/operator.ts';
import {generationMode,releasePrefixOf} from '../../scripts/generation-supervisor.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/* Generation mode pieces around the supervisor and Control (docs/zero-downtime-update.md §1, §3, §5, §8 Q7/Q10). */

describe('when the supervisor runs Control as generations',()=>{
 let home:string;
 beforeEach(async()=>{home=await mkdtemp(join(tmpdir(),'zd-mode-'));await mkdir(join(home,'private'),{recursive:true});});
 afterEach(async()=>{await rm(home,{recursive:true,force:true});});
 const release=async(version:string,bundle:boolean)=>{
  const root=join(home,'releases',version,'lib','node_modules','@agentos-ai','agentos');await mkdir(root,{recursive:true});
  await writeFile(join(root,'manifest.json'),'{"format":"agentos-package/1"}');if(bundle)await writeFile(join(home,'releases',version,'bundle.json'),'{}');
  await symlink(join('releases',version,'lib','node_modules','@agentos-ai','agentos'),join(home,'current'));
  return join(home,'current');
 };
 const config=()=>({privateDir:join(home,'private')});
 it('is on for a release-bundle install, through the current link, with a 30 minute drain',async()=>{
  const root=await release('0.1.12',true);
  expect(await generationMode(config(),root,{})).toEqual({on:true,reason:'릴리스 번들 설치',maxDrainMs:30*60_000});
  expect(releasePrefixOf(join(home,'releases','0.1.12','lib','node_modules','@agentos-ai','agentos'))).toBe(join(home,'releases','0.1.12'));
 });
 it('is off for a source checkout, the Docker image, an npm install (unless forced) and when switched off',async()=>{
  const checkout=join(home,'checkout');await mkdir(checkout);
  expect((await generationMode(config(),checkout,{})).on).toBe(false);
  expect((await generationMode(config(),checkout,{AGENTOS_ZERO_DOWNTIME:'on'})).on).toBe(false);
  const root=await release('0.1.12',false);
  expect(await generationMode(config(),root,{})).toMatchObject({on:false});
  expect((await generationMode(config(),root,{AGENTOS_ZERO_DOWNTIME:'on'})).on).toBe(true);
  await writeFile(join(home,'releases','0.1.12','bundle.json'),'{}');
  expect((await generationMode(config(),root,{AGENTOS_ZERO_DOWNTIME:'off'})).on).toBe(false);
  expect((await generationMode(config(),root,{AGENTOS_EDITION:'container'})).on).toBe(false);
  await writeFile(join(home,'private','package-update-settings.json'),JSON.stringify({channel:'stable',auto:'check',zeroDowntime:'off',maxDrainMinutes:45}));
  expect(await generationMode(config(),root,{})).toEqual({on:false,reason:'agentos update --zero-downtime off',maxDrainMs:45*60_000});
 });
});

describe('effector fence and the operator in generation mode',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();});
 afterEach(async()=>{leadership.isLeader=()=>true;await f.close();});
 it('blocks host effector routes (reads of old Docker agents stay open) until opened',()=>{
  const fence=new EffectorFence(false);
  expect(fence.blocks('POST','/api/browser/control')).toBe(true);
  expect(fence.blocks('GET','/api/vm/sandboxes?x=1')).toBe(true);
  expect(fence.blocks('GET','/api/agents')).toBe(false);
  expect(fence.blocks('POST','/api/agents/123/runs')).toBe(true);
  expect(fence.blocks('POST','/api/native-agent/sessions')).toBe(false);
  expect(fence.blocks('GET','/api/browserx')).toBe(false);
  expect(()=>fence.assert()).toThrow(/준비 중/);
  fence.open();
  expect(fence.blocks('POST','/api/browser/control')).toBe(false);
 });
 it('a generation beside another neither pauses the effectors nor writes the shared admission; an explicit request does',async()=>{
  const operator=new OperatorService(f.db),log:string[]=[];
  const participant=(name:string)=>({pause:async()=>{log.push('pause '+name);},resume:async()=>{log.push('resume '+name);}});
  operator.add(participant('agent'));operator.add(participant('browser'),{effector:true});
  await f.db.sql`INSERT INTO settings(key,value) VALUES('admission',${f.db.sql.json({accepting:true})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  const fence=new EffectorFence(false);fence.alone=false;
  operator.effectorsOwned=()=>fence.ready;operator.sharedAdmission=()=>fence.alone;
  const admission=async()=>((await f.db.sql`SELECT value FROM settings WHERE key='admission'`)[0]?.value as {accepting:boolean}).accepting;
  await operator.quiesce();await operator.resume();
  expect(log).toEqual(['pause agent','resume agent']);
  expect(operator.isAccepting()).toBe(true);
  await operator.quiesce();
  expect(await admission()).toBe(true);
  await operator.resume();log.length=0;
  fence.open();fence.alone=true;
  await operator.openEffectors();
  expect(log).toEqual(['resume browser']);
  await operator.quiesce({explicit:true});
  expect(await admission()).toBe(false);
  expect(log).toEqual(['resume browser','pause agent','pause browser']);
 });
 it('isLeaderProcess follows the lease predicate and fails closed',()=>{
  expect(isLeaderProcess()).toBe(true);
  leadership.isLeader=()=>false;expect(isLeaderProcess()).toBe(false);
  leadership.isLeader=()=>{throw new Error('gone');};expect(isLeaderProcess()).toBe(false);
 });
});

describe('cron hand-over between generations (automations.takeOver)',()=>{
 const services:AutomationService[]=[];
 afterEach(async()=>{for(const service of services.splice(0))await service.close();});
 const memoryStore=()=>{const map=new Map<string,string>();return {map,get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
 async function boot(store:ReturnType<typeof memoryStore>,clock:{now:number}){
  const service=new AutomationService({store,liveRoot:'/tmp',timers:false,now:()=>new Date(clock.now),timezone:'UTC'});
  services.push(service);await service.start();
  for(const item of service.list().items.filter(entry=>entry.builtin))await service.remove(item.id);
  return service;
 }
 const job={name:'every ten',trigger:{type:'cron',expr:'*/10 * * * *',timezone:'UTC',missed:'skip'},action:{type:'notify',message:'tick'}} as const;
 it('the new leader does not run again what the old one ran, and runs what it did not reach',async()=>{
  const store=memoryStore(),clock={now:Date.parse('2025-01-01T00:00:30Z')};
  const old=await boot(store,clock);
  const item=await old.create(job);
  const fresh=await boot(store,clock);// started before the 00:10 run, as a standby generation
  clock.now=Date.parse('2025-01-01T00:10:05Z');await old.tick();await old.idle();
  expect(old.historyOf(item.id).items).toHaveLength(1);
  // Promote: the lease moves; the new generation takes over and ticks.
  clock.now=Date.parse('2025-01-01T00:10:20Z');await fresh.takeOver();await fresh.tick();await fresh.idle();
  expect(fresh.historyOf(item.id).items.map(entry=>entry.scheduledFor)).toEqual(['2025-01-01T00:10:00.000Z']);
  clock.now=Date.parse('2025-01-01T00:19:50Z');await fresh.tick();
  // Rollback before 00:20: the old generation leads again and runs 00:20 once.
  clock.now=Date.parse('2025-01-01T00:20:10Z');await old.takeOver();await old.tick();await old.tick();await old.idle();
  expect(old.historyOf(item.id).items.map(entry=>entry.scheduledFor).sort()).toEqual(['2025-01-01T00:10:00.000Z','2025-01-01T00:20:00.000Z']);
 });
});
