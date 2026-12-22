import {test} from 'vitest';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {createAuth,type AuthService} from '../../apps/control/src/auth.ts';
import type {AppConfig} from '../../apps/control/src/config.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {base32Decode,totp} from '../../apps/control/src/login-totp.ts';
import {authCommand} from '../../scripts/agentos-cli/auth-recovery.ts';
import {parseCli,UsageError} from '../../scripts/agentos-cli/args.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {FakeAuthenticator} from './webauthn-fake.ts';

/*
 * Login security end to end through auth.handler (the same entry main.ts routes /api/auth/* and /api/owner/* to): real Better Auth
 * sessions, real SQLite, real password hashing, a software WebAuthn authenticator with real signatures, a controllable clock for TOTP.
 */
const password='Owner-login-password-123!';
interface Harness {f:IntegrationFixture;config:AppConfig;auth:AuthService;tick(ms:number):void;now():number;local:string}
async function harness():Promise<Harness>{
 const f=await integrationFixture({ownerConfigured:false});
 try{
  let clock=Date.now();
  const config={...f.config,origin:'http://localhost:'+f.config.controlPort};
  const secret=await f.store.create('bootstrap-secret',randomBytes(32).toString('hex'));
  const auth=await createAuth(config,f.db,{now:()=>clock});
  const local='http://127.0.0.1:'+config.controlPort;
  const claimed=await auth.handler(new Request(local+'/api/owner/bootstrap',{method:'POST',headers:{host:new URL(local).host,origin:local,'content-type':'application/json'},body:JSON.stringify({username:'owner',password,secret})}),{remoteAddress:'127.0.0.1'});
  assert.equal(claimed.status,201);
  return {f,config,auth,local,tick:ms=>{clock+=ms;},now:()=>clock};
 }catch(error){await f.close();throw error;}
}
type Reply={status:number;body:any;headers:Headers};
class Client {
 jar=new Map<string,string>();csrf:string|null=null;
 constructor(readonly h:Harness,readonly context:{remoteAddress:string;clientAddress:string}={remoteAddress:'127.0.0.1',clientAddress:'127.0.0.1'},readonly extraHeaders:Record<string,string>={}){}
 async call(method:string,path:string,body?:unknown):Promise<Reply>{
  const headers:Record<string,string>={host:new URL(this.h.config.origin).host,origin:this.h.config.origin,'user-agent':'auth-test',...this.extraHeaders};
  if(body!==undefined)headers['content-type']='application/json';
  if(this.jar.size)headers.cookie=[...this.jar].map(([name,value])=>name+'='+value).join('; ');
  if(this.csrf&&method!=='GET')headers['x-agent-os-csrf']=this.csrf;
  const response=await this.h.auth.handler(new Request(this.h.config.origin+path,{method,headers,...body===undefined?{}:{body:JSON.stringify(body)}}),this.context);
  for(const cookie of response.headers.getSetCookie()){const [pair,...attributes]=cookie.split(';');const index=pair!.indexOf('=');const name=pair!.slice(0,index).trim(),value=pair!.slice(index+1).trim();if(!value||attributes.some(item=>/max-age=0$/i.test(item.trim())))this.jar.delete(name);else this.jar.set(name,value);}
  const text=await response.text();return {status:response.status,body:text?JSON.parse(text):null,headers:response.headers};
 }
 async session(){const reply=await this.call('GET','/api/owner/session');if(reply.status===200)this.csrf=reply.body.csrfToken;return reply.status;}
 async passwordSignIn(){const reply=await this.call('POST','/api/auth/sign-in/username',{username:'owner',password});assert.equal(reply.status,200,JSON.stringify(reply.body));assert.equal(await this.session(),200);}
}
const code=(secret:string,h:Harness)=>totp(base32Decode(secret),h.now());

