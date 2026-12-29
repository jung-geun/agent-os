import {copyFile,mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {PluginListResponse,parsePluginManifest} from '@agent-os/contracts/plugin';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {MemoryFacade} from '../../apps/control/src/memory-facade.ts';
import type {AgentVault,MemoryNote,NativeMemory} from '../../apps/control/src/native-memory.ts';
import {PluginHost} from '../../apps/control/src/plugin-host.ts';
import {registerPluginRoutes} from '../../apps/control/src/plugin-routes.ts';
import {agentVaultHandles,configureAgentVaultPlugin,liveAgentVaultTools} from '../../apps/control/src/plugins/agent-vault/deps.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';

/*
 * The Agent Vault plugin under the real PluginHost (the plugin's own plugin.json and server.ts; a temporary plugin folder only holds a
 * copy of the manifest and a one-line entry that re-exports the real server.ts, so no other plugin of the repository is loaded).
 * The vault itself is a stand-in for the MCP client: the existing service/graph/upload/dream code runs on top of it.
 */
const realDir=fileURLToPath(new URL('../../apps/control/src/plugins/agent-vault/',import.meta.url));
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 if(kind==='delegated')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[],delegated:true} as never;
 if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
const run=(role:'main'|'coding'|'task')=>({runId:'r',sessionId:'s',role}) as unknown as NativeRunContext;
const note=(title:string,ref='memory:1'):MemoryNote=>({title,content:title+' 내용',kind:'knowledge',date:null,ref});

function fakeVault(){
 const calls:string[]=[];
 const vault={
  bundle:'/fake/bundle',vaultPath:'/fake/vault',version:'0.0.0-test',
  status:()=>({state:'ready' as const,detail:'fake vault'}),
  tool:async(name:string)=>{calls.push('tool:'+name);return name==='project_list'?{projects:[]}:{};},
  search:async(query:string)=>{calls.push('search:'+query);return [note('금고 기억')];},
  remember:async(input:{title:string})=>{calls.push('remember:'+input.title);return {ref:'memory:7',created:true};},
  record:async(input:{slug:string})=>{calls.push('record:'+input.slug);},
  read:async(ref:string)=>({ref,title:'금고 기억',content:'본문',kind:'knowledge',date:null,scope:'project' as const,project:null,tags:[],truncated:false}),
  close:async()=>{calls.push('close');}
 };
 return {vault:vault as unknown as AgentVault,calls};
}

let dir='',root='',app:FastifyInstance,host:PluginHost,facade:MemoryFacade,fake:ReturnType<typeof fakeVault>;
const fallbackCalls:string[]=[];
const fallback:NativeMemory={status:()=>({state:'ready',detail:'old store'}),search:async()=>{fallbackCalls.push('search');return [note('옛 저장소','memory:old')];},remember:async()=>undefined,record:async()=>{fallbackCalls.push('record');}};

