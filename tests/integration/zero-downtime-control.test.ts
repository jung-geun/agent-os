import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {NamedVolumeStore} from '@agent-os/runtime';
import type * as RuntimeModule from '@agent-os/runtime';
import type * as VolumeModule from '../../packages/runtime/src/volumes.ts';
import {KnowledgeService} from '@agent-os/knowledge';
import {createControl,type Control} from '../../apps/control/src/main.ts';
import {ComputeBudgetService} from '../../apps/control/src/compute-budget.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {BrowserSandboxService} from '../../apps/control/src/browser-sandbox.ts';
import {RealChromeBrowser} from '../../apps/control/src/browser-chrome.ts';
import {ShellScreenService} from '../../apps/control/src/shell-screen.ts';
import {VzSandboxService} from '../../apps/control/src/vz-sandbox-service.ts';
import {LinuxComputerService} from '../../apps/control/src/linux-computer-service.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {effectorsPreparingMessage,leadership,waitFor} from '../../apps/control/src/control-generation.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/*
 * The real Control (createControl) in generation mode (docs/zero-downtime-update.md §3, §5): two generations of one installation in
 * one process, sharing the database. Docker, the browser container, the AgentOS screen and computers are spied on, so the test sees
 * which generation cleans up or stops host effectors.
 */
vi.mock('@agent-os/runtime',async original=>({...await original<typeof RuntimeModule>(),createSandboxRuntime:vi.fn(async()=>({lookup:vi.fn(async()=>undefined),inspect:vi.fn(async()=>{throw new Error('No sandbox was allocated');})}))}));
vi.mock('../../packages/runtime/src/volumes.ts',async original=>({...await original<typeof VolumeModule>(),dockerCommand:vi.fn(async()=>JSON.stringify([{Id:'sha256:'+'a'.repeat(64)}]))}));
vi.mock('../../packages/runtime/src/screen-docker.ts',()=>({desktopDockerCommand:vi.fn(async()=>Buffer.from(''))}));

const freePort=()=>new Promise<number>((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const address=server.address();server.close(()=>resolve(typeof address==='object'&&address?address.port:0));});});

