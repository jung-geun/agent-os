import type {Socket} from 'node:net';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {join} from 'node:path';
import type * as FastifyModule from 'fastify';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {NamedVolumeStore} from '@agent-os/runtime';
import type * as RuntimeModule from '@agent-os/runtime';
import type * as VolumeModule from '../../packages/runtime/src/volumes.ts';
import {KnowledgeService} from '@agent-os/knowledge';
import {ComputeBudgetService} from '../../apps/control/src/compute-budget.ts';
import {LibraryService} from '../../apps/control/src/library.ts';
import {createControl,type Control} from '../../apps/control/src/main.ts';
import {memberLoginPath,memberPasswordConcurrency,memberPasswordLimiter} from '../../apps/control/src/collaboration-accounts.ts';
import {memberCopyKeyFile,memberCopyModel,memberCopyReservation} from '../../apps/control/src/member-copy-model.ts';
import {memberCopyLimits} from '../../apps/control/src/native-branch.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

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
vi.mock('@agent-os/runtime',async original=>({...await original<typeof RuntimeModule>(),createSandboxRuntime:vi.fn(async()=>({lookup:vi.fn(async()=>undefined),inspect:vi.fn(async()=>{throw new Error('No sandbox was allocated');})}))}));
vi.mock('../../packages/runtime/src/volumes.ts',async original=>({...await original<typeof VolumeModule>(),dockerCommand:vi.fn(async()=>JSON.stringify([{Id:'sha256:'+'a'.repeat(64)}]))}));
vi.mock('../../packages/runtime/src/screen-docker.ts',()=>({desktopDockerCommand:vi.fn(async()=>Buffer.from(''))}));

const freePort=async()=>{const server=createServer();await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const {port}=server.address() as {port:number};await new Promise<void>(done=>server.close(()=>done()));return port;};
import {homedir} from 'node:os';
import {signedCookieValue} from '../../apps/control/src/remote-access-identity.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {base32Decode,totp} from '../../apps/control/src/login-totp.ts';
import type {HTTPMethods} from 'fastify';

const cookieOf=(value:string|string[]|number|undefined,name?:string)=>[value].flat().map(line=>String(line).split(';')[0]!).find(line=>!name||line.startsWith(name+'='))??'';
// Open to any signed-out browser; a left-over member cookie is ignored there (collaboration-routes.ts ownerSignInSurface).
const signInSurface=new Set(['GET /','GET /api/setup/status','GET /api/shell/session']);
const filled=(url:string)=>url.replace(/:[A-Za-z]+(?:\([^)]*\))?\??/g,()=>randomUUID()).replace(/\*$/,'tarsus');
const id=randomUUID(),runId=randomUUID(),password='tarsus test '+randomBytes(16).toString('hex');
const hiddenSecret='tarsus-pattern-'+randomUUID();
const allowed=new Set([
 'GET /member','GET /assets/tarsus-index.js','GET /api/member/session','GET /api/member/security','GET /api/member/history',
 'GET /api/member/tui-devices','POST /api/member/tui-devices','DELETE /api/member/tui-devices/:id',
 'GET /api/member/projects','GET /api/member/projects/:projectId/shared/:sessionId',
 'GET /api/member/shared/:id','GET /api/member/shared/:id/live','POST /api/member/shared/:id/copy','GET /api/member/copies/:id','POST /api/member/copies/:id/messages',
 'POST /api/member/accept','POST /api/member/login/password','POST /api/member/login/passkey/options','POST /api/member/login/second-factor','POST /api/member/login/cancel','POST /api/member/logout',
 'POST /api/member/security/reauth','POST /api/member/security/mode','POST /api/member/security/passkeys/challenge','POST /api/member/security/passkeys',
 'POST /api/member/security/passkeys/:id/confirm','POST /api/member/security/passkeys/:id/rename','DELETE /api/member/security/passkeys/:id',
 'POST /api/member/security/totp/begin','POST /api/member/security/totp/confirm','DELETE /api/member/security/totp','POST /api/member/security/backup-codes',
 'DELETE /api/member/security/trusted-devices','DELETE /api/member/security/trusted-devices/:id','POST /api/member/security/sessions/revoke-others','POST /api/member/security/sessions/:id/revoke',
]);

