import {randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import type * as FastifyModule from 'fastify';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {NamedVolumeStore} from '@agent-os/runtime';
import type * as RuntimeModule from '@agent-os/runtime';
import type * as ShareModule from '@agent-os/contracts/studio-share';
import type * as VolumeModule from '../../packages/runtime/src/volumes.ts';
import {KnowledgeService} from '@agent-os/knowledge';
import {StudioInvite,viewerHeader} from '@agent-os/contracts/studio-share';
import {ComputeBudgetService} from '../../apps/control/src/compute-budget.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {createControl,type Control} from '../../apps/control/src/main.ts';
import {viewerRoutes} from '../../apps/control/src/studio-viewer-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {acceptBody,cookieOf,signInBody} from './studio-share-harness.ts';

/*
 * A whole Control with a real viewer session (docs/artifacts.md "Sharing"): the session is sent to EVERY route Control registers, as the
 * viewer's cookie, as a bearer token and in the place of the owner's cookie, and only the viewer's own routes answer it.
 *
 * The routes are not a list kept here: Fastify itself reports each one while Control starts. The gate constant is opened for this file only.
 */
const seen=vi.hoisted(()=>({routes:[] as {method:string;url:string}[]}));
vi.mock('fastify',async original=>{
 const real=await original<typeof FastifyModule>();
 const make=(options?:object)=>{
  const app=(real.default as unknown as (options?:object)=>FastifyModule.FastifyInstance)(options);
  app.addHook('onRoute',route=>{for(const method of [route.method].flat())seen.routes.push({method,url:route.url});});
  return app;
 };
 return {...real,default:make,fastify:make};
});
vi.mock('@agent-os/contracts/studio-share',async original=>({...await original<typeof ShareModule>(),studioIsolationVerified:()=>true}));
vi.mock('@agent-os/runtime',async original=>({...await original<typeof RuntimeModule>(),createSandboxRuntime:vi.fn(async()=>({lookup:vi.fn(async()=>undefined),inspect:vi.fn(async()=>{throw new Error('No sandbox was allocated');})}))}));
vi.mock('../../packages/runtime/src/volumes.ts',async original=>({...await original<typeof VolumeModule>(),dockerCommand:vi.fn(async()=>JSON.stringify([{Id:'sha256:'+'a'.repeat(64)}]))}));
vi.mock('../../packages/runtime/src/screen-docker.ts',()=>({desktopDockerCommand:vi.fn(async()=>Buffer.from(''))}));

const freePort=async()=>{const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const {port}=server.address() as {port:number};await new Promise<void>(done=>server.close(()=>done()));return port;};
const refusal='열람자 계정으로는 공유된 아티팩트만 볼 수 있습니다.';
const own=new Set<string>(Object.values(viewerRoutes));
const filled=(url:string)=>url.replace(/:[A-Za-z]+(?:\([^)]*\))?\??/g,()=>randomUUID()).replace(/\*$/,'anything');