test('password mode stays the default: Better Auth sign-in unchanged, the AgentOS flow refuses to replace it',async()=>{
 const h=await harness();try{
  const c=new Client(h);
  assert.deepEqual((await c.call('GET','/api/auth/login/options')).body,{mode:'password',firstStep:'password',passkeySupported:true});
  assert.equal((await c.call('POST','/api/auth/login/password',{identity:'owner',password})).status,409);
  await c.passwordSignIn();
  assert.equal((await c.call('GET','/api/owner/profile')).status,200);
  assert.equal(await h.auth.proxySignInAllowed!(),true);
  const status=await c.call('GET','/api/owner/security');assert.equal(status.status,200);assert.equal(status.body.mode,'password');
  assert.equal(JSON.stringify(status.body).includes('secret'),false);
 }finally{await h.f.close();}
});

test('TOTP: reauth first, enrollment confirms a real code, password+2fa login, replay refused, pending cookie is no session, backup codes once, trusted device, last factor kept',async()=>{
 const h=await harness();try{
  const c=new Client(h);await c.passwordSignIn();
  const other=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.0.0.2'});await other.passwordSignIn();
  assert.equal((await c.call('POST','/api/owner/security/totp/begin',{})).body.error.code,'reauth_required');
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password:'Wrong-password-12345'})).status,401);
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password})).status,200);
  const begin=await c.call('POST','/api/owner/security/totp/begin',{});assert.equal(begin.status,200);
  assert.match(begin.body.uri,/^otpauth:\/\/totp\/AgentOS:owner\?secret=/);
  const secret:string=begin.body.secret;
  const modeEarly=await c.call('POST','/api/owner/security/mode',{mode:'password+2fa'});assert.equal(modeEarly.body.error.code,'mode_unavailable');
  const confirmed=await c.call('POST','/api/owner/security/totp/confirm',{code:code(secret,h)});assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));
  const backupCodes:string[]=confirmed.body.backupCodes;assert.equal(backupCodes.length,10);
  const [row]=await h.f.db.sql`SELECT totp_secret FROM auth_login_security`;assert.ok(String(row!.totp_secret).startsWith('v1.'));assert.equal(String(row!.totp_secret).includes(secret),false);
  const hashes=await h.f.db.sql`SELECT code_hash FROM auth_backup_codes`;assert.equal(hashes.length,10);for(const item of hashes)assert.equal(backupCodes.some(value=>item.code_hash===value||item.code_hash===value.replace('-','')),false);
  const changed=await c.call('POST','/api/owner/security/mode',{mode:'password+2fa',revokeOtherSessions:true});
  assert.equal(changed.status,200,JSON.stringify(changed.body));assert.equal(changed.body.revokedSessions,1);
  assert.equal(await other.session(),401,'other devices were signed out');assert.equal(await c.session(),200,'this session stays');
  assert.equal(await h.auth.proxySignInAllowed!(),false);
  // A session that does not come from the AgentOS flow is refused in a strict mode, whatever creates it.
  const context=await (h.auth.auth as unknown as {$context:Promise<{internalAdapter:{createSession(id:string):Promise<unknown>}}>}).$context;
  const [owner]=await h.f.db.sql`SELECT user_id FROM owner_settings`;
  await assert.rejects(context.internalAdapter.createSession(String(owner!.user_id)));

  const d=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.0.0.3'});
  assert.equal((await d.call('POST','/api/auth/sign-in/username',{username:'owner',password})).body.error.code,'login_flow_required');
  assert.equal((await d.call('GET','/api/auth/login/options')).body.firstStep,'password');
  assert.equal((await d.call('POST','/api/auth/login/password',{identity:'owner',password:'Wrong-password-12345'})).status,401);
  const step1=await d.call('POST','/api/auth/login/password',{identity:'OWNER',password});
  assert.equal(step1.status,200);assert.equal(step1.body.signedIn,false);assert.deepEqual(step1.body.secondFactor,['totp','backup-code']);
  assert.ok(d.jar.has('agentos_login_pending'));
  assert.equal(await d.session(),401,'pending cookie is not a session');assert.equal((await d.call('GET','/api/owner/profile')).status,401);assert.equal((await d.call('GET','/api/owner/security')).status,401);
  assert.equal((await d.call('POST','/api/auth/login/second-factor',{totp:code(secret,h)})).status,401,'the enrollment step cannot be replayed');
  h.tick(30_000);const fresh=code(secret,h);
  const signed=await d.call('POST','/api/auth/login/second-factor',{totp:fresh});assert.equal(signed.status,200,JSON.stringify(signed.body));assert.deepEqual(signed.body,{signedIn:true,redirect:null});
  assert.equal(await d.session(),200);assert.equal(d.jar.has('agentos_login_pending'),false);

  const e=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.0.0.4'});
  await e.call('POST','/api/auth/login/password',{identity:'owner',password});
  assert.equal((await e.call('POST','/api/auth/login/second-factor',{totp:fresh})).status,401,'a used code is refused');
  assert.equal((await e.call('POST','/api/auth/login/second-factor',{backupCode:backupCodes[0]!.toUpperCase()})).status,200);
  const g=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.0.0.5'});
  await g.call('POST','/api/auth/login/password',{identity:'owner',password});
  assert.equal((await g.call('POST','/api/auth/login/second-factor',{backupCode:backupCodes[0]})).status,401,'backup code is one-time');
  for(let i=0;i<3;i++)assert.equal((await g.call('POST','/api/auth/login/second-factor',{totp:'000000'})).body.error.code,'invalid_second_factor');
  const fifth=await g.call('POST','/api/auth/login/second-factor',{backupCode:'zzzzz-zzzzz'});assert.equal(fifth.body.error.code,'login_restart');
  assert.equal((await g.call('POST','/api/auth/login/second-factor',{backupCode:backupCodes[1]})).body.error.code,'login_restart','pending login was dropped after 5 failures');

  // Trust this device for 30 days: the next password sign-in on it skips the second factor.
  const t=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.0.0.6'});
  await t.call('POST','/api/auth/login/password',{identity:'owner',password});
  assert.equal((await t.call('POST','/api/auth/login/second-factor',{backupCode:backupCodes[1],trustDevice:true})).status,200);
  const trusted=t.jar.get('agentos_trusted_device');assert.ok(trusted);
  const t2=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.0.0.6'});t2.jar.set('agentos_trusted_device',trusted!);
  assert.deepEqual((await t2.call('POST','/api/auth/login/password',{identity:'owner',password})).body,{signedIn:true,redirect:null});
  assert.equal((await t2.call('POST','/api/auth/login/password',{identity:'owner',password:'Wrong-password-12345'})).status,401,'a trusted device still needs the password');

  // Reauth in password+2fa needs the password AND a second factor; the only factor cannot be removed.
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password})).status,401);
  h.tick(30_000);
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password,totp:code(secret,h)})).status,200);
  assert.equal((await c.call('DELETE','/api/owner/security/totp')).body.error.code,'last_factor');
  const status=(await c.call('GET','/api/owner/security')).body;
  assert.equal(status.backupCodes.remaining,8);assert.equal(status.trustedDevices.length,1);
  assert.ok(status.audit.some((item:{type:string})=>item.type==='mode.changed'));assert.ok(status.audit.some((item:{type:string})=>item.type==='login.failed'));
  assert.equal(JSON.stringify(status).includes(secret),false);
  // Signed-in owners can still change the password (Better Auth creates the replacement session inside the admitted request).
  const changedPassword=await c.call('POST','/api/auth/change-password',{currentPassword:password,newPassword:'Another-owner-password-456!',revokeOtherSessions:true});
  assert.equal(changedPassword.status,200,JSON.stringify(changedPassword.body));
  assert.equal(await c.session(),200,'the replacement session works (new CSRF token)');
  // Mode change clears trusted devices.
  h.tick(30_000);
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password:'Another-owner-password-456!',totp:code(secret,h)})).status,200);
  const tokenMode=await c.call('POST','/api/owner/security/mode',{mode:'token+2fa',revokeOtherSessions:false});
  assert.equal(tokenMode.status,200);assert.match(tokenMode.body.token,/^aos_login_/);
  assert.equal((await c.call('GET','/api/owner/security')).body.trustedDevices.length,0);
  // token+2fa: the token, then the second factor; the old trusted-device cookie no longer skips it.
  const k=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.0.0.6'});k.jar.set('agentos_trusted_device',trusted!);
  const tokenStep=await k.call('POST','/api/auth/login/token',{token:tokenMode.body.token});
  assert.equal(tokenStep.body.signedIn,false);assert.equal(await k.session(),401);
  h.tick(30_000);assert.equal((await k.call('POST','/api/auth/login/second-factor',{totp:code(secret,h)})).status,200);assert.equal(await k.session(),200);
 }finally{await h.f.close();}
});

