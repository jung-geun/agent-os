import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { jwt, username } from 'better-auth/plugins';
import { mcp, requireMcpAuth } from '@better-auth/mcp';
import { AppError, type Principal } from '@agent-os/contracts';
import { authSchema, type Database, type Sql } from '@agent-os/db';
import { z } from 'zod';
import { GRANT_CLAIM, OAuthGrants, oauthScopes } from './oauth.ts';
import { PrivateStore, type AppConfig } from './config.ts';
import { LoginSecurity, memberSessionAdmission, sessionAdmission, sessionAdmitted, type LoginAuthContext } from './login-security.ts';
import {CollaborationAccounts,collaborationClosed,collaborationOpened,memberPasswordLimiter,memberLoginPath,memberSecurityPath} from './collaboration-accounts.ts';
import type { FastifyRequest } from 'fastify';

const Username=z.string().min(3).max(30).regex(/^[a-zA-Z0-9_.]+$/);
const LocalCredentials=z.object({password:z.string().min(12).max(128),secret:z.string().min(1).max(1024)});
const BootstrapCredentials=LocalCredentials.extend({username:Username,name:z.string().trim().min(1).max(200).optional()}).strict();
const RecoveryCredentials=z.union([LocalCredentials.extend({username:Username}).strict(),LocalCredentials.extend({email:z.email().max(320)}).strict(),LocalCredentials.extend({newUsername:Username}).strict()]);
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store'}});
function sameSecret(value:string,expected:string):boolean {const a=createHmac('sha256','agent-os-local-proof').update(value).digest();const b=createHmac('sha256','agent-os-local-proof').update(expected).digest();return timingSafeEqual(a,b);}
function loopback(address:string|undefined):boolean{return address!==undefined&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(address);}

