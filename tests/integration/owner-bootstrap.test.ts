import {test} from 'vitest';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {hashPassword} from 'better-auth/crypto';
import Fastify from 'fastify';
import {AppError} from '@agent-os/contracts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {authAddresses,createAuth,type AuthService} from '../../apps/control/src/auth.ts';
import {trustedProxy} from '../../apps/control/src/request-limits.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

const password='Local-only-password-123!';
function request(f:IntegrationFixture,path:string,body?:unknown,headers:Record<string,string>={}){const local='http://127.0.0.1:'+f.config.controlPort;return new Request((path.startsWith('/api/owner/bootstrap')||path.endsWith('/recover')?local:f.config.origin)+path,{method:body===undefined?'GET':'POST',headers:{host:new URL(local).host,origin:local,...body===undefined?{}:{'content-type':'application/json'},...headers},...body===undefined?{}:{body:JSON.stringify(body)}});}
const claim=(f:IntegrationFixture,auth:AuthService,body:unknown,headers:Record<string,string>={},remoteAddress='127.0.0.1')=>auth.handler(request(f,'/api/owner/bootstrap',body,headers),{remoteAddress});
async function fresh(){const f=await integrationFixture({ownerConfigured:false});try{const secret=await f.store.create('bootstrap-secret',randomBytes(32).toString('hex')),auth=await createAuth(f.config,f.db);return {f,secret,auth};}catch(error){await f.close();throw error;}}
function cookie(response:Response){return response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');}

test('empty installation claims a real username, logs in through Better Auth, and closes signup',async()=>{
 const {f,secret,auth}=await fresh();try{
  assert.deepEqual(await (await auth.handler(request(f,'/api/owner/status'))).json(),{ownerConfigured:false});
  const result=await claim(f,auth,{username:'Chosen.Owner',name:'Chosen owner',password,secret});assert.equal(result.status,201);assert.equal((await result.json()).signInRequired,true);
  const [user]=await f.db.sql`SELECT * FROM auth_user`;assert.equal(user!.username,'chosen.owner');assert.equal(user!.display_username,'Chosen.Owner');assert.equal(user!.email,null);assert.equal(user!.name,'Chosen owner');
  const [account]=await f.db.sql`SELECT password FROM auth_account`;assert.notEqual(account!.password,password);
  const login=await auth.handler(request(f,'/api/auth/sign-in/username',{username:'CHOSEN.OWNER',password}));assert.equal(login.status,200);
  const profile=await auth.handler(request(f,'/api/owner/profile',undefined,{cookie:cookie(login)}));assert.equal(profile.status,200);assert.equal((await profile.json()).user.username,'chosen.owner');
  assert.equal((await claim(f,auth,{username:'Another.Owner',password,secret})).status,409);
  assert.equal((await auth.handler(request(f,'/api/auth/sign-up/email',{email:'extra@example.invalid',name:'Extra',password,username:'extra'}))).status,400);
  assert.equal((await f.db.sql`SELECT id FROM auth_user`).length,1);
  assert.equal(agentRoutePolicy('POST','/api/auth/*'),'deny');assert.equal(agentRoutePolicy('POST','/api/owner/*'),'deny');
 }finally{await f.close();}
});

test('concurrent first claims have exactly one database-locked winner',async()=>{
 const {f,secret,auth}=await fresh();try{
  const other=await createAuth(f.config,f.db),results=await Promise.all([claim(f,auth,{username:'first',password,secret}),claim(f,other,{username:'second',password,secret})]);assert.deepEqual(results.map(value=>value.status).sort(),[201,409]);
  assert.equal((await f.db.sql`SELECT id FROM auth_user`).length,1);assert.equal((await f.db.sql`SELECT id FROM auth_account`).length,1);const [owner]=await f.db.sql`SELECT user_id FROM owner_settings WHERE singleton`;assert.ok(owner!.user_id);
 }finally{await f.close();}
});

test('bootstrap rejects missing/invalid host proof, proxies, foreign origins and malformed usernames',async()=>{
 const {f,secret,auth}=await fresh();try{
  const body={username:'valid_owner',password,secret};
  for(const [label,value,headers,remote] of [
   ['wrong secret',{...body,secret:'wrong'},{},'127.0.0.1'],['missing secret',{username:body.username,password},{},'127.0.0.1'],
   ['remote address',body,{},'192.0.2.10'],['missing address',body,{},''],['wrong host',body,{host:'example.invalid'},'127.0.0.1'],['foreign origin',body,{origin:'https://example.invalid'},'127.0.0.1'],['missing origin',body,{origin:''},'127.0.0.1'],['cross-site',body,{'sec-fetch-site':'cross-site'},'127.0.0.1'],
   ...['forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-proto'].map(name=>[name,body,{[name]:'127.0.0.1'},'127.0.0.1']),
  ] as Array<[string,unknown,Record<string,string>,string]>){const response=await claim(f,auth,value,headers,remote);assert.ok([403,422].includes(response.status),label+': '+response.status);}
  for(const username of ['ab','a'.repeat(31),'name@example.invalid','has space','한글','slash/name'])assert.equal((await claim(f,auth,{...body,username})).status,422,username);
  assert.equal((await f.db.sql`SELECT id FROM auth_user`).length,0);
  assert.equal((await claim(f,auth,body)).status,201);
  assert.equal((await auth.handler(request(f,'/api/auth/sign-in/username',{username:body.username,password:'wrong-password-123'}))).status,401);
  assert.equal((await auth.handler(request(f,'/api/auth/sign-in/username',{username:'not_owner',password}))).status,401);
 }finally{await f.close();}
});

test('existing email owner identity, credential hash and seven existing sessions remain unchanged',async()=>{
 const f=await integrationFixture();try{
  const secret=await f.store.create('bootstrap-secret',randomBytes(32).toString('hex')),hash=await hashPassword(password);
  await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${hash})`;
  for(let i=0;i<6;i++)await f.db.sql`INSERT INTO auth_session(id,user_id,token,expires_at) VALUES(${randomUUID()},${f.ownerId},${randomUUID()},now()+interval '1 day')`;
  const beforeUsers=await f.db.sql`SELECT * FROM auth_user ORDER BY id`,beforeAccounts=await f.db.sql`SELECT * FROM auth_account ORDER BY id`,beforeSessions=await f.db.sql`SELECT * FROM auth_session ORDER BY id`;
  // Reconstruct only the pre-0013 schema in this disposable DB, then apply the real migration.
  // SQLite 0001 already declares email nullable; drop the 0013 column carrying the cross-column check first.
  await f.db.sql`ALTER TABLE auth_user DROP COLUMN display_username`;await f.db.sql`DROP INDEX auth_user_username_key`;await f.db.sql`ALTER TABLE auth_user DROP COLUMN username`;
  await f.db.sql`DELETE FROM aos_migrations WHERE name='0013_owner_username.sql'`;await f.db.migrate();
  assert.deepEqual(await f.db.sql`SELECT * FROM auth_account ORDER BY id`,beforeAccounts);assert.deepEqual(await f.db.sql`SELECT * FROM auth_session ORDER BY id`,beforeSessions);
  assert.deepEqual((await f.db.sql`SELECT * FROM auth_user ORDER BY id`).map(({username,display_username,...user})=>user),beforeUsers.map(({username,display_username,...user})=>user));
  const auth=await createAuth(f.config,f.db);assert.equal((await claim(f,auth,{username:'replacement',password,secret})).status,409);
  assert.deepEqual(await f.db.sql`SELECT * FROM auth_user ORDER BY id`,beforeUsers);assert.deepEqual(await f.db.sql`SELECT * FROM auth_account ORDER BY id`,beforeAccounts);assert.deepEqual(await f.db.sql`SELECT * FROM auth_session ORDER BY id`,beforeSessions);
  const login=await auth.handler(request(f,'/api/auth/sign-in/email',{email:f.ownerId+'@example.invalid',password}));assert.equal(login.status,200);
  assert.deepEqual(await f.db.sql`SELECT * FROM auth_user ORDER BY id`,beforeUsers);assert.deepEqual(await f.db.sql`SELECT * FROM auth_account ORDER BY id`,beforeAccounts);
  for(const session of beforeSessions)assert.deepEqual((await f.db.sql`SELECT * FROM auth_session WHERE id=${session.id}`)[0],session);
 }finally{await f.close();}
});

test('local recovery accepts username without manufacturing an email and rotates the proof',async()=>{
 const {f,secret,auth}=await fresh();try{
  await claim(f,auth,{username:'recover_owner',password,secret});const login=await auth.handler(request(f,'/api/auth/sign-in/username',{username:'recover_owner',password}));assert.equal(login.status,200);
  const recovery=await f.store.get('recovery-secret'),next='Replacement-password-123!';const response=await auth.handler(request(f,'/api/owner/recover',{username:'RECOVER_OWNER',password:next,secret:recovery}),{remoteAddress:'127.0.0.1'});assert.equal(response.status,200);
  assert.equal((await f.db.sql`SELECT id FROM auth_session`).length,0);assert.notEqual(await f.store.get('recovery-secret'),recovery);
  assert.equal((await auth.handler(request(f,'/api/auth/sign-in/username',{username:'recover_owner',password:next}))).status,200);
  assert.equal((await auth.handler(request(f,'/api/auth/sign-in/username',{username:'recover_owner',password}))).status,401);
 }finally{await f.close();}
});

test('real central route gate denies agent bootstrap and username sign-in before either handler',async()=>{
 const {f}=await fresh(),app=Fastify();try{
  const principals=new AgentPrincipalService(f.db,f.config.origin);principals.install(app);let executed=0;
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  for(const url of ['/api/auth/*','/api/owner/*'])app.post(url,async()=>{executed++;return {};});
  const credential=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'});
  for(const url of ['/api/owner/bootstrap','/api/auth/sign-in/username']){const response=await app.inject({method:'POST',url,headers:{authorization:'Bearer '+credential.token},payload:{}});assert.equal(response.statusCode,403);assert.equal(response.json().error.code,'agent_forbidden_account_scope');}
  assert.equal(executed,0);assert.equal((await f.db.sql`SELECT id FROM auth_user`).length,0);
 }finally{await app.close();await f.close();}
});

test('username-only owner completes OAuth PKCE consent and userinfo without a fake email',async()=>{
 const {f,secret,auth}=await fresh();try{
  assert.equal((await claim(f,auth,{username:'oauth_owner',name:'OAuth owner',password,secret})).status,201);
  const login=await auth.handler(request(f,'/api/auth/sign-in/username',{username:'oauth_owner',password}));assert.equal(login.status,200);const ownerCookie=cookie(login);
  const session=await (await auth.handler(request(f,'/api/owner/session',undefined,{cookie:ownerCookie}))).json();
  const metadata=await (await auth.handler(request(f,'/.well-known/openid-configuration/api/auth'))).json();
  const registration=await auth.handler(request(f,new URL(metadata.registration_endpoint).pathname,{client_name:'Fresh username OAuth fixture',redirect_uris:['http://127.0.0.1:43891/callback'],token_endpoint_auth_method:'none',grant_types:['authorization_code'],response_types:['code'],scope:'openid profile knowledge:read'}));assert.equal(registration.status,201);const client=await registration.json();
  const verifier=randomBytes(48).toString('base64url'),state=randomUUID(),authorize=new URL(metadata.authorization_endpoint);authorize.search=new URLSearchParams({client_id:client.client_id,redirect_uri:client.redirect_uris[0],response_type:'code',scope:'openid profile knowledge:read',resource:f.config.origin+'/mcp',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}).toString();
  async function redirect(response:Response){const location=response.headers.get('location');if(location)return new URL(location,f.config.origin);assert.equal(response.ok,true);const body=await response.json();assert.equal(typeof body.url,'string');return new URL(body.url,f.config.origin);}
  const consent=await redirect(await auth.handler(request(f,authorize.pathname+authorize.search,undefined,{cookie:ownerCookie})));assert.equal(consent.pathname,'/consent');
  const callback=await redirect(await auth.handler(request(f,'/api/owner/oauth/resolve',{oauthQuery:consent.search.slice(1),approve:true,write:false,prefixes:['AgentOS/']},{cookie:ownerCookie,'x-agent-os-csrf':session.csrfToken})));assert.equal(callback.searchParams.get('state'),state);
  const token=await auth.handler(new Request(metadata.token_endpoint,{method:'POST',headers:{host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,redirect_uri:client.redirect_uris[0],code:callback.searchParams.get('code')!,code_verifier:verifier,resource:f.config.origin+'/mcp'})}));assert.equal(token.status,200);const tokens=await token.json();
  const info=await auth.handler(request(f,new URL(metadata.userinfo_endpoint).pathname,undefined,{authorization:'Bearer '+tokens.access_token}));assert.equal(info.status,200);const userinfo=await info.json();assert.equal(userinfo.sub,session.principal.id.slice('owner:'.length));assert.equal(userinfo.name,'OAuth owner');assert.equal(userinfo.email,undefined);
 }finally{await f.close();}
});

test('behind the trusted proxy hop, local proof refuses proxied peers and OAuth registration windows per client IP',async()=>{
 const {f,secret,auth}=await fresh(),app=Fastify({trustProxy:trustedProxy});try{
  // Same request translation and address context as Control's auth route.
  for(const url of ['/api/auth/*','/api/owner/*'])app.post(url,async(request,reply)=>{
   const headers=new Headers();for(const [name,value] of Object.entries(request.headers))if(typeof value==='string'&&!['content-length','connection','transfer-encoding'].includes(name))headers.set(name,value);
   const response=await auth.handler(new Request(new URL(request.url,f.config.origin),{method:'POST',headers,body:JSON.stringify(request.body)}),authAddresses(request));
   return reply.code(response.status).header('content-type','application/json').send(await response.text());
  });
  await app.ready();
  const local='http://127.0.0.1:'+f.config.controlPort,direct={host:new URL(local).host,origin:local,'content-type':'application/json'},body={username:'proxy_owner',password,secret};
  const proof=(url:string,payload:unknown,headers:Record<string,string>={},remoteAddress?:string)=>app.inject({method:'POST',url,headers:{...direct,...headers},payload:JSON.stringify(payload),...remoteAddress?{remoteAddress}:{}});
  for(const [label,headers,remote] of [
   ['proxied internet client',{'x-forwarded-for':'203.0.113.9','x-real-ip':'203.0.113.9'},undefined],['proxied local client',{'x-forwarded-for':'127.0.0.1','x-real-ip':'127.0.0.1'},undefined],
   ['x-real-ip only',{'x-real-ip':'127.0.0.1'},undefined],['x-forwarded-port only',{'x-forwarded-port':'443'},undefined],
   ['untrusted peer claiming loopback',{'x-forwarded-for':'127.0.0.1'},'192.0.2.10'],['untrusted peer',{},'192.0.2.10'],['untrusted loopback alias',{},'127.0.0.2'],
  ] as Array<[string,Record<string,string>,string|undefined]>){const response=await proof('/api/owner/bootstrap',body,headers,remote);assert.equal(response.statusCode,403,label);}
  assert.equal((await f.db.sql`SELECT id FROM auth_user`).length,0);
  assert.equal((await proof('/api/owner/bootstrap',body)).statusCode,201);
  const recovery=await f.store.get('recovery-secret'),next={username:'proxy_owner',password:'Replacement-proxy-password-123!',secret:recovery};
  assert.equal((await proof('/api/owner/recover',next,{'x-forwarded-for':'127.0.0.1'})).statusCode,403);
  assert.equal((await proof('/api/owner/recover',next,{},'192.0.2.10')).statusCode,403);
  assert.equal(await f.store.get('recovery-secret'),recovery);
  assert.equal((await proof('/api/owner/recover',next)).statusCode,200);
  const registration={client_name:'Proxy window fixture',redirect_uris:['http://127.0.0.1:43891/callback'],token_endpoint_auth_method:'none',grant_types:['authorization_code'],response_types:['code'],scope:'openid profile knowledge:read'};
  const register=(headers:Record<string,string>,remoteAddress?:string)=>app.inject({method:'POST',url:'/api/auth/oauth2/register',headers:{host:new URL(f.config.origin).host,'content-type':'application/json',...headers},payload:JSON.stringify(registration),...remoteAddress?{remoteAddress}:{}});
  for(let n=0;n<10;n++)assert.equal((await register({'x-forwarded-for':'203.0.113.1'})).statusCode,201);
  assert.equal((await register({'x-forwarded-for':'203.0.113.1'})).statusCode,429);
  assert.equal((await register({'x-forwarded-for':'203.0.113.2'})).statusCode,201);
  assert.equal((await register({})).statusCode,201);
  // An untrusted peer keeps one window regardless of the client address it claims.
  for(let n=0;n<10;n++)assert.equal((await register({'x-forwarded-for':'198.51.100.'+n},'192.0.2.20')).statusCode,201);
  assert.equal((await register({'x-forwarded-for':'198.51.100.99'},'192.0.2.20')).statusCode,429);
 }finally{await app.close();await f.close();}
});