test('passkeys: registration with real signatures, confirmation, passkey-only login, and every WebAuthn violation refused',async()=>{
 const h=await harness();try{
  const c=new Client(h);await c.passwordSignIn();
  assert.equal((await c.call('POST','/api/owner/security/passkeys/challenge',{purpose:'register'})).body.error.code,'reauth_required');
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password})).status,200);
  const register=async(authenticator:FakeAuthenticator,name:string)=>{
   const options=(await c.call('POST','/api/owner/security/passkeys/challenge',{purpose:'register'})).body;
   assert.equal(options.rp.id,'localhost');assert.equal(options.attestation,'none');assert.deepEqual(options.pubKeyCredParams.map((item:{alg:number})=>item.alg),[-7,-257]);
   const created=await c.call('POST','/api/owner/security/passkeys',{credential:authenticator.register(options.challenge),name});assert.equal(created.status,201,JSON.stringify(created.body));
   const confirm=(await c.call('POST','/api/owner/security/passkeys/challenge',{purpose:'confirm',credentialId:created.body.id})).body;
   const done=await c.call('POST','/api/owner/security/passkeys/'+created.body.id+'/confirm',{passkey:authenticator.assert(confirm.challenge,options.user.id)});
   assert.equal(done.status,200,JSON.stringify(done.body));assert.equal(done.body.userVerified,true);
   return {id:created.body.id as string,handle:options.user.id as string};
  };
  const ec=new FakeAuthenticator({alg:-7,rpId:'localhost',origin:h.config.origin});
  // Registration violations: wrong origin, attestation other than none, a reused challenge.
  const bad=(await c.call('POST','/api/owner/security/passkeys/challenge',{purpose:'register'})).body;
  assert.equal((await c.call('POST','/api/owner/security/passkeys',{credential:ec.register(bad.challenge,{origin:'http://evil.localhost:1'}),name:'x'})).status,422);
  assert.equal((await c.call('POST','/api/owner/security/passkeys',{credential:ec.register(bad.challenge),name:'x'})).status,401,'challenge is one-time');
  const packed=(await c.call('POST','/api/owner/security/passkeys/challenge',{purpose:'register'})).body;
  assert.equal((await c.call('POST','/api/owner/security/passkeys',{credential:ec.register(packed.challenge,{fmt:'packed'}),name:'x'})).status,422);
  // Unconfirmed passkeys do not enable passkey-only.
  const raw=(await c.call('POST','/api/owner/security/passkeys/challenge',{purpose:'register'})).body;
  const unconfirmed=new FakeAuthenticator({alg:-7,rpId:'localhost',origin:h.config.origin});
  assert.equal((await c.call('POST','/api/owner/security/passkeys',{credential:unconfirmed.register(raw.challenge),name:'확인 안 함'})).status,201);
  assert.equal((await c.call('GET','/api/owner/security')).body.modes.find((item:{mode:string})=>item.mode==='passkey-only').allowed,false);
  const first=await register(ec,'맥북 Touch ID');
  const rsa=new FakeAuthenticator({alg:-257,rpId:'localhost',origin:h.config.origin});const second=await register(rsa,'RSA 보안 키');
  const status=(await c.call('GET','/api/owner/security')).body;
  assert.equal(status.passkeys.filter((item:{confirmed:boolean})=>item.confirmed).length,2);
  assert.equal(status.modes.find((item:{mode:string})=>item.mode==='passkey-only').allowed,true);
  assert.equal((await c.call('POST','/api/owner/security/passkeys/'+first.id+'/rename',{name:'Touch ID'})).status,200);
  assert.equal((await c.call('POST','/api/owner/security/mode',{mode:'passkey-only'})).status,200);

  const p=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.1.0.2'});
  assert.equal((await p.call('GET','/api/auth/login/options')).body.firstStep,'passkey');
  assert.equal((await p.call('POST','/api/auth/sign-in/username',{username:'owner',password})).status,403,'no password in passkey-only');
  assert.equal((await p.call('POST','/api/auth/login/password',{identity:'owner',password})).status,409);
  const options=async()=>(await p.call('POST','/api/auth/login/passkey/options',{})).body;
  const o1=await options();assert.equal(o1.userVerification,'required');assert.equal(o1.allowCredentials.length,2);
  const login=(assertion:unknown)=>p.call('POST','/api/auth/login/passkey',{passkey:assertion});
  assert.equal((await login(ec.assert(o1.challenge,first.handle,{origin:'http://evil.example'}))).status,401,'origin');
  assert.equal((await login(ec.assert(o1.challenge,first.handle))).status,401,'challenge used once');
  assert.equal((await login(ec.assert(randomBytes(32).toString('base64url'),first.handle))).status,401,'unknown challenge');
  const o2=await options();assert.equal((await login(ec.assert(o2.challenge,first.handle,{rpId:'evil.example'}))).status,401,'rp id');
  const o3=await options();assert.equal((await login(ec.assert(o3.challenge,first.handle,{flags:0x01}))).status,401,'user verification required');
  const o4=await options();assert.equal((await login(ec.assert(o4.challenge,first.handle,{signCount:0}))).status,401,'counter did not grow');
  const expired=await options();h.tick(5*60_000+1);assert.equal((await login(ec.assert(expired.challenge,first.handle))).status,401,'challenge expired');
  assert.equal(await p.session(),401);
  const o5=await options();const ok=await login(ec.assert(o5.challenge,first.handle));assert.equal(ok.status,200,JSON.stringify(ok.body));assert.equal(await p.session(),200);
  const o6=await options();assert.equal((await login(rsa.assert(o6.challenge,second.handle))).status,200,'RS256 key signs in too');

  // Reauth in passkey-only takes a passkey with user verification; the last UV passkey cannot be removed.
  const reauth=async(authenticator:FakeAuthenticator,handle:string)=>{const options=(await c.call('POST','/api/owner/security/passkeys/challenge',{purpose:'reauth'})).body;return c.call('POST','/api/owner/security/reauth',{passkey:authenticator.assert(options.challenge,handle)});};
  h.tick(5*60_000);
  assert.equal((await c.call('DELETE','/api/owner/security/passkeys/'+second.id)).body.error.code,'reauth_required');
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password})).status,401,'a password does not confirm passkey-only');
  assert.equal((await reauth(ec,first.handle)).status,200);
  assert.equal((await c.call('DELETE','/api/owner/security/passkeys/'+second.id)).status,200);
  assert.equal((await c.call('DELETE','/api/owner/security/passkeys/'+first.id)).body.error.code,'last_factor');
  const [stored]=await h.f.db.sql`SELECT public_key,sign_count FROM auth_passkeys WHERE id=${first.id}`;assert.ok(Number(stored!.sign_count)>0);
 }finally{await h.f.close();}
});