describe('Control in generation mode',()=>{
 let f:IntegrationFixture;const controls:Control[]=[];
 let calls:Record<string,number>;
 const count=(name:string)=>async()=>{calls[name]=(calls[name]??0)+1;};
 beforeEach(async()=>{
  f=await integrationFixture({ownerConfigured:false});calls={};
  vi.spyOn(LibraryService.prototype,'seedDefaults').mockResolvedValue(undefined);
  vi.spyOn(NamedVolumeStore.prototype,'inspectImage').mockResolvedValue({id:'sha256:'+'a'.repeat(64),architecture:'arm64',user:'1000',workingDir:'/sandbox',executables:{}});
  vi.spyOn(ComputeBudgetService.prototype,'start').mockImplementation(count('compute.start'));
  vi.spyOn(ComputeBudgetService.prototype,'reconcile').mockResolvedValue(undefined);
  vi.spyOn(KnowledgeService.prototype,'start').mockResolvedValue(undefined);
  vi.spyOn(BrowserSandboxService.prototype,'initialize').mockImplementation(count('browser.initialize'));
  vi.spyOn(BrowserSandboxService.prototype,'pause').mockImplementation(count('browser.pause'));
  vi.spyOn(BrowserSandboxService.prototype,'close').mockImplementation(count('browser.close'));
  vi.spyOn(RealChromeBrowser.prototype,'pause').mockImplementation(count('chrome.pause'));
  vi.spyOn(RealChromeBrowser.prototype,'close').mockImplementation(count('chrome.close'));
  vi.spyOn(RealChromeBrowser.prototype,'agentAction').mockImplementation(async()=>({ok:true}));
  vi.spyOn(ShellScreenService.prototype,'initialize').mockImplementation(count('screen.initialize'));
  vi.spyOn(ShellScreenService.prototype,'pause').mockImplementation(count('screen.pause'));
  vi.spyOn(ShellScreenService.prototype,'close').mockImplementation(count('screen.close'));
  for(const type of [VzSandboxService,LinuxComputerService] as const){
   vi.spyOn(type.prototype,'initialize').mockImplementation(count('computer.initialize'));
   vi.spyOn(type.prototype,'pause').mockImplementation(count('computer.pause'));
   vi.spyOn(type.prototype,'close').mockImplementation(count('computer.close'));
  }
  vi.spyOn(DiscordChannelService.prototype,'start').mockImplementation(count('discord.start'));
  vi.spyOn(DiscordChannelService.prototype,'close').mockImplementation(count('discord.close'));
 });
 afterEach(async()=>{
  try{for(const control of controls.splice(0).reverse())await control.close().catch(()=>undefined);}
  finally{for(const key of ['AGENTOS_GENERATION_ID','AGENTOS_GENERATION_PORT','AGENTOS_GENERATION_ROLE'])delete process.env[key];leadership.isLeader=()=>true;vi.restoreAllMocks();await f?.close();}
 });
 async function generation(id:string,role:'active'|'standby'){
  process.env.AGENTOS_GENERATION_ID=id;process.env.AGENTOS_GENERATION_PORT=String(await freePort());process.env.AGENTOS_GENERATION_ROLE=role;
  try{const control=await createControl(f.config,{webRoot:join(f.root,'no-web-assets')});controls.push(control);return control;}
  finally{for(const key of ['AGENTOS_GENERATION_ID','AGENTOS_GENERATION_PORT','AGENTOS_GENERATION_ROLE'])delete process.env[key];}
 }
 const admission=async()=>((await f.db.sql`SELECT value FROM settings WHERE key='admission'`)[0]?.value as {accepting?:boolean}|undefined)?.accepting;
 const internal=async(control:Control,path:string,body?:unknown)=>{
  const token=(await f.store.get('generation-token'))!.trim();
  const response=await control.app.inject({method:body===undefined?'GET':'POST',url:'/api/generation/'+path,headers:{authorization:'Bearer '+token,...body===undefined?{}:{'content-type':'application/json'}},...body===undefined?{}:{payload:JSON.stringify(body)}});
  expect(response.statusCode).toBe(200);return response.json() as Record<string,unknown>;
 };

 it('a generation started beside a live one leaves its host effectors alone, says "preparing", and never stops what the other uses',async()=>{
  const old=await generation('g-old-test-0001','active');
  expect(old.generation?.gate.leader).toBe(true);
  expect(calls).toMatchObject({'browser.initialize':1,'screen.initialize':1,'computer.initialize':1,'compute.start':1,'discord.start':1});
  expect(await admission()).toBe(true);
  // The new release starts as a standby generation while the old one lives.
  const fresh=await generation('g-new-test-0002','standby');
  expect(calls['browser.initialize']).toBe(1);expect(calls['screen.initialize']).toBe(1);expect(calls['computer.initialize']).toBe(1);expect(calls['compute.start']).toBe(1);
  expect(calls['discord.start']).toBe(1);
  expect(fresh.generation?.gate.leader).toBe(false);
  expect((await fresh.app.inject('/health/ready')).statusCode).toBe(200);
  const refused=await fresh.app.inject({method:'POST',url:'/api/browser/control',payload:{action:'start'}});
  expect(refused.statusCode).toBe(503);expect(refused.json().error.message).toBe(effectorsPreparingMessage);
  expect((await fresh.app.inject({method:'POST',url:'/api/vm/sandboxes',payload:{}})).statusCode).toBe(503);
  expect((await old.app.inject({method:'POST',url:'/api/browser/control',payload:{action:'start'}})).statusCode).not.toBe(503);
  expect(await internal(fresh,'status')).toMatchObject({id:'g-new-test-0002',state:'standby',leader:false});
  // Rollback: the new generation fails and is stopped. Nothing of the old one's is stopped and admission stays open.
  const before={...calls};
  await fresh.close();controls.splice(controls.indexOf(fresh),1);
  for(const name of ['browser.pause','browser.close','chrome.pause','chrome.close','screen.pause','screen.close','computer.pause','computer.close'])expect(calls[name]??0).toBe(before[name]??0);
  expect(await admission()).toBe(true);
  expect(old.generation?.gate.leader).toBe(true);
  expect((await f.db.sql`SELECT state FROM control_generations WHERE id='g-new-test-0002'`)[0]?.state).toBe('retired');
 },120_000);

 it('promote and drain move the chat channels; the new generation opens the effectors only after the old one ended',async()=>{
  const old=await generation('g-old-test-0003','active');
  const fresh=await generation('g-new-test-0004','standby');
  expect(calls['discord.start']).toBe(1);
  await internal(fresh,'promote',{});
  const drained=await internal(old,'drain',{activeId:'g-new-test-0004'});
  expect(drained).toMatchObject({state:'draining',leader:false});
  expect(calls['discord.close']).toBe(1);
  expect(await waitFor(()=>fresh.generation!.gate.leader,10_000,100)).toBe(true);
  expect(calls['discord.start']).toBe(2);
  // The old generation still lives: the new one's effectors stay closed.
  await new Promise(resolve=>setTimeout(resolve,2_500));
  expect(calls['browser.initialize']).toBe(1);
  expect((await fresh.app.inject({method:'POST',url:'/api/browser/control',payload:{action:'start'}})).statusCode).toBe(503);
  // The old generation retires: its own effectors are stopped, admission is not closed for the new one, which then cleans up and opens.
  const before={...calls};
  await old.close();controls.splice(controls.indexOf(old),1);
  expect(calls['browser.close']).toBe((before['browser.close']??0)+1);
  // They open one after another.
  const opened=['browser.initialize','screen.initialize','computer.initialize','compute.start'];
  await waitFor(async()=>opened.every(name=>calls[name]===2),15_000,200);
  expect(Object.fromEntries(opened.map(name=>[name,calls[name]]))).toEqual(Object.fromEntries(opened.map(name=>[name,2])));
  expect((await fresh.app.inject({method:'POST',url:'/api/browser/control',payload:{action:'start'}})).statusCode).not.toBe(503);
  expect(await admission()).toBe(true);
 },120_000);

 it('outside generation mode nothing changes: channels start at once, effectors are cleaned up, no generation routes',async()=>{
  const control=await createControl(f.config,{webRoot:join(f.root,'no-web-assets')});controls.push(control);
  expect(control.generation).toBeUndefined();
  expect(calls).toMatchObject({'browser.initialize':1,'screen.initialize':1,'discord.start':1});
  expect((await control.app.inject('/api/generation/status')).statusCode).toBe(404);
 },60_000);
});
