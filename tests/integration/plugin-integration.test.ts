import {readFileSync,readdirSync} from 'node:fs';
import {mkdir,writeFile} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {NamedVolumeStore} from '@agent-os/runtime';
import type * as RuntimeModule from '@agent-os/runtime';
import type * as VolumeModule from '../../packages/runtime/src/volumes.ts';
import {KnowledgeService} from '@agent-os/knowledge';
import {parsePluginManifest} from '@agent-os/contracts/plugin';
import {createControl,type Control} from '../../apps/control/src/main.ts';
import {ComputeBudgetService} from '../../apps/control/src/compute-budget.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/*
 * The four first-party plugins wired into Control (docs/plugins.md §11 I1/I3): the legacy routes keep their policy rows, main.ts no
 * longer registers what the plugins serve, and the dev gate decides whether the agent-upgrade plugin (agentos_upgrade, proposal
 * approve/reject, /api/source-dev*) exists, while release watching and the upgrade status/revert (agent-update) and the core upgrade
 * service (CLI overview, approvals, runner) stay.
 */
vi.mock('@agent-os/runtime',async original=>({...await original<typeof RuntimeModule>(),createSandboxRuntime:vi.fn(async()=>({lookup:vi.fn(async()=>undefined),inspect:vi.fn(async()=>{throw new Error('No sandbox was allocated');})}))}));
vi.mock('../../packages/runtime/src/volumes.ts',async original=>({...await original<typeof VolumeModule>(),dockerCommand:vi.fn(async()=>JSON.stringify([{Id:'sha256:'+'a'.repeat(64)}]))}));
vi.mock('../../packages/runtime/src/screen-docker.ts',()=>({desktopDockerCommand:vi.fn(async()=>Buffer.from(''))}));

const pluginRoot=fileURLToPath(new URL('../../apps/control/src/plugins/',import.meta.url));
const manifests=readdirSync(pluginRoot,{withFileTypes:true}).filter(entry=>entry.isDirectory()).flatMap(entry=>{
 let text:string;try{text=readFileSync(join(pluginRoot,entry.name,'plugin.json'),'utf8');}catch{return [];}
 const parsed=parsePluginManifest(text);if(!parsed.ok)throw new Error(entry.name+': '+parsed.errors.join('; '));
 return [parsed.manifest];
});

describe('plugin integration: static wiring',()=>{
 it('finds the first-party plugins (agent-update, agent-upgrade, agent-vault, docker, feeds)',()=>{
  expect(manifests.map(m=>m.id).sort()).toEqual(['agent-update','agent-upgrade','agent-vault','docker','feeds']);
 });
 it('keeps every legacy route of a plugin in the fixed policy table with the same policy (no gap, no conflict)',()=>{
  const fixed=new Map(agentRoutePolicies.map(([method,path,policy])=>[method+' '+path,policy]));
  const problems:string[]=[];
  for(const m of manifests)for(const route of m.legacyRoutes){
   const key=route.method+' '+route.path,policy=fixed.get(key);
   if(policy===undefined)problems.push(m.id+': '+key+' missing');else if(policy!==route.agent)problems.push(m.id+': '+key+' '+policy+' ≠ '+route.agent);
  }
  expect(problems).toEqual([]);
 });
 it('main.ts no longer registers what the plugins serve',()=>{
  const main=readFileSync(new URL('../../apps/control/src/main.ts',import.meta.url),'utf8');
  for(const call of ['registerDockerRoutes(','registerDockerHostRoutes(','registerAgentVaultRoutes(','registerAgentVaultDreamRoutes(','registerUpgradeRoutes(','registerSourceDevRoutes(','new PackageUpdateWatcher(','new ReleaseWatcher(','new AgentVault(','new AgentVaultDream('])
   expect(main,call).not.toContain(call);
  // the core keeps the upgrade service, its restart hooks, the Discord approval cards and the swapped web files
  for(const kept of ['new UpgradeService(','upgrade.restartHooks=','new DiscordApprovals(','serveSwappedWebFiles(app'])expect(main,kept).toContain(kept);
 });
});

async function freePort(){const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const address=server.address();await new Promise<void>(done=>server.close(()=>done()));if(!address||typeof address==='string')throw new Error('no port');return address.port;}
function raw(port:number,method:string,path:string,headers:Record<string,string>={}):Promise<{status:number;body:string}>{
 const {promise,resolve,reject}=Promise.withResolvers<{status:number;body:string}>();
 const req=request({host:'127.0.0.1',port,method,path,headers:{host:'127.0.0.1:'+port,...headers}},response=>{let text='';response.setEncoding('utf8');response.on('data',(chunk:string)=>{text+=chunk;});response.on('end',()=>resolve({status:response.statusCode??0,body:text}));});
 req.on('error',reject);req.end();
 return promise;
}
const code=(body:string)=>{try{return (JSON.parse(body) as {error?:{code?:string}}).error?.code;}catch{return undefined;}};