test('token mode: 256-bit aos_login_ token shown once, stored as a digest, reissue invalidates the old one, never read from a URL query',async()=>{
 const h=await harness();try{
  const c=new Client(h);await c.passwordSignIn();
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password})).status,200);
  const switched=await c.call('POST','/api/owner/security/mode',{mode:'token',revokeOtherSessions:true});
  assert.equal(switched.status,200);const token:string=switched.body.token;
  assert.match(token,/^aos_login_[A-Za-z0-9_-]{43}$/);assert.equal(Buffer.from(token.slice(10),'base64url').length,32);
  const [row]=await h.f.db.sql`SELECT token_hash,token_salt FROM auth_login_security`;assert.match(String(row!.token_hash),/^[a-f0-9]{64}$/);
  const dump=JSON.stringify(await h.f.db.sql`SELECT * FROM auth_login_security`);assert.equal(dump.includes(token)||dump.includes(token.slice(10)),false);
  assert.equal((await c.call('GET','/api/owner/security')).body.token.issued,true);
  const t=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.2.0.2'});
  assert.equal((await t.call('GET','/api/auth/login/options')).body.firstStep,'token');
  assert.equal((await t.call('POST','/api/auth/sign-in/username',{username:'owner',password})).body.error.code,'login_flow_required');
  for(const wrong of ['aos_login_'+'A'.repeat(43),'short',token.slice(0,-1)+(token.endsWith('A')?'B':'A'),token+'x'])assert.equal((await t.call('POST','/api/auth/login/token',{token:wrong})).status,401,wrong);
  assert.equal((await t.call('POST','/api/auth/login/token?token='+encodeURIComponent(token),{token:'wrong'})).status,401,'a token in the query string is never used');
  assert.deepEqual((await t.call('POST','/api/auth/login/token',{token})).body,{signedIn:true,redirect:null});
  assert.equal(await t.session(),200);
  // Reissue: confirm with the current token, then the old one stops working at once.
  assert.equal((await t.call('POST','/api/owner/security/reauth',{password})).status,401);
  assert.equal((await t.call('POST','/api/owner/security/reauth',{token})).status,200);
  const reissued=await t.call('POST','/api/owner/security/token',{revokeOtherSessions:true});
  assert.equal(reissued.status,200);const next:string=reissued.body.token;assert.notEqual(next,token);assert.equal(reissued.body.revokedSessions,1);
  assert.equal(await c.session(),401);
  const u=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.2.0.3'});
  assert.equal((await u.call('POST','/api/auth/login/token',{token})).status,401,'old token invalid immediately');
  assert.equal((await u.call('POST','/api/auth/login/token',{token:next})).status,200);
 }finally{await h.f.close();}
});

