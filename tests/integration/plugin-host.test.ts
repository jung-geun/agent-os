import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {PluginListResponse,PluginManifest} from '@agent-os/contracts/plugin';
import {PluginRuntime,pluginSecretStoreName} from '../../apps/control/src/plugin-context.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {PluginHost,type PluginLogger} from '../../apps/control/src/plugin-host.ts';
import {pluginRoutePolicies,pluginRoutePolicy} from '../../apps/control/src/plugin-policy.ts';
import {registerPluginRoutes} from '../../apps/control/src/plugin-routes.ts';
import {pluginStateName} from '../../apps/control/src/plugin-state.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {fixtureEvents} from '../fixtures/plugins/_events.ts';

const root=fileURLToPath(new URL('../fixtures/plugins/',import.meta.url));
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 if(kind==='delegated')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[],delegated:true} as never;
 if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
const errorHandler=(app:FastifyInstance)=>app.setErrorHandler((error,_request,reply)=>{
 if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
 if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input',message:error.message}});
 return reply.code(500).send({error:{code:'internal_error'}});
});

let dir='',app:FastifyInstance,host:PluginHost,logs:{level:string;data:object;message:string}[]=[],registered:string[]=[];
const logger:PluginLogger={info:(data,message)=>logs.push({level:'info',data,message}),warn:(data,message)=>logs.push({level:'warn',data,message}),error:(data,message)=>logs.push({level:'error',data,message})};
async function boot(options:{dev?:boolean}={}){
 const store=new PrivateStore(join(dir,'private'));await store.initialize();
 host=new PluginHost({root,privateStore:store,dataRoot:join(dir,'plugin-data'),environment:{agentosVersion:'0.1.0',installMethod:'source',edition:'macos',devEnvironment:options.dev===true},
  auth,logger,activateTimeoutMs:300,closeTimeoutMs:300,reservedToolNames:['read_file']});
 app=Fastify();errorHandler(app);registered=[];
 app.addHook('onRoute',route=>{for(const method of [route.method].flat())registered.push(method+' '+route.url);});
 app.get('/api/core/ping',async()=>({from:'core'}));
 await host.load();host.register(app);registerPluginRoutes(app,{plugins:host,auth});
 await app.ready();await host.start();
}
const call=(method:'GET'|'POST'|'HEAD',url:string,whoIs:string|null='owner')=>app.inject({method,url,headers:whoIs?{'x-who':whoIs}:{}});
const list=async()=>PluginListResponse.parse((await call('GET','/api/plugins')).json());
const item=async(id:string)=>(await list()).items.find(i=>i.id===id)!;
const run=(role:'main'|'coding'|'task')=>({runId:'r',sessionId:'s',role}) as unknown as NativeRunContext;

beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'plugin-host-'));logs=[];fixtureEvents().length=0;});
afterEach(async()=>{await app?.close();await rm(dir,{recursive:true,force:true});});

