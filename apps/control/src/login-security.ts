import {memberLoginPath,memberSecurityPath,memberSessionCookie} from './collaboration-accounts.ts';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createCipheriv,createDecipheriv,createHash,createHmac,hkdfSync,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {isIP} from 'node:net';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {
 LoginMode,ModeChangeInput,PasskeyAssertion,PasskeyRegistration,ReauthInput,loginModeLabel,loginTokenPrefix,modeNeedsSecondFactor,modeUsesToken,
 type LoginAuditView,type LoginOptions,type LoginSecurityStatus,type ModeAvailability,type SecondFactorMethod,
} from '@agent-os/contracts/login-security';
import {appendEvent,type Database} from '@agent-os/db';
import {serializeCookie,signedCookieValue,type CookieAttributes} from './remote-access-identity.ts';
import {base32Encode,generateBackupCodes,generateTotpSecret,normalizeBackupCode,otpauthUri,verifyTotp} from './login-totp.ts';
import {WebAuthnError,b64url,supportedAlgorithms,verifyAssertion,verifyRegistration,type AssertionResponse,type RegistrationResponse} from './webauthn.ts';

/*
 * Owner login security: the login mode (`auth.mode`) and its factors. Owner-only, never agents: every route lives under /api/auth/* or
 * /api/owner/*, which agent-route-policy.ts denies for agent credentials, and the setting is not part of agentos_settings.
 *
 * Modes
 *  - password       Better Auth's own sign-in (/api/auth/sign-in/username|email), unchanged: the default, also after upgrade.
 *  - password+2fa   password, then TOTP (RFC 6238), a passkey (WebAuthn) or a one-time backup code.
 *  - passkey-only   a passkey with user verification (PIN/biometric) and nothing else; needs one confirmed UV passkey to switch on.
 *  - token          one long random login token (OpenClaw gateway token style): `aos_login_` + 256 random bits in base64url.
 *  - token+2fa      the token, then a second factor as above.
 *
 * Threat model (short): an attacker on the network (public origin through a tunnel) guessing or replaying passwords/codes; a stolen
 * password; a leaked database copy; a stolen browser session; a local agent process. Answers: second factor before any session exists
 * (only a 5-minute pending cookie that no API accepts); per-IP and per-account failure limits with lockout; TOTP steps used once; backup
 * codes and tokens stored as digests, TOTP secret sealed with a key that lives only in the 0700 private directory; passkeys verified
 * with origin, RP ID, challenge (one use, 5 minutes) and a growing signature counter; changing security needs a fresh confirmation of the
 * current factors (5 minutes) and can end every other session; every session Better Auth creates outside this flow is refused in a
 * strict mode (databaseHooks gate, so no endpoint or plugin can skip the second factor); agents can neither read nor change any of it.
 * Recovery when locked out: only on the Mac itself (loopback + the 0600 recovery-secret file), `agentos auth reset|token`.
 *
 * Token handoff: the server never reads a token from a URL query (it would land in proxy and access logs and Referer). The sign-in page
 * accepts `/sign-in#token=aos_login_…` (a fragment never leaves the browser), removes it from the address bar at once and POSTs it.
 * See https://docs.openclaw.ai/web/urls.md ("Prefer #token= because fragments do not enter HTTP request logs") and
 * https://docs.openclaw.ai/web/control-ui.md (gateway.auth.mode token/password).
 */

/** Set while this module (or an already signed-in owner request) creates a Better Auth session; see auth.ts databaseHooks. */
export const sessionAdmission=new AsyncLocalStorage<true>();
export const memberSessionAdmission=new AsyncLocalStorage<string>();
export const sessionAdmitted=()=>sessionAdmission.getStore()===true;

export interface LoginAuthContext {
 secret:string;
 sessionConfig:{expiresIn:number};
 authCookies:{sessionToken:{name:string;attributes:CookieAttributes}};
 internalAdapter:{createSession(userId:string,dontRememberMe?:boolean,override?:Record<string,unknown>):Promise<{id:string;token:string;expiresAt:Date|string}|null>};
 password:{hash(password:string):Promise<string>;verify(input:{hash:string;password:string}):Promise<boolean>};
}
export interface LoginSecurityDeps {
 db:Database;
 config:{origin:string;publicUrl?:string|undefined};
 /** Contents of <privateDir>/login-secrets-key (32 random bytes, 0600). */
 keyMaterial:string;
 authContext:()=>Promise<LoginAuthContext>;
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 now?:()=>number;
 member?:boolean;
 limitPasswordWork?:<T>(work:()=>Promise<T>)=>Promise<T>;
}
export interface RequestContext {remoteAddress?:string|undefined;clientAddress?:string|undefined}
export interface OwnerSessionRef {userId:string;sessionId:string}

const minute=60_000;
export const pendingLifetimeMs=5*minute,challengeLifetimeMs=5*minute,reauthLifetimeMs=5*minute,trustedDeviceDays=30;
export const limits={ipFailures:10,accountFailures:30,windowMs:15*minute,lockMs:15*minute,pendingFailures:5,maxPasskeys:10,maxTrustedDevices:10};
const pendingCookie='agentos_login_pending',trustedCookie='agentos_trusted_device',loginPath='/api/auth/login';
const auditFile='login-security-audit.json',auditLimit=100;
const tokenPattern=new RegExp('^'+loginTokenPrefix+'[A-Za-z0-9_-]{43}$');
const dummyToken={salt:'0000000000000000',hash:'0'.repeat(64)};

const json=(body:unknown,status=200,cookies:string[]=[])=>{const headers=new Headers({'content-type':'application/json','cache-control':'no-store'});for(const cookie of cookies)headers.append('set-cookie',cookie);return new Response(JSON.stringify(body),{status,headers});};
const errorBody=(code:string,message:string,retryable=false)=>({error:{code,message,retryable}});
const iso=(value:unknown):string|null=>value instanceof Date?value.toISOString():typeof value==='string'&&value?new Date(value).toISOString():null;
const short=(text:string,limit:number)=>text.length>limit?text.slice(0,limit-1)+'…':text;
const sha256hex=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const sameHex=(a:string,b:string)=>{const left=Buffer.from(a,'hex'),right=Buffer.from(b,'hex');return left.length===right.length&&left.length>0&&timingSafeEqual(left,right);};
function loopback(address:string|undefined){return address!==undefined&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(address);}
function cookies(header:string|null):Map<string,string>{const map=new Map<string,string>();for(const part of (header??'').split(';')){const index=part.indexOf('=');if(index<0)continue;const name=part.slice(0,index).trim();if(name&&!map.has(name))map.set(name,part.slice(index+1).trim());}return map;}

/** Failure windows per client IP and for the owner account (the latter not for direct local connections, so a remote attacker cannot lock out the Mac's own user). */
export class LoginThrottle {
 private entries=new Map<string,{failures:number[];lockedUntil:number}>();
 constructor(private now:()=>number){}
 check(keys:string[]):void{
  const now=this.now();
  for(const key of keys){const entry=this.entries.get(key);if(entry&&entry.lockedUntil>now){const seconds=Math.ceil((entry.lockedUntil-now)/1000);throw new AppError('rate_limited','로그인 시도가 너무 많아 잠시 잠겼습니다. '+Math.ceil(seconds/60)+'분 뒤 다시 시도하세요.',429,true,{retryAfterSeconds:seconds});}}
 }
 fail(keys:{key:string;limit:number}[]):void{
  const now=this.now();
  for(const {key,limit} of keys){
   const entry=this.entries.get(key)??{failures:[],lockedUntil:0};
   entry.failures=entry.failures.filter(time=>now-time<limits.windowMs);entry.failures.push(now);
   if(entry.failures.length>=limit){entry.lockedUntil=now+limits.lockMs;entry.failures=[];}
   this.entries.delete(key);this.entries.set(key,entry);
  }
  while(this.entries.size>5000)this.entries.delete(this.entries.keys().next().value!);
 }
 clear(key:string){this.entries.delete(key);}
 /** Local recovery (loopback + recovery-secret) starts over: every lock is lifted. */
 clearAll(){this.entries.clear();}
}