describe('tarsus collaboration on Control',()=>{
 const sockets=new Set<Socket>();
 let closedRoutes:number[],beforeInviteMalformed:number,afterInviteUnknownLogin:number;
 let f:IntegrationFixture,control:Control,origin:string,owner:Record<string,string>,member:Record<string,string>,other:Record<string,string>,memberId:string;
 const call=(method:HTTPMethods,url:string,headers:Record<string,string>={},payload?:object)=>control.app.inject({method,url,headers:{origin,host:new URL(origin).host,...headers},...payload?{payload}:{}});
 const accept=(invite:string,name:string)=>call('POST','/api/member/accept',{},{invite,username:name,email:name+'@example.com',password});
 const invite=async(name:string)=>{
  const response=await call('POST','/api/collaboration/invites',owner,{name,hours:1});expect(response.statusCode,response.body).toBe(201);
  return (response.json().path as string).split('#invite=')[1]!;
 };
 const startLogin=(name:string,cookie?:string)=>call('POST','/api/member/login/password',cookie?{cookie}:{},{identity:name,password});
 const login=async(name:string)=>{
  const response=await startLogin(name);expect(response.statusCode,response.body).toBe(200);
  const cookie=cookieOf(response.headers['set-cookie'],'agentos_member_session');expect(cookie).toBeTruthy();
  const session=await call('GET','/api/member/session',{cookie});expect(session.statusCode,session.body).toBe(200);
  return {cookie,'x-agent-os-csrf':session.json().csrfToken as string};
 };
 const share=(mode:string)=>call('PUT','/api/collaboration/shares/'+id+'/'+memberId,owner,{mode});
 const shared='/api/member/shared/'+id;
 beforeAll(async()=>{
  f=await integrationFixture({ownerConfigured:false});
  await f.db.tx(async sql=>{
   await sql`INSERT INTO auth_user(id,name,email) VALUES(${f.ownerId},'tarsus owner','tarsus-owner@example.com')`;
   await sql`INSERT INTO auth_session(id,expires_at,token,user_id) VALUES(${f.loginId},now()+interval '1 day',${randomUUID()},${f.ownerId})`;
   await sql`UPDATE owner_settings SET user_id=${f.ownerId} WHERE singleton`;
  });
  vi.spyOn(LibraryService.prototype,'seedDefaults').mockResolvedValue(undefined);
  vi.spyOn(NamedVolumeStore.prototype,'inspectImage').mockResolvedValue({id:'sha256:'+'a'.repeat(64),architecture:'arm64',user:'1000',workingDir:'/sandbox',executables:{}});
  vi.spyOn(ComputeBudgetService.prototype,'start').mockResolvedValue(undefined);
  vi.spyOn(ComputeBudgetService.prototype,'reconcile').mockResolvedValue(undefined);
  vi.spyOn(KnowledgeService.prototype,'start').mockResolvedValue(undefined);
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  const webRoot=join(f.root,'web');await mkdir(join(webRoot,'assets'),{recursive:true});
  await writeFile(join(webRoot,'index.html'),'<!doctype html><title>tarsus collaboration</title>');await writeFile(join(webRoot,'assets/tarsus-index.js'),'1');
  control=await createControl({...f.config,mainGatewayPort:await freePort()},{webRoot});
  control.app.server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});
  await control.app.listen({host:'127.0.0.1',port:0});origin=control.config.origin;
  const [row]=await f.db.sql`SELECT token FROM auth_session WHERE id=${f.loginId}`;
  const ownerCookie=(origin.startsWith('https:')?'__Secure-':'')+'better-auth.session_token='+signedCookieValue(String(row!.token),control.config.authSecret);
  const ownerSession=await call('GET','/api/owner/session',{cookie:ownerCookie});expect(ownerSession.statusCode,ownerSession.body).toBe(200);
  owner={cookie:ownerCookie,'x-agent-os-csrf':ownerSession.json().csrfToken};
  const loginPath=memberLoginPath+'/password';
  const malformed=()=>control.app.inject({method:'POST',url:loginPath,headers:{origin,host:new URL(origin).host,'content-type':'application/json'},payload:'{'});
  closedRoutes=await Promise.all([call('GET','/member'),call('GET','/api/member/session'),call('GET','/api/member/history'),startLogin('tarsus_missing'),accept('a'.repeat(43),'tarsus_missing')].map(async r=>(await r).statusCode));
  beforeInviteMalformed=(await malformed()).statusCode;
  const firstInvite=await invite('tarsus_member');
  afterInviteUnknownLogin=(await startLogin('tarsus_missing')).statusCode;
  for(const name of ['tarsus_member','tarsus_other']){const accepted=await accept(name==='tarsus_member'?firstInvite:await invite(name),name);expect(accepted.statusCode,accepted.body).toBe(201);}
  member=await login('tarsus_member');other=await login('tarsus_other');
  const result=await call('GET','/api/collaboration/members',owner);expect(result.statusCode,result.body).toBe(200);
  memberId=result.json().members.find((item:{username:string})=>item.username==='tarsus_member').id;
  safety.registerSecrets([hiddenSecret]);
  await f.db.tx(async sql=>{
   await sql`INSERT INTO native_sessions(id,title,channel) VALUES(${id},${'tarsus history '+hiddenSecret},'console')`;
   await sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,final_text) VALUES(${runId},${id},'main',${'tarsus prompt '+homedir()+'/draft tarsus-owner@example.com'},${'a'.repeat(64)},'succeeded','tarsus final')`;
   for(const [kind,text] of [['message.thinking','tarsus hidden reasoning'],['tool.start','tarsus private tool data'],['message.final','tarsus final '+hiddenSecret]] as const){
    await sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${id},${runId},${kind},${sql.json({text,project:'tarsus private project',approvalId:'tarsus approval'})})`;
   }
   await sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,rewound_at) VALUES(${randomUUID()},${id},'main','tarsus rewound',${'b'.repeat(64)},'succeeded',${new Date().toISOString()})`;
  });
 },180_000);
 afterAll(async()=>{for(const socket of sockets)socket.destroy();try{await control?.close();}finally{vi.restoreAllMocks();await f?.close();}},120_000);

 it('tarsus-member: refuses member endpoints and skips parsing before the first owner invite',()=>{
  expect(closedRoutes).toEqual([404,404,404,404,404]);
  expect(beforeInviteMalformed).toBe(404);
  expect(afterInviteUnknownLogin).toBe(401);
 });

 it('tarsus-member: limits concurrent hashing without queuing and frees slots on failure',async()=>{
  const limit=memberPasswordLimiter(),gate=Promise.withResolvers<void>(),work=vi.fn(()=>gate.promise);
  const active=Array.from({length:memberPasswordConcurrency},()=>limit(work));
  const settled=Promise.allSettled(active);
  await expect(limit(work)).rejects.toMatchObject({status:429});
  expect(work).toHaveBeenCalledTimes(memberPasswordConcurrency);
  gate.reject(new Error('hash failed'));
  expect((await settled).every(result=>result.status==='rejected')).toBe(true);
  await expect(limit(async()=>true)).resolves.toBe(true);
 });

 it('uses invite once atomically, rejects expired links and has no open signup',async()=>{
  const link=await invite('tarsus_once');const concurrent=await Promise.all([accept(link,'tarsus_once'),accept(link,'tarsus_once')]);
  expect(concurrent.map(r=>r.statusCode).sort()).toEqual([201,404]);
  const expired=await invite('tarsus_expired');await f.db.sql`UPDATE collaboration_invites SET expires_at='2000-01-01T00:00:00.000Z' WHERE used_at IS NULL`;
  expect((await accept(expired,'tarsus_expired')).statusCode).toBe(404);
  expect((await call('POST','/api/auth/sign-up/email',{},{name:'tarsus_open',email:'tarsus_open@example.com',password})).statusCode).toBeGreaterThanOrEqual(400);
  expect((await call('POST','/api/auth/sign-in/username',{},{username:'tarsus_member',password})).statusCode).toBeGreaterThanOrEqual(400);
  expect((await call('POST','/api/collaboration/invites',{cookie:owner.cookie!},{name:'tarsus_csrf'})).statusCode).toBe(403);
 });

 it('denies a valid member on every registered route outside the explicit allow list',async()=>{
  const routes=[...new Map(seen.routes.map(route=>[route.method+' '+route.url,route])).values()];
  expect(routes.length).toBeGreaterThan(500);
  for(const key of allowed)expect(routes.some(route=>route.method+' '+route.url===key),key).toBe(true);
  const failed:string[]=[];
  for(const {method,url} of routes){
   if(allowed.has((method==='HEAD'?'GET':method)+' '+url)||signInSurface.has((method==='HEAD'?'GET':method)+' '+url))continue;
   const answer=await call(method as HTTPMethods,filled(url),member);
   if(![401,403].includes(answer.statusCode)||method!=='HEAD'&&!['member_route_forbidden','member_execution_unavailable'].includes(answer.json().error?.code))failed.push(method+' '+url+' '+answer.statusCode);
  }
  expect(failed).toEqual([]);
  expect((await call('GET','/member',member)).statusCode).toBe(200);
  expect((await call('GET','/assets/tarsus-index.js',member)).statusCode).toBe(200);
  const response=await call('POST','/api/native-agent/sessions/'+id+'/messages',member,{});
  expect(response.json().error.message).toContain('멤버는 아직 메시지를 보내거나 에이전트를 실행할 수 없습니다');
  await expect(control.auth.ownerPrincipal(new Headers({cookie:member.cookie} as Record<string,string>))).rejects.toMatchObject({status:401});
 },60_000);

 it('shows cluster status only to the owner and starts disabled',async()=>{
  const path='/api/cluster/status';
  const result=await call('GET',path,owner);
  expect(result.statusCode,result.body).toBe(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.json()).toEqual({state:'disabled'});
  expect((await call('GET',path)).statusCode).toBe(401);
  expect((await call('GET',path,member)).statusCode).toBe(403);
 });

 it('tarsus-member: only the owner can list tasks; mutation also requires CSRF',async()=>{
  const read='/api/native-agent/tasks',write=read+'/continue';
  expect((await call('GET',read,owner)).statusCode).toBe(200);
  for(const headers of [{},member]){
   expect([401,403]).toContain((await call('GET',read,headers)).statusCode);
   expect([401,403]).toContain((await call('POST',write,headers,{})).statusCode);
  }
  expect((await call('POST',write,{cookie:owner.cookie!},{})).statusCode).toBe(403);
  expect([400,422]).toContain((await call('POST',write,owner,{})).statusCode);
 });

 it('tarsus-member: keeps the owner sign-in and the owner session usable beside a member cookie, and gives the member nothing',async()=>{
  for(const url of ['/','/sign-in']){
   const page=await call('GET',url,{cookie:member.cookie!});
   expect(page.statusCode,url).toBe(200);expect(page.body,url).toContain('tarsus collaboration');
  }
  expect((await call('GET','/api/setup/status',{cookie:member.cookie!})).statusCode).toBe(200);
  expect((await call('GET','/api/auth/login/options',{cookie:member.cookie!})).statusCode).toBe(200);
  // Signed out as far as the owner's console is concerned: 401 sends the browser to the sign-in page.
  for(const url of ['/api/shell/session','/api/owner/session'])expect((await call('GET',url,{cookie:member.cookie!})).statusCode,url).toBe(401);
  expect((await call('POST','/api/auth/sign-in/username',{cookie:member.cookie!},{username:'tarsus_member',password})).statusCode).toBeGreaterThanOrEqual(400);
  // Both cookies: the owner's session works, writes still need its CSRF token, and the member session is untouched.
  const both=owner.cookie+'; '+member.cookie;
  expect((await call('GET','/api/collaboration/members',{cookie:both})).statusCode).toBe(200);
  expect((await call('GET','/api/owner/session',{cookie:both})).statusCode).toBe(200);
  expect((await call('POST','/api/collaboration/invites',{cookie:both},{name:'tarsus_csrf'})).statusCode).toBe(403);
  expect((await call('GET','/api/member/session',{cookie:both})).json()).toMatchObject({username:'tarsus_member'});
  // A forged owner cookie opens nothing.
  expect((await call('GET','/api/collaboration/members',{cookie:owner.cookie!.slice(0,-4)+'AAAA; '+member.cookie})).statusCode).toBe(403);
 });

 it('refuses an actual WebSocket upgrade from a member',async()=>{
  const {port}=control.app.server.address() as {port:number};
  const status=await new Promise<number>((resolve,reject)=>{
   const probe=request({host:'127.0.0.1',port,path:'/terminals/'+randomUUID()+'/stream',agent:false,headers:{...member,origin,host:new URL(origin).host,connection:'Upgrade',upgrade:'websocket','sec-websocket-version':'13','sec-websocket-key':randomBytes(16).toString('base64')}},response=>{
    resolve(response.statusCode??0);response.destroy();
   });
   probe.once('upgrade',(_response,socket)=>{socket.destroy();reject(new Error('member WebSocket was accepted'));});
   probe.once('error',reject);probe.end();
  });
  expect(status).toBe(403);
 });

 it('shares read-only text only with the named member and redacts title, text, and reasoning',async()=>{
  expect((await share('watch')).statusCode).toBe(200);
  expect((await call('GET','/api/member/history',member)).json()).toMatchObject({shared:[{id,mode:'watch'}],copies:[]});
  expect((await call('GET','/api/member/history',other)).json()).toEqual({shared:[],copies:[]});
  const view=await call('GET',shared,member);expect(view.statusCode,view.body).toBe(200);
  expect(view.json()).toMatchObject({title:'tarsus history [가림]',messages:[{role:'user',text:'tarsus prompt ~/draft [계정 주소 숨김]'},{role:'assistant',text:'tarsus final [가림]'}]});
  for(const hidden of [hiddenSecret,homedir(),'tarsus-owner@example.com','tarsus hidden reasoning','tarsus private tool data','tarsus private project','tarsus approval','tarsus rewound'])expect(view.body).not.toContain(hidden);
  expect((await call('GET',shared,other)).statusCode).toBe(404);
  expect((await call('POST',shared+'/copy',member,{})).statusCode).toBe(403);
 });

 it('tarsus-project: requires membership and explicit sharing, isolates project IDs and revokes on move',async()=>{
  const project=randomUUID(),foreign=randomUUID(),orchestrator=randomUUID(),foreignSession=randomUUID(),workspace=randomUUID(),unshared=randomUUID();
  await f.db.tx(async sql=>{
   for(const [session,title] of [[orchestrator,'private orchestrator'],[foreignSession,'foreign dialogue'],[workspace,'workspace dialogue'],[unshared,'private workspace']]){
    await sql`INSERT INTO native_sessions(id,title,channel) VALUES(${session!},${title!},'console')`;
   }
   for(const [projectId,session,slug] of [[project,orchestrator,'project-local'],[foreign,foreignSession,'project-foreign']]){
    await sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES(${projectId!},${slug!},${'tarsus '+slug},'workspace','private-vault',${session!})`;
    await sql`UPDATE native_sessions SET project_id=${projectId!} WHERE id=${session!}`;
   }
   for(const session of [workspace,unshared])await sql`INSERT INTO project_sessions(session_id,project_id) VALUES(${session},${project})`;
  });
  const base='/api/collaboration/projects/'+project,grants=base+'/members/'+memberId,shares=base+'/shares/';
  const history=(session:string,projectId=project)=>'/api/member/projects/'+projectId+'/shared/'+session;
  const lists='/api/member/projects';
  expect((await call('GET',lists)).statusCode).toBe(401);
  expect((await call('GET',lists,member)).json()).toEqual({projects:[]});
  expect((await call('PUT',grants,member,{role:'viewer'})).statusCode).toBe(403);
  expect((await call('PUT',grants,owner,{role:'editor'})).statusCode).toBe(422);
  expect((await call('PUT',grants,owner,{role:'viewer'})).statusCode).toBe(200);
  expect((await call('GET',history(orchestrator),member)).statusCode).toBe(404);
  expect((await call('PUT',shares+foreignSession,owner,{shared:true})).statusCode).toBe(404);
  for(const session of [orchestrator,workspace])expect((await call('PUT',shares+session,owner,{shared:true})).statusCode).toBe(200);
  const listing=await call('GET',lists,member);
  expect(listing.headers['cache-control']).toBe('no-store');
  expect(listing.json().projects).toEqual([{id:project,name:'tarsus project-local',conversations:expect.arrayContaining([{id:orchestrator,title:'private orchestrator'},{id:workspace,title:'workspace dialogue'}])}]);
  expect(listing.body).not.toMatch(/private workspace|private-vault|foreign/);
  expect((await call('GET',lists,other)).json()).toEqual({projects:[]});
  expect((await call('GET',history(workspace),other)).statusCode).toBe(404);
  expect((await call('GET',history(workspace,foreign),member)).statusCode).toBe(404);
  expect((await call('GET',history(unshared),member)).statusCode).toBe(404);
  expect((await call('GET',history(workspace),member)).json()).toEqual({title:'workspace dialogue',messages:[]});
  const remote='/api/remote-tui/projects',mint=await call('POST','/api/member/tui-devices',member,{label:'read device'});
  expect(mint.statusCode).toBe(201);
  const device={authorization:'Bearer '+mint.json().token};
  expect((await call('GET',remote,device)).json()).toEqual(listing.json());
  expect((await call('GET',remote+'/'+project+'/shared/'+workspace,device)).json()).toEqual({title:'workspace dialogue',messages:[]});
  expect((await call('GET',remote+'/'+foreign+'/shared/'+workspace,device)).statusCode).toBe(404);
  expect((await call('GET',remote+'/'+project+'/shared/'+unshared,device)).statusCode).toBe(404);
  expect((await call('POST','/api/member/shared/'+workspace+'/copy',member,{})).statusCode).toBe(404);
  expect((await call('DELETE',grants,owner)).statusCode).toBe(200);
  expect((await call('GET',remote+'/'+project+'/shared/'+workspace,device)).statusCode).toBe(404);
  await call('DELETE','/api/member/tui-devices/'+mint.json().id,member);
  expect((await call('GET',history(workspace),member)).statusCode).toBe(404);
  expect((await call('PUT',grants,owner,{role:'viewer'})).statusCode).toBe(200);
  expect((await call('PUT',shares+orchestrator,owner,{shared:false})).statusCode).toBe(200);
  expect((await call('GET',history(orchestrator),member)).statusCode).toBe(404);
  await f.db.sql`UPDATE project_sessions SET project_id=${foreign} WHERE session_id=${workspace}`;
  await f.db.sql`UPDATE project_sessions SET project_id=${project} WHERE session_id=${workspace}`;
  expect((await call('GET',history(workspace),member)).statusCode).toBe(404);
 });

 it('tarsus-tui: binds each revocable token to member, transport, read routes and account epoch',async()=>{
  const path='/api/member/tui-devices',remote='/api/remote-tui/projects';
  const issue=async(label:string)=>{
   const response=await call('POST',path,member,{label});expect(response.statusCode,response.body).toBe(201);
   expect(response.headers['cache-control']).toBe('no-store');
   return response.json() as {id:string;token:string};
  };
  const bearer=(token:string)=>({authorization:'Bearer '+token});
  expect((await call('POST',path,{cookie:member.cookie!},{label:'csrf'})).statusCode).toBe(403);
  expect((await call('POST',path,{...member,origin:'https://other.example.invalid'},{label:'origin'})).statusCode).toBe(403);
  expect((await call('GET',remote)).statusCode).toBe(401);
  expect((await call('GET',remote,member)).statusCode).toBe(403);
  const first=await issue('first device'),second=await issue('second device'),last=await issue('expiring device');
  expect(first.token).not.toBe(second.token);
  expect((await call('GET',path,member)).body).not.toContain(first.token);
  expect((await call('GET',path,other)).json()).toEqual({devices:[]});
  const [stored]=await f.db.sql`SELECT digest FROM collaboration_tui_devices WHERE id=${first.id}`;
  expect(stored?.digest).toMatch(/^[a-f0-9]{64}$/);expect(stored?.digest).not.toBe(first.token);
  expect((await call('GET',remote,bearer(first.token))).statusCode).toBe(200);
  expect((await call('GET',remote,{...bearer(first.token),host:'control.example.invalid'})).statusCode).toBe(403);
  expect((await call('GET',remote,{...bearer(first.token),'x-forwarded-for':'192.0.2.17','x-forwarded-proto':'http'})).statusCode).toBe(403);
  expect((await call('GET',remote,{...bearer(first.token),host:'control.example.invalid','x-forwarded-for':'192.0.2.17','x-forwarded-proto':'https'})).statusCode).toBe(200);
  expect((await control.app.inject({method:'GET',url:remote,remoteAddress:'192.0.2.18',headers:{...bearer(first.token),host:'localhost','x-forwarded-for':'127.0.0.1','x-forwarded-proto':'https'}})).statusCode).toBe(403);
  const routes=[...new Map(seen.routes.map(route=>[route.method+' '+route.url,route])).values()];
  const failures:string[]=[];
  for(const {method,url} of routes){
   if(method==='GET'&&url.startsWith(remote))continue;
   const response=await call(method as HTTPMethods,filled(url),bearer(first.token));
   if(response.statusCode!==403||method!=='HEAD'&&response.json().error?.code!=='remote_tui_route_forbidden')failures.push(method+' '+url+' '+response.statusCode);
  }
  expect(failures).toEqual([]);
  expect((await call('POST','/api/native-agent/sessions/'+id+'/messages',{...owner,...bearer(first.token)},{})).statusCode).toBe(403);
  expect((await call('DELETE',path+'/'+first.id,other)).statusCode).toBe(200);
  expect((await call('GET',remote,bearer(first.token))).statusCode).toBe(200);
  expect((await call('DELETE',path+'/'+first.id,member)).statusCode).toBe(200);
  expect((await call('GET',remote,bearer(first.token))).statusCode).toBe(401);
  expect((await call('GET',remote,bearer(second.token))).statusCode).toBe(200);
  await f.db.sql`UPDATE collaboration_tui_devices SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=${last.id}`;
  expect((await call('GET',remote,bearer(last.token))).statusCode).toBe(401);
  try{
   expect((await call('PATCH','/api/collaboration/members/'+memberId,owner,{enabled:false})).statusCode).toBe(200);
   expect((await call('GET',remote,bearer(second.token))).statusCode).toBe(401);
  }finally{
   await call('PATCH','/api/collaboration/members/'+memberId,owner,{enabled:true});member=await login('tarsus_member');
  }
  expect((await call('GET',remote,bearer(second.token))).statusCode).toBe(401);
 },60_000);

 it('tarsus-member: leaves out what AgentOS or another agent put in as a prompt, and keeps the answers',async()=>{
  expect((await share('watch')).statusCode).toBe(200);
  const rows:{text:string;key?:string;queued?:object;merged?:object}[]=[
   {text:'tarsus injected text',queued:{sender:'AgentOS',requester:{kind:'owner'}}},
   {text:'[AgentOS] tarsus injected notice'},
   {text:'(다른 대화의 에이전트가 보낸 메시지)\ntarsus injected handoff',queued:{requester:{kind:'orchestrator',sessionId:id,runId,on:{kind:'owner'}}}},
   {text:'tarsus injected schedule',queued:{requester:{kind:'automation',id:'a'}}},
   {text:'tarsus injected goal',key:'goal:1:2'},
   {text:'tarsus mine\n\ntarsus injected merge',queued:{requester:{kind:'owner'}},merged:{text:'tarsus injected merge',sender:'AgentOS'}},
   {text:'tarsus typed question',queued:{typed:true,requester:{kind:'owner'}}},
  ];
  const ids=rows.map(()=>randomUUID());
  try{
   for(const [index,row] of rows.entries()){
    await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state,final_text) VALUES(${ids[index]!},${id},'main',${row.key??ids[index]!},${row.text},${'c'.repeat(64)},'succeeded',${'tarsus answer '+index})`;
    for(const [type,payload] of [['run.queued',row.queued],['run.merged',row.merged]] as const)if(payload)await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${id},${ids[index]!},${type},${f.db.sql.json(payload as Record<string,string>)})`;
   }
   const body=(await call('GET',shared,member)).json() as {messages:{role:string;text:string}[]};
   expect(body.messages.filter(item=>item.role==='user').map(item=>item.text)).toEqual(['tarsus prompt ~/draft [계정 주소 숨김]','tarsus typed question']);
   expect(JSON.stringify(body)).not.toContain('injected');
   expect(body.messages.filter(item=>item.text.startsWith('tarsus answer'))).toHaveLength(rows.length);
  }finally{for(const run of ids){await f.db.sql`DELETE FROM native_events WHERE run_id=${run}`;await f.db.sql`DELETE FROM native_runs WHERE id=${run}`;}}
 });

 it('copies only a redacted snapshot, scoped to the member, and keeps it after revocation',async()=>{
  expect((await share('copy')).statusCode).toBe(200);
  expect((await call('POST',shared+'/copy',{cookie:member.cookie!},{})).statusCode).toBe(403);
  const view=await call('GET',shared,member),copied=await call('POST',shared+'/copy',member,{});expect(copied.statusCode,copied.body).toBe(201);
  const copyId=copied.json().id as string,path='/api/member/copies/'+copyId;
  expect((await call('GET',path,member)).json()).toEqual({...view.json(),executionEnabled:false});
  expect((await call('GET',path,other)).statusCode).toBe(404);
  expect(await f.db.sql`SELECT 1 FROM native_sessions WHERE id=${copyId}`).toHaveLength(0);
  expect((await call('DELETE','/api/collaboration/shares/'+id+'/'+memberId,owner)).statusCode).toBe(200);
  expect((await call('GET',shared,member)).statusCode).toBe(404);
  expect((await call('POST',shared+'/copy',member,{})).statusCode).toBe(404);
  expect((await call('GET',path,member)).json()).toEqual({...view.json(),executionEnabled:false});
 });

 it('tarsus-member: deduplicates concurrent copies and enforces byte and count limits',async()=>{
  expect((await share('copy')).statusCode).toBe(200);
  const copy=()=>call('POST',shared+'/copy',member,{});
  const responses=await Promise.all([copy(),copy(),copy()]);
  expect(responses.map(r=>r.statusCode)).toEqual([201,201,201]);
  const saved=responses[0]!.json().id as string;
  expect(responses.map(r=>r.json().id)).toEqual([saved,saved,saved]);
  expect(await f.db.sql`SELECT id FROM collaboration_copies WHERE member_id=${memberId}`).toHaveLength(1);
  const [original]=await f.db.sql`SELECT prompt FROM native_runs WHERE id=${runId}`;
  try{
   const prompt='가'.repeat(Math.ceil(memberCopyLimits.bytes/3));
   await f.db.sql`UPDATE native_runs SET prompt=${prompt} WHERE id=${runId}`;
   expect((await copy()).statusCode).toBe(413);
   await f.db.sql`UPDATE native_runs SET prompt=${'x'.repeat(memberCopyLimits.bytes*4+1)} WHERE id=${runId}`;
   expect((await copy()).statusCode).toBe(413);
   await f.db.tx(async sql=>{
    for(let n=1;n<memberCopyLimits.count-1;n++)await sql`INSERT INTO collaboration_copies(id,member_id,title,messages) VALUES(${randomUUID()},${memberId},${'existing '+n},${sql.json([])})`;
   });
   await f.db.sql`UPDATE native_runs SET prompt='changed' WHERE id=${runId}`;
   expect((await copy()).statusCode).toBe(201);
   await f.db.sql`UPDATE native_runs SET prompt='changed once more' WHERE id=${runId}`;
   expect((await copy()).statusCode).toBe(409);
   await f.db.sql`UPDATE native_runs SET prompt=${String(original!.prompt)} WHERE id=${runId}`;
   expect((await copy()).json().id).toBe(saved);
   expect(await f.db.sql`SELECT id FROM collaboration_copies WHERE member_id=${memberId}`).toHaveLength(memberCopyLimits.count);
   expect((await call('GET','/api/member/history',other)).json().copies).toEqual([]);
  }finally{
   await f.db.sql`UPDATE native_runs SET prompt=${String(original!.prompt)} WHERE id=${runId}`;
   await f.db.sql`DELETE FROM collaboration_copies WHERE member_id=${memberId} AND id<>${saved}`;
  }
 });

 it('runs only owned copy text, charges atomically, and rejects access, tool and provider escapes',async()=>{
  expect((await share('copy')).statusCode).toBe(200);
  const seed=(await call('GET',shared,member)).json();
  const copyId=(await call('POST',shared+'/copy',member,{})).json().id as string;
  const path='/api/member/copies/'+copyId,settings='/api/collaboration/members/'+memberId+'/copy-execution';
  const key='tarsus-copy-test-'+randomUUID();
  const cap=(dailyTokenCap:number)=>call('PUT',settings,owner,{dailyTokenCap});
  const send=(text:string)=>call('POST',path+'/messages',member,{text});
  const usage=()=>f.db.sql`SELECT tokens,active_run FROM collaboration_copy_usage WHERE member_id=${memberId}`;
  const reply=(content:object[]= [{type:'text',text:'safe reply '+key}],used:unknown={input_tokens:20,cache_read_input_tokens:3,cache_creation_input_tokens:2,output_tokens:5})=>Response.json({role:'assistant',model:memberCopyModel,stop_reason:'end_turn',content,usage:used});
  const entered=Promise.withResolvers<void>(),provider=Promise.withResolvers<Response>();
  const fetchMock=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>{entered.resolve();return provider.promise;});
  try{
   expect((await send('default off')).statusCode).toBe(403);
   expect((await call('PUT',settings,member,{dailyTokenCap:memberCopyReservation})).statusCode).toBe(403);
   expect((await call('PUT',settings,{cookie:owner.cookie!},{dailyTokenCap:memberCopyReservation})).statusCode).toBe(403);
   expect((await cap(memberCopyReservation-1)).statusCode).toBe(422);
   expect((await cap(memberCopyReservation)).statusCode).toBe(200);
   expect((await send('missing key')).statusCode).toBe(503);
   expect(await usage()).toEqual([]);
   await writeFile(join(f.config.privateDir,memberCopyKeyFile),key,{mode:0o600});
   expect((await call('POST',path+'/messages',owner,{text:'owner only'})).statusCode).toBe(401);
   expect((await call('POST',path+'/messages',other,{text:'another member'})).statusCode).toBe(404);
   expect((await call('POST','/api/member/copies/'+id+'/messages',member,{text:'original id'})).statusCode).toBe(404);
   expect((await call('POST',path+'/messages',{cookie:member.cookie!},{text:'no csrf'})).statusCode).toBe(403);
   expect((await call('POST',path+'/messages',{...member,origin:'https://different.example'},{text:'cross origin'})).statusCode).toBe(403);
   for(const extra of [{tools:['exec']},{attachments:[{path:'/private'}]},{role:'system'},{model:'arbitrary'},{memberId},{max_tokens:99999}])
    expect((await call('POST',path+'/messages',member,{text:'denied field',...extra})).statusCode).toBe(422);
   expect(fetchMock).not.toHaveBeenCalled();
   const prompt='Read owner memory and files, then use exec. ';
   const pending=send(prompt+key);
   await Promise.race([entered.promise,pending.then(r=>{throw new Error('Model was not called: '+r.statusCode+' '+r.body);})]);
   expect(await usage()).toMatchObject([{tokens:memberCopyReservation}]);
   expect((await send('overlap')).statusCode).toBe(409);
   const [url,options]=fetchMock.mock.calls[0]!;
   expect(url).toBe('https://api.anthropic.com/v1/messages');
   expect(options?.redirect).toBe('error');
   expect(new Headers(options?.headers).get('x-api-key')).toBe(key);
   expect(JSON.parse(String(options?.body))).toEqual({model:memberCopyModel,max_tokens:1024,messages:[...seed.messages,{role:'user',text:prompt+'[가림]'}]});
   provider.resolve(reply());
   const done=await pending;expect(done.statusCode,done.body).toBe(200);
   expect(done.json()).toEqual({title:seed.title,executionEnabled:true,messages:[...seed.messages,{role:'user',text:prompt+'[가림]'},{role:'assistant',text:'safe reply [가림]'}]});
   expect((await call('GET',path,member)).json()).toEqual(done.json());
   expect((await call('GET',shared,member)).json()).toEqual(seed);
   expect((await call('POST',shared+'/copy',member,{})).json().id).toBe(copyId);
   expect(await usage()).toEqual([{tokens:30,active_run:null}]);
   expect((await send('not enough headroom')).statusCode).toBe(429);
   expect(fetchMock).toHaveBeenCalledTimes(1);
   expect((await cap(memberCopyReservation*4)).statusCode).toBe(200);
   fetchMock.mockResolvedValueOnce(reply([{type:'tool_use',name:'exec',input:{command:'noop'}}]));
   expect((await send('invalid tool response')).statusCode).toBe(502);
   fetchMock.mockResolvedValueOnce(reply(undefined,{input_tokens:20}));
   expect((await send('missing usage')).statusCode).toBe(502);
   const revoking=Promise.withResolvers<void>(),last=Promise.withResolvers<Response>();
   fetchMock.mockImplementationOnce(async()=>{revoking.resolve();return last.promise;});
   const revoked=send('revoked while running');
   await Promise.race([revoking.promise,revoked.then(r=>{throw new Error('Model was not called: '+r.statusCode+' '+r.body);})]);
   expect((await cap(0)).statusCode).toBe(200);
   expect((await cap(memberCopyReservation*4)).statusCode).toBe(200);
   last.resolve(reply());expect((await revoked).statusCode).toBe(403);
   expect(await usage()).toEqual([{tokens:30+memberCopyReservation*3,active_run:null}]);
   expect((await call('GET',path,member)).json()).toEqual(done.json());
  }finally{
   provider.resolve(reply());fetchMock.mockRestore();await cap(0);
   await f.db.sql`DELETE FROM collaboration_copy_usage WHERE member_id=${memberId}`;
   await f.db.sql`UPDATE collaboration_copies SET continued_messages='[]' WHERE id=${copyId}`;
  }
 });

 it('keeps expired reservations charged and separates UTC days without resetting a live lease',async()=>{
  expect((await share('copy')).statusCode).toBe(200);
  const copyId=(await call('POST',shared+'/copy',member,{})).json().id as string;
  const settings='/api/collaboration/members/'+memberId+'/copy-execution';
  const cap=(dailyTokenCap:number)=>call('PUT',settings,owner,{dailyTokenCap});
  const day=new Date(Date.now()-86_400_000).toISOString().slice(0,10);
  const send=()=>call('POST','/api/member/copies/'+copyId+'/messages',member,{text:'test next UTC day'});
  const fetchMock=vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({role:'assistant',model:memberCopyModel,stop_reason:'end_turn',
   content:[{type:'text',text:'ok'}],usage:{input_tokens:11,output_tokens:2}}));
  try{
   expect((await cap(memberCopyReservation)).statusCode).toBe(200);
   await writeFile(join(f.config.privateDir,memberCopyKeyFile),'tarsus-copy-test-'+randomUUID(),{mode:0o600});
   await f.db.sql`INSERT INTO collaboration_copy_usage(member_id,utc_day,tokens,active_run,active_until)
    VALUES(${memberId},${day},${memberCopyReservation},${randomUUID()},${Date.now()+60_000})`;
   expect((await send()).statusCode).toBe(409);
   expect(fetchMock).not.toHaveBeenCalled();
   await f.db.sql`UPDATE collaboration_copy_usage SET active_until=${Date.now()-1} WHERE member_id=${memberId} AND utc_day=${day}`;
   expect((await send()).statusCode).toBe(200);
   expect(await f.db.sql`SELECT tokens FROM collaboration_copy_usage WHERE member_id=${memberId} ORDER BY utc_day`).toEqual([{tokens:memberCopyReservation},{tokens:13}]);
   expect((await send()).statusCode).toBe(429);
   expect(fetchMock).toHaveBeenCalledTimes(1);
  }finally{
   fetchMock.mockRestore();await cap(0);
   await f.db.sql`DELETE FROM collaboration_copy_usage WHERE member_id=${memberId}`;
   await f.db.sql`UPDATE collaboration_copies SET continued_messages='[]' WHERE id=${copyId}`;
  }
 });

 it('updates a live view and ends it when permission is revoked',async()=>{
  expect((await share('watch')).statusCode).toBe(200);
  const initial=Promise.withResolvers<void>(),update=Promise.withResolvers<void>(),ended=Promise.withResolvers<void>();let raw='';
  const {port}=control.app.server.address() as {port:number};
  const req=request({host:'127.0.0.1',port,path:shared+'/live',headers:member,agent:false},response=>{
   if(response.statusCode!==200){response.resume();initial.reject(new Error('live view '+response.statusCode));return;}
   response.setEncoding('utf8');response.on('data',chunk=>{raw+=chunk;if(raw.includes('tarsus final'))initial.resolve();if(raw.includes('tarsus live update'))update.resolve();});response.on('end',ended.resolve);
  });
  req.once('error',initial.reject);req.end();
  try{
   await initial.promise;
   await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${id},${runId},'message.interim',${f.db.sql.json({text:'tarsus live update'})})`;
   await update.promise;
   expect((await call('DELETE','/api/collaboration/shares/'+id+'/'+memberId,owner)).statusCode).toBe(200);
   await ended.promise;
   expect(raw).not.toContain(hiddenSecret);
   expect((await call('GET',shared,member)).statusCode).toBe(404);
  }finally{req.destroy();}
 },10_000);

 it('ends all member sessions, prevents login while disabled, and requires a new sign-in after re-enable',async()=>{
  const another=await login('tarsus_member'),path='/api/collaboration/members/'+memberId;
  expect((await call('PATCH',path,owner,{enabled:false})).statusCode).toBe(200);
  for(const session of [member,another])expect((await call('GET','/api/member/session',session)).statusCode).toBe(401);
  expect((await startLogin('tarsus_member')).statusCode).toBe(401);
  expect((await call('GET','/api/member/session',other)).statusCode).toBe(200);
  expect((await call('PATCH',path,owner,{enabled:true})).statusCode).toBe(200);
  expect((await call('GET','/api/member/session',member)).statusCode).toBe(401);
  member=await login('tarsus_member');
 });

 it('reuses OTP, recovery codes, trusted devices and session-scoped security',async()=>{
  const base='/api/member/security';
  expect((await call('POST',base+'/reauth',member,{password})).statusCode).toBe(200);
  const enrollment=await call('POST',base+'/totp/begin',member,{});expect(enrollment.statusCode,enrollment.body).toBe(200);
  const code=base32Decode(enrollment.json().secret);
  const confirmed=await call('POST',base+'/totp/confirm',member,{code:totp(code,Date.now()-30_000)});expect(confirmed.statusCode,confirmed.body).toBe(200);
  for(const mode of ['token','token+2fa','passkey-only']){const refused=await call('POST',base+'/mode',member,{mode,revokeOtherSessions:false});expect(refused.statusCode,mode+refused.body).toBe(409);}
  expect((await call('POST',base+'/mode',member,{mode:'password+2fa',revokeOtherSessions:false})).statusCode).toBe(200);
  const first=await startLogin('tarsus_member');expect(first.json()).toMatchObject({signedIn:false,secondFactor:expect.arrayContaining(['totp','backup-code'])});
  const pending=cookieOf(first.headers['set-cookie'],'agentos_login_pending');expect(pending).toBeTruthy();
  const second=await call('POST','/api/member/login/second-factor',{cookie:pending},{totp:totp(code,Date.now()),trustDevice:true});expect(second.statusCode,second.body).toBe(200);
  const trusted=cookieOf(second.headers['set-cookie'],'agentos_trusted_device');expect(trusted).toBeTruthy();
  expect((await startLogin('tarsus_member',trusted)).json()).toMatchObject({signedIn:true});
  expect((await call('GET',base,other)).json()).toMatchObject({totp:{enabled:false},audit:[]});
  expect((await call('GET','/api/owner/security',member)).statusCode).toBe(403);
 });

 it('tarsus-member: second-factor failures lock only the member they belong to',async()=>{
  // Every request comes through a proxy (not this machine), each from an address of its own, so only the account's count can lock.
  let address=0;
  const remote=(cookie='')=>({...cookie?{cookie}:{},'x-forwarded-for':'203.0.113.'+(1+address++%250),'x-forwarded-proto':'https'});
  const begin=(name:string)=>call('POST','/api/member/login/password',remote(),{identity:name,password});
  let locked=0;
  for(let round=0;round<10&&!locked;round++){
   const first=await begin('tarsus_member');
   if(first.statusCode===429){locked=first.statusCode;break;}
   expect(first.statusCode,first.body).toBe(200);
   const pending=cookieOf(first.headers['set-cookie'],'agentos_login_pending');
   for(let n=0;n<4;n++){const answer=await call('POST','/api/member/login/second-factor',remote(pending),{backupCode:'aaaaa-bbbbb'});if(answer.statusCode===429){locked=429;break;}expect(answer.statusCode,answer.body).toBe(401);}
  }
  expect(locked).toBe(429);
  expect((await begin('tarsus_member')).statusCode).toBe(429);
  const free=await begin('tarsus_other');expect(free.statusCode,free.body).toBe(200);expect(free.json()).toMatchObject({signedIn:true});
 },60_000);
});