async function boot(options:{configure?:boolean;registerTools?:boolean;withFallback?:boolean}={}){
 fake=fakeVault();
 facade=new MemoryFacade(options.withFallback===false?{}:{fallback});
 const store=new PrivateStore(join(dir,'private'));await store.initialize();
 if(options.configure!==false)configureAgentVaultPlugin({home:join(dir,'home'),privateDir:join(dir,'private'),userHome:join(dir,'user'),store,
  light:()=>({status:async()=>({config:{}}),options:{models:{}}}) as never,createVault:()=>fake.vault,registerTools:options.registerTools});
 host=new PluginHost({root,privateStore:store,dataRoot:join(dir,'plugin-data'),environment:{agentosVersion:'0.1.0',installMethod:'source',edition:'macos',devEnvironment:false},
  auth,services:{'agent.memory-provider':facade},activateTimeoutMs:2000,closeTimeoutMs:2000,reservedToolNames:[]});
 app=Fastify();
 app.setErrorHandler((error:unknown,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error',message:error instanceof Error?error.message:''}}));
 await host.load();host.register(app);registerPluginRoutes(app,{plugins:host,auth});
 await app.ready();await host.start();
}
const call=(method:'GET'|'POST'|'PUT',url:string,whoIs:string|null='owner')=>app.inject({method,url,headers:whoIs?{'x-who':whoIs}:{}});
const item=async()=>PluginListResponse.parse((await call('GET','/api/plugins')).json()).items.find(i=>i.id==='agent-vault')!;

beforeEach(async()=>{
 dir=await mkdtemp(join(tmpdir(),'plugin-vault-'));root=join(dir,'plugins');fallbackCalls.length=0;
 await mkdir(join(root,'agent-vault'),{recursive:true});
 await copyFile(join(realDir,'plugin.json'),join(root,'agent-vault','plugin.json'));
 await writeFile(join(root,'agent-vault','server.ts'),'export {default} from '+JSON.stringify(join(realDir,'server.ts'))+';\n');
});
afterEach(async()=>{await app?.close();configureAgentVaultPlugin(null);await rm(dir,{recursive:true,force:true});});

describe('agent-vault manifest',()=>{
 it('keeps the old app id, paths and aliases and declares exactly the routes of the fixed policy table (all deny)',async()=>{
  const {readFile}=await import('node:fs/promises');
  const parsed=parsePluginManifest(await readFile(join(realDir,'plugin.json'),'utf8'));
  expect(parsed.ok).toBe(true);if(!parsed.ok)return;
  const m=parsed.manifest;
  expect(m.apps).toHaveLength(1);
  expect(m.apps[0]).toMatchObject({id:'agent-vault',path:'/vault',aliases:['/knowledge','/memory'],launcher:true,group:'자료'});
  expect(m.legacy.appIds).toEqual(['agent-vault']);
  expect(m.routes).toEqual([]);
  const declared=m.legacyRoutes.map(r=>r.method+' '+r.path+' '+r.agent).sort();
  const fixed=agentRoutePolicies.filter(([,url])=>url.startsWith('/api/agent-vault/')).map(([method,url,policy])=>method+' '+url+' '+policy).sort();
  expect(declared).toEqual(fixed);
  expect(m.tools.map(t=>[t.name,t.risk])).toEqual([['memory_search','read'],['memory_remember','write-own'],['vault_read','read']]);
  expect(m.capabilities).toContain('agent.memory-provider');
 });
});

describe('agent-vault plugin under the host',()=>{
 it('activates, serves the old routes at their old paths, and provides the memory',async()=>{
  await boot();
  expect(await item()).toMatchObject({id:'agent-vault',state:'active',enabled:true,error:null});
  expect(facade.provider).toEqual({id:'agent-vault'});
  const status=await call('GET','/api/agent-vault/status');
  expect(status.statusCode).toBe(200);expect(status.headers['cache-control']).toBe('no-store');
  expect(status.json()).toMatchObject({state:'ready',bundle:{found:true,path:'/fake/bundle'}});
  expect((await call('GET','/api/agent-vault/uploads/jobs')).statusCode).toBe(200);
  expect((await call('GET','/api/agent-vault/dream')).statusCode).toBe(200);
  expect((await call('GET','/api/agent-vault/journal/housekeeping')).statusCode).toBe(200);
  expect((await call('GET','/api/agent-vault/journal/housekeeping','delegated')).statusCode).toBe(403);
  // same errors as before: no session 401, agent credentials 403 (policy deny), a delegated agent projection 403
  expect((await call('GET','/api/agent-vault/status',null)).statusCode).toBe(401);
  expect((await call('GET','/api/agent-vault/status','agent')).statusCode).toBe(403);
  expect((await call('GET','/api/agent-vault/status','delegated')).statusCode).toBe(403);
  expect((await call('PUT','/api/agent-vault/dream/settings','owner')).statusCode).not.toBe(404);
  // the managed bundle and the 1.4/1.5 upkeep: owner only
  const update=await call('GET','/api/agent-vault/update');
  expect(update.statusCode).toBe(200);
  expect(update.json()).toMatchObject({installed:{found:false,version:null},settings:{autoUpdate:'notify'},active:{path:'/fake/bundle'}});
  expect((await call('GET','/api/agent-vault/update','agent')).statusCode).toBe(403);
  expect((await call('GET','/api/agent-vault/update','delegated')).statusCode).toBe(403);
  expect((await call('POST','/api/agent-vault/update/apply','delegated')).statusCode).toBe(403);
  expect((await call('GET','/api/agent-vault/embed')).json()).toMatchObject({embedding:null,job:null,neuralEngine:{supported:expect.any(Boolean)}});
  expect((await call('GET','/api/agent-vault/embed','agent')).statusCode).toBe(403);
  expect((await call('GET','/api/agent-vault/wiki-lint')).json()).toMatchObject({last:null});
  expect((await call('POST','/api/agent-vault/wiki-lint/run','agent')).statusCode).toBe(403);
  expect(agentVaultHandles()?.updater).toBeDefined();
  expect((await facade.search('질문'))[0]!.title).toBe('금고 기억');
  await facade.record({slug:'run-1',title:'t',content:'c'});
  expect(fake.calls).toContain('search:질문');expect(fake.calls).toContain('record:run-1');
  expect(fallbackCalls).toEqual([]);
  expect(agentVaultHandles()?.vault).toBe(fake.vault);
  expect(liveAgentVaultTools().available).toBe(true);
 });

 it('adds memory_search, memory_remember and vault_read for every role and they work through the facade',async()=>{
  await boot();
  for(const role of ['main','coding','task'] as const)expect(host.toolsFor(run(role)).map(t=>t.name).sort()).toEqual(['memory_remember','memory_search','vault_read']);
  const tools=Object.fromEntries(host.toolsFor(run('task')).map(t=>[t.name,t]));
  const found=await tools.memory_search!.execute('c1',{query:'기억'} as never);
  expect(JSON.stringify(found)).toContain('금고 기억');
  await tools.memory_remember!.execute('c2',{title:'새 기억',content:'내용'} as never);
  expect(fake.calls).toContain('remember:새 기억');
  expect(JSON.stringify(await tools.vault_read!.execute('c3',{ref:'memory:7'} as never))).toContain('본문');
 });

 it('registerTools:false leaves the tools to the core (no duplicates)',async()=>{
  await boot({registerTools:false});
  expect(host.toolsFor(run('main'))).toEqual([]);
  expect(facade.provider).toEqual({id:'agent-vault'});
 });

 it('switching it off: app and routes closed, tools gone, the facade falls back; switching on again finds the same vault',async()=>{
  await boot();
  const off=await host.setEnabled('agent-vault',false,'owner');
  expect(off).toMatchObject({enabled:false,state:'inactive'});
  expect(facade.provider).toBeNull();
  expect(fake.calls).toContain('close');
  expect(agentVaultHandles()).toBeNull();
  expect(liveAgentVaultTools().handles('memory_search',{})).toBe(false);
  const closed=await call('GET','/api/agent-vault/status');
  expect(closed.statusCode).toBe(404);expect(closed.json().error.code).toBe('plugin_disabled');
  expect((await call('GET','/api/agent-vault/notes')).statusCode).toBe(404);
  expect(host.toolsFor(run('main'))).toEqual([]);
  // memory tools of the core now work on the fallback
  expect((await facade.search('x'))[0]!.title).toBe('옛 저장소');
  expect(facade.status().detail).toBe('old store');
  const on=await host.setEnabled('agent-vault',true,'owner');
  expect(on).toMatchObject({enabled:true,state:'active'});
  expect(facade.provider).toEqual({id:'agent-vault'});
  expect((await facade.search('x'))[0]!.title).toBe('금고 기억');
  expect((await call('GET','/api/agent-vault/status')).statusCode).toBe(200);
 });

 it('without a fallback the facade is unavailable while the plugin is off',async()=>{
  await boot({withFallback:false});
  expect(facade.available).toBe(true);
  await host.setEnabled('agent-vault',false,'owner');
  expect(facade.available).toBe(false);
  expect(facade.status().state).toBe('unavailable');
 });

 it('without the Control settings the plugin fails alone and Control keeps running',async()=>{
  await boot({configure:false});
  expect(await item()).toMatchObject({state:'failed',enabled:true});
  expect((await item()).error).toMatch(/configureAgentVaultPlugin/);
  expect(facade.provider).toBeNull();
  const res=await call('GET','/api/agent-vault/status');
  expect(res.statusCode).toBe(503);expect(res.json().error.code).toBe('plugin_failed');
  expect((await call('GET','/api/plugins')).statusCode).toBe(200);
 });

 it('refuses a second memory provider while the vault is the provider',async()=>{
  await boot();
  expect(()=>facade.provide('other',fallback)).toThrowError(expect.objectContaining({code:'memory_provider_conflict'}));
  expect(facade.provider).toEqual({id:'agent-vault'});
 });
});