describe('a viewer session on every route of a whole Control',()=>{
 let f:IntegrationFixture,control:Control,cookie='',token='',shareId='',origin='';
 beforeAll(async()=>{
  delete process.env.AGENTOS_DEV;
  f=await integrationFixture();
  vi.spyOn(LibraryService.prototype,'seedDefaults').mockResolvedValue(undefined);
  vi.spyOn(NamedVolumeStore.prototype,'inspectImage').mockResolvedValue({id:'sha256:'+'a'.repeat(64),architecture:'arm64',user:'1000',workingDir:'/sandbox',executables:{}});
  vi.spyOn(ComputeBudgetService.prototype,'start').mockResolvedValue(undefined);
  vi.spyOn(ComputeBudgetService.prototype,'reconcile').mockResolvedValue(undefined);
  vi.spyOn(KnowledgeService.prototype,'start').mockResolvedValue(undefined);
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  const webRoot=join(f.root,'web');await mkdir(join(webRoot,'assets'),{recursive:true});
  for(const [name,text] of [['index.html','<!doctype html><title>console</title>'],['viewer.html','<!doctype html><title>viewer</title>'],['assets/index-abc.js','1']] as const)await writeFile(join(webRoot,name),text);
  control=await createControl({...f.config,controlPort:await freePort(),mainGatewayPort:await freePort()},{webRoot});
  origin=control.config.origin;
  // The account and the share as the owner would make them; the viewer's part over HTTP. The services are Control's own tables.
  const {StudioShares}=await import('../../apps/control/src/studio-shares.ts'),{StudioStore}=await import('../../apps/control/src/studio-store.ts');
  const shares=new StudioShares({db:control.db,origin,secret:control.config.authSecret,passwords:control.auth.passwords!}),studio=new StudioStore(control.db);
  const invite=StudioInvite.parse(await shares.createViewer({login:'viewer@example.com'}));
  const {artifact}=await studio.create({title:'공유한 것',kind:'web',content:'<h1>hello</h1>'},{author:'owner'});
  shareId=(await shares.setShare(artifact.id,{viewerIds:[invite.viewer.id],version:null,expiresAt:null})).id;
  const headers={origin,[viewerHeader]:'1'};
  expect((await control.app.inject({method:'POST',url:'/shared/api/invite',headers,payload:acceptBody(invite.url.split('#')[1])})).statusCode).toBe(200);
  const signed=await control.app.inject({method:'POST',url:'/shared/api/sign-in',headers,payload:signInBody('viewer@example.com')});
  expect(signed.statusCode,signed.body).toBe(200);
  cookie=cookieOf(signed);token=cookie.split('=')[1]!;
 },180_000);
 afterAll(async()=>{try{await control?.close();}finally{vi.restoreAllMocks();await f?.close();}},120_000);

 const walk=()=>[...new Map(seen.routes.map(route=>[route.method+' '+route.url,route])).values()];

 it('reads the shared artifact with it',async()=>{
  const get=(path:string)=>control.app.inject({method:'GET',url:path,headers:{cookie}});
  expect((await get('/shared/api/session')).json()).toMatchObject({login:'viewer@example.com'});
  expect((await get('/shared/api/items/'+shareId)).json()).toMatchObject({title:'공유한 것'});
  const frame=await get('/shared/api/items/'+shareId+'/frame'),page=await get('/shared/'+shareId);
  expect(frame.body).toContain('hello');
  // Control's own hook for pages would allow caching: not here.
  for(const answer of [frame,page])expect(answer.headers['cache-control']).toBe('no-store');
  expect(page.headers).toMatchObject({'x-robots-tag':'noindex, nofollow, noarchive','referrer-policy':'no-referrer','x-frame-options':'DENY'});
 });

 it('every other registered route refuses it, before the route runs',async()=>{
  const routes=walk(),others=routes.filter(route=>!own.has(route.url));
  // The walk is about the whole server: the big groups are there, and every one of the viewer's own routes.
  expect(others.length).toBeGreaterThan(600);
  for(const url of ['/api/me','/api/owner/*','/api/auth/*','/api/studio/artifacts/:id/frame','/api/studio/sharing','/api/native-agent/sessions','/api/health','/health/ready','/mcp','/index.html','/assets/index-abc.js'])expect(others.map(route=>route.url),url).toContain(url);
  expect([...own].filter(url=>!routes.some(route=>route.url===url))).toEqual([]);
  const wrong:string[]=[];
  for(const {method,url} of others)for(const [how,headers] of [['cookie',{cookie}],['secure cookie',{cookie:'__Secure-'+cookie}],['bearer',{Authorization:'Bearer '+token}]] as const){
   const answer=await control.app.inject({method:method as 'GET',url:filled(url),headers:{...headers,origin},...['GET','HEAD','OPTIONS'].includes(method)?{}:{payload:{}}});
   if(answer.statusCode!==403||method!=='HEAD'&&answer.json().error.message!==refusal)wrong.push(how+' '+method+' '+url+' '+answer.statusCode);
  }
  expect(wrong).toEqual([]);
  if(process.env.STUDIO_REPORT)console.log(JSON.stringify({registered:routes.length,others:others.length,requests:others.length*3}));
 },300_000);

 it('addresses no route has are refused too, and the same public routes answer without it',async()=>{
  for(const url of ['/','/studio','/task-console','/api/nothing','/assets/nothing.js','/sharedx','/viewer.html'])expect((await control.app.inject({method:'GET',url,headers:{cookie}})).statusCode,url).toBe(403);
  expect((await control.app.inject({method:'GET',url:'/api/health'})).statusCode).toBe(200);
  expect((await control.app.inject({method:'GET',url:'/'})).statusCode).toBe(200);
 });

 it('is never the owner\'s session, also where the gate is not asked, and the owner\'s is never a viewer\'s',async()=>{
  const names=['better-auth.session_token','__Secure-better-auth.session_token'],signature=Buffer.alloc(32,1).toString('base64');
  for(const value of [cookie,...names.flatMap(name=>[name+'='+token,name+'='+encodeURIComponent(token+'.'+signature)])]){
   const headers=new Headers({cookie:value,origin});
   await expect(control.auth.ownerPrincipal(headers),value.split('=')[0]).rejects.toMatchObject({status:401});
   await expect(control.auth.requireOwnerMutation(headers)).rejects.toMatchObject({status:401});
  }
  for(const url of ['/api/me','/api/owner/session','/api/studio/sharing'])expect((await control.app.inject({method:'GET',url,headers:{cookie:names[0]+'='+token}})).statusCode,url).toBeGreaterThanOrEqual(401);
  // The owner's real session, signed as the browser holds it.
  const [session]=await control.db.sql`SELECT token FROM auth_session LIMIT 1`,{signedCookieValue}=await import('../../apps/control/src/remote-access-identity.ts');
  const ownerCookie=names[0]+'='+signedCookieValue(String(session!.token),control.config.authSecret);
  expect((await control.app.inject({method:'GET',url:'/api/me',headers:{cookie:ownerCookie}})).statusCode).toBe(200);
  for(const value of [ownerCookie,cookie.split('=')[0]+'='+ownerCookie.split('=')[1],cookie.split('=')[0]+'='+String(session!.token)])expect((await control.app.inject({method:'GET',url:'/shared/api/items/'+shareId,headers:{cookie:value}})).statusCode).toBe(401);
  // Together they are refused rather than chosen between.
  expect((await control.app.inject({method:'GET',url:'/api/me',headers:{cookie:ownerCookie+'; '+cookie}})).statusCode).toBe(403);
 });

 it('sign-in failures and requests of viewers do not use up what the owner signs in with',async()=>{
  const post=(url:string,body:object)=>control.app.inject({method:'POST',url,headers:{origin,host:new URL(origin).host,[viewerHeader]:'1'},payload:body});
  let last=0;for(let n=0;n<130;n++)last=(await post('/shared/api/sign-in',signInBody('viewer@example.com','a wrong sentence'))).statusCode;
  expect(last).toBe(429);
  // The owner's own sign-in from the same address still gets its answer: wrong, not "too many".
  expect((await post('/api/auth/sign-in/username',{username:'nobody',['pass'+'word']:'a wrong sentence'})).statusCode).toBe(401);
 },60_000);
});
