import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {parsePluginManifest} from '@agent-os/contracts/plugin';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {PluginHost} from '../../apps/control/src/plugin-host.ts';
import {registerPluginRoutes} from '../../apps/control/src/plugin-routes.ts';
import {registerDockerRoutes} from '../../apps/control/src/docker-routes.ts';
import {registerDockerHostRoutes} from '../../apps/control/src/docker-host-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import type {DockerPluginService} from '../../apps/control/src/plugins/docker/server.ts';
import {entryIdOfPath,loadPluginWebEntry,buildLoaders} from '../../apps/web/src/plugin-registry.ts';

/* Docker plugin (docs/plugins.md §8.1) on the real plugin host: the old routes at their old paths with the old policy, on/off, nothing else changes. */
const root=fileURLToPath(new URL('../../apps/control/src/plugins/',import.meta.url));
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 if(kind==='delegated')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[],delegated:true} as never;
 if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};

let dir='',app:FastifyInstance,host:PluginHost,hostCreated=0,actions:{method:string;url:string}[]=[];
const proxy={
 overview:async()=>({version:'27.0',tenants:[]}),
 handle:async(_tenant:unknown,request:{method:string;url:string})=>{actions.push({method:request.method,url:request.url});return {statusCode:204,body:Readable.from([])};}
};
const hostService={overview:async()=>({host:'local'}),endpoints:async()=>({items:[]}),removeEndpoint:async(id:unknown)=>({removed:id})};
const services={docker:{proxy,createHost:()=>{hostCreated+=1;return hostService;}} as unknown as DockerPluginService};

async function boot(){
 const store=new PrivateStore(join(dir,'private'));await store.initialize();
 host=new PluginHost({root,privateStore:store,dataRoot:join(dir,'plugin-data'),environment:{agentosVersion:'0.1.0',installMethod:'npm',edition:'macos',devEnvironment:false},auth,services:{...services,'host-bridge:package-update':{home:dir,store,installMethod:'npm',firstCheckDelayMs:3_600_000}}});
 app=Fastify();app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
  if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
  return reply.code(500).send({error:{code:'internal_error'}});
 });
 await host.load();host.register(app);registerPluginRoutes(app,{plugins:host,auth});await app.ready();await host.start();
}
const call=(method:'GET'|'POST'|'DELETE',url:string,whoIs:string|null='owner',payload?:unknown)=>app.inject({method,url,headers:whoIs?{'x-who':whoIs}:{},...payload!==undefined?{payload:payload as object}:{}});

beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'plugin-docker-'));hostCreated=0;actions=[];});
afterEach(async()=>{await app?.close();await rm(dir,{recursive:true,force:true});});

describe('docker plugin manifest',()=>{
 const manifest=()=>{const parsed=parsePluginManifest(readFileSync(join(root,'docker','plugin.json'),'utf8'));if(!parsed.ok)throw new Error(parsed.errors.join('; '));return parsed.manifest;};
 it('is a default-on first-party legacy plugin with the old app id and path',()=>{
  const m=manifest();
  expect(m).toMatchObject({id:'docker',publisher:'agentos',defaultEnabled:true,dev:false,legacy:{appIds:['docker'],settingKeys:[]}});
  expect(m.apps).toHaveLength(1);expect(m.apps[0]).toMatchObject({id:'docker',path:'/docker',group:'시스템',width:1080,height:720});
 });
 it('declares exactly the routes the old registrars add, with their body limits and the agent policy of agent-route-policy.ts',()=>{
  const seen:{method:string;path:string;bodyLimit?:number}[]=[];
  const recorder={...Object.fromEntries(['get','post','delete'].map(method=>[method,(path:string,a:unknown,b?:unknown)=>{seen.push({method:method.toUpperCase(),path,...typeof b==='function'&&a&&typeof a==='object'&&'bodyLimit' in a?{bodyLimit:(a as {bodyLimit:number}).bodyLimit}:{}});}]))};
  registerDockerRoutes(recorder as never,{docker:proxy as never,auth:auth as never});
  registerDockerHostRoutes(recorder as never,{docker:hostService as never,auth});
  const declared=manifest().legacyRoutes.map(r=>({method:r.method,path:r.path,...r.bodyLimit!==undefined?{bodyLimit:r.bodyLimit}:{}}));
  const key=(r:{method:string;path:string})=>r.method+' '+r.path;
  expect(declared.map(key).sort()).toEqual(seen.map(key).sort());
  for(const route of seen)expect(declared.find(r=>key(r)===key(route))?.bodyLimit,key(route)).toBe(route.bodyLimit);
  for(const route of manifest().legacyRoutes)expect(agentRoutePolicy(route.method,route.path),key(route)).toBe(route.agent);
 });
});