test('MCP OAuth sign-in resumes the authorization after the token (and second factor) instead of losing it',async()=>{
 const h=await harness();try{
  const c=new Client(h);await c.passwordSignIn();
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password})).status,200);
  const token=(await c.call('POST','/api/owner/security/mode',{mode:'token'})).body.token as string;
  const anonymous=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.4.0.2'});
  const metadata=(await anonymous.call('GET','/.well-known/openid-configuration/api/auth')).body;
  const registration=await anonymous.call('POST',new URL(metadata.registration_endpoint).pathname,{client_name:'Login security OAuth fixture',redirect_uris:['http://127.0.0.1:43891/callback'],token_endpoint_auth_method:'none',grant_types:['authorization_code'],response_types:['code'],scope:'openid profile knowledge:read'});
  assert.equal(registration.status,201);
  const authorize=new URL(metadata.authorization_endpoint);
  authorize.search=new URLSearchParams({client_id:registration.body.client_id,redirect_uri:'http://127.0.0.1:43891/callback',response_type:'code',scope:'openid profile knowledge:read',resource:h.config.origin+'/mcp',state:randomUUID(),code_challenge:createHash('sha256').update(randomBytes(32)).digest('base64url'),code_challenge_method:'S256'}).toString();
  const toLogin=await h.auth.handler(new Request(h.config.origin+authorize.pathname+authorize.search,{headers:{host:new URL(h.config.origin).host}}),{remoteAddress:'127.0.0.1'});
  const location=new URL(toLogin.headers.get('location')??(await toLogin.json()).url,h.config.origin);
  assert.equal(location.pathname,'/sign-in');
  const signed=await anonymous.call('POST','/api/auth/login/token',{token,oauthQuery:location.search.slice(1)});
  assert.equal(signed.status,200);assert.match(signed.body.redirect,/^\/api\/auth\/oauth2\/authorize\?/);
  const resumed=new URL(signed.body.redirect,h.config.origin);assert.equal(resumed.searchParams.has('sig'),false);
  const next=await anonymous.call('GET',resumed.pathname+resumed.search);
  const target=new URL(next.headers.get('location')??next.body.url,h.config.origin);
  assert.equal(target.pathname,'/consent','the signed-in owner continues to consent');
 }finally{await h.f.close();}
});