describe('plugin integration: Control with and without development mode',()=>{
 let f:IntegrationFixture|undefined,control:Control|undefined;
 const savedDev=process.env.AGENTOS_DEV;
 afterEach(async()=>{
  try{await control?.close();}finally{control=undefined;vi.restoreAllMocks();await f?.close();f=undefined;if(savedDev===undefined)delete process.env.AGENTOS_DEV;else process.env.AGENTOS_DEV=savedDev;}
 },60_000);
 async function start(dev:boolean){
  if(dev)process.env.AGENTOS_DEV='1';else delete process.env.AGENTOS_DEV;
  f=await integrationFixture();
  vi.spyOn(LibraryService.prototype,'seedDefaults').mockResolvedValue(undefined);
  vi.spyOn(NamedVolumeStore.prototype,'inspectImage').mockResolvedValue({id:'sha256:'+'a'.repeat(64),architecture:'arm64',user:'1000',workingDir:'/sandbox',executables:{}});
  vi.spyOn(ComputeBudgetService.prototype,'start').mockResolvedValue(undefined);
  vi.spyOn(ComputeBudgetService.prototype,'reconcile').mockResolvedValue(undefined);
  vi.spyOn(KnowledgeService.prototype,'start').mockResolvedValue(undefined);
  const port=await freePort();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  const webRoot=join(f.root,'web');await mkdir(webRoot,{recursive:true});await writeFile(join(webRoot,'index.html'),'<!doctype html>');
  control=await createControl({...f.config,controlPort:port,mainGatewayPort:await freePort()},{webRoot});
  await control.app.listen({host:'127.0.0.1',port});
  const token=(await f.store.get('cli-owner-token'))!;
  return {port,cli:(path:string)=>raw(port,'GET',path,{authorization:'Bearer '+token})};
 }

 it('outside development mode (production after .agentos-dev is removed): no proposals or source-dev, but the release watcher and upgrade status stay',async()=>{
  const {port,cli}=await start(false);
  for(const path of ['/api/source-dev/root','/api/source-dev/patches']){
   const answer=await raw(port,'GET',path);
   expect(answer.status,path).toBe(404);expect(['plugin_disabled','plugin_unavailable'],path).toContain(code(answer.body));
  }
  const approve=await raw(port,'POST','/api/upgrade/11111111-1111-4111-8111-111111111111/approve');
  expect(approve.status).toBe(404);expect(['plugin_disabled','plugin_unavailable']).toContain(code(approve.body));
  // release updates are not a development feature: agent-update serves the upgrade status, revert and the release routes (owner check answers)
  for(const path of ['/api/upgrade','/api/upgrade/11111111-1111-4111-8111-111111111111','/api/plugins/agent-update/status'])
   expect([401,403],path).toContain((await raw(port,'GET',path)).status);
  // Docker and Agent Vault are on: the gate is open and the owner check answers (not a 404)
  for(const path of ['/api/docker/host','/api/docker','/api/agent-vault/status','/api/agent-vault/dream']){
   const answer=await raw(port,'GET',path);
   expect([401,403],path+' '+answer.body).toContain(answer.status);
  }
  const overview=JSON.parse((await cli('/api/cli/overview')).body) as {upgrade:{busy:boolean;releases:unknown}};
  expect(overview.upgrade.busy).toBe(false);
  expect(overview.upgrade.releases).not.toBeNull();
  const settings=JSON.parse((await cli('/api/cli/settings')).body) as {items:{key:string}[]};
  const keys=settings.items.map(item=>item.key);
  expect(keys).toContain('upgrade.autoRelease');
  // settings-everywhere rows are wired (limits through the owner principal, host policy, tools, env)
  expect(keys).toEqual(expect.arrayContaining(['limits.maxRuns','host.approvalPolicy','tools.disabled']));
 },180_000);

 it('in development mode the agent-upgrade plugin adds proposals and source-dev next to the release watcher',async()=>{
  const {port,cli}=await start(true);
  const answer=await raw(port,'GET','/api/upgrade');
  expect(answer.status).toBe(401);// served: the owner check answers
  expect((await raw(port,'GET','/api/source-dev/root')).status).toBe(401);
  const overview=JSON.parse((await cli('/api/cli/overview')).body) as {upgrade:{releases:{auto:boolean}|null}};
  expect(overview.upgrade.releases).not.toBeNull();
  const keys=(JSON.parse((await cli('/api/cli/settings')).body) as {items:{key:string}[]}).items.map(item=>item.key);
  expect(keys).toContain('upgrade.autoRelease');
 },180_000);
});