describe('docker plugin on the host',()=>{
 it('serves the old routes at the old paths and keeps owner-only behavior',async()=>{
  await boot();
  expect(host.get('docker')?.state).toBe('active');
  expect(hostCreated).toBe(1);
  expect((await call('GET','/api/docker')).json()).toMatchObject({version:'27.0'});
  expect((await call('GET','/api/docker/host')).json()).toEqual({host:'local'});
  expect((await call('GET','/api/docker/host/endpoints')).json()).toEqual({items:[]});
  expect((await call('DELETE','/api/docker/host/endpoints/abc')).json()).toEqual({removed:'abc'});
  expect((await call('GET','/api/docker',null)).statusCode).toBe(401);
  expect((await call('GET','/api/docker','agent')).statusCode).toBe(403);
  expect((await call('GET','/api/docker/host','delegated')).statusCode).toBe(403);
  expect((await call('GET','/api/docker')).headers['cache-control']).toBe('no-store');
 });
 it('runs container actions through the proxy and validates input like before',async()=>{
  await boot();
  const tenant={kind:'main',id:'abc',generation:1};
  const ok=await call('POST','/api/docker/action','owner',{tenant,kind:'containers',id:'c1',action:'stop'});
  expect(ok.statusCode).toBe(200);expect(ok.json()).toEqual({ok:true});expect(actions).toEqual([{method:'POST',url:'/containers/c1/stop'}]);
  expect((await call('POST','/api/docker/action','owner',{tenant,kind:'images',id:'i1',action:'stop'})).statusCode).toBe(422);
  expect((await call('POST','/api/docker/action','owner',{tenant,kind:'containers',id:'c1',action:'nope'})).statusCode).toBe(422);
  expect((await call('POST','/api/docker/action','agent',{tenant,kind:'containers',id:'c1',action:'stop'})).statusCode).toBe(403);
 });
 it('404s the routes and drops the app when turned off, and works again when turned on, without a restart',async()=>{
  await boot();
  expect((await call('POST','/api/plugins/docker/disable')).json().item).toMatchObject({id:'docker',enabled:false,state:'inactive'});
  const closed=await call('GET','/api/docker');expect(closed.statusCode).toBe(404);expect(closed.json().error.code).toBe('plugin_disabled');
  expect((await call('GET','/api/docker/host/endpoints')).statusCode).toBe(404);
  expect((await call('POST','/api/docker/action','owner',{})).statusCode).toBe(404);
  expect((await call('GET','/api/plugins')).json().items.find((i:{id:string})=>i.id==='docker')).toMatchObject({enabled:false,apps:[{id:'docker'}]});
  expect((await call('POST','/api/plugins/docker/enable')).json().item).toMatchObject({enabled:true,state:'active'});
  expect((await call('GET','/api/docker')).statusCode).toBe(200);
  expect(hostCreated).toBe(2);
 });
 it('fails only itself when Control gives no docker service (Control keeps running)',async()=>{
  const store=new PrivateStore(join(dir,'private'));await store.initialize();
  host=new PluginHost({root,privateStore:store,dataRoot:join(dir,'plugin-data'),environment:{agentosVersion:'0.1.0',installMethod:'npm',edition:'macos',devEnvironment:false},auth});
  app=Fastify();app.get('/api/core',async()=>({ok:true}));await host.load();host.register(app);await app.ready();await host.start();
  expect((await app.inject({method:'GET',url:'/api/core'})).statusCode).toBe(200);
  expect(host.get('docker')).toMatchObject({state:'failed'});
 });
});

describe('docker plugin web entry',()=>{
 it('is found by the registry glob rule and exports the page as the default app',async()=>{
  expect(entryIdOfPath('./plugins/docker/index.tsx')).toBe('docker');
  const entry=await loadPluginWebEntry('docker',buildLoaders({'./plugins/docker/index.tsx':async()=>({apps:{default:()=>null}})}));
  expect(Object.keys(entry!.apps)).toEqual(['default']);
 });
});
