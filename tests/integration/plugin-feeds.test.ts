import {mkdtemp,rm} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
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
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {isOptional} from '../../apps/control/src/native-prompt.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';

/* The feeds plugin (피드 app) on the real plugin host: owner-only routes, the optional chat tool, settings declared in the manifest. */
const root=fileURLToPath(new URL('../../apps/control/src/plugins/',import.meta.url));
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
let dir='',app:FastifyInstance,host:PluginHost,fixture:Server,base='',body='';
const notices:string[]=[];
const sample=(titles:string[])=>`<?xml version="1.0"?><rss version="2.0"><channel><title>샘플</title>${titles.map((title,index)=>`<item><title>${title}</title><link>${base}/${index}</link><guid>${title}</guid></item>`).join('')}</channel></rss>`;

beforeEach(async()=>{
 dir=await mkdtemp(join(tmpdir(),'plugin-feeds-'));notices.length=0;
 fixture=createServer((_request,response)=>{response.writeHead(200,{'content-type':'application/rss+xml'});response.end(body);});
 await new Promise<void>(resolve=>fixture.listen(0,'127.0.0.1',resolve));
 base='http://127.0.0.1:'+(fixture.address() as {port:number}).port;body=sample(['하나','둘']);
 const store=new PrivateStore(join(dir,'private'));await store.initialize();
 host=new PluginHost({root,privateStore:store,dataRoot:join(dir,'plugin-data'),environment:{agentosVersion:'0.1.0',installMethod:'source',edition:'macos',devEnvironment:false},auth,
  services:{docker:{proxy:{},createHost:()=>({})},'host-bridge:feeds':{notify:async(text:string)=>{notices.push(text);},guard:{allowAddress:(address:string)=>address==='127.0.0.1'}}}});
 app=Fastify();app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
  if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
  return reply.code(500).send({error:{code:'internal_error'}});
 });
 await host.load();host.register(app);registerPluginRoutes(app,{plugins:host,auth});await app.ready();await host.start();
});
afterEach(async()=>{await app?.close();await new Promise<void>(resolve=>fixture.close(()=>resolve()));await rm(dir,{recursive:true,force:true});});
const call=(method:'GET'|'POST'|'PATCH'|'DELETE',url:string,whoIs:string|null='owner',payload?:unknown)=>app.inject({method,url,headers:whoIs?{'x-who':whoIs}:{},...payload!==undefined?{payload:payload as object}:{}});

describe('feeds plugin',()=>{
 it('manifest: first-party, default on, declared routes (owner only), one optional network tool, two settings',()=>{
  const parsed=parsePluginManifest(readFileSync(join(root,'feeds','plugin.json'),'utf8'));
  if(!parsed.ok)throw new Error(parsed.errors.join('; '));
  expect(parsed.manifest).toMatchObject({id:'feeds',dev:false,defaultEnabled:true,tools:[{name:'feeds',roles:['main'],risk:'network'}]});
  expect(parsed.manifest.settings.map(item=>item.key)).toEqual(['defaultIntervalMin','maxNewPerCheck']);
  expect(parsed.manifest.routes.every(route=>route.agent==='deny')).toBe(true);
  expect(isOptional('feeds')).toBe(true);// loaded with enable_tools, not part of every prompt
  expect(agentRoutePolicy('POST','/api/plugins/feeds/list')).toBe('deny');
 });
 it('owner adds, lists, checks and removes a feed; others get 401/403; a private address is refused without the test guard',async()=>{
  expect((await call('GET','/api/plugins/feeds/list',null)).statusCode).toBe(401);
  expect((await call('GET','/api/plugins/feeds/list','agent')).statusCode).toBe(403);
  const added=await call('POST','/api/plugins/feeds/list','owner',{url:base+'/feed.xml',keywords:['셋']});
  expect(added.statusCode).toBe(201);
  const id=added.json().id as string;
  expect(added.json()).toMatchObject({title:'샘플',seenCount:2,action:'notify',effectiveIntervalMin:30});
  expect(notices).toEqual([]);// first registration: nothing announced
  body=sample(['하나','둘','셋','넷']);
  const checked=await call('POST','/api/plugins/feeds/list/'+id+'/check','owner',{});
  expect(checked.json()).toMatchObject({status:'new',newItems:2,announced:1});
  await new Promise(resolve=>setTimeout(resolve,20));
  expect(notices).toHaveLength(1);expect(notices[0]).toContain('셋');
  const items=await call('GET','/api/plugins/feeds/items');
  expect(items.json().items.length).toBeGreaterThanOrEqual(4);
  const patched=await call('PATCH','/api/plugins/feeds/list/'+id,'owner',{enabled:false,intervalMin:60});
  expect(patched.json()).toMatchObject({enabled:false,effectiveIntervalMin:60});
  expect((await call('POST','/api/plugins/feeds/list','owner',{url:'http://10.0.0.5/feed'})).statusCode).toBeGreaterThanOrEqual(400);
  expect((await call('POST','/api/plugins/feeds/list','owner',{url:base+'/feed.xml'})).statusCode).toBe(409);// duplicate
  expect((await call('DELETE','/api/plugins/feeds/list/'+id)).statusCode).toBe(200);
  expect((await call('GET','/api/plugins/feeds/list')).json().items).toEqual([]);
 });
 it('the chat tool is a main-run tool the host hands out',async()=>{
  const run={runId:'r',sessionId:'s',role:'main',afterRun:()=>undefined,authority:()=>({requester:{kind:'owner'},taintedBy:undefined})} as unknown as NativeRunContext;
  const tool=host.toolsFor(run).find(item=>item.name==='feeds');
  expect(tool).toBeDefined();
  const text=async(args:Record<string,unknown>)=>((await tool!.execute('1',args as never,undefined as never)).content[0] as {text:string}).text;
  expect(await text({action:'add',url:base+'/x.xml'})).toContain('등록했습니다');
  expect(await text({action:'list'})).toContain(base+'/x.xml');
  expect(host.toolsFor({...run,role:'coding'} as unknown as NativeRunContext).some(item=>item.name==='feeds')).toBe(false);
 });
});