test('failed passwords, tokens and codes are limited per IP and per account; local Mac users are never locked out by remote failures',async()=>{
 const h=await harness();try{
  const remote=(ip:string)=>new Client(h,{remoteAddress:'127.0.0.1',clientAddress:ip},{'x-forwarded-for':ip});
  const a=remote('198.51.100.7');
  for(let i=0;i<10;i++)assert.equal((await a.call('POST','/api/auth/sign-in/username',{username:'owner',password:'Wrong-password-'+i+'xx'})).status,401);
  const locked=await a.call('POST','/api/auth/sign-in/username',{username:'owner',password});
  assert.equal(locked.status,429);assert.ok(Number(locked.headers.get('retry-after'))>0);
  const b=remote('198.51.100.8');assert.equal((await b.call('POST','/api/auth/sign-in/username',{username:'owner',password})).status,200,'another IP is not locked');
  // 30 failures from many IPs lock the account for remote clients, not for the Mac itself.
  for(let i=0;i<30;i++)await remote('203.0.113.'+(i%3+1)).call('POST','/api/auth/sign-in/username',{username:'owner',password:'Wrong-password-'+i+'xx'});
  assert.equal((await remote('192.0.2.50').call('POST','/api/auth/sign-in/username',{username:'owner',password})).status,429);
  const mac=new Client(h);assert.equal((await mac.call('POST','/api/auth/sign-in/username',{username:'owner',password})).status,200);
  h.tick(15*60_000+1);
  assert.equal((await a.call('POST','/api/auth/sign-in/username',{username:'owner',password})).status,200,'unlocked after 15 minutes');
  const events=await h.f.db.sql`SELECT type,payload FROM events WHERE type LIKE 'auth.%'`;
  assert.ok(events.some(item=>item.type==='auth.login.failed'));assert.ok(events.some(item=>item.type==='auth.login.succeeded'));
  assert.equal(JSON.stringify(events).includes(password),false,'no secret in the audit trail');
 }finally{await h.f.close();}
},30_000); // More than 40 password hashes: about 3 s alone, over the default 5 s on a loaded machine.