async function privateSecret(config:AppConfig,name:string,create=false):Promise<string|undefined>{
 await mkdir(config.privateDir,{recursive:true,mode:0o700});const directory=await lstat(config.privateDir);
 if(!directory.isDirectory()||directory.isSymbolicLink()||directory.uid!==process.getuid?.())throw new AppError('forbidden','Private directory must belong to the host owner',403);
 await chmod(config.privateDir,0o700);const path=join(config.privateDir,name);
 if(create){try{const file=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await file.writeFile(randomBytes(32).toString('base64url'));await file.sync();}finally{await file.close();}}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}}
 try{const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const stat=await file.stat();if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o777)!==0o600)throw new AppError('forbidden','Local proof must be an owner-only 0600 regular file',403);return await file.readFile('utf8');}finally{await file.close();}}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
}
async function rotateRecovery(config:AppConfig):Promise<void>{const destination=join(config.privateDir,'recovery-secret'),temporary=join(config.privateDir,'.recovery-'+randomUUID());const file=await open(temporary,'wx',0o600);try{await file.writeFile(randomBytes(32).toString('base64url'));await file.sync();}finally{await file.close();}await rename(temporary,destination);}
async function requestBody(request:Request):Promise<Record<string,unknown>>{
 if(!request.body)return {};const reader=request.body.getReader();const chunks:Uint8Array[]=[];let length=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;length+=value.byteLength;if(length>32768){await reader.cancel();throw new AppError('invalid_input','Authentication request body exceeds 32 KiB',413);}chunks.push(value);}}finally{reader.releaseLock();}
 const text=Buffer.concat(chunks).toString('utf8');const content=request.headers.get('content-type')??'';
 if(content.includes('application/x-www-form-urlencoded'))return Object.fromEntries(new URLSearchParams(text));
 if(!text)return {};if(!content.includes('application/json'))throw new AppError('invalid_input','Expected JSON or form-encoded authentication request',415);
 return z.record(z.string(),z.unknown()).parse(JSON.parse(text));
}
// Better Auth shares the facade's single SQLite connection: every statement goes through the
// transaction mutex, so it never runs inside another chain's open transaction, and its own
// transactions join with hook queries issued on db.sql from the same async chain.
function authOrm(db:Database){
 const connect=(sql:Sql)=>drizzle(async(text,params,method)=>{const query=sql.unsafe(text,params as never[]);if(method==='run')return {rows:[],changes:(await query).count} as {rows:unknown[]};const rows=await query.values();return {rows:method==='get'?rows[0] as unknown[]:rows};});
 const orm=connect(db.sql);
 return Object.assign(orm,{transaction:<T>(fn:(tx:typeof orm)=>Promise<T>)=>db.tx(sql=>fn(connect(sql)))}) as typeof orm;
}
// Login security gate: outside password mode a Better Auth session is created only by the login-security flow (after the second
// factor) or by a request that already carries a valid owner session (change-password); anything else is refused.
async function sessionGate(db:Database,userId:string):Promise<void>{
 if(sessionAdmitted())return;
 const [row]=await db.sql`SELECT mode FROM auth_login_security WHERE user_id=${userId}`;
 if(row&&row.mode!=='password')throw new AppError('forbidden','This login mode requires the AgentOS sign-in flow',403);
}
function createBetterAuth(config:AppConfig,db:Database,grants:OAuthGrants){
 return betterAuth({appName:'AgentOS',baseURL:config.origin,basePath:'/api/auth',secret:config.authSecret,trustedOrigins:[config.origin],
  database:drizzleAdapter(authOrm(db),{provider:'sqlite',schema:authSchema,transaction:true}),
  emailAndPassword:{enabled:true,disableSignUp:true,minPasswordLength:12,maxPasswordLength:128,revokeSessionsOnPasswordReset:true},
  session:{cookieCache:{enabled:false}},
  advanced:{useSecureCookies:config.origin.startsWith('https:'),defaultCookieAttributes:{httpOnly:true,sameSite:'lax',secure:config.origin.startsWith('https:')},database:{generateId:()=>randomUUID()}},
  databaseHooks:{user:{create:{before:async()=>{throw new AppError('forbidden','Owner accounts are created only through local bootstrap',403);}}},session:{create:{before:async session=>{if(memberSessionAdmission.getStore()===session.userId){
   const [member]=await db.sql`SELECT 1 FROM collaboration_members WHERE user_id=${session.userId} AND enabled`;
   if(!member)throw new AppError('forbidden','사용할 수 없는 멤버 계정입니다.',403);
  }else{await grants.assertOwner(session.userId);await sessionGate(db,session.userId);}return {data:session};}}}},
  plugins:[username({minUsernameLength:3,maxUsernameLength:30,usernameValidator:value=>/^[a-zA-Z0-9_.]+$/.test(value),immutableUsername:true}),jwt(),mcp({resource:config.origin+'/mcp',loginPage:'/sign-in',consentPage:'/consent',scopes:oauthScopes,allowDynamicClientRegistration:true,allowUnauthenticatedClientRegistration:true,clientRegistrationDefaultApplicationType:'infer',
   postLogin:{page:'/consent',shouldRedirect:async context=>(await grants.reserve(context.user.id,context.session.id,context.scopes)).state!=='active',consentReferenceId:context=>grants.reference(context.user.id,context.session.id,context.scopes)},
   customAccessTokenClaims:info=>({[GRANT_CLAIM]:z.uuid().parse(info.referenceId)}),
   extensions:[{claims:{accessToken:info=>grants.tokenClaims(info.user?.id,info.referenceId,info.scopes,info.client.clientId)}}]
  }),grants.cimdPlugin]
 });
}
export interface AuthInstance {
 handler(request:Request):Promise<Response>;
 api:{getSession(input:{headers:Headers}):Promise<{user:{id:string;email:string|null;username?:string|null;displayUsername?:string|null;name:string};session:{id:string;userId:string;expiresAt:Date}}|null>};
}
/** Address context for handler(): the raw socket peer gates loopback-only proof routes; the proxy-resolved client IP keys rate windows. */
export function authAddresses(request:Pick<FastifyRequest,'ip'|'raw'>):{remoteAddress?:string;clientAddress:string}{return {remoteAddress:request.raw.socket.remoteAddress,clientAddress:request.ip};}
export interface AuthService {
 auth:AuthInstance;
 grants:OAuthGrants;
 ownerPrincipal(headers:Headers):Promise<Principal>;
 requireOwnerMutation(headers:Headers):Promise<Principal>;
 handler(request:Request,context?:{remoteAddress?:string;clientAddress?:string}):Promise<Response>;
 protectMcp(handler:(request:Request,principal:Principal,claims:Record<string,unknown>)=>Promise<Response>):(request:Request)=>Promise<Response>;
 /** Login security (login-security.ts); optional so fixtures that build a partial AuthService keep compiling. */
 security?:LoginSecurity;
 /** The password hashing of the owner's account, for other accounts kept elsewhere (studio-shares.ts); optional for the same reason. */
 passwords?:{hash(password:string):Promise<string>;verify(input:{hash:string;password:string}):Promise<boolean>};
 /** False outside password mode: trusted-proxy identity (remote-access.ts) must not skip the second factor. */
 proxySignInAllowed?():Promise<boolean>;
}
export async function createAuth(config:AppConfig,db:Database,options:{now?:()=>number}={}):Promise<AuthService & {members:CollaborationAccounts}>{
 await privateSecret(config,'recovery-secret',true);
 const grants=new OAuthGrants(db,config.authSecret),auth=createBetterAuth(config,db,grants);
 const securityDeps={db,config,keyMaterial:(await privateSecret(config,'login-secrets-key',true))!,authContext:async()=>(await (auth as unknown as {$context:Promise<LoginAuthContext>}).$context),store:new PrivateStore(config.privateDir),...options.now?{now:options.now}:{}};
 const limitPasswordWork=memberPasswordLimiter();
 const security=new LoginSecurity(securityDeps),memberSecurity=new LoginSecurity({...securityDeps,member:true,limitPasswordWork});
 const members=new CollaborationAccounts(db,config,value=>limitPasswordWork(async()=>(await auth.$context).password.hash(value)),options.now);

 let recoveryLock:Promise<unknown>=Promise.resolve();
 const csrf=(sessionId:string)=>createHmac('sha256',config.authSecret).update('owner-csrf:'+sessionId).digest('base64url');
 const origin=(headers:Headers)=>{if(headers.get('origin')!==config.origin||headers.get('sec-fetch-site')==='cross-site')throw new AppError('forbidden','Same-origin owner request required',403);};
 async function ownerSession(headers:Headers){const session=await auth.api.getSession({headers});if(!session)throw new AppError('unauthorized','Owner sign-in required',401);await grants.assertOwner(session.user.id);return session;}
 const principal=(id:string):Principal=>({id:'owner:'+id,kind:'owner',permissions:['*'],prefixes:['']});
 async function ownerPrincipal(headers:Headers):Promise<Principal>{return principal((await ownerSession(headers)).user.id);}
 async function requireOwnerMutation(headers:Headers):Promise<Principal>{origin(headers);const session=await ownerSession(headers);if(!sameSecret(headers.get('x-agent-os-csrf')??'',csrf(session.session.id)))throw new AppError('forbidden','Owner CSRF token is required',403);return principal(session.user.id);}
 function boundary(request:Request,checkOrigin=true):void{const url=new URL(request.url);if(url.origin!==config.origin||request.headers.get('host')!==new URL(config.origin).host)throw new AppError('forbidden','Unexpected request host',403);const supplied=request.headers.get('origin');if(checkOrigin&&supplied&&supplied!==config.origin)throw new AppError('forbidden','Unexpected request origin',403);}
 const registrationWindows=new Map<string,{start:number;count:number}>();
 // remoteAddress: raw socket peer, the only input to loopback proof gates. clientAddress: proxy-resolved client IP, used only for rate windows.
 async function handler(request:Request,context:{remoteAddress?:string;clientAddress?:string}={}):Promise<Response>{
  try{
   const url=new URL(request.url),path=url.pathname;
   const localProofRoute=path==='/api/owner/bootstrap'||path==='/api/owner/recover'||path==='/api/owner/recover-login';
   if(localProofRoute){
    const localOrigin='http://127.0.0.1:'+config.controlPort;
    if(!loopback(context.remoteAddress)||request.headers.get('host')!==new URL(localOrigin).host||request.headers.get('origin')!==localOrigin||request.headers.get('sec-fetch-site')==='cross-site'||[...request.headers.keys()].some(name=>name==='forwarded'||name==='x-real-ip'||name.startsWith('x-forwarded-')))throw new AppError('forbidden','Owner setup and recovery require a direct loopback host and origin, never the public proxy',403);
   }else boundary(request,!['/api/auth/oauth2/token','/api/auth/oauth2/register','/api/auth/oauth2/introspect','/api/auth/oauth2/revoke'].includes(path)&&!path.includes('/.well-known/'));
   if(path.startsWith('/api/member/')&&!await collaborationOpened(db.sql))throw collaborationClosed();
   const body=['GET','HEAD'].includes(request.method)?{}:await requestBody(request.clone());
   if(path==='/api/member/accept'&&request.method==='POST'){
    members.sameOrigin(request.headers);return json(await members.accept(body),201);
   }
   if(path.startsWith(memberLoginPath+'/')){
    members.sameOrigin(request.headers);return await memberSecurity.handleLogin(request,path,body,context);
   }
   if(path===memberSecurityPath||path.startsWith(memberSecurityPath+'/')){
    const mutate=request.method!=='GET'&&request.method!=='HEAD';
    const run=async()=>memberSecurity.handleOwner(request,path,body,await members.session(request.headers,mutate),context);
    return mutate?await db.tx(run):await run();
   }
   if(path==='/api/member/logout'&&request.method==='POST'){
    const response=json({signedOut:true});response.headers.append('set-cookie',await members.signOut(request.headers));return response;
   }
   // Local login-security recovery (agentos auth …): direct loopback + the 0600 recovery-secret proof, like /api/owner/recover.
   // Every action except status consumes the proof (rotated before the change runs); one recovery runs at a time.
   if(path==='/api/owner/recover-login'&&request.method==='POST'){
    if(!loopback(context.remoteAddress))throw new AppError('forbidden','Login recovery requires a direct loopback connection',403);
    const input=z.object({secret:z.string().min(1).max(1024),action:z.enum(['status','reset','reset-all','token'])}).strict().parse(body);
    const run=recoveryLock.then(async()=>{
     const expected=await privateSecret(config,'recovery-secret');
     if(!expected||!sameSecret(input.secret,expected))throw new AppError('forbidden','Invalid local host proof',403);
     if(input.action!=='status')await rotateRecovery(config);
     return security.recover(input.action);
    });
    recoveryLock=run.catch(()=>undefined);
    return json(await run);
   }
   if(path.startsWith('/api/auth/login/'))return await security.handleLogin(request,path,body,context);
   if(path==='/api/owner/security'||path.startsWith('/api/owner/security/')){
    const session=await ownerSession(request.headers);
    if(request.method!=='GET')await requireOwnerMutation(request.headers);
    return await security.handleOwner(request,path,body,{userId:session.user.id,sessionId:session.session.id},context);
   }
   if(path==='/api/owner/status'&&request.method==='GET'){const [owner]=await db.sql`SELECT user_id FROM owner_settings WHERE singleton=true`;return json({ownerConfigured:Boolean(owner?.user_id)});}
   if((path==='/api/owner/bootstrap'||path==='/api/owner/recover')&&request.method==='POST'){
    if(!loopback(context.remoteAddress))throw new AppError('forbidden','Owner setup and recovery require a direct loopback connection',403);
    const recover=path.endsWith('/recover'),input=recover?RecoveryCredentials.parse(body):BootstrapCredentials.parse(body);const expected=await privateSecret(config,recover?'recovery-secret':'bootstrap-secret');
    if(!expected||!sameSecret(input.secret,expected))throw new AppError('forbidden','Invalid local host proof',403);
    const hash=await (await auth.$context).password.hash(input.password);
    await db.tx(async sql=>{
     await sql`SELECT pg_advisory_xact_lock(43100009)`;await sql`INSERT INTO owner_settings(singleton) VALUES(true) ON CONFLICT DO NOTHING`;
     if(recover){const currentProof=await privateSecret(config,'recovery-secret');if(!currentProof||!sameSecret(input.secret,currentProof))throw new AppError('forbidden','Recovery proof has already been consumed',403);}
     const [owner]=await sql`SELECT user_id FROM owner_settings WHERE singleton=true FOR UPDATE`;
     if(recover){
      if(!owner?.user_id)throw new AppError('not_found','No owner account to recover',404);
      const [user]=await sql`SELECT id,email,username FROM auth_user WHERE id=${owner.user_id}`;
      const matches='newUsername' in input||('email' in input?user?.email===input.email.toLowerCase():'username' in input&&user?.username===input.username.toLowerCase());
      if(!user||!matches)throw new AppError('forbidden','Recovery identity does not match the owner',403);
      // Reconfigure the same principal: existing agents, workspaces and history keep their owner.
      if('newUsername' in input)await sql`UPDATE auth_user SET username=${input.newUsername.toLowerCase()},display_username=${input.newUsername},email=NULL,email_verified=false,updated_at=now() WHERE id=${user.id}`;
      const accounts=await sql`UPDATE auth_account SET password=${hash},updated_at=now() WHERE user_id=${user.id} AND provider_id='credential' RETURNING id`;
      if(accounts.length!==1)throw new AppError('revision_conflict','Owner must have exactly one password credential account',409);
      await sql`DELETE FROM auth_session WHERE user_id=${user.id}`;
      await sql`UPDATE client_grants SET state='revoked',revoked_at=coalesce(revoked_at,now()) WHERE owner_sub=${user.id} AND state<>'revoked'`;
     }
     else{if(owner?.user_id)throw new AppError('revision_conflict','Owner already exists; signup is closed',409);const claim=BootstrapCredentials.parse(input),userId=randomUUID();await sql`INSERT INTO auth_user(id,name,email,username,display_username,email_verified,created_at,updated_at) VALUES(${userId},${claim.name??claim.username},NULL,${claim.username.toLowerCase()},${claim.username},false,now(),now())`;await sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${randomUUID()},${userId},${userId},'credential',${hash},now(),now())`;await sql`UPDATE owner_settings SET user_id=${userId} WHERE singleton=true`;}
     if(recover)await rotateRecovery(config);
    });
    return json({ownerConfigured:true,signInRequired:true,signInUrl:config.origin+'/sign-in'},recover?200:201);
   }
   if(path==='/api/owner/session'&&request.method==='GET'){const session=await ownerSession(request.headers);return json({principal:principal(session.user.id),csrfToken:csrf(session.session.id)});}
   if(path==='/api/owner/profile'&&request.method==='GET'){const {user,session}=await ownerSession(request.headers);return json({user:{id:user.id,name:user.name,email:user.email,username:user.username??null,displayUsername:user.displayUsername??null},session:{expiresAt:session.expiresAt.toISOString()}});}
   if(path.startsWith('/api/owner/oauth/')){
    const session=await ownerSession(request.headers);
    if(request.method!=='GET')await requireOwnerMutation(request.headers);
    if(path==='/api/owner/oauth/flow'&&request.method==='GET')return json(await grants.signedFlow(url.searchParams.get('oauth_query')??'',session.user.id,session.session.id));
    if(path==='/api/owner/oauth/grants'&&request.method==='GET')return json({grants:await grants.list(session.user.id)});
    if(path==='/api/owner/oauth/resolve'&&request.method==='POST'){
     const resolved=await grants.resolve(z.object({oauthQuery:z.string(),approve:z.boolean(),write:z.boolean().optional(),prefixes:z.array(z.string()).optional()}).strict().parse(body),session.user.id,session.session.id);
     const consentRequest=new Request(config.origin+'/api/auth/oauth2/consent',{method:'POST',headers:request.headers,body:JSON.stringify({accept:resolved.approve,scope:resolved.scope,oauth_query:resolved.oauthQuery})});
     return await grants.withQuery(new URLSearchParams(resolved.oauthQuery),()=>auth.handler(consentRequest));
    }
    const revoke=path.match(/^\/api\/owner\/oauth\/grants\/([^/]+)\/revoke$/);if(revoke&&request.method==='POST'){await grants.revoke(session.user.id,revoke[1]!);return json({revoked:true});}
    throw new AppError('not_found','Unknown owner OAuth endpoint',404);
   }
   if(path==='/api/auth/oauth2/register'){
    const key=context.clientAddress??context.remoteAddress??'unknown',now=Date.now();for(const [id,entry]of registrationWindows)if(now-entry.start>60000)registrationWindows.delete(id);
    const entry=registrationWindows.get(key)??{start:now,count:0};entry.count++;registrationWindows.set(key,entry);if(entry.count>10)throw new AppError('rate_limited','Too many client registrations',429,true);
   }
   let query:URLSearchParams|undefined;
   if(typeof body.oauth_query==='string')query=new URLSearchParams(body.oauth_query);else if(path==='/api/auth/oauth2/authorize')query=url.searchParams;
   if(['/api/auth/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp','/mcp/.well-known/oauth-protected-resource'].includes(path)){
    if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405,headers:{allow:'GET, HEAD'}});
    const response=json({resource:config.origin+'/mcp',authorization_servers:[config.origin+'/api/auth'],scopes_supported:['knowledge:read','knowledge:write'],bearer_methods_supported:['header']});return request.method==='HEAD'?new Response(null,{status:200,headers:response.headers}):response;
   }
   if(['/.well-known/oauth-authorization-server','/.well-known/openid-configuration','/.well-known/oauth-authorization-server/api/auth','/.well-known/openid-configuration/api/auth','/api/auth/.well-known/oauth-authorization-server','/api/auth/.well-known/openid-configuration'].includes(path)){
    if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405,headers:{allow:'GET, HEAD'}});
    const openid=path.includes('openid-configuration');const metadata=await (openid?auth.api.getOpenIdConfig({request,asResponse:false}):auth.api.getOAuthServerConfig({request,asResponse:false}));const response=metadata instanceof Response?metadata:json(metadata);return request.method==='HEAD'?new Response(null,{status:response.status,headers:response.headers}):response;
   }
   if(path.startsWith('/api/auth/sign-in/'))return await security.guardPasswordSignIn(request,context,()=>grants.withQuery(query,()=>auth.handler(request)));
   // An already signed-in owner may make Better Auth create a replacement session (change-password with revokeOtherSessions).
   if(request.method==='POST'&&request.headers.has('cookie')&&await auth.api.getSession({headers:request.headers}).catch(()=>null))return await sessionAdmission.run(true,()=>grants.withQuery(query,()=>auth.handler(request)));
   return await grants.withQuery(query,()=>auth.handler(request));
  }catch(error){if(error instanceof AppError){const response=json({error:{code:error.code,message:error.message,retryable:error.retryable}},error.status);const retry=(error.details as {retryAfterSeconds?:unknown}|undefined)?.retryAfterSeconds;if(typeof retry==='number')response.headers.set('retry-after',String(retry));return response;}if(error instanceof z.ZodError||error instanceof SyntaxError)return json({error:{code:'invalid_input',message:'Invalid authentication request',retryable:false}},422);throw error;}
 }
 const passwords={hash:async(password:string)=>(await auth.$context).password.hash(password),verify:async(input:{hash:string;password:string})=>(await auth.$context).password.verify(input)};
 return {auth,grants,security,members,passwords,proxySignInAllowed:()=>security.proxySignInAllowed(),ownerPrincipal,requireOwnerMutation,handler,protectMcp:next=>{
  const failure=(error:AppError)=>{const response=json({error:{code:error.code,message:error.message,retryable:error.retryable}},error.status);if(error.status===401)response.headers.set('www-authenticate','Bearer resource_metadata="'+config.origin+'/.well-known/oauth-protected-resource/mcp", error="invalid_token"');return response;};
  const protectedHandler=requireMcpAuth(auth,async(request,claims)=>{try{return await next(request,await grants.principal(claims),claims);}catch(error){if(error instanceof AppError)return failure(error);throw error;}},{resource:config.origin+'/mcp',requiredScopes:['knowledge:read'],challengeScopes:['knowledge:read']});
  return async request=>{try{boundary(request);return await protectedHandler(request);}catch(error){if(error instanceof AppError)return failure(error);throw error;}};
 }};
}
