import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {parsePluginManifest} from '@agent-os/contracts/plugin';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {PluginHost} from '../../apps/control/src/plugin-host.ts';
import {registerPluginRoutes} from '../../apps/control/src/plugin-routes.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';

/* agent-upgrade plugin (docs/plugins.md §11 W9): dev only, wraps the core upgrade service handed in as host-bridge:agent-upgrade. */
const root=fileURLToPath(new URL('../../apps/control/src/plugins/',import.meta.url));
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
let dir='',app:FastifyInstance,host:PluginHost,actions:unknown[]=[],attached=0;
const bridge=()=>({
 upgrade:{approve:async(id:string)=>({approved:id}),reject:async(id:string)=>({rejected:id}),attachReleases:()=>{attached++;}},
 agentAction:async(input:unknown,context:unknown)=>{actions.push([input,context]);return {ok:true};}
});
async function boot(dev:boolean){
 const store=new PrivateStore(join(dir,'private'));await store.initialize();
 host=new PluginHost({root,privateStore:store,dataRoot:join(dir,'plugin-data'),environment:{agentosVersion:'0.1.0',installMethod:'source',edition:'macos',devEnvironment:dev},auth,services:{'host-bridge:agent-upgrade':bridge()}});
 app=Fastify();app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
  if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
  return reply.code(500).send({error:{code:'internal_error'}});
 });
 await host.load();host.register(app);registerPluginRoutes(app,{plugins:host,auth});await app.ready();await host.start();
}
const call=(method:'GET'|'POST'|'PUT',url:string,whoIs:string|null='owner',payload?:unknown)=>app.inject({method,url,headers:whoIs?{'x-who':whoIs}:{},...payload!==undefined?{payload:payload as object}:{}});
const run=(role:'main'|'coding')=>({runId:'r1',sessionId:'s1',role}) as unknown as NativeRunContext;
const uuid='11111111-1111-4111-8111-111111111111';

beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'plugin-upgrade-'));actions=[];attached=0;});
afterEach(async()=>{await app?.close();await rm(dir,{recursive:true,force:true});});

describe('agent-upgrade plugin',()=>{
 it('manifest is a dev-only first-party plugin with the proposal and source-dev routes, all agent:deny; release routes are agent-update\'s',()=>{
  const parsed=parsePluginManifest(readFileSync(join(root,'agent-upgrade','plugin.json'),'utf8'));
  if(!parsed.ok)throw new Error(parsed.errors.join('; '));
  expect(parsed.manifest).toMatchObject({id:'agent-upgrade',dev:true,tools:[{name:'agentos_upgrade',roles:['main']}]});
  expect(parsed.manifest.legacyRoutes).toHaveLength(9);
  expect(parsed.manifest.legacyRoutes.filter(x=>x.path.startsWith('/api/upgrade')).map(x=>x.method+' '+x.path)).toEqual(['POST /api/upgrade/:id/approve','POST /api/upgrade/:id/reject']);
  expect(parsed.manifest.legacyRoutes.every(x=>x.agent==='deny')).toBe(true);
 });
 it('is blocked outside development mode: no routes, no tools, no guide, no release watching',async()=>{
  await boot(false);
  expect(host.get('agent-upgrade')).toMatchObject({enabled:false});
  expect((await call('POST',`/api/upgrade/${uuid}/approve`,'owner',{})).statusCode).toBe(404);
  expect((await call('GET','/api/source-dev/root')).statusCode).toBe(404);
  expect(host.toolsFor(run('main')).map(t=>t.name)).not.toContain('agentos_upgrade');
  expect(attached).toBe(0);
  const turnOn=await host.setEnabled('agent-upgrade',true,'test').then(()=>null,error=>error as AppError);
  expect(turnOn?.code).toBe('plugin_dev_only');
 });
 it('in development mode serves routes and the tool, and can be turned off and on',async()=>{
  await boot(true);
  expect(host.get('agent-upgrade')).toMatchObject({state:'active',enabled:true});
  expect((await call('POST',`/api/upgrade/${uuid}/approve`,'owner',{})).json()).toEqual({approved:uuid});
  expect((await call('POST',`/api/upgrade/${uuid}/approve`,null,{})).statusCode).toBe(401);
  expect((await call('POST','/api/upgrade/not-a-uuid/reject','owner',{})).statusCode).toBe(422);
  expect((await call('POST',`/api/upgrade/${uuid}/reject`,'owner',{})).json()).toEqual({rejected:uuid});
  expect((await call('GET','/api/source-dev/root')).statusCode).toBe(404);// no source-dev service handed in
  expect(attached).toBe(0);// release watching is agent-update's
  // One line in the prompt; the development flow is in the tool's description, read when the agent loads it.
  expect(host.guidesFor('main').join(' ')).toMatch(/never edit the running install[\s\S]*agentos_upgrade/);
  const tool=host.toolsFor(run('main')).find(t=>t.name==='agentos_upgrade')!;
  expect(tool.description).toMatch(/deploy-staging\.sh[\s\S]*promote\.sh push[\s\S]*promote\.sh tag/);expect(tool.description).toMatch(/urgent fixes only/);
  await tool.execute('1',{action:'status'},undefined as never);
  expect(actions).toEqual([[{action:'status'},{sessionId:'s1',runId:'r1'}]]);
  expect(host.toolsFor(run('coding')).map(t=>t.name)).not.toContain('agentos_upgrade');
  expect(host.guidesFor('main').join(' ')).toContain('agentos_upgrade');

  await host.setEnabled('agent-upgrade',false,'test');
  expect((await call('POST',`/api/upgrade/${uuid}/reject`,'owner',{})).statusCode).toBe(404);
  expect(host.toolsFor(run('main')).map(t=>t.name)).not.toContain('agentos_upgrade');
  await host.setEnabled('agent-upgrade',true,'test');
  expect((await call('POST',`/api/upgrade/${uuid}/reject`,'owner',{})).statusCode).toBe(200);
  expect(host.toolsFor(run('main')).map(t=>t.name)).toContain('agentos_upgrade');
 });
});