test('local recovery: loopback + recovery-secret only, status does not consume the proof, reset/token end every session; CLI asks for RESET',async()=>{
 const h=await harness();try{
  const c=new Client(h);await c.passwordSignIn();
  assert.equal((await c.call('POST','/api/owner/security/reauth',{password})).status,200);
  assert.equal((await c.call('POST','/api/owner/security/mode',{mode:'token'})).status,200);
  const recover=(body:unknown,remoteAddress='127.0.0.1',origin=h.local)=>h.auth.handler(new Request(origin+'/api/owner/recover-login',{method:'POST',headers:{host:new URL(origin).host,origin,'content-type':'application/json'},body:JSON.stringify(body)}),{remoteAddress});
  const proof=(await h.f.store.get('recovery-secret'))!;
  assert.equal((await recover({secret:'wrong',action:'status'})).status,403);
  assert.equal((await recover({secret:proof,action:'reset'},'192.0.2.9')).status,403,'never remote');
  assert.equal((await recover({secret:proof,action:'reset'},'127.0.0.1',h.config.origin)).status,403,'never through the public origin');
  const status=await recover({secret:proof,action:'status'});assert.equal(status.status,200);assert.equal((await status.json()).mode,'token');
  assert.equal(await h.f.store.get('recovery-secret'),proof,'status does not consume the proof');
  const reset=await recover({secret:proof,action:'reset'});assert.equal(reset.status,200);assert.equal((await reset.json()).mode,'password');
  assert.notEqual(await h.f.store.get('recovery-secret'),proof);assert.equal((await recover({secret:proof,action:'status'})).status,403,'consumed');
  assert.equal(await c.session(),401,'every session ended');assert.equal((await h.f.db.sql`SELECT id FROM auth_session`).length,0);
  const again=new Client(h);await again.passwordSignIn();

  // The CLI: parse, confirmation, and the token printed once.
  assert.deepEqual(parseCli(['auth','reset','--all'],true).command,{kind:'auth',action:'reset',all:true,json:false});
  assert.deepEqual(parseCli(['auth'],false).command,{kind:'auth',action:'status',all:false,json:false});
  assert.throws(()=>parseCli(['auth','token'],false),UsageError);assert.throws(()=>parseCli(['auth','token','--all'],true),UsageError);
  const out:string[]=[],err:string[]=[];
  const deps={loadConfig:async()=>h.config,readProof:async()=>(await h.f.store.get('recovery-secret'))!,send:async(_config:AppConfig,path:string,payload:unknown)=>{const response=await recover(payload);return {status:response.status,body:await response.text()};}};
  const io=(answer:string)=>({out:(text:string)=>{out.push(text);},err:(text:string)=>{err.push(text);},tty:true,ask:async()=>answer});
  assert.equal(await authCommand({kind:'auth',action:'token',all:false,json:false},h.f.config.home,io('no'),deps),1);
  assert.equal((await recover({secret:(await h.f.store.get('recovery-secret'))!,action:'status'}).then(r=>r.json())).mode,'password','cancel changes nothing');
  assert.equal(await authCommand({kind:'auth',action:'token',all:false,json:false},h.f.config.home,io('RESET'),deps),0);
  const printed=out.find(line=>/^aos_login_/.test(line));assert.ok(printed);
  const t=new Client(h,{remoteAddress:'127.0.0.1',clientAddress:'10.3.0.2'});assert.equal((await t.call('POST','/api/auth/login/token',{token:printed})).status,200);
  assert.equal(await authCommand({kind:'auth',action:'status',all:false,json:false},h.f.config.home,{...io(''),tty:false,ask:undefined},deps),0);
  assert.ok(out.some(line=>line.includes('로그인 방식: 로그인 토큰')));
  assert.equal(await authCommand({kind:'auth',action:'reset',all:true,json:false},h.f.config.home,{...io('RESET'),tty:false,ask:undefined},deps),2,'reset needs a terminal');
  assert.equal(await authCommand({kind:'auth',action:'reset',all:true,json:false},h.f.config.home,io('RESET'),deps),0);
  assert.equal((await h.f.db.sql`SELECT token_hash FROM auth_login_security`)[0]!.token_hash,null);
 }finally{await h.f.close();}
});

test('agents can neither read nor change login security (route policy) and the setting is not in agentos_settings',async()=>{
 for(const method of ['GET','POST','DELETE','PUT','PATCH','OPTIONS'])if(method!=='OPTIONS'||true){
  if(['GET','POST','DELETE'].includes(method))assert.equal(agentRoutePolicy(method,'/api/owner/*'),'deny',method+' /api/owner/*');
  assert.equal(agentRoutePolicy(method,'/api/auth/*'),'deny',method+' /api/auth/*');
 }
 const {readFile}=await import('node:fs/promises');
 const catalogue=await readFile(new URL('../../apps/control/src/agentos-settings.ts',import.meta.url),'utf8');
 assert.equal(/auth\.mode|login-security|auth_login_security/.test(catalogue),false);
});