describe('plugin host: discovery and validation',()=>{
 it('discovers fixtures, validates manifests and reports why each one is not running',async()=>{
  await boot();
  const items=(await list()).items,by=Object.fromEntries(items.map(i=>[i.id,i]));
  expect(items.map(i=>i.id)).toEqual(['bad-manifest','broken-import','broken-route','broken-throw','dev-only','future','hello','legacy-clash','no-fs','slow','toolbox']);
  expect(by.hello).toMatchObject({state:'active',enabled:true,error:null,source:'first-party',version:'1.0.0',settingsKeys:['plugins.hello.greeting'],dataDir:'plugin-data/hello'});
  expect(by.toolbox!.state).toBe('active');
  expect(by['bad-manifest']).toMatchObject({state:'failed',enabled:false});expect(by['bad-manifest']!.error).toMatch(/매니페스트 오류: version/);
  expect(by['dev-only']).toMatchObject({state:'blocked',enabled:false,dev:true});expect(by['dev-only']!.error).toMatch(/개발 환경/);
  expect(by.future).toMatchObject({state:'blocked'});expect(by.future!.error).toMatch(/^engines/);
  expect(by['broken-import']).toMatchObject({state:'failed'});expect(by['broken-import']!.error).toMatch(/import 실패/);
  expect(by['broken-throw']!.error).toMatch(/boom/);
  expect(by['broken-route']!.error).toMatch(/선언하지 않은 라우트.*GET \/secret/);
  expect(by['no-fs']!.error).toMatch(/"fs\.data" 권한을 선언하지 않아/);
  expect(by.slow!.error).toMatch(/activate가 300ms 안에 끝나지 않았습니다/);
  expect(by['legacy-clash']!.error).toMatch(/라우트를 등록하지 못했습니다\(GET \/api\/core\/ping\)/);
  expect((await list()).devMode).toEqual({active:false,reasons:[]});
  // Control kept running: core and healthy plugin routes still answer
  expect((await call('GET','/api/core/ping')).json()).toEqual({from:'core'});
  expect((await call('GET','/api/plugins/hello/greet')).statusCode).toBe(200);
  expect(logs.some(l=>l.level==='error'&&(l.data as {plugin?:string}).plugin==='broken-throw')).toBe(true);
 });

 it('classifies every plugin route it registers (policy rows = registered routes, all deny)',async()=>{
  await boot();
  const pluginRoutes=registered.filter(r=>/ \/api\/plugins\/[a-z-]+(\/|$)/.test(r)&&!/\/api\/plugins\/:id\//.test(r));
  expect(pluginRoutes.sort()).toEqual(['GET /api/plugins/broken-route/ok','GET /api/plugins/broken-throw/status','GET /api/plugins/dev-only/ping','GET /api/plugins/hello/greet','GET /api/plugins/no-fs',
   'HEAD /api/plugins/broken-route/ok','HEAD /api/plugins/broken-throw/status','HEAD /api/plugins/dev-only/ping','HEAD /api/plugins/hello/greet','HEAD /api/plugins/no-fs'].sort());
  for(const route of pluginRoutes){const [method,url]=route.split(' ');expect(pluginRoutePolicy(method!,url!),route).toBe('deny');}
  expect(pluginRoutePolicy('GET','/api/plugins/hello/other')).toBeUndefined();
  expect(pluginRoutePolicies().find(r=>r.path==='/api/core/ping')).toMatchObject({pluginId:'legacy-clash',legacy:true,policy:'deny'});
  expect(host.routePolicyRows().some(r=>r.pluginId==='bad-manifest')).toBe(false);
 });
});

describe('plugin host: gate, isolation and storage',()=>{
 it('serves the hello route with its own store and settings, and refuses undeclared capabilities',async()=>{
  await boot();
  const first=(await call('GET','/api/plugins/hello/greet')).json(),second=(await call('GET','/api/plugins/hello/greet')).json();
  expect(first).toMatchObject({message:'안녕하세요',visits:1,dataDir:join(dir,'plugin-data','hello')});
  expect(second.visits).toBe(2);
  expect(first.denied).toEqual(['secrets:plugin_capability_denied','agent:plugin_capability_denied','docker:plugin_capability_denied']);
  const file=join(dir,'plugin-data','hello','visits');
  expect(await readFile(file,'utf8')).toBe('2');expect((await stat(file)).mode&0o777).toBe(0o600);
  // nothing of hello leaks into the shared private folder except the state/settings files the host owns
  await expect(stat(join(dir,'private','visits'))).rejects.toThrow();
 });

 it('closes the gate when disabled (404, deactivate + onClose) and reopens without restart',async()=>{
  await boot();
  expect((await call('POST','/api/plugins/hello/disable')).json().item).toMatchObject({id:'hello',enabled:false,state:'inactive'});
  const closed=await call('GET','/api/plugins/hello/greet');
  expect(closed.statusCode).toBe(404);expect(closed.json().error.code).toBe('plugin_disabled');expect(closed.json().error.message).toMatch(/플러그인이 꺼져 있습니다/);
  expect(fixtureEvents().filter(e=>e.startsWith('hello:'))).toEqual(['hello:activate','hello:deactivate','hello:close']);
  expect(host.settingRows().map(r=>r.key)).toContain('plugins.hello.enabled');
  expect(host.settingRows().map(r=>r.key)).not.toContain('plugins.hello.greeting');
  expect((await call('POST','/api/plugins/hello/enable')).json().item).toMatchObject({enabled:true,state:'active'});
  expect((await call('GET','/api/plugins/hello/greet')).json().visits).toBe(1);
  expect(fixtureEvents().filter(e=>e==='hello:activate')).toHaveLength(2);
 });

 it('isolates failed plugins: 503 on their routes, cleanup ran, undeclared route never exists',async()=>{
  await boot();
  const failed=await call('GET','/api/plugins/broken-throw/status');
  expect(failed.statusCode).toBe(503);expect(failed.json().error.code).toBe('plugin_failed');
  expect(fixtureEvents()).toContain('broken-throw:close');
  expect((await call('GET','/api/plugins/broken-route/ok')).statusCode).toBe(503);
  expect((await call('GET','/api/plugins/broken-route/secret')).statusCode).toBe(404);
  expect((await call('GET','/api/plugins/no-fs')).statusCode).toBe(503);
  // retrying the enable re-runs activate and fails the same way without taking anything else down
  const retried=(await call('POST','/api/plugins/broken-throw/enable')).json().item;
  expect(retried).toMatchObject({state:'failed',enabled:true});expect(retried.error).toMatch(/boom/);
  // a route that could not be registered stays failed for this process
  expect((await call('POST','/api/plugins/legacy-clash/enable')).json().item.state).toBe('failed');
  expect((await call('GET','/api/core/ping')).json()).toEqual({from:'core'});
  expect((await call('GET','/api/plugins/hello/greet')).statusCode).toBe(200);
 });

 it('keeps dev plugins to dev mode and refuses blocked, unknown and malformed ids',async()=>{
  await boot();
  const dev=await call('POST','/api/plugins/dev-only/enable');
  expect(dev.statusCode).toBe(409);expect(dev.json().error.code).toBe('plugin_dev_only');
  expect((await call('POST','/api/plugins/dev-only/disable')).statusCode).toBe(409);
  expect((await call('GET','/api/plugins/dev-only/ping')).json().error.code).toBe('plugin_disabled');
  expect(host.settingRows().some(r=>r.pluginId==='dev-only')).toBe(false);
  const blocked=await call('POST','/api/plugins/future/enable');
  expect(blocked.statusCode).toBe(409);expect(blocked.json().error.code).toBe('plugin_blocked');
  expect((await call('POST','/api/plugins/future/disable')).json().item.enabled).toBe(false);
  expect((await call('POST','/api/plugins/bad-manifest/enable')).json().error.code).toBe('plugin_invalid');
  expect((await call('POST','/api/plugins/nope/enable')).statusCode).toBe(404);
  expect((await call('POST','/api/plugins/BAD/enable')).statusCode).toBe(422);
 });

 it('loads dev plugins in dev mode',async()=>{
  await boot({dev:true});
  expect(await item('dev-only')).toMatchObject({state:'active',enabled:true});
  expect((await call('GET','/api/plugins/dev-only/ping')).json()).toEqual({pong:true});
  expect((await call('POST','/api/plugins/dev-only/disable')).json().item.enabled).toBe(false);
  expect((await list()).devMode.active).toBe(true);
 });
});

describe('plugin host: owner only',()=>{
 it('refuses everyone but the owner on the management API and on plugin routes',async()=>{
  await boot();
  expect((await call('GET','/api/plugins',null)).statusCode).toBe(401);
  for(const whoIs of ['agent','delegated']){
   expect((await call('GET','/api/plugins',whoIs)).statusCode,whoIs).toBe(403);
   expect((await call('POST','/api/plugins/hello/disable',whoIs)).statusCode,whoIs).toBe(403);
   expect((await call('GET','/api/plugins/hello/greet',whoIs)).statusCode,whoIs).toBe(403);
  }
  expect((await call('GET','/api/plugins/hello/greet',null)).statusCode).toBe(401);
  expect((await item('hello')).enabled).toBe(true);
  // HEAD is served like GET (same gate, same owner check)
  expect((await call('HEAD','/api/plugins/hello/greet')).statusCode).toBe(200);
 });
});

describe('plugin host: state file, settings, tools and close',()=>{
 it('persists on/off in plugins-state.json across restarts and survives a corrupt file',async()=>{
  await boot();
  await call('POST','/api/plugins/hello/disable');
  const saved=JSON.parse(await readFile(join(dir,'private',pluginStateName),'utf8'));
  expect(saved).toMatchObject({format:'agentos-plugins-state/1',plugins:{hello:{enabled:false,source:'first-party',version:'builtin',changedBy:'owner'}}});
  expect((await stat(join(dir,'private',pluginStateName))).mode&0o777).toBe(0o600);
  await app.close();
  await boot();
  expect(await item('hello')).toMatchObject({enabled:false,state:'inactive'});
  expect((await call('GET','/api/plugins/hello/greet')).statusCode).toBe(404);
  expect(await item('toolbox')).toMatchObject({enabled:true,state:'active'});
  await app.close();
  await writeFile(join(dir,'private',pluginStateName),'{broken',{mode:0o600});
  await boot();
  expect(await item('hello')).toMatchObject({enabled:true,state:'active'});
  expect(logs.some(l=>l.level==='warn'&&/상태 파일/.test(l.message))).toBe(true);
 });

 it('reads and writes declared settings through the catalog rows',async()=>{
  await boot();
  const row=host.settingRows().find(r=>r.key==='plugins.hello.greeting')!;
  expect(row).toMatchObject({group:'플러그인 · Hello',who:'manager',level:'normal',legacy:false});
  expect(await row.read()).toBe('안녕하세요');
  expect(()=>row.parse('x'.repeat(41))).toThrow(/40자 이하/);
  await row.write(row.parse('반가워요'),'owner');
  expect((await call('GET','/api/plugins/hello/greet')).json().message).toBe('반가워요');
  const enabled=host.settingRows().find(r=>r.key==='plugins.hello.enabled')!;
  expect(enabled).toMatchObject({who:'owner',level:'confirm'});
  await enabled.write(enabled.parse('false'),'discord:1 (관리자)');
  expect(await enabled.read()).toBe(false);
  expect(JSON.parse(await readFile(join(dir,'private',pluginStateName),'utf8')).plugins.hello.changedBy).toBe('discord:1 (관리자)');
 });

 it('collects only declared tools for the run role and risk, and stops them when the plugin turns off',async()=>{
  await boot();
  const tools=host.toolsFor(run('main'));
  expect(tools.map(t=>t.name)).toEqual(['toolbox_read','toolbox_exec']);
  expect(logs.some(l=>(l.data as {tool?:string}).tool==='toolbox_sneaky')).toBe(true);
  expect(host.toolsFor(run('task')).map(t=>t.name)).toEqual(['toolbox_read']);
  expect(host.toolsFor(run('coding'))).toEqual([]);
  expect(host.toolsFor(run('main'),{maxRisk:'read'}).map(t=>t.name)).toEqual(['toolbox_read']);
  expect(host.toolsFor(run('main'),{disabled:new Set(['toolbox_exec'])}).map(t=>t.name)).toEqual(['toolbox_read']);
  expect(host.guidesFor('main')).toEqual(['toolbox guide for main']);
  const result=await tools[0]!.execute('call-1',{} as never);
  expect(result.content).toEqual([{type:'text',text:'toolbox_read ran'}]);
  await host.setEnabled('toolbox',false,'owner');
  expect(host.toolsFor(run('main'))).toEqual([]);
  await expect(tools[0]!.execute('call-2',{} as never)).rejects.toThrow(/꺼져 있어/);
 });

 it('gives secrets only for declared keys under the plugin namespace and closes the context after deactivation',async()=>{
  const store=new PrivateStore(join(dir,'private'));await store.initialize();
  const manifest=PluginManifest.parse({format:'agentos-plugin/1',id:'vaulty',name:'Vaulty',version:'1.0.0',publisher:'agentos',engines:{agentos:'*'},capabilities:['secrets.own'],secrets:[{key:'apiKey',label:'API 키'}]});
  const runtime=new PluginRuntime({manifest,log:logger,dataDir:join(dir,'plugin-data','vaulty'),dataStore:()=>store,secretStore:store,readSetting:async()=>undefined,owner:async()=>{throw new Error('no');},services:{}});
  const ctx=runtime.context;
  await ctx.secrets.set('apiKey','s3cret');
  expect(await ctx.secrets.get('apiKey')).toBe('s3cret');expect(await ctx.secrets.has('apiKey')).toBe(true);
  expect(pluginSecretStoreName('vaulty','apiKey')).toBe('plugin.vaulty.secret.api_key');
  expect(await readFile(join(dir,'private','plugin.vaulty.secret.api_key'),'utf8')).toBe('s3cret');
  await expect(ctx.secrets.get('other')).rejects.toThrow(/선언되지 않은 비밀/);
  expect(()=>ctx.store).toThrow(/fs\.data/);expect(()=>ctx.routes).toThrow(/routes/);expect(()=>ctx.settings).toThrow(/settings\.own/);
  let ticks=0;ctx.timers.every(10,()=>{ticks+=1;throw new Error('tick fails');});
  await new Promise(done=>setTimeout(done,60));
  expect(ticks).toBeGreaterThan(1);
  await runtime.close(100);
  const after=ticks;await new Promise(done=>setTimeout(done,40));
  expect(ticks).toBe(after);
  expect(()=>ctx.secrets).toThrow(/이미 닫혔습니다/);
 });

 it('deactivates active plugins when Control closes',async()=>{
  await boot();
  await app.close();
  expect(fixtureEvents().filter(e=>e.startsWith('hello:'))).toEqual(['hello:activate','hello:deactivate','hello:close']);
  await expect(host.setEnabled('hello',true,'owner')).rejects.toThrow(/종료/);
 });
});