interface SecurityRow {mode:LoginMode;totpSecret:string|null;totpConfirmedAt:string|null;totpLastStep:number;tokenSalt:string|null;tokenHash:string|null;tokenCreatedAt:string|null;userHandle:string|null}
interface PasskeyRow {id:string;credentialId:string;publicKey:string;alg:number;signCount:number;name:string;transports:string[];userVerified:boolean;confirmedAt:string|null;createdAt:string;lastUsedAt:string|null}
interface Pending {epoch?:number;userId:string;first:'password'|'token';expiresAt:number;failures:number;oauthQuery:string|null}
interface Challenge {challenge:string;purpose:'register'|'confirm'|'login'|'reauth';userId:string;expiresAt:number;sessionId?:string;pending?:string;credentialId?:string;requireUV:boolean}

const Identity=z.object({identity:z.string().trim().min(1).max(320).optional(),username:z.string().trim().min(1).max(320).optional(),email:z.string().trim().min(1).max(320).optional(),password:z.string().min(1).max(128),trustDevice:z.boolean().optional(),oauthQuery:z.string().max(8192).optional()}).strict();
const TokenInput=z.object({token:z.string().min(1).max(200),trustDevice:z.boolean().optional(),oauthQuery:z.string().max(8192).optional()}).strict();
const SecondFactorInput=z.object({totp:z.string().min(6).max(10).optional(),backupCode:z.string().min(10).max(20).optional(),passkey:PasskeyAssertion.optional(),trustDevice:z.boolean().optional()}).strict().refine(value=>[value.totp,value.backupCode,value.passkey].filter(item=>item!==undefined).length===1,'Give exactly one of totp, backupCode, passkey');
const PasskeyLoginInput=z.object({passkey:PasskeyAssertion,oauthQuery:z.string().max(8192).optional()}).strict();
const ChallengeInput=z.object({purpose:z.enum(['register','confirm','reauth']),credentialId:z.uuid().optional()}).strict();
const RegisterInput=z.object({credential:PasskeyRegistration,name:z.string().trim().min(1).max(80)}).strict();
const ConfirmInput=z.object({passkey:PasskeyAssertion}).strict();
const RenameInput=z.object({name:z.string().trim().min(1).max(80)}).strict();
const TotpConfirmInput=z.object({code:z.string().min(6).max(10)}).strict();
const TokenIssueInput=z.object({revokeOtherSessions:z.boolean().default(false)}).strict();
const RecoveryAction=z.enum(['status','reset','reset-all','token']);

/** The authorize URL an MCP/OAuth sign-in returns to after the second factor (the signed query minus its signature parameters). */
export function oauthResumeUrl(oauthQuery:string|null|undefined):string|null{
 if(!oauthQuery)return null;
 const params=new URLSearchParams(oauthQuery);
 if(!params.get('client_id')||!params.get('response_type'))return null;
 for(const name of ['sig','exp','ba_iat','ba_pl','ba_param'])params.delete(name);
 const prompt=params.get('prompt');
 if(prompt){const rest=prompt.split(' ').filter(item=>item&&item!=='login');if(rest.length)params.set('prompt',rest.join(' '));else params.delete('prompt');}
 return '/api/auth/oauth2/authorize?'+params.toString();
}

export class LoginSecurity {
 readonly throttle:LoginThrottle;
 private pending=new Map<string,Pending>();
 private challenges=new Map<string,Challenge>();
 private reauth=new Map<string,number>();
 private enrollments=new Map<string,{secret:Buffer;expiresAt:number}>();
 private writing:Promise<unknown>=Promise.resolve();
 private dummyHash?:Promise<string>;
 private readonly totpKey:Buffer;
 private readonly backupKey:Buffer;
 constructor(private deps:LoginSecurityDeps){
  const material=Buffer.from(deps.keyMaterial.trim(),'utf8');
  if(material.length<32)throw new AppError('forbidden','Login secrets key is missing or too short',500);
  this.totpKey=Buffer.from(hkdfSync('sha256',material,'agentos-login-security','totp-secret-v1',32));
  this.backupKey=Buffer.from(hkdfSync('sha256',material,'agentos-login-security','backup-code-v1',32));
  this.throttle=new LoginThrottle(()=>this.now());
 }
 now(){return this.deps.now?.()??Date.now();}
 private get loginPath(){return this.deps.member?memberLoginPath:loginPath;}
 private get db(){return this.deps.db.sql;}
 private get secure(){return this.deps.config.origin.startsWith('https:');}

 // ---- storage ----
 async ownerUserId():Promise<string|undefined>{const [row]=await this.db`SELECT user_id FROM owner_settings WHERE singleton=true`;return typeof row?.user_id==='string'?row.user_id:undefined;}
 async row(userId:string):Promise<SecurityRow>{
  const [row]=await this.db`SELECT * FROM auth_login_security WHERE user_id=${userId}`;
  return {mode:LoginMode.catch('password').parse(row?.mode??'password'),totpSecret:row?.totp_secret??null,totpConfirmedAt:iso(row?.totp_confirmed_at),totpLastStep:Number(row?.totp_last_step??0),
   tokenSalt:row?.token_salt??null,tokenHash:row?.token_hash??null,tokenCreatedAt:iso(row?.token_created_at),userHandle:row?.passkey_user_handle??null};
 }
 private async ensureRow(userId:string){await this.db`INSERT INTO auth_login_security(user_id) VALUES(${userId}) ON CONFLICT(user_id) DO NOTHING`;}
 async mode(userId:string|undefined):Promise<LoginMode>{if(!userId)return 'password';const [row]=await this.db`SELECT mode FROM auth_login_security WHERE user_id=${userId}`;return LoginMode.catch('password').parse(row?.mode??'password');}
 async currentMode():Promise<LoginMode>{return this.mode(await this.ownerUserId());}
 /** Trusted-proxy (Tailscale/Cloudflare Access) auto sign-in skips every factor, so it is allowed only in password mode. */
 async proxySignInAllowed():Promise<boolean>{return (await this.currentMode())==='password';}
 private async passkeys(userId:string):Promise<PasskeyRow[]>{
  const rows=await this.db`SELECT * FROM auth_passkeys WHERE user_id=${userId} ORDER BY created_at`;
  return rows.map(row=>({id:String(row.id),credentialId:String(row.credential_id),publicKey:String(row.public_key),alg:Number(row.alg),signCount:Number(row.sign_count),name:String(row.name),
   transports:z.array(z.string()).catch([]).parse(typeof row.transports==='string'?JSON.parse(row.transports):row.transports),userVerified:Boolean(row.user_verified),confirmedAt:iso(row.confirmed_at),createdAt:iso(row.created_at)??'',lastUsedAt:iso(row.last_used_at)}));
 }
 private async backupRemaining(userId:string){const rows=await this.db`SELECT used_at FROM auth_backup_codes WHERE user_id=${userId}`;return {remaining:rows.filter(row=>!row.used_at).length,total:rows.length};}

