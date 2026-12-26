import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {NamedVolumeStore} from '@agent-os/runtime';
import type * as RuntimeModule from '@agent-os/runtime';
import type * as VolumeModule from '../../packages/runtime/src/volumes.ts';
import {KnowledgeService} from '@agent-os/knowledge';
import {createControl,type Control} from '../../apps/control/src/main.ts';
import {ComputeBudgetService} from '../../apps/control/src/compute-budget.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
const freePort=async()=>{const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const port=(server.address() as AddressInfo).port;await new Promise<void>(done=>server.close(()=>done()));return port;};
import {checkWebBuild} from '../../apps/web/src/web-version.ts';
import {reloadGuardKey,type ChunkRecoveryDeps} from '../../apps/web/src/stale-chunk.ts';

// Control starts without Docker or a sandbox runtime here (as in plugin-integration.test.ts).
vi.mock('@agent-os/runtime',async original=>({...await original<typeof RuntimeModule>(),createSandboxRuntime:vi.fn(async()=>({lookup:vi.fn(async()=>undefined),inspect:vi.fn(async()=>{throw new Error('No sandbox was allocated');})}))}));
vi.mock('../../packages/runtime/src/volumes.ts',async original=>({...await original<typeof VolumeModule>(),dockerCommand:vi.fn(async()=>JSON.stringify([{Id:'sha256:'+'a'.repeat(64)}]))}));
vi.mock('../../packages/runtime/src/screen-docker.ts',()=>({desktopDockerCommand:vi.fn(async()=>Buffer.from(''))}));

// Owner, 2026-12-19: the phone's home-screen app kept the 0.1.35 page after the 0.1.36 update and could open no Discord session
// ("Unrecognized key: categoryName"). The page must notice the new build on its first API answer and reload.
const deps=(mine:string|null):ChunkRecoveryDeps&{reloads:number;store:Map<string,string>;t:number}=>{
 const store=new Map<string,string>();
 const d={reloads:0,store,t:1_000_000,currentAsset:()=>mine,fetchIndex:async()=>'',storage:{getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>{store.set(k,v);}},now:()=>d.t,reload:()=>{d.reloads++;}};
 return d;
};
describe('web build check on API answers',()=>{
 it('reloads once when the server serves another build, not again within the guard',()=>{
  const d=deps('assets/index-OLD11111.js');
  expect(checkWebBuild('assets/index-NEW22222.js',d,()=>false)).toBe('reloading');
  expect(d.reloads).toBe(1);expect(d.store.has(reloadGuardKey)).toBe(true);
  expect(checkWebBuild('assets/index-NEW22222.js',d,()=>false)).toBe('guarded');
  expect(d.reloads).toBe(1);
 });
 it('keeps the page for the same build, the dev server and a missing header',()=>{
  expect(checkWebBuild('assets/index-SAME1111.js',deps('assets/index-SAME1111.js'),()=>false)).toBe('same');
  expect(checkWebBuild('assets/index-NEW22222.js',deps(null),()=>false)).toBe('unknown');
  expect(checkWebBuild(null,deps('assets/index-OLD11111.js'),()=>false)).toBe('unknown');
 });
 it('asks instead of reloading while something typed is not sent',()=>{
  const d=deps('assets/index-OLD11111.js');
  expect(checkWebBuild('assets/index-NEW22222.js',d,()=>true)).toBe('typing');
  expect(d.reloads).toBe(0);
 });
});

describe('server says which web build it serves',()=>{
 let f:IntegrationFixture|undefined,control:Control|undefined;
 afterEach(async()=>{try{await control?.close();}finally{control=undefined;vi.restoreAllMocks();await f?.close();f=undefined;}},60_000);
 it('names the entry script of its web build on API answers and never lets the page itself be cached',async()=>{
  f=await integrationFixture();
  vi.spyOn(LibraryService.prototype,'seedDefaults').mockResolvedValue(undefined);
  vi.spyOn(NamedVolumeStore.prototype,'inspectImage').mockResolvedValue({id:'sha256:'+'a'.repeat(64),architecture:'arm64',user:'1000',workingDir:'/sandbox',executables:{}});
  vi.spyOn(ComputeBudgetService.prototype,'start').mockResolvedValue(undefined);
  vi.spyOn(ComputeBudgetService.prototype,'reconcile').mockResolvedValue(undefined);
  vi.spyOn(KnowledgeService.prototype,'start').mockResolvedValue(undefined);
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  const webRoot=join(f.root,'web');await mkdir(join(webRoot,'assets'),{recursive:true});
  await writeFile(join(webRoot,'index.html'),'<!doctype html><script type="module" crossorigin src="/assets/index-NEW22222.js"></script>');
  await writeFile(join(webRoot,'assets','index-NEW22222.js'),'');
  control=await createControl({...f.config,controlPort:await freePort(),mainGatewayPort:await freePort()},{webRoot});
  const api=await control.app.inject({url:'/api/setup/status'});
  expect(api.headers['x-agentos-web']).toBe('assets/index-NEW22222.js');
  const page=await control.app.inject({url:'/'});
  expect(page.statusCode).toBe(200);
  expect(String(page.headers['cache-control'])).toContain('no-cache');
  // No search engine lists the console: neither its pages nor the API's answers.
  for(const answer of [page,api])expect(answer.headers['x-robots-tag']).toContain('noindex');
  const asset=await control.app.inject({url:'/assets/index-NEW22222.js'});
  expect(asset.headers['x-agentos-web']).toBeUndefined();
 },60_000);
});
