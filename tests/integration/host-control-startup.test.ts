import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {lstat,readFile,mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {connect,createServer} from 'node:net';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import {NamedVolumeStore} from '@agent-os/runtime';
import type * as RuntimeModule from '@agent-os/runtime';
import type * as VolumeModule from '../../packages/runtime/src/volumes.ts';
import {KnowledgeService} from '@agent-os/knowledge';
import {createControl,type Control} from '../../apps/control/src/main.ts';
import {ComputeBudgetService} from '../../apps/control/src/compute-budget.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {assertRetiredHostStopped} from '../../apps/control/src/retired-main.ts';
import {privateDirectory,writePrivate} from '../../apps/control/src/main-gateway/private-state.ts';

// Real Control/auth/database lifecycle; Docker and OpenShell are bounded test boundaries, not live-runtime evidence.
vi.mock('@agent-os/runtime',async original=>({...await original<typeof RuntimeModule>(),createSandboxRuntime:vi.fn(async()=>({lookup:vi.fn(async()=>undefined),inspect:vi.fn(async()=>{throw new Error('No sandbox was allocated');})}))}));
vi.mock('../../packages/runtime/src/volumes.ts',async original=>({...await original<typeof VolumeModule>(),dockerCommand:vi.fn(async()=>JSON.stringify([{Id:'sha256:'+'a'.repeat(64)}]))}));
vi.mock('../../packages/runtime/src/screen-docker.ts',()=>({desktopDockerCommand:vi.fn(async()=>Buffer.from(''))}));
describe('host-only Control startup',()=>{
 let f:IntegrationFixture,control:Control|undefined;
 beforeEach(async()=>{
  f=await integrationFixture({ownerConfigured:false});
  vi.spyOn(LibraryService.prototype,'seedDefaults').mockResolvedValue(undefined);
  vi.spyOn(NamedVolumeStore.prototype,'inspectImage').mockResolvedValue({id:'sha256:'+'a'.repeat(64),architecture:'arm64',user:'1000',workingDir:'/sandbox',executables:{}});
  vi.spyOn(ComputeBudgetService.prototype,'start').mockResolvedValue(undefined);
  vi.spyOn(ComputeBudgetService.prototype,'reconcile').mockResolvedValue(undefined);
  vi.spyOn(KnowledgeService.prototype,'start').mockResolvedValue(undefined);
 });
 afterEach(async()=>{try{await control?.close();}finally{control=undefined;vi.restoreAllMocks();await f?.close();}});
 async function config(){const probe=createServer(),listening=Promise.withResolvers<void>();probe.once('error',listening.reject);probe.listen(0,'127.0.0.1',listening.resolve);await listening.promise;const address=probe.address();if(!address||typeof address==='string')throw new Error('Missing test listener');const closed=Promise.withResolvers<void>();probe.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;return {...f.config,mainGatewayPort:address.port};}
 it('is ready with no owner, host connection or managed Main identity and exposes no live Main routes',async()=>{
  const webRoot=join(f.root,'web');await mkdir(webRoot);await writeFile(join(webRoot,'index.html'),'<!doctype html><title>Host console fixture</title>');
  control=await createControl(await config(),{webRoot});
  const ready=await control.app.inject('/health/ready');expect(ready.statusCode).toBe(200);expect(ready.json()).toEqual({ready:true});
  expect(await f.db.sql`SELECT 1 FROM main_agents`).toHaveLength(0);expect(await f.store.get('external-agents.json')).toBeUndefined();
  for(const path of ['/api/main/status','/api/main/native','/api/main/migration','/api/main/sessions','/main','/main/','/main/ws?probe=1','/api/desktop','/api/voice/status','/computer/view/'])expect((await control.app.inject(path)).statusCode).toBe(404);
  for(const path of ['/openclaw','/docker'])expect((await control.app.inject(path)).statusCode).toBe(200);
  expect(await f.store.get('main-subagent-bridge-token')).toBeUndefined();expect(await lstat(join(f.config.privateDir,'main-openclaw')).then(()=>true,()=>false)).toBe(false);
  await control.close();control=undefined;
 });
 it('completes shutdown within its bounded grace even when a client leaves a half-sent request open',async()=>{
  control=await createControl(await config(),{webRoot:join(f.root,'no-web-assets')});
  await control.app.listen({host:'127.0.0.1',port:0});const address=control.app.server.address();if(!address||typeof address==='string')throw new Error('Control did not listen on TCP');
  const socket=connect(address.port,'127.0.0.1');await once(socket,'connect');socket.on('error',()=>{});
  // Headers never terminate: Node does not classify this socket as idle, so server.close() alone would wait for the client forever.
  socket.write('GET /health/ready HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Unfinished: ');await new Promise(resolve=>setTimeout(resolve,200));
  const started=Date.now();await control.close();control=undefined;socket.destroy();
  expect(Date.now()-started).toBeLessThan(45_000);
 },60_000);
 it('completes owner setup without creating a retired Linux desktop or managed Main row',async()=>{
  await f.db.sql`INSERT INTO auth_user(id,name,email) VALUES(${f.ownerId},'Host owner',${f.ownerId+'@example.invalid'})`;
  await f.db.sql`UPDATE owner_settings SET user_id=${f.ownerId} WHERE singleton`;
  control=await createControl(await config(),{webRoot:join(f.root,'no-web-assets')});
  expect((await control.app.inject('/health/ready')).statusCode).toBe(200);
  expect(await f.db.sql`SELECT 1 FROM main_agents`).toHaveLength(0);
  expect(await f.db.sql`SELECT 1 FROM main_desktops`).toHaveLength(0);
  expect((await control.app.inject('/api/setup/status')).json().setupComplete).toBe(true);
 });
 it('fences a live legacy receipt read-only without adopting or signalling its process',async()=>{
  const selected=await config(),directory=join(f.config.privateDir,'main-openclaw'),path=join(directory,'host-lifecycle.json');await privateDirectory(directory);
  await writePrivate(path,{phase:'running',pid:process.pid});const before=await readFile(path,'utf8'),signal=vi.spyOn(process,'kill');
  await expect(assertRetiredHostStopped(selected)).rejects.toMatchObject({code:'legacy_runtime_unsettled'});
  expect(signal).not.toHaveBeenCalled();expect(await readFile(path,'utf8')).toBe(before);
 });
 it('permits an unrelated standalone listener on the retired port in a fresh installation',async()=>{
  const listener=createServer(),started=Promise.withResolvers<void>();listener.once('error',started.reject);listener.listen(0,'127.0.0.1',started.resolve);await started.promise;
  try{const address=listener.address();if(!address||typeof address==='string')throw new Error('Missing standalone test listener');
   control=await createControl({...f.config,mainGatewayPort:address.port},{webRoot:join(f.root,'no-web-assets')});
   expect((await control.app.inject('/health/ready')).statusCode).toBe(200);expect(await f.db.sql`SELECT 1 FROM main_agents`).toHaveLength(0);
   await control.close();control=undefined;
  }finally{const closed=Promise.withResolvers<void>();listener.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;}
 });
 it('honors joined clean-stop evidence independently of PID reuse or an unrelated listener',async()=>{
  const listener=createServer(),started=Promise.withResolvers<void>();listener.once('error',started.reject);listener.listen(0,'127.0.0.1',started.resolve);await started.promise;
  try{const address=listener.address();if(!address||typeof address==='string')throw new Error('Missing unrelated test listener');
   const directory=join(f.config.privateDir,'main-openclaw'),path=join(directory,'host-lifecycle.json');await privateDirectory(directory);
   for(const pid of [process.pid,undefined]){await writePrivate(path,{phase:'stopped',exitCode:0,signal:null,controlPid:process.pid,launchId:randomUUID(),version:'2026.10.9',buildId:'synthetic-joined-stop',...pid?{pid}:{}});const before=await readFile(path,'utf8');await assertRetiredHostStopped({...f.config,mainGatewayPort:address.port});expect(await readFile(path,'utf8')).toBe(before);}
  }finally{const closed=Promise.withResolvers<void>();listener.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;}
 });
 it('honors the exact historical joined-stop receipt read-only despite PID reuse',async()=>{
  const directory=join(f.config.privateDir,'main-openclaw'),path=join(directory,'host-lifecycle.json');await privateDirectory(directory);
  await writePrivate(path,{phase:'stopped',controlPid:52395,pid:process.pid});const before=await readFile(path,'utf8'),signal=vi.spyOn(process,'kill');
  await assertRetiredHostStopped(await config());expect(signal).not.toHaveBeenCalled();expect(await readFile(path,'utf8')).toBe(before);
 });
 it.each([
  {phase:'running',controlPid:52395,pid:52481},
  {phase:'stopped',controlPid:52395},
  {phase:'stopped',controlPid:52395,pid:52481,exitCode:1},
  {phase:'stopped',controlPid:52395,pid:52481,exitCode:0},
 ])('does not interpret ambiguous or incomplete newer evidence as a historical clean stop: %j',async value=>{
  const directory=join(f.config.privateDir,'main-openclaw'),path=join(directory,'host-lifecycle.json');await privateDirectory(directory);await writePrivate(path,value);const before=await readFile(path,'utf8');
  await expect(assertRetiredHostStopped(await config())).rejects.toMatchObject({code:'legacy_runtime_unsettled'});expect(await readFile(path,'utf8')).toBe(before);
 });
 it('exempts only hash-bound inert restored archives and never overrides a launch receipt',async()=>{
  const listener=createServer(),started=Promise.withResolvers<void>();listener.once('error',started.reject);listener.listen(0,'127.0.0.1',started.resolve);await started.promise;
  try{const address=listener.address();if(!address||typeof address==='string')throw new Error('Missing source test listener');
   const selected={...f.config,mainGatewayPort:address.port},directory=join(f.config.privateDir,'main-openclaw'),path=join(directory,'openclaw.json'),marker=join(f.config.privateDir,'retired-native-archive.json');await privateDirectory(directory);
   await writePrivate(path,{gateway:{mode:'local'}});const bytes=await readFile(path),receipt={backupId:randomUUID(),nativeConfigSha256:createHash('sha256').update(bytes).digest('hex')};
   await writePrivate(marker,receipt);await assertRetiredHostStopped(selected);
   await writePrivate(marker,{...receipt,nativeConfigSha256:'0'.repeat(64)});await expect(assertRetiredHostStopped(selected)).rejects.toMatchObject({code:'legacy_runtime_unsettled'});
   await writePrivate(marker,{...receipt,backupId:'not-an-id'});await expect(assertRetiredHostStopped(selected)).rejects.toMatchObject({code:'legacy_runtime_unsettled'});
   await writePrivate(marker,receipt);await writePrivate(join(directory,'host-lifecycle.json'),{phase:'running',pid:process.pid});await expect(assertRetiredHostStopped(selected)).rejects.toMatchObject({code:'legacy_runtime_unsettled'});
  }finally{const closed=Promise.withResolvers<void>();listener.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;}
 });
 it('respects durable operator pause instead of resuming on startup',async()=>{
  await f.store.set('operator-paused','owner maintenance');control=await createControl(await config(),{webRoot:join(f.root,'no-web-assets')});
  expect((await control.app.inject('/health/ready')).statusCode).toBe(503);expect(await f.store.get('operator-paused')).toBe('owner maintenance');
 });
});