 // ---- secrets ----
 private seal(plain:Buffer,aad:string):string{const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.totpKey,iv);cipher.setAAD(Buffer.from(aad));const body=Buffer.concat([cipher.update(plain),cipher.final()]);return ['v1',b64url(iv),b64url(body),b64url(cipher.getAuthTag())].join('.');}
 private open(sealed:string,aad:string):Buffer{
  const [version,iv,body,tag]=sealed.split('.');
  if(version!=='v1'||!iv||!body||!tag)throw new AppError('forbidden','TOTP secret cannot be read',500);
  try{const decipher=createDecipheriv('aes-256-gcm',this.totpKey,Buffer.from(iv,'base64url'));decipher.setAAD(Buffer.from(aad));decipher.setAuthTag(Buffer.from(tag,'base64url'));return Buffer.concat([decipher.update(Buffer.from(body,'base64url')),decipher.final()]);}
  catch{throw new AppError('login_secret_unreadable','저장된 OTP 비밀키를 이 Mac의 로그인 보안 키로 열 수 없습니다. 패스키·백업 코드를 쓰거나 Mac에서 agentos auth reset 으로 복구하세요.',500);}
 }
 private backupHash(code:string){return createHmac('sha256',this.backupKey).update(code).digest('hex');}
 private tokenDigest(salt:string,token:string){return sha256hex(salt+':'+token);}

 // ---- audit (events table + the page's recent list; never a secret value) ----
 async audit(type:string,summary:string,extra:Record<string,unknown>={}):Promise<void>{
  if(this.deps.member)return; // The owner audit contains owner-only details.
  const at=new Date(this.now()).toISOString();
  await appendEvent(this.db,{type:'auth.'+type,payload:{at,summary,...extra}}).catch(()=>undefined);
  const next=this.writing.then(async()=>{let items:LoginAuditView[]=[];try{const text=await this.deps.store.get(auditFile);items=text?z.array(z.object({at:z.string(),type:z.string(),summary:z.string()})).parse(JSON.parse(text)):[];}catch{items=[];}items.push({at,type,summary});await this.deps.store.set(auditFile,JSON.stringify(items.slice(-auditLimit)));});
  this.writing=next.catch(()=>undefined);await next.catch(()=>undefined);
 }
 private async auditEntries():Promise<LoginAuditView[]>{try{const text=await this.deps.store.get(auditFile);return text?z.array(z.object({at:z.string(),type:z.string(),summary:z.string()})).parse(JSON.parse(text)).slice(-30).reverse():[];}catch{return [];}}

 // ---- WebAuthn relying party ----
 passkeySupport():{available:boolean;rpId:string|null;reason:string|null}{
  const url=new URL(this.deps.config.origin),host=url.hostname.replace(/^\[|\]$/g,'');
  if(isIP(host))return {available:false,rpId:null,reason:'패스키는 IP 주소('+host+')에서 쓸 수 없습니다. 도메인 이름(공개 https 주소나 localhost)으로 접속하는 주소에서 등록하세요.'};
  if(url.protocol!=='https:'&&host!=='localhost'&&!host.endsWith('.localhost'))return {available:false,rpId:null,reason:'패스키는 https 주소(또는 localhost)에서만 쓸 수 있습니다.'};
  return {available:true,rpId:host,reason:null};
 }
 private ceremony(challenge:string,requireUV:boolean){const support=this.passkeySupport();if(!support.available||!support.rpId)throw new AppError('passkey_unavailable',support.reason??'패스키를 쓸 수 없습니다.',409);return {challenge,origin:this.deps.config.origin,rpId:support.rpId,requireUserVerification:requireUV};}
 private newChallenge(entry:Omit<Challenge,'expiresAt'|'challenge'>):string{
  const now=this.now();for(const [key,value] of this.challenges)if(value.expiresAt<=now)this.challenges.delete(key);
  while(this.challenges.size>=200)this.challenges.delete(this.challenges.keys().next().value!);
  const challenge=b64url(randomBytes(32));this.challenges.set(challenge,{...entry,challenge,expiresAt:now+challengeLifetimeMs});return challenge;
 }
 /** One use: the challenge is removed whether or not the ceremony then verifies. */
 private takeChallenge(clientDataJSON:string,accept:(entry:Challenge)=>boolean):Challenge{
  let challenge:unknown;
  try{challenge=(JSON.parse(Buffer.from(clientDataJSON,'base64url').toString('utf8')) as {challenge?:unknown}).challenge;}catch{challenge=undefined;}
  const entry=typeof challenge==='string'?this.challenges.get(challenge):undefined;
  if(typeof challenge==='string')this.challenges.delete(challenge);
  if(!entry||entry.expiresAt<=this.now()||!accept(entry))throw new AppError('passkey_failed','패스키 확인 요청이 만료되었거나 맞지 않습니다. 다시 시도하세요.',401);
  return entry;
 }
 private async assertPasskey(userId:string,assertion:z.infer<typeof PasskeyAssertion>,accept:(entry:Challenge)=>boolean,onlyConfirmed=true):Promise<{passkey:PasskeyRow;userVerified:boolean}>{
  const entry=this.takeChallenge(assertion.response.clientDataJSON,item=>item.userId===userId&&accept(item));
  const passkey=(await this.passkeys(userId)).find(item=>item.credentialId===assertion.id&&(!onlyConfirmed||item.confirmedAt!==null)&&(!entry.credentialId||item.id===entry.credentialId));
  const row=await this.row(userId);
  if(!passkey||!row.userHandle)throw new AppError('passkey_failed','등록된 패스키가 아닙니다.',401);
  let result:{signCount:number;userVerified:boolean};
  try{result=verifyAssertion(assertion as AssertionResponse,{credentialId:passkey.credentialId,publicKey:passkey.publicKey,alg:passkey.alg,signCount:passkey.signCount,userHandle:row.userHandle},this.ceremony(entry.challenge,entry.requireUV));}
  catch(error){if(error instanceof WebAuthnError)throw new AppError('passkey_failed','패스키 확인 실패: '+error.message,401);throw error;}
  const updated=await this.db`UPDATE auth_passkeys SET sign_count=${result.signCount},last_used_at=${new Date(this.now()).toISOString()} WHERE id=${passkey.id} AND sign_count=${passkey.signCount} RETURNING id`;
  if(!updated.length)throw new AppError('passkey_failed','패스키가 동시에 사용되었습니다. 다시 시도하세요.',401);
  return {passkey,userVerified:result.userVerified};
 }
 private async allowCredentials(userId:string,filter:(item:PasskeyRow)=>boolean){return (await this.passkeys(userId)).filter(filter).map(item=>({type:'public-key' as const,id:item.credentialId,...item.transports.length?{transports:item.transports}:{}}));}

 // ---- factor checks ----
 private async verifyPassword(userId:string,password:string):Promise<boolean>{
  const verify=async()=>{
   const context=await this.deps.authContext();
   const [account]=await this.db`SELECT password FROM auth_account WHERE user_id=${userId} AND provider_id='credential'`;
   if(typeof account?.password!=='string'){this.dummyHash??=context.password.hash(randomUUID());await context.password.verify({hash:await this.dummyHash,password});return false;}
   return context.password.verify({hash:account.password,password});
  };
  return this.deps.limitPasswordWork?this.deps.limitPasswordWork(verify):verify();
 }
 /** The owner whose identity (username or email) and password match, or undefined. Unknown identities take the same hashing path. */
 private async passwordOwner(identity:string,password:string):Promise<string|undefined>{
  const owner=await this.ownerUserId(),value=identity.toLowerCase();
  const [user]=owner?await this.db`SELECT id,email,username FROM auth_user WHERE id=${owner}`:[];
  const matches=Boolean(user&&(value.includes('@')?typeof user.email==='string'&&user.email.toLowerCase()===value:user.username===value));
  const ok=await this.verifyPassword(matches&&owner?owner:'',password);
  return matches&&ok?owner:undefined;
 }
 private tokenMatches(row:SecurityRow,token:string):boolean{
  const stored=row.tokenSalt&&row.tokenHash?{salt:row.tokenSalt,hash:row.tokenHash}:dummyToken;
  const ok=sameHex(this.tokenDigest(stored.salt,token),stored.hash);
  return ok&&stored!==dummyToken&&tokenPattern.test(token);
 }
 private async useTotp(userId:string,row:SecurityRow,code:string):Promise<boolean>{
  if(!row.totpSecret||!row.totpConfirmedAt)return false;
  const step=verifyTotp(this.open(row.totpSecret,userId),code,this.now(),row.totpLastStep);
  if(step===null)return false;
  const used=await this.db`UPDATE auth_login_security SET totp_last_step=${step},updated_at=${new Date(this.now()).toISOString()} WHERE user_id=${userId} AND totp_last_step<${step} RETURNING user_id`;
  return used.length===1;
 }
 private async useBackupCode(userId:string,input:string):Promise<boolean>{
  const code=normalizeBackupCode(input);const hash=this.backupHash(code??'invalid-code');
  const used=await this.db`UPDATE auth_backup_codes SET used_at=${new Date(this.now()).toISOString()} WHERE user_id=${userId} AND code_hash=${hash} AND used_at IS NULL RETURNING id`;
  return code!==null&&used.length===1;
 }
 private async secondFactors(userId:string,row:SecurityRow):Promise<SecondFactorMethod[]>{
  const methods:SecondFactorMethod[]=[];
  if(row.totpConfirmedAt)methods.push('totp');
  if(this.passkeySupport().available&&(await this.passkeys(userId)).some(item=>item.confirmedAt))methods.push('passkey');
  if((await this.backupRemaining(userId)).remaining>0)methods.push('backup-code');
  return methods;
 }

 // ---- throttle keys ----
 /** `memberId`: whose failures these are. Members never share a count (or a lock) with each other; until one is known only the address counts. */
 private keys(context:RequestContext,request:Request,memberId?:string){
  const local=loopback(context.remoteAddress)&&![...request.headers.keys()].some(name=>name==='forwarded'||name==='x-real-ip'||name.startsWith('x-forwarded-'));
  const ip='ip:'+(context.clientAddress??context.remoteAddress??'unknown');
  if(this.deps.member){
   const account=memberId?['member:'+memberId]:[];
   return {ip,check:[ip,...account],fail:[{key:ip,limit:limits.ipFailures},...account.map(key=>({key,limit:limits.accountFailures}))],client:context.clientAddress??context.remoteAddress??null};
  }
  return {ip,check:local?[ip]:[ip,'account'],fail:local?[{key:ip,limit:limits.ipFailures}]:[{key:ip,limit:limits.ipFailures},{key:'account',limit:limits.accountFailures}],client:context.clientAddress??context.remoteAddress??null};
 }
 private async failed(method:string,request:Request,context:RequestContext,reason:string,memberId?:string):Promise<void>{
  const keys=this.keys(context,request,memberId);this.throttle.fail(keys.fail);
  await this.audit('login.failed',method+' 실패: '+reason+(keys.client?' ('+short(keys.client,60)+')':''),{method,client:keys.client});
 }

 // ---- sessions and cookies ----
 private cookie(name:string,value:string,maxAge:number,path=this.loginPath){return serializeCookie(name,value,{path,httpOnly:true,secure:this.secure,sameSite:'strict',maxAge});}
 private clearCookie(name:string,path=this.loginPath){return this.cookie(name,'',0,path);}
 private async createSession(userId:string,request:Request,context:RequestContext):Promise<{id:string;setCookie:string}>{
  const auth=await this.deps.authContext();
  const create=()=>auth.internalAdapter.createSession(userId,false,{ipAddress:short(context.clientAddress??'',100),userAgent:short(request.headers.get('user-agent')??'',500)});
  const session=await (this.deps.member?memberSessionAdmission.run(userId,create):sessionAdmission.run(true,create));
  if(!session)throw new AppError('internal_error','로그인 세션을 만들지 못했습니다.',500);
  const setCookie=this.deps.member?memberSessionCookie(session.token,auth.secret,this.secure,auth.sessionConfig.expiresIn):serializeCookie(auth.authCookies.sessionToken.name,signedCookieValue(session.token,auth.secret),{...auth.authCookies.sessionToken.attributes,maxAge:auth.sessionConfig.expiresIn});
  return {id:session.id,setCookie};
 }
 private async finish(userId:string,method:string,request:Request,context:RequestContext,options:{trustDevice?:boolean|undefined;oauthQuery?:string|null|undefined;clearPending?:boolean;epoch?:number|undefined;expectedMode?:LoginMode}):Promise<Response>{
  if(this.deps.member)return this.deps.db.tx(async()=>{
   const [row]=await this.db`SELECT login_epoch FROM collaboration_members WHERE user_id=${userId} AND enabled`;
   if(!row||Number(row.login_epoch)!==options.epoch||(options.expectedMode&&await this.mode(userId)!==options.expectedMode))throw new AppError('login_restart','로그인을 처음부터 다시 하세요.',401);
   return this.finishSession(userId,method,request,context,options);
  });
  return this.finishSession(userId,method,request,context,options);
 }
 private async finishSession(userId:string,method:string,request:Request,context:RequestContext,options:{trustDevice?:boolean|undefined;oauthQuery?:string|null|undefined;clearPending?:boolean}):Promise<Response>{
  const session=await this.createSession(userId,request,context),cookieList=[session.setCookie];
  const mode=await this.mode(userId);
  if(options.trustDevice&&modeNeedsSecondFactor(mode)){
   const id=randomUUID(),secret=b64url(randomBytes(32)),now=this.now();
   const label=short(request.headers.get('user-agent')?.trim()||'알 수 없는 브라우저',200);
   await this.db`INSERT INTO auth_trusted_devices(id,user_id,secret_hash,label,created_at,expires_at) VALUES(${id},${userId},${sha256hex(secret)},${label},${new Date(now).toISOString()},${new Date(now+trustedDeviceDays*86_400_000).toISOString()})`;
   const extra=await this.db`SELECT id FROM auth_trusted_devices WHERE user_id=${userId} ORDER BY created_at DESC`;
   for(const row of extra.slice(limits.maxTrustedDevices))await this.db`DELETE FROM auth_trusted_devices WHERE id=${row.id}`;
   cookieList.push(this.cookie(trustedCookie,id+'.'+secret,trustedDeviceDays*86_400));
  }
  if(options.clearPending!==false)cookieList.push(this.clearCookie(pendingCookie));
  const keys=this.keys(context,request);this.throttle.clear(keys.ip);
  await this.audit('login.succeeded',loginModeLabel[mode]+' 로그인 ('+method+')'+(keys.client?' '+short(keys.client,60):''),{method,mode,client:keys.client,sessionId:session.id.slice(0,8)});
  return json({signedIn:true,redirect:this.deps.member?null:oauthResumeUrl(options.oauthQuery)},200,cookieList);
 }
 private async trustedDevice(userId:string,request:Request):Promise<string|undefined>{
  const raw=cookies(request.headers.get('cookie')).get(trustedCookie);
  const [id,secret]=(raw??'').split('.');
  if(!id||!secret||!z.uuid().safeParse(id).success)return;
  const [row]=await this.db`SELECT secret_hash,expires_at FROM auth_trusted_devices WHERE id=${id} AND user_id=${userId}`;
  if(!row||!sameHex(sha256hex(secret),String(row.secret_hash))||Date.parse(iso(row.expires_at)??'')<=this.now())return;
  await this.db`UPDATE auth_trusted_devices SET last_used_at=${new Date(this.now()).toISOString()} WHERE id=${id}`;
  return id;
 }
 private takePending(request:Request):{key:string;entry:Pending}|undefined{
  const raw=cookies(request.headers.get('cookie')).get(pendingCookie);if(!raw)return;
  const key=sha256hex(raw),entry=this.pending.get(key);
  if(!entry)return;if(entry.expiresAt<=this.now()){this.pending.delete(key);return;}
  return {key,entry};
 }
 private async afterFirstFactor(userId:string,first:'password'|'token',request:Request,context:RequestContext,options:{trustDevice?:boolean|undefined;oauthQuery?:string|undefined;epoch?:number}):Promise<Response>{
  const row=await this.row(userId);
  if(await this.trustedDevice(userId,request))return this.finish(userId,first+'+신뢰 기기',request,context,{...options,expectedMode:row.mode});
  const methods=await this.secondFactors(userId,row);
  if(!methods.length)throw new AppError('second_factor_missing','2차 인증 수단이 없습니다. 이 Mac에서 agentos auth reset 으로 복구하세요.',409);
  const now=this.now();for(const [key,value] of this.pending)if(value.expiresAt<=now)this.pending.delete(key);
  while(this.pending.size>=100)this.pending.delete(this.pending.keys().next().value!);
  const raw=b64url(randomBytes(32)),expiresAt=now+pendingLifetimeMs;
  this.pending.set(sha256hex(raw),{userId,first,expiresAt,failures:0,oauthQuery:options.oauthQuery??null,...options.epoch===undefined?{}:{epoch:options.epoch}});
  return json({signedIn:false,secondFactor:methods,expiresAt:new Date(expiresAt).toISOString()},200,[this.cookie(pendingCookie,raw,pendingLifetimeMs/1000)]);
 }

 // ---- pre-session login routes: /api/auth/login/* ----
 async loginOptions():Promise<LoginOptions>{
  const mode=await this.currentMode();
  return {mode,firstStep:modeUsesToken(mode)?'token':mode==='passkey-only'?'passkey':'password',passkeySupported:this.passkeySupport().available};
 }
 /** Better Auth's own password sign-in (/api/auth/sign-in/*): only in password mode, with the same failure limits and audit. */
 async guardPasswordSignIn(request:Request,context:RequestContext,next:()=>Promise<Response>):Promise<Response>{
  const mode=await this.currentMode();
  if(mode!=='password')return json(errorBody('login_flow_required','이 AgentOS는 "'+loginModeLabel[mode]+'" 로그인을 씁니다. 로그인 화면을 새로고침하세요.'),403);
  const keys=this.keys(context,request);this.throttle.check(keys.check);
  const response=await next();
  if(response.status===401||response.status===403)await this.failed('password',request,context,'아이디 또는 비밀번호 불일치');
  else if(response.ok){this.throttle.clear(keys.ip);await this.audit('login.succeeded','비밀번호 로그인'+(keys.client?' '+short(keys.client,60):''),{method:'password',mode,client:keys.client});}
  return response;
 }
 async handleLogin(request:Request,path:string,body:Record<string,unknown>,context:RequestContext):Promise<Response>{
  const route=path.slice(this.loginPath.length);
  if(route==='/options'&&request.method==='GET')return json(await this.loginOptions());
  if(request.method!=='POST')throw new AppError('not_found','Unknown login endpoint',404);
  const keys=this.keys(context,request);
  if(route==='/cancel'){const pending=this.takePending(request);if(pending)this.pending.delete(pending.key);return json({cancelled:true},200,[this.clearCookie(pendingCookie)]);}
  this.throttle.check(keys.check);
  if(this.deps.member&&route==='/password'){
   const input=Identity.parse(body),identity=(input.identity??input.username??input.email??'').toLowerCase();
   const [row]=await this.db`SELECT u.id,m.login_epoch FROM auth_user u JOIN collaboration_members m ON m.user_id=u.id WHERE m.enabled AND (u.username=${identity} OR u.email=${identity})`;
   const userId=String(row?.id??'');
   if(row)this.throttle.check(this.keys(context,request,userId).check);
   if(!await this.verifyPassword(userId,input.password)||!row){
    this.throttle.fail(this.keys(context,request,row?userId:undefined).fail);
    throw new AppError('invalid_credentials','아이디 또는 비밀번호가 올바르지 않습니다.',401);
   }
   const mode=await this.mode(userId),epoch=Number(row.login_epoch);
   if(mode==='password')return this.finish(userId,'비밀번호',request,context,{epoch,expectedMode:mode});
   if(mode==='password+2fa')return this.afterFirstFactor(userId,'password',request,context,{epoch});
   throw new AppError('login_restart','멤버 로그인 방식을 확인하세요.',401);
  }
  const pendingMember=this.deps.member?this.takePending(request):undefined;
  const [member]=pendingMember?await this.db`SELECT user_id,login_epoch FROM collaboration_members WHERE user_id=${pendingMember.entry.userId} AND enabled`:[];
  const owner=this.deps.member?(member&&Number(member.login_epoch)===pendingMember?.entry.epoch?String(member.user_id):undefined):await this.ownerUserId();
  if(!owner)throw this.deps.member?new AppError('login_restart','로그인을 처음부터 다시 하세요.',401):new AppError('setup_required','소유자 계정이 아직 없습니다.',409);
  const memberId=this.deps.member?owner:undefined;
  if(memberId)this.throttle.check(this.keys(context,request,memberId).check);
  const mode=await this.mode(owner);
  if(route==='/password'){
   const input=Identity.parse(body),identity=input.identity??input.username??input.email??'';
   if(mode==='password')return json(errorBody('use_password_sign_in','비밀번호 모드에서는 /api/auth/sign-in 으로 로그인합니다.'),409);
   if(mode!=='password+2fa')return json(errorBody('login_mode_mismatch','이 AgentOS는 "'+loginModeLabel[mode]+'" 로그인을 씁니다.'),409);
   const user=await this.passwordOwner(identity,input.password);
   if(!user){await this.failed('password',request,context,'아이디 또는 비밀번호 불일치');throw new AppError('invalid_credentials','아이디 또는 비밀번호가 올바르지 않습니다.',401);}
   return this.afterFirstFactor(user,'password',request,context,input);
  }
  if(route==='/token'){
   const input=TokenInput.parse(body);
   const row=await this.row(owner),ok=this.tokenMatches(row,input.token.trim());
   if(!modeUsesToken(mode))return json(errorBody('login_mode_mismatch','이 AgentOS는 "'+loginModeLabel[mode]+'" 로그인을 씁니다.'),409);
   if(!ok){await this.failed('token',request,context,'로그인 토큰 불일치');throw new AppError('invalid_credentials','로그인 토큰이 올바르지 않습니다.',401);}
   if(mode==='token')return this.finish(owner,'토큰',request,context,input);
   return this.afterFirstFactor(owner,'token',request,context,input);
  }
  if(route==='/passkey/options'){
   if(mode==='passkey-only'){
    const challenge=this.newChallenge({purpose:'login',userId:owner,requireUV:true});
    return json({challenge,rpId:this.ceremony(challenge,true).rpId,timeout:challengeLifetimeMs,userVerification:'required',allowCredentials:await this.allowCredentials(owner,item=>item.confirmedAt!==null&&item.userVerified)});
   }
   const pending=this.takePending(request);
   if(!pending||!modeNeedsSecondFactor(mode))throw new AppError('login_restart','로그인을 처음부터 다시 하세요.',401);
   const challenge=this.newChallenge({purpose:'login',userId:pending.entry.userId,pending:pending.key,requireUV:false});
   return json({challenge,rpId:this.ceremony(challenge,false).rpId,timeout:challengeLifetimeMs,userVerification:'preferred',allowCredentials:await this.allowCredentials(owner,item=>item.confirmedAt!==null)});
  }
  if(route==='/passkey'){
   if(mode!=='passkey-only')return json(errorBody('login_mode_mismatch','패스키 단독 로그인 모드가 아닙니다.'),409);
   const input=PasskeyLoginInput.parse(body);
   try{await this.assertPasskey(owner,input.passkey,entry=>entry.purpose==='login'&&!entry.pending&&entry.requireUV);}
   catch(error){if(error instanceof AppError&&error.status===401)await this.failed('passkey',request,context,error.message);throw error;}
   return this.finish(owner,'패스키',request,context,{oauthQuery:input.oauthQuery,clearPending:true});
  }
  if(route==='/second-factor'){
   const pending=this.takePending(request);
   if(!pending||!modeNeedsSecondFactor(mode)||pending.entry.userId!==owner)return json(errorBody('login_restart','2차 인증 시간이 지났습니다. 처음부터 다시 로그인하세요.'),401,[this.clearCookie(pendingCookie)]);
   const input=SecondFactorInput.parse(body),row=await this.row(owner);
   let ok=false,method='';
   try{
    if(input.totp!==undefined){method='OTP';ok=await this.useTotp(owner,row,input.totp);}
    else if(input.backupCode!==undefined){method='백업 코드';ok=await this.useBackupCode(owner,input.backupCode);}
    else if(input.passkey){method='패스키';await this.assertPasskey(owner,input.passkey,entry=>entry.purpose==='login'&&entry.pending===pending.key);ok=true;}
   }catch(error){if(!(error instanceof AppError)||error.status!==401)throw error;ok=false;}
   if(!ok){
    pending.entry.failures++;await this.failed(method||'2차 인증',request,context,'코드 불일치',memberId);
    if(pending.entry.failures>=limits.pendingFailures){this.pending.delete(pending.key);return json(errorBody('login_restart','2차 인증을 너무 많이 틀렸습니다. 처음부터 다시 로그인하세요.'),401,[this.clearCookie(pendingCookie)]);}
    throw new AppError('invalid_second_factor',method==='패스키'?'패스키를 확인하지 못했습니다.':'코드가 올바르지 않거나 이미 사용되었습니다.',401);
   }
   this.pending.delete(pending.key);
   if(method==='백업 코드')await this.audit('backup-code.used','백업 코드 1개 사용 (남은 '+(await this.backupRemaining(owner)).remaining+'개)');
   return this.finish(owner,(pending.entry.first==='token'?'토큰':'비밀번호')+'+'+method,request,context,{trustDevice:input.trustDevice,oauthQuery:pending.entry.oauthQuery,epoch:pending.entry.epoch,expectedMode:mode});
  }
  throw new AppError('not_found','Unknown login endpoint',404);
 }

 // ---- owner settings routes: /api/owner/security* (session required; writes also need CSRF, checked by auth.ts) ----
 private requireFresh(session:OwnerSessionRef){const until=this.reauth.get(session.sessionId)??0;if(until<=this.now())throw new AppError('reauth_required','먼저 현재 로그인 수단으로 다시 확인하세요 (5분 동안 유효).',403);}
 reauthNeeds(mode:LoginMode){return {password:mode==='password'||mode==='password+2fa',token:modeUsesToken(mode),secondFactor:modeNeedsSecondFactor(mode),passkey:mode==='passkey-only'};}
 private async reauthenticate(session:OwnerSessionRef,body:Record<string,unknown>,request:Request,context:RequestContext){
  const input=ReauthInput.parse(body),mode=await this.mode(session.userId),needs=this.reauthNeeds(mode),row=await this.row(session.userId),memberId=this.deps.member?session.userId:undefined,keys=this.keys(context,request,memberId);
  this.throttle.check(keys.check);
  const failures:string[]=[];
  if(needs.password&&!(input.password!==undefined&&await this.verifyPassword(session.userId,input.password)))failures.push('비밀번호');
  if(needs.token&&!(input.token!==undefined&&this.tokenMatches(row,input.token.trim())))failures.push('로그인 토큰');
  const passkeyCheck=async(requireUV:boolean)=>{if(!input.passkey)return false;try{const result=await this.assertPasskey(session.userId,input.passkey,entry=>entry.purpose==='reauth'&&entry.sessionId===session.sessionId);return !requireUV||result.userVerified;}catch(error){if(error instanceof AppError&&error.status===401)return false;throw error;}};
  if(needs.secondFactor){
   const given=[input.totp,input.backupCode,input.passkey].filter(item=>item!==undefined).length;
   const ok=given===1&&(input.totp!==undefined?await this.useTotp(session.userId,row,input.totp):input.backupCode!==undefined?await this.useBackupCode(session.userId,input.backupCode):await passkeyCheck(false));
   if(!ok)failures.push('2차 인증');
  }
  if(needs.passkey&&!await passkeyCheck(true))failures.push('패스키');
  if(failures.length){await this.failed('재확인',request,context,failures.join(', ')+' 불일치',memberId);throw new AppError('invalid_credentials','확인 실패: '+failures.join(', ')+'.',401);}
  const until=this.now()+reauthLifetimeMs;this.reauth.set(session.sessionId,until);
  for(const [key,value] of this.reauth)if(value<=this.now())this.reauth.delete(key);
  return {reauthenticatedUntil:new Date(until).toISOString()};
 }
 private async remoteState(mode:LoginMode){
  const reasons:string[]=[];
  const origin=new URL(this.deps.config.origin);
  if(this.deps.config.publicUrl||!['127.0.0.1','localhost','[::1]'].includes(origin.hostname))reasons.push('공개 주소 '+origin.host+'로 이 콘솔에 접속할 수 있습니다.');
  if(!this.deps.member)try{const text=await this.deps.store.get('remote-access.json');const value=text?JSON.parse(text) as {tailscale?:{trustIdentity?:boolean};cloudflare?:{trustIdentity?:boolean}}:{};
   if(value.tailscale?.trustIdentity)reasons.push('Tailscale 신원 자동 로그인이 켜져 있습니다'+(mode==='password'?'.':' (2차 인증 모드에서는 쓰지 않고 로그인 화면을 거칩니다).'));
   if(value.cloudflare?.trustIdentity)reasons.push('Cloudflare Access 신원 자동 로그인이 켜져 있습니다'+(mode==='password'?'.':' (2차 인증 모드에서는 쓰지 않고 로그인 화면을 거칩니다).'));
  }catch{/* unreadable remote settings: no extra reason */}
  const active=reasons.length>0;
  return {active,reasons,warning:active&&mode==='password'?'원격 접속이 열려 있는데 비밀번호 하나로만 로그인합니다. 비밀번호 + 2차 인증, 패스키 또는 토큰 모드를 권장합니다.':null};
 }
 private async availability(userId:string,row:SecurityRow):Promise<ModeAvailability[]>{
  const passkeys=await this.passkeys(userId),support=this.passkeySupport();
  const confirmedPasskey=support.available&&passkeys.some(item=>item.confirmedAt);
  const secondFactor=Boolean(row.totpConfirmedAt)||confirmedPasskey;
  const uvPasskey=support.available&&passkeys.some(item=>item.confirmedAt&&item.userVerified);
  const need2fa='먼저 OTP 앱이나 패스키를 등록하고 한 번 확인하세요.';
  const modes:ModeAvailability[]=[
   {mode:'password',allowed:true,reason:null},
   {mode:'password+2fa',allowed:secondFactor,reason:secondFactor?null:need2fa},
   {mode:'passkey-only',allowed:uvPasskey,reason:uvPasskey?null:support.available?'사용자 확인(PIN·생체 인식)으로 한 번 확인된 패스키가 필요합니다.':support.reason},
   {mode:'token',allowed:true,reason:null},
   {mode:'token+2fa',allowed:secondFactor,reason:secondFactor?null:need2fa},
  ];
  return this.deps.member?modes.slice(0,2):modes;
 }
 async status(session:OwnerSessionRef,request:Request):Promise<LoginSecurityStatus>{
  const userId=session.userId,row=await this.row(userId),passkeys=await this.passkeys(userId),now=this.now();
  const trustedRaw=cookies(request.headers.get('cookie')).get(trustedCookie)?.split('.')[0];
  const devices=await this.db`SELECT id,label,created_at,expires_at,last_used_at FROM auth_trusted_devices WHERE user_id=${userId} ORDER BY created_at DESC`;
  const sessions=await this.db`SELECT id,created_at,expires_at,ip_address,user_agent FROM auth_session WHERE user_id=${userId} ORDER BY created_at DESC`;
  const until=this.reauth.get(session.sessionId)??0;
  return {
   mode:row.mode,modes:await this.availability(userId,row),
   totp:{enabled:Boolean(row.totpConfirmedAt),confirmedAt:row.totpConfirmedAt},
   passkeys:passkeys.map(item=>({id:item.id,name:item.name,createdAt:item.createdAt,lastUsedAt:item.lastUsedAt,confirmed:item.confirmedAt!==null,userVerified:item.userVerified,transports:item.transports})),
   passkeySupport:this.passkeySupport(),
   backupCodes:await this.backupRemaining(userId),
   token:{issued:Boolean(row.tokenHash),createdAt:row.tokenCreatedAt},
   trustedDevices:devices.filter(item=>Date.parse(iso(item.expires_at)??'')>now).map(item=>({id:String(item.id),label:String(item.label),createdAt:iso(item.created_at)??'',expiresAt:iso(item.expires_at)??'',lastUsedAt:iso(item.last_used_at),current:item.id===trustedRaw})),
   sessions:sessions.filter(item=>Date.parse(iso(item.expires_at)??'')>now).map(item=>({id:String(item.id),createdAt:iso(item.created_at)??'',expiresAt:iso(item.expires_at)??'',client:typeof item.ip_address==='string'&&item.ip_address?item.ip_address:null,userAgent:typeof item.user_agent==='string'&&item.user_agent?short(item.user_agent,200):null,current:item.id===session.sessionId})),
   reauthenticatedUntil:until>now?new Date(until).toISOString():null,
   reauthNeeds:this.reauthNeeds(row.mode),
   remote:await this.remoteState(row.mode),
   audit:this.deps.member?[]:await this.auditEntries(),
  };
 }
 private async issueToken(userId:string):Promise<string>{
  const token=loginTokenPrefix+b64url(randomBytes(32)),salt=b64url(randomBytes(16));
  await this.ensureRow(userId);
  await this.db`UPDATE auth_login_security SET token_salt=${salt},token_hash=${this.tokenDigest(salt,token)},token_created_at=${new Date(this.now()).toISOString()},updated_at=${new Date(this.now()).toISOString()} WHERE user_id=${userId}`;
  return token;
 }
 private async replaceBackupCodes(userId:string):Promise<string[]>{
  const codes=generateBackupCodes();
  await this.deps.db.tx(async sql=>{await sql`DELETE FROM auth_backup_codes WHERE user_id=${userId}`;for(const code of codes)await sql`INSERT INTO auth_backup_codes(id,user_id,code_hash,created_at) VALUES(${randomUUID()},${userId},${this.backupHash(normalizeBackupCode(code)!)},${new Date(this.now()).toISOString()})`;});
  return codes;
 }
 private async revokeOthers(userId:string,keep:string):Promise<number>{const rows=await this.db`DELETE FROM auth_session WHERE user_id=${userId} AND id<>${keep} RETURNING id`;for(const row of rows)this.reauth.delete(String(row.id));return rows.length;}
 private async accountName(userId:string){const [user]=await this.db`SELECT username,email FROM auth_user WHERE id=${userId}`;return String(user?.username??user?.email??'owner');}
 async handleOwner(request:Request,path:string,body:Record<string,unknown>,session:OwnerSessionRef,context:RequestContext):Promise<Response>{
  const route=path.slice((this.deps.member?memberSecurityPath:'/api/owner/security').length),method=request.method,userId=session.userId;
  if(route===''&&method==='GET')return json(await this.status(session,request));
  if(route==='/reauth'&&method==='POST')return json(await this.reauthenticate(session,body,request,context));
  if(route==='/passkeys/challenge'&&method==='POST'){
   const input=ChallengeInput.parse(body);
   if(input.purpose==='register'){
    this.requireFresh(session);
    if((await this.passkeys(userId)).length>=limits.maxPasskeys)throw new AppError('limit_reached','패스키는 '+limits.maxPasskeys+'개까지 등록할 수 있습니다.',409);
    await this.ensureRow(userId);
    let handle=(await this.row(userId)).userHandle;
    if(!handle){handle=b64url(randomBytes(32));await this.db`UPDATE auth_login_security SET passkey_user_handle=${handle} WHERE user_id=${userId} AND passkey_user_handle IS NULL`;handle=(await this.row(userId)).userHandle!;}
    const challenge=this.newChallenge({purpose:'register',userId,sessionId:session.sessionId,requireUV:false}),rp=this.ceremony(challenge,false),name=await this.accountName(userId);
    return json({challenge,rp:{id:rp.rpId,name:'AgentOS'},user:{id:handle,name,displayName:name},pubKeyCredParams:supportedAlgorithms.map(alg=>({type:'public-key',alg})),timeout:challengeLifetimeMs,attestation:'none',
     authenticatorSelection:{residentKey:'preferred',requireResidentKey:false,userVerification:'preferred'},excludeCredentials:await this.allowCredentials(userId,()=>true)});
   }
   if(input.purpose==='confirm'){
    const target=(await this.passkeys(userId)).find(item=>item.id===input.credentialId);
    if(!target)throw new AppError('not_found','패스키를 찾지 못했습니다.',404);
    const challenge=this.newChallenge({purpose:'confirm',userId,sessionId:session.sessionId,credentialId:target.id,requireUV:false});
    return json({challenge,rpId:this.ceremony(challenge,false).rpId,timeout:challengeLifetimeMs,userVerification:'preferred',allowCredentials:[{type:'public-key',id:target.credentialId,...target.transports.length?{transports:target.transports}:{}}]});
   }
   const mode=await this.mode(userId),requireUV=mode==='passkey-only';
   const challenge=this.newChallenge({purpose:'reauth',userId,sessionId:session.sessionId,requireUV});
   return json({challenge,rpId:this.ceremony(challenge,requireUV).rpId,timeout:challengeLifetimeMs,userVerification:requireUV?'required':'preferred',allowCredentials:await this.allowCredentials(userId,item=>item.confirmedAt!==null)});
  }
  if(route==='/passkeys'&&method==='POST'){
   this.requireFresh(session);
   const input=RegisterInput.parse(body);
   const entry=this.takeChallenge(input.credential.response.clientDataJSON,item=>item.purpose==='register'&&item.userId===userId&&item.sessionId===session.sessionId);
   let verified;
   try{verified=verifyRegistration(input.credential as RegistrationResponse,this.ceremony(entry.challenge,false));}
   catch(error){if(error instanceof WebAuthnError)throw new AppError('passkey_failed','패스키 등록 실패: '+error.message,422);throw error;}
   const id=randomUUID();
   try{await this.db`INSERT INTO auth_passkeys(id,user_id,credential_id,public_key,alg,sign_count,name,transports,user_verified,created_at) VALUES(${id},${userId},${verified.credentialId},${verified.publicKey},${verified.alg},${verified.signCount},${input.name},${this.db.json(verified.transports)},${verified.userVerified},${new Date(this.now()).toISOString()})`;}
   catch{throw new AppError('revision_conflict','이미 등록된 패스키입니다.',409);}
   await this.audit('passkey.registered','패스키 등록(확인 전): '+input.name);
   return json({id,confirmed:false},201);
  }
  const passkeyRoute=route.match(/^\/passkeys\/([0-9a-f-]{36})(\/confirm|\/rename)?$/);
  if(passkeyRoute){
   const id=passkeyRoute[1]!,target=(await this.passkeys(userId)).find(item=>item.id===id);
   if(!target)throw new AppError('not_found','패스키를 찾지 못했습니다.',404);
   if(passkeyRoute[2]==='/confirm'&&method==='POST'){
    const input=ConfirmInput.parse(body);
    const result=await this.assertPasskey(userId,input.passkey,entry=>entry.purpose==='confirm'&&entry.sessionId===session.sessionId&&entry.credentialId===id,false);
    await this.db`UPDATE auth_passkeys SET confirmed_at=${new Date(this.now()).toISOString()},user_verified=${result.userVerified} WHERE id=${id}`;
    await this.audit('passkey.confirmed','패스키 확인 완료: '+target.name+(result.userVerified?' (사용자 확인 포함)':''));
    return json({id,confirmed:true,userVerified:result.userVerified});
   }
   if(passkeyRoute[2]==='/rename'&&method==='POST'){const {name}=RenameInput.parse(body);await this.db`UPDATE auth_passkeys SET name=${name} WHERE id=${id}`;return json({id,name});}
   if(!passkeyRoute[2]&&method==='DELETE'){
    this.requireFresh(session);
    const row=await this.row(userId),others=(await this.passkeys(userId)).filter(item=>item.id!==id&&item.confirmedAt);
    if(row.mode==='passkey-only'&&!others.some(item=>item.userVerified))throw new AppError('last_factor','패스키 단독 모드에서 마지막 패스키는 지울 수 없습니다. 먼저 로그인 방식을 바꾸세요.',409);
    if(modeNeedsSecondFactor(row.mode)&&!row.totpConfirmedAt&&!others.length)throw new AppError('last_factor','마지막 2차 인증 수단은 지울 수 없습니다. 먼저 OTP를 등록하거나 로그인 방식을 바꾸세요.',409);
    await this.db`DELETE FROM auth_passkeys WHERE id=${id} AND user_id=${userId}`;
    await this.audit('passkey.removed','패스키 삭제: '+target.name);
    return json({removed:true});
   }
  }
  if(route==='/totp/begin'&&method==='POST'){
   this.requireFresh(session);
   const secret=generateTotpSecret();this.enrollments.set(session.sessionId,{secret,expiresAt:this.now()+10*minute});
   return json({secret:base32Encode(secret),uri:otpauthUri(secret,await this.accountName(userId)),expiresInSeconds:600});
  }
  if(route==='/totp/confirm'&&method==='POST'){
   const {code}=TotpConfirmInput.parse(body),enrollment=this.enrollments.get(session.sessionId);
   if(!enrollment||enrollment.expiresAt<=this.now())throw new AppError('enrollment_expired','OTP 등록 시간이 지났습니다. 다시 시작하세요.',409);
   const step=verifyTotp(enrollment.secret,code,this.now(),0);
   if(step===null){await this.failed('OTP 등록 확인',request,context,'코드 불일치');throw new AppError('invalid_second_factor','코드가 맞지 않습니다. 앱의 현재 코드를 넣으세요 (Mac 시계가 맞는지도 확인하세요).',401);}
   this.enrollments.delete(session.sessionId);await this.ensureRow(userId);
   await this.db`UPDATE auth_login_security SET totp_secret=${this.seal(enrollment.secret,userId)},totp_confirmed_at=${new Date(this.now()).toISOString()},totp_last_step=${step},updated_at=${new Date(this.now()).toISOString()} WHERE user_id=${userId}`;
   const backupCodes=(await this.backupRemaining(userId)).remaining===0?await this.replaceBackupCodes(userId):undefined;
   await this.audit('totp.enabled','OTP 앱 등록');
   return json({enabled:true,...backupCodes?{backupCodes}:{}});
  }
  if(route==='/totp'&&method==='DELETE'){
   this.requireFresh(session);
   const row=await this.row(userId),passkeys=this.passkeySupport().available?(await this.passkeys(userId)).filter(item=>item.confirmedAt):[];
   if(modeNeedsSecondFactor(row.mode)&&!passkeys.length)throw new AppError('last_factor','마지막 2차 인증 수단은 지울 수 없습니다. 먼저 패스키를 등록하거나 로그인 방식을 바꾸세요.',409);
   await this.db`UPDATE auth_login_security SET totp_secret=NULL,totp_confirmed_at=NULL,updated_at=${new Date(this.now()).toISOString()} WHERE user_id=${userId}`;
   await this.audit('totp.removed','OTP 앱 해제');
   return json({removed:true});
  }
  if(route==='/backup-codes'&&method==='POST'){
   this.requireFresh(session);const backupCodes=await this.replaceBackupCodes(userId);
   await this.audit('backup-codes.regenerated','백업 코드 10개 새로 만듦 (이전 코드 무효)');
   return json({backupCodes});
  }
  if(route==='/token'&&method==='POST'){
   this.requireFresh(session);const input=TokenIssueInput.parse(body);
   const token=await this.issueToken(userId),revoked=input.revokeOtherSessions?await this.revokeOthers(userId,session.sessionId):0;
   await this.audit('token.issued','로그인 토큰 새로 발급 (이전 토큰 즉시 무효)'+(revoked?', 다른 세션 '+revoked+'개 종료':''));
   return json({token,revokedSessions:revoked});
  }
  if(route==='/mode'&&method==='POST'){
   this.requireFresh(session);
   const input=ModeChangeInput.parse(body),row=await this.row(userId);
   const available=(await this.availability(userId,row)).find(item=>item.mode===input.mode);
   if(!available?.allowed)throw new AppError('mode_unavailable',available?.reason??'이 방식은 아직 켤 수 없습니다.',409);
   if(input.mode===row.mode)return json({mode:row.mode,changed:false,revokedSessions:0});
   const remote=await this.remoteState('password');
   if(input.mode==='password'&&remote.active&&input.acknowledgeRemoteRisk!==true)throw new AppError('confirmation_required','원격 접속이 열려 있습니다: '+remote.reasons.join(' ')+' 비밀번호만으로 로그인하게 하려면 위험을 확인하고 다시 보내세요.',409);
   const token=modeUsesToken(input.mode)&&(!modeUsesToken(row.mode)||!row.tokenHash)?await this.issueToken(userId):undefined;
   const backupCodes=modeNeedsSecondFactor(input.mode)&&(await this.backupRemaining(userId)).remaining===0?await this.replaceBackupCodes(userId):undefined;
   await this.ensureRow(userId);
   await this.db`UPDATE auth_login_security SET mode=${input.mode},updated_at=${new Date(this.now()).toISOString()} WHERE user_id=${userId}`;
   await this.db`DELETE FROM auth_trusted_devices WHERE user_id=${userId}`;
   const revoked=input.revokeOtherSessions?await this.revokeOthers(userId,session.sessionId):0;
   await this.audit('mode.changed','로그인 방식: '+loginModeLabel[row.mode]+' → '+loginModeLabel[input.mode]+(revoked?' (다른 세션 '+revoked+'개 종료)':''),{from:row.mode,to:input.mode});
   return json({mode:input.mode,changed:true,revokedSessions:revoked,...token?{token}:{},...backupCodes?{backupCodes}:{}});
  }
  const device=route.match(/^\/trusted-devices(?:\/([0-9a-f-]{36}))?$/);
  if(device&&method==='DELETE'){
   const rows=device[1]?await this.db`DELETE FROM auth_trusted_devices WHERE id=${device[1]} AND user_id=${userId} RETURNING id`:await this.db`DELETE FROM auth_trusted_devices WHERE user_id=${userId} RETURNING id`;
   await this.audit('trusted-device.removed','신뢰 기기 '+rows.length+'개 해제');
   return json({removed:rows.length});
  }
  if(route==='/sessions/revoke-others'&&method==='POST'){const revoked=await this.revokeOthers(userId,session.sessionId);await this.audit('sessions.revoked','다른 세션 '+revoked+'개 종료');return json({revoked});}
  const revoke=route.match(/^\/sessions\/([^/]{1,200})\/revoke$/);
  if(revoke&&method==='POST'){
   const rows=await this.db`DELETE FROM auth_session WHERE id=${revoke[1]!} AND user_id=${userId} RETURNING id`;
   if(!rows.length)throw new AppError('not_found','세션을 찾지 못했습니다.',404);
   this.reauth.delete(revoke[1]!);await this.audit('sessions.revoked','세션 1개 종료'+(revoke[1]===session.sessionId?' (현재 세션)':''));
   return json({revoked:1,current:revoke[1]===session.sessionId});
  }
  throw new AppError('not_found','Unknown login security endpoint',404);
 }

 // ---- local recovery (auth.ts checks loopback + the recovery-secret proof first) ----
 async recover(actionInput:unknown):Promise<Record<string,unknown>>{
  const action=RecoveryAction.parse(actionInput),userId=await this.ownerUserId();
  if(!userId)throw new AppError('not_found','소유자 계정이 아직 없습니다.',404);
  const before=await this.row(userId);
  if(action==='status'){
   const passkeys=await this.passkeys(userId);
   return {mode:before.mode,label:loginModeLabel[before.mode],totp:Boolean(before.totpConfirmedAt),passkeys:passkeys.filter(item=>item.confirmedAt).length,backupCodes:(await this.backupRemaining(userId)).remaining,token:Boolean(before.tokenHash)};
  }
  await this.ensureRow(userId);
  let token:string|undefined,mode:LoginMode;
  if(action==='token'){token=await this.issueToken(userId);mode=modeUsesToken(before.mode)?before.mode:'token';}
  else mode='password';
  await this.deps.db.tx(async sql=>{
   await sql`UPDATE auth_login_security SET mode=${mode},updated_at=${new Date(this.now()).toISOString()} WHERE user_id=${userId}`;
   if(action==='reset-all'){
    await sql`UPDATE auth_login_security SET totp_secret=NULL,totp_confirmed_at=NULL,token_salt=NULL,token_hash=NULL,token_created_at=NULL WHERE user_id=${userId}`;
    await sql`DELETE FROM auth_passkeys WHERE user_id=${userId}`;await sql`DELETE FROM auth_backup_codes WHERE user_id=${userId}`;
   }
   await sql`DELETE FROM auth_trusted_devices WHERE user_id=${userId}`;
   await sql`DELETE FROM auth_session WHERE user_id=${userId}`;
  });
  this.pending.clear();this.reauth.clear();this.challenges.clear();this.enrollments.clear();this.throttle.clearAll();
  await this.audit('recovery.'+action,'이 Mac의 로컬 복구('+action+'): '+loginModeLabel[before.mode]+' → '+loginModeLabel[mode]+', 모든 세션 종료',{from:before.mode,to:mode});
  return {mode,label:loginModeLabel[mode],sessionsRevoked:true,...token?{token}:{}};
 }
}
