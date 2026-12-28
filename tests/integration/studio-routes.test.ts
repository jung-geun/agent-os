import {randomBytes,randomUUID} from 'node:crypto';
import {Script} from 'node:vm';
import Fastify,{type FastifyInstance} from 'fastify';
import {z} from 'zod';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {StudioDetail,StudioList,StudioSaved,StudioVersionContent} from '@agent-os/contracts/studio';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {studioFrameCsp} from '../../apps/control/src/studio-frame.ts';
import {registerStudioRoutes} from '../../apps/control/src/studio-routes.ts';
import {registerStudioShareRoutes} from '../../apps/control/src/studio-share-routes.ts';
import {StudioShares} from '../../apps/control/src/studio-shares.ts';
import {StudioStore} from '../../apps/control/src/studio-store.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/* /api/studio/* behind the real owner sign-in, CSRF token and agent principals of Control. */
describe('studio routes',()=>{
 let f:IntegrationFixture,app:FastifyInstance,principals:AgentPrincipalService,session:Record<string,string>,change:Record<string,string>,store:StudioStore,shares:StudioShares;
 const found=new Set<string>();
 beforeAll(async()=>{
  f=await integrationFixture({ownerConfigured:false});
  const proof=await f.store.create('bootstrap-secret',randomBytes(32).toString('hex')),auth=await createAuth(f.config,f.db);
  const local='http://127.0.0.1:'+f.config.controlPort,base={host:new URL(local).host,origin:local},phrase=randomBytes(16).toString('hex');
  const post=(path:string,body:unknown)=>auth.handler(new Request(local+path,{method:'POST',headers:{...base,'content-type':'application/json'},body:JSON.stringify(body)}),{remoteAddress:'127.0.0.1'});
  expect((await post('/api/owner/bootstrap',{username:'studio_owner',password:phrase,secret:proof})).status).toBe(201);
  const login=await post('/api/auth/sign-in/username',{username:'studio_owner',password:phrase});
  expect(login.status).toBe(200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  const answer=await auth.handler(new Request(local+'/api/owner/session',{headers:{...base,cookie}})),{csrfToken}=await answer.json() as {csrfToken:string};
  session={cookie};
  change={cookie,origin:f.config.origin,'x-agent-os-csrf':csrfToken};
  app=Fastify({bodyLimit:1048576});
  principals=new AgentPrincipalService(f.db,f.config.origin);
  principals.install(app);
  app.addHook('onRoute',route=>{for(const method of [route.method].flat())if(method!=='HEAD')found.add(method+' '+route.url);});
  app.setErrorHandler((error,_request,reply)=>{
   const status=error instanceof z.ZodError?422:error instanceof AppError?error.status:(error as {statusCode?:number}).statusCode??500;
   return reply.code(status).send({error:{code:error instanceof AppError?error.code:'other'}});
  });
  store=new StudioStore(f.db);
  registerStudioRoutes(app,{studio:store,auth});
  // The owner's side of sharing: here for who may call it, with the real sign-in; what it does is in studio-share.test.ts.
  shares=new StudioShares({db:f.db,origin:f.config.origin,secret:f.config.authSecret,passwords:auth.passwords!,audit:async()=>{}});
  registerStudioShareRoutes(app,{shares,auth,publicOrigin:()=>null});
  await app.ready();
 },60_000);
 afterAll(async()=>{shares?.close();await app?.close();await f?.close();},60_000);

 const call=(method:string,url:string,headers:Record<string,string>,payload?:unknown)=>app.inject({method:method as 'GET',url,headers,...payload ? {payload:payload as object}:{}});
 const make=async(input:Record<string,unknown>={})=>StudioSaved.parse((await call('POST','/api/studio/artifacts',change,{title:'t',kind:'web',content:'<p>x</p>',...input})).json());
 /** Every route with a valid request, so a refusal is never just a bad body. */
 const all=(id:string):[method:string,url:string,body?:unknown][]=>[
  ['GET','/api/studio/artifacts'],
  ['POST','/api/studio/artifacts',{title:'t',kind:'web',content:'x'}],
  ['GET','/api/studio/artifacts/'+id],
  ['PATCH','/api/studio/artifacts/'+id,{pinned:true}],
  ['DELETE','/api/studio/artifacts/'+id+'?confirm=1'],
  ['POST','/api/studio/artifacts/'+id+'/opened'],
  ['POST','/api/studio/artifacts/'+id+'/versions',{content:'y'}],
  ['GET','/api/studio/artifacts/'+id+'/versions/1'],
  ['POST','/api/studio/artifacts/'+id+'/versions/1/restore',{}],
  ['GET','/api/studio/artifacts/'+id+'/frame'],
  ['GET','/api/studio/sharing'],
  ['GET','/api/studio/sharing/log'],
  ['POST','/api/studio/viewers',{login:'reader@example.com'}],
  ['PATCH','/api/studio/viewers/'+id,{disabled:true}],
  ['DELETE','/api/studio/viewers/'+id],
  ['POST','/api/studio/viewers/'+id+'/invite',{}],
  ['POST','/api/studio/viewers/'+id+'/sign-out',{}],
  ['GET','/api/studio/artifacts/'+id+'/share'],
  ['PUT','/api/studio/artifacts/'+id+'/share',{viewerIds:[],version:null,expiresAt:null}],
  ['DELETE','/api/studio/artifacts/'+id+'/share'],
 ];

 it('classifies every route as deny, and the authorization tests below cover all of them',()=>{
  const rows=agentRoutePolicies.filter(([,path])=>path.startsWith('/api/studio/')),keys=rows.map(([method,path])=>method+' '+path).sort();
  expect(rows.every(([,,policy])=>policy==='deny')).toBe(true);
  expect(keys).toEqual([...found].filter(key=>key.includes('/api/studio/')).sort());
  const pattern=(url:string)=>url.split('?')[0]!.split('/').map((part,index,parts)=>part==='ID'?':id':parts[index-1]==='versions'?':version':part).join('/');
  expect(all('ID').map(([method,url])=>method+' '+pattern(url)).sort()).toEqual(keys);
 });

 it('refuses everyone but the owner\'s own session, and changes without the CSRF token or from another origin',async()=>{
  const {artifact:{id}}=await make();
  const agents=await Promise.all((['main','subagent'] as const).map(kind=>principals.mint({actor:{kind,id:randomUUID()},purpose:'tools'})));
  for(const [method,url,body] of all(id)){
   const key=method+' '+url,status=async(headers:Record<string,string>)=>(await call(method,url,headers,body)).statusCode;
   expect(await status({}),key+' without a session').toBe(method==='GET'?401:403);
   expect(await status({origin:f.config.origin}),key+' without a session, right origin').toBe(401);
   for(const agent of agents)expect(await status({authorization:'Bearer '+agent.token}),key+' by an agent').toBe(403);
   if(method==='GET')continue;
   expect(await status(session),key+' without origin').toBe(403);
   expect(await status({...session,origin:f.config.origin}),key+' without CSRF').toBe(403);
   expect(await status({...change,'x-agent-os-csrf':'wrong'}),key+' wrong CSRF').toBe(403);
   expect(await status({...change,origin:'https://evil.example'}),key+' other origin').toBe(403);
   expect(await status({...change,origin:'null'}),key+' opaque origin').toBe(403);
   expect(await status({...change,'sec-fetch-site':'cross-site'}),key+' cross-site').toBe(403);
  }
  expect((await store.get(id)).artifact).toMatchObject({currentVersion:1,pinned:false,openedAt:null});
 });

 it('refuses a delegated owner principal on every route',async()=>{
  const {artifact:{id}}=await make(),other=Fastify(),delegated=async()=>({...f.owner,delegated:true as const});
  other.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({}));
  registerStudioRoutes(other,{studio:store,auth:{ownerPrincipal:delegated,requireOwnerMutation:delegated}});registerStudioShareRoutes(other,{shares,auth:{ownerPrincipal:delegated,requireOwnerMutation:delegated},publicOrigin:()=>null});
  try{
   for(const [method,url,body] of all(id))expect((await other.inject({method:method as 'GET',url,...body ? {payload:body as object}:{}})).statusCode,method+' '+url).toBe(403);
  }finally{await other.close();}
 });

 it('creates, revises, restores, pins, archives, opens, reads and deletes',async()=>{
  const created=await call('POST','/api/studio/artifacts',change,{title:'보고서',kind:'document',content:'{"blocks":[]}'});
  expect(created.statusCode).toBe(201);
  expect(created.headers['cache-control']).toBe('no-store');
  const id=StudioSaved.parse(created.json()).artifact.id,url='/api/studio/artifacts/'+id;
  const revised=await call('POST',url+'/versions',change,{content:'{"blocks":[{"type":"markdown","text":"a"}]}',baseVersion:1,note:'n'});
  expect(revised.statusCode).toBe(201);
  expect(StudioSaved.parse(revised.json()).version).toMatchObject({version:2,author:'owner',note:'n'});
  expect((await call('POST',url+'/versions',change,{content:'{"blocks":[{"type":"markdown","text":"a"}]}'})).statusCode).toBe(200);
  expect((await call('POST',url+'/versions',change,{content:'{"blocks":[]}',baseVersion:1})).statusCode).toBe(409);
  expect((await call('POST',url+'/versions',change,{content:'{"blocks":1}'})).statusCode).toBe(422);
  expect(StudioVersionContent.parse((await call('GET',url+'/versions/1',session)).json()).files).toEqual({'document.json':'{"blocks":[]}'});
  expect(StudioSaved.parse((await call('POST',url+'/versions/1/restore',change)).json()).version.version).toBe(3);
  expect((await call('GET',url+'/versions/0',session)).statusCode).toBe(422);
  expect((await call('GET',url+'/versions/9',session)).statusCode).toBe(404);
  expect((await call('PATCH',url,change,{pinned:true,archived:true})).json()).toMatchObject({pinned:true,archivedAt:expect.any(String)});
  expect((await call('PATCH',url,change,{current_version:1})).statusCode).toBe(422);
  expect((await call('POST',url+'/opened',change)).json().openedAt).toEqual(expect.any(String));
  expect(StudioDetail.parse((await call('GET',url,session)).json()).versions).toHaveLength(3);
  const list=async(query:string)=>StudioList.parse((await call('GET','/api/studio/artifacts'+query,session)).json()).items.map(item=>item.id);
  expect(await list('')).not.toContain(id);
  expect(await list('?archived=only&pinned=true&kind=document&search='+encodeURIComponent('보고')+'&limit=5')).toEqual([id]);
  for(const bad of ['?kind=other','?archived=maybe','?limit=1000','?pinned=perhaps','?unknown=1'])expect((await call('GET','/api/studio/artifacts'+bad,session)).statusCode,bad).toBe(422);
  expect((await call('DELETE',url,change)).statusCode).toBe(422);
  expect((await call('DELETE',url+'?confirm=1',change)).json()).toEqual({id,versions:3});
  expect((await call('GET',url,session)).statusCode).toBe(404);
  expect((await call('GET','/api/studio/artifacts/not-a-uuid',session)).statusCode).toBe(422);
 });

 it('takes a version of 2 MB although other routes stop at 1 MB, and no more',async()=>{
  const send=async(content:string)=>(await call('POST','/api/studio/artifacts',change,{title:'big',kind:'code',content})).statusCode;
  expect(await send('"\n'.repeat(1_000_000))).toBe(201);
  expect(await send('x'.repeat(2*1024*1024))).toBe(422);
  expect(await send('x'.repeat(9*1024*1024))).toBe(413);
 });

 it('serves only HTML artifacts as a frame, with the policy headers on the response',async()=>{
  const {artifact:{id}}=await make({content:'<p>v1</p>"&quot;</iframe><script>1</script>'}),url='/api/studio/artifacts/'+id;
  await call('POST',url+'/versions',change,{content:'<p>v2</p>'});
  const frame=await call('GET',url+'/frame',session);
  expect(frame.statusCode).toBe(200);
  expect(frame.headers).toMatchObject({'content-type':'text/html; charset=utf-8','content-security-policy':studioFrameCsp,'x-content-type-options':'nosniff','cache-control':'no-store','referrer-policy':'no-referrer','x-dns-prefetch-control':'off','connection-allowlist':'()'});
  // The policy of docs/artifacts.md, whole; what is added only narrows it.
  const directives=studioFrameCsp.split('; ');
  for(const part of ["default-src 'none'","script-src 'unsafe-inline' blob:","style-src 'unsafe-inline'",'img-src data: blob:','font-src data:',"connect-src 'none'","form-action 'none'","base-uri 'none'",'sandbox allow-scripts'])expect(directives).toContain(part);
  expect(frame.body).toContain('v2');
  // The artifact is only the escaped srcdoc of the one inner frame: it cannot close the attribute.
  const old=(await call('GET',url+'/frame?version=1',session)).body;
  expect(old).toMatch(/<iframe id="artifact" title="Artifact" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="[^"]*"><\/iframe><\/body><\/html>$/);
  expect(old).toContain('&quot;&amp;quot;</iframe>');
  expect((await call('GET',url+'/frame?version=9',session)).statusCode).toBe(404);
  const status=async(input:Record<string,unknown>)=>(await call('GET','/api/studio/artifacts/'+(await make(input)).artifact.id+'/frame',session)).statusCode;
  expect(await status({kind:'code',content:'print(1)'})).toBe(422);
  expect(await status({kind:'document',content:'{"blocks":[]}'})).toBe(422);
  // No link element is left in the markup, however it was written, and no closed shadow root (studio-frame.ts); the scripts of ours parse.
  const hinting='<link rel=preconnect href="https://x.example"><LINK/rel=dns-prefetch href=//x.example><li<link rel=x>nk\nrel=preconnect><li<script defer src="e.js"></script>nk rel=preconnect><link rel=stylesheet href="own.css"><linked-list></linked-list><div><template ShadowRootMode="&#99;losed"></template><template shadowrootmode="open"></template></div><script>const x="<template shadowrootmode=closed>"</script>';
  const page=(await call('GET','/api/studio/artifacts/'+(await make({content:undefined,files:{'index.html':hinting,'own.css':'p{}','e.js':''}})).artifact.id+'/frame',session)).body;
  const inner=/ srcdoc="([^"]*)"/.exec(page)![1]!.replaceAll('&quot;','"').replaceAll('&amp;','&'),markup=inner.slice(inner.lastIndexOf('})();</script>'));
  expect(markup).not.toMatch(/<link[\s/>]/i);
  expect(markup).toContain('<style>p{}</style>');expect(markup).toContain('<linked-list>');
  expect(markup.match(/shadowrootmode="?[^\s>]*/gi)).toEqual(['shadowrootmode=open','shadowrootmode="open"','shadowrootmode=open']);
  expect(inner).toMatch(/^<!doctype html><meta http-equiv="x-dns-prefetch-control" content="off"><script>/);
  for(const [,code] of inner.matchAll(/<script>([^]*?)<\/script>/g))expect(()=>new Script(code!)).not.toThrow();
  const files={'a.html':'<p>'};
  expect((await call('GET','/api/studio/artifacts/'+StudioSaved.parse((await call('POST','/api/studio/artifacts',change,{title:'c',kind:'code',files})).json()).artifact.id+'/frame',session)).statusCode).toBe(200);
 });
});
