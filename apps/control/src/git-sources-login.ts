import {randomUUID} from 'node:crypto';
import {lstat,readdir,readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {AppError} from '@agent-os/contracts';
import {gitLoginCli,gitLoginKeyTitle,gitOAuthAppRefused,gitLoginScopes,GitLoginStart,GitOAuthAppSet,isGitLoginKind,
 type GitLocalKey,type GitLoginKind,type GitLoginMethod,type GitLoginOptions,type GitLoginProtocol,type GitLoginStep,type GitLoginStepId,type GitLoginView} from '@agent-os/contracts/git-login';
import {gitHostKeyRefused,gitSourceKindInfo,type GitSourceView} from '@agent-os/contracts/git-sources';
import {replyFields,type GitHttpReply} from './git-sources-http.ts';
import {sshFingerprint,type GitGrant,type GitSourceService} from './git-sources.ts';
import {isSecretRef,resolveSecret} from './secret-ref.ts';

/*
 * Signing in to GitHub and GitLab the way `gh auth login` does (docs/git-sources.md "로그인"). The owner makes every choice first, then one
 * login runs here: sign in → save the source → put the public key on the account → pin the host key → connection test.
 *  - Web browser: OAuth 2.0 device authorization grant (RFC 8628) with the client ID of an OAuth app the owner registered. The owner sees
 *    the one-time code and the address; the device code, the tokens and the refresh token never leave this process except to that host.
 *  - Token, or the token gh/glab already holds: read only when the owner starts such a login.
 *  - Over SSH the token only puts the key on the account and is dropped with the login; over HTTPS it is stored like a typed one.
 * Addresses are built from the registered origin alone and no redirect is followed (git-sources-http.ts). A login lives in memory: a
 * restart ends it, and nothing is saved before the sign-in succeeded. Owner routes only (git-sources-routes.ts).
 */

/** Where a sign-in goes: the origin is the only thing addresses are built from. */
export interface GitLoginTarget {kind:GitLoginKind;origin:string;caBundle:string|null}
interface Plan extends GitLoginTarget {
 protocol:GitLoginProtocol;method:GitLoginMethod|null;token:string|null;keyTitle:string;upload:boolean;
 /** The registered source signed in to again, or what create() gets. */
 source:string|null;create:Record<string,unknown>;
}
interface SignedIn {token:string;/** What is stored for HTTPS: the token, or the reference the owner gave. */stored:string;grant:GitGrant|null}
interface Device {code:string;userCode:string;verificationUri:string;interval:number;expiresAt:number;clientId:string}
interface Login {view:GitLoginView;abort:AbortController;/** Past the point where a cancel keeps anything from being saved. */saving:boolean;endedAt:number|null}

const maxRunning=5,keptMs=15*60_000;
const deviceGrant='urn:ietf:params:oauth:grant-type:device_code';
const json={'content-type':'application/json'},form={'content-type':'application/x-www-form-urlencoded'};
const isGitHub=(kind:GitLoginKind)=>kind==='github'||kind==='github-enterprise';
const endpoints=({kind,origin}:GitLoginTarget)=>isGitHub(kind)
 ?{device:origin+'/login/device/code',token:origin+'/login/oauth/access_token',verify:origin+'/login/device'}
 :{device:origin+'/oauth/authorize_device',token:origin+'/oauth/token',verify:origin+'/oauth/device'};
const apiBase=({kind,origin}:GitLoginTarget)=>gitSourceKindInfo[kind].apiBase(origin)!;
const bearer=(token:string)=>({authorization:'Bearer '+token});
function fail(code:string,message:string,status=422):never{throw new AppError(code,message,status);}
const scopesText=(kind:GitLoginKind,protocol:GitLoginProtocol)=>gitLoginScopes(kind,protocol).join(', ');

/** A token a host or CLI handed over: printable, and never something setToken would read as a reference to a local file or keychain. */
function literalToken(value:unknown):string|null{
 return typeof value==='string'&&/^[\x21-\x7e]{1,4096}$/.test(value)&&!isSecretRef(value)?value:null;
}
const accountName=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9._-]{1,100}$/.test(value)?value:null;
const secondsFrom=(now:Date,seconds:unknown)=>typeof seconds==='number'&&seconds>0?new Date(now.getTime()+seconds*1000).toISOString():null;

const refusedApp='호스트가 클라이언트 ID를 받지 않았습니다. ID를 확인하세요.';
/** Why a host refused a sign-in, in Korean. The host's own words are never passed on (they reach a terminal). */
function refusal(error:unknown,target:GitLoginTarget,protocol:GitLoginProtocol):string{
 const code=typeof error==='string'?error:'';
 if(code==='expired_token')return '일회용 코드가 만료되었습니다. 다시 시작하세요.';
 if(code==='access_denied')return '브라우저에서 로그인을 거부했습니다.';
 if(code==='device_flow_disabled')return 'OAuth 앱에서 코드 로그인이 꺼져 있습니다. 앱 설정에서 "Enable Device Flow"를 켜세요.';
 if(code==='invalid_scope')return 'OAuth 앱에 필요한 권한이 없습니다. 앱의 Scopes에서 '+scopesText(target.kind,protocol)+' 을(를) 고르세요.';
 if(/^(incorrect_client_credentials|invalid_client|unauthorized_client)$/.test(code))return refusedApp+(isGitHub(target.kind)?'':' GitLab 앱은 "Confidential"이 꺼져 있어야 합니다.');
 return '호스트가 로그인을 거부했습니다'+(/^[a-z_]{1,40}$/.test(code)?' ('+code+')':'')+'.';
}

/** The public keys in ~/.ssh. Only regular `*.pub` files are opened; of the private half, only whether the file exists. */
export async function localPublicKeys(folder:string):Promise<GitLocalKey[]>{
 const names=(await readdir(folder).catch(()=>[])).filter(name=>name.endsWith('.pub')&&!/[\u0000-\u001f\u007f]/.test(name)).sort().slice(0,50);
 const isFile=async(path:string)=>{const info=await lstat(path).catch(()=>undefined);return info?.isFile()?info:undefined;};
 const keys=await Promise.all(names.map(async(name):Promise<GitLocalKey|null>=>{
  const path=join(folder,name),info=await isFile(path);
  if(!info||info.size>16_384)return null;
  const [type='',blob='',...comment]=(await readFile(path,'utf8').catch(()=>'')).split('\n')[0]!.trim().split(/\s+/);
  if(!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$/.test(type)||!/^[A-Za-z0-9+/=]{16,}$/.test(blob))return null;
  const keyPath=path.slice(0,-'.pub'.length);
  return {name,keyPath,type,comment:comment.join(' ').replace(/[\u0000-\u001f\u007f]/g,'').slice(0,100),fingerprint:sshFingerprint(blob),usable:!!await isFile(keyPath)};
 }));
 return keys.filter(key=>key!==null);
}

export class GitLoginService{
 private logins=new Map<string,Login>();
 constructor(private readonly sources:GitSourceService){}
 private get http(){return this.sources.http;}
 private wait(ms:number,signal:AbortSignal):Promise<void>{return this.sources.options.wait?.(ms,signal)??sleep(ms,undefined,{signal});}
 close(){for(const login of this.logins.values())login.abort.abort();this.logins.clear();}

 async options():Promise<GitLoginOptions>{return {apps:await this.sources.oauthApps(),sshKeys:await localPublicKeys(this.sources.options.sshDir??join(homedir(),'.ssh'))};}
 async setApp(value:unknown):Promise<GitLoginOptions>{
  const input=GitOAuthAppSet.parse(value);
  await this.sources.setOAuthApp(input.kind,input.host,input.allowInsecureHttp,input.clientId);
  return this.options();
 }

 private get(id:string):Login{const login=this.logins.get(id);if(!login)throw new AppError('not_found','로그인 진행 정보가 없습니다. 다시 시작하세요.',404);return login;}
 view(id:string):GitLoginView{return structuredClone(this.get(id).view);}
 /** Ends a sign-in that has not finished; one that already saved its source runs to its end. A finished one is forgotten. */
 cancel(id:string):GitLoginView{
  const login=this.get(id);
  if(login.endedAt===null){if(!login.saving){login.abort.abort();this.end(login,'cancelled',{error:'취소했습니다.',code:'cancelled'});}}
  else this.logins.delete(id);
  return structuredClone(login.view);
 }
 private end(login:Login,state:'done'|'failed'|'cancelled',change:Partial<GitLoginView>={}){
  if(login.endedAt!==null)return;
  Object.assign(login.view,change,{state,device:null});login.endedAt=this.sources.now().getTime();
  // Nothing is waited for any more: a step the end caught half-way did not happen.
  for(const step of login.view.steps)if(step.state==='running'||(state!=='done'&&step.state==='pending'))step.state=step.state==='running'&&state==='failed'?'failed':'skipped';
 }

 private async plan(value:unknown):Promise<Plan>{
  const input=GitLoginStart.parse(value),common={method:input.method??null,token:input.token?.trim()??null,keyTitle:input.keyTitle??gitLoginKeyTitle};
  if(input.source){
   const source=(await this.sources.list()).items.find(item=>item.id===input.source);
   if(!source)throw new AppError('not_found','등록된 Git 소스가 없습니다: '+input.source,404);
   if(!isGitLoginKind(source.kind))throw new AppError('invalid_input','GitHub와 GitLab 소스만 로그인할 수 있습니다.',422);
   if(source.ssh){
    if(!input.upload)throw new AppError('invalid_input','SSH 소스에 로그인하면 공개 키를 계정에 올립니다. upload를 켜고 다시 시작하세요.',422);
    if(!source.ssh.publicKey)throw new AppError('invalid_input','공개 키(.pub) 파일이 없어 올릴 수 없습니다: '+source.ssh.keyPath,422);
   }
   return {...common,kind:source.kind,origin:source.host,caBundle:source.caBundle,protocol:source.ssh?'ssh':'https',upload:!!source.ssh,source:source.id,create:{}};
  }
  const kind=input.kind!,protocol=input.protocol!,upload=protocol==='ssh'&&input.upload===true;
  const create:Record<string,unknown>={kind,name:input.name??gitSourceKindInfo[kind].label,method:protocol==='ssh'?'ssh':'token'};
  for(const name of ['host','allowInsecureHttp','caBundle','scopes','protectedBranches','allowDevHosts'] as const)if(input[name]!==undefined)create[name]=input[name];
  if(protocol==='ssh'){create.keySource=input.key??'generated';for(const name of ['keyPath','sshUser','sshPort'] as const)if(input[name]!==undefined)create[name]=input[name];}
  // Whatever would keep the source from being saved is said now, not after the owner has signed in.
  const preview=await this.sources.preview(create);
  if(upload&&preview.ssh?.keySource==='path'&&!preview.ssh.publicKey)throw new AppError('invalid_input','공개 키(.pub) 파일이 없어 올릴 수 없습니다: '+preview.ssh.keyPath,422);
  return {...common,kind,origin:preview.host,caBundle:preview.caBundle,protocol,upload,source:null,create};
 }

 /** Starts what the owner chose. With the browser, the answer already has the one-time code to show. */
 async start(value:unknown):Promise<GitLoginView>{
  const now=this.sources.now().getTime();
  for(const [id,login] of this.logins)if(login.endedAt!==null&&now-login.endedAt>keptMs)this.logins.delete(id);
  const plan=await this.plan(value),signsIn=plan.protocol==='https'||plan.upload;
  if([...this.logins.values()].filter(login=>login.endedAt===null).length>=maxRunning)throw new AppError('rate_limited','진행 중인 Git 로그인이 많습니다. 끝내거나 취소한 뒤 다시 시작하세요.',429);
  const device=signsIn&&plan.method==='device'?await this.requestCode(plan):null;
  const steps:GitLoginStepId[]=[...signsIn?['sign-in' as const]:[],'save',...plan.protocol==='ssh'?['upload' as const,'host-key' as const]:[],'test'];
  const login:Login={abort:new AbortController(),saving:false,endedAt:null,view:{
   id:randomUUID(),state:device?'waiting':'running',kind:plan.kind,host:plan.origin,protocol:plan.protocol,method:signsIn?plan.method:null,
   device:device&&{userCode:device.userCode,verificationUri:device.verificationUri,expiresAt:new Date(device.expiresAt).toISOString()},
   account:null,steps:steps.map(id=>({id,state:'pending',note:null})),source:null,hostKeys:null,error:null,code:null}};
  this.logins.set(login.view.id,login);
  void this.run(login,plan,device,signsIn);
  return structuredClone(login.view);
 }

 private async run(login:Login,plan:Plan,device:Device|null,signsIn:boolean):Promise<void>{
  const {view,abort:{signal}}=login;
  const step=(id:GitLoginStepId,state:GitLoginStep['state'],note:string|null=null)=>{const item=view.steps.find(entry=>entry.id===id);if(item){item.state=state;item.note=note;}};
  const said=(error:unknown)=>error instanceof AppError?error.message:'호스트에 연결하지 못했습니다. 주소와 네트워크를 확인하세요.';
  const audit=(outcome:string,more:Record<string,unknown>={})=>this.sources.options.audit?.('git_sources.login',{kind:plan.kind,host:plan.origin,protocol:plan.protocol,method:view.method,outcome,...more}).catch(()=>undefined);
  let source:GitSourceView,signedIn:SignedIn|null=null;
  try{
   if(signsIn){
    step('sign-in','running');
    signedIn=device?await this.poll(plan,device,signal):plan.method==='import'?await this.importToken(plan):await this.typedToken(plan);
    view.state='running';view.device=null;
    view.account=await this.account(plan,signedIn,signal);
    step('sign-in','done',view.account);
   }
   signal.throwIfAborted();login.saving=true;
   step('save','running');
   if(plan.source)source=signedIn&&plan.protocol==='https'?await this.sources.rotate(plan.source,{token:signedIn.stored},signedIn.grant??undefined):(await this.sources.list()).items.find(item=>item.id===plan.source)??fail('not_found','등록된 Git 소스가 없습니다: '+plan.source,404);
   else source=await this.sources.create({...plan.create,...signedIn&&plan.protocol==='https'?{token:signedIn.stored}:{}},signedIn?.grant??undefined);
   view.source=source;
   step('save','done',source.oauth?.expiresAt&&!source.oauth.refreshable?'이 토큰은 '+source.oauth.expiresAt.slice(0,16).replace('T',' ')+' UTC에 끝나고 자동으로 갱신되지 않습니다. 오래 쓰려면 SSH나 액세스 토큰을 권장합니다.':null);
  }catch(error){
   this.end(login,signal.aborted?'cancelled':'failed',signal.aborted?{error:'취소했습니다.',code:'cancelled'}:{error:said(error),code:error instanceof AppError?error.code:'unreachable'});
   await audit(view.state,{code:view.code});return;
  }
  // From here the source is saved: a step that fails is reported beside it and can be done again from its card.
  let uploaded=false;
  const attempt=async(id:GitLoginStepId,work:()=>Promise<void>)=>{step(id,'running');try{await work();}catch(error){step(id,'failed',said(error));}};
  /** True once the host key is pinned; otherwise the step says what is left to do. */
  const checkHostKey=async():Promise<boolean>=>{
   let pinned=false;
   await attempt('host-key',async()=>{
    const check=await this.sources.hostKey(source.id,{});view.source=source=check.source;pinned=check.pinned;
    if(pinned)step('host-key','done',check.official==='match'?'공식 지문과 같습니다.':'전에 확인한 지문과 같습니다.');
    else{view.hostKeys=check;step('host-key','action',check.official==='mismatch'?'공식 지문과 달라 고정하지 않았습니다.':'지문을 확인하고 고정하세요.');}
   });
   return pinned;
  };
  const test=()=>attempt('test',async()=>{
   view.source=source=await this.sources.test(source.id,{});
   // A key just added can take a moment to count.
   if(uploaded&&source.status?.code==='ssh_failed'){await this.wait(3000,new AbortController().signal);view.source=source=await this.sources.test(source.id,{});}
   if(source.status?.ok)step('test','done',source.status.login??null);else step('test',plan.protocol==='ssh'&&!plan.upload?'action':'failed',source.status?.error??null);
  });
  if(plan.protocol==='ssh'){
   if(!plan.upload)step('upload','skipped','아래 공개 키를 계정에 직접 등록하세요.');
   else await attempt('upload',async()=>{uploaded=await this.uploadKey(plan,signedIn!.token,source.ssh!.publicKey!);step('upload','done',uploaded?'계정에 등록했습니다.':'이미 계정에 있는 키입니다.');});
   signedIn=null;
   if(source.ssh!.hostKeyFingerprint)step('host-key','done','이미 고정되어 있습니다.');
   else await checkHostKey();
  }
  if(plan.protocol==='ssh'&&!source.ssh!.hostKeyFingerprint)step('test','skipped','호스트 키를 고정하면 시험합니다.');
  else{
   await test();
   // Signed in again to a source whose host has another key now: checked like a missing one.
   if(source.status?.code===gitHostKeyRefused&&await checkHostKey())await test();
  }
  this.end(login,'done');
  await audit('done',{id:source.id,steps:Object.fromEntries(view.steps.map(item=>[item.id,item.state]))});
 }

 private async requestCode(target:Plan):Promise<Device>{
  const app=(await this.sources.oauthApps()).find(item=>item.host===target.origin);
  if(!app)throw new AppError('oauth_app_missing',target.origin+'의 OAuth 앱 클라이언트 ID가 없습니다. 앱을 등록해 ID를 넣거나 토큰으로 로그인하세요.',409);
  const at=endpoints(target);let reply:GitHttpReply;
  try{reply=await this.http(at.device,{method:'POST',headers:form,caBundle:target.caBundle,body:new URLSearchParams({client_id:app.clientId,scope:gitLoginScopes(target.kind,target.protocol).join(' ')}).toString()});}
  catch{throw new AppError('unreachable',target.origin+'에 연결하지 못했습니다. 주소와 네트워크를 확인하세요.',502);}
  const body=replyFields(reply.body);
  if(typeof body.device_code!=='string'||typeof body.user_code!=='string'){
   // GitHub says no more than "Not Found" to an unknown client ID, as an Enterprise Server without this sign-in does; GitLab says invalid_client.
   if((isGitHub(target.kind)&&(reply.status===404||body.error==='Not Found'))||refusal(body.error,target,target.protocol).startsWith(refusedApp))
    fail(gitOAuthAppRefused,refusedApp+(target.kind==='github-enterprise'?' 코드 로그인이 없는 서버일 수도 있습니다.':''));
   if(!body.error&&(reply.status===404||(reply.status>=300&&reply.status<400)))fail('unsupported','이 호스트는 코드 로그인을 지원하지 않습니다'+(isGitHub(target.kind)?'':' (GitLab 17.3 이상)')+'. 클라이언트 ID를 확인하거나 토큰으로 로그인하세요.');
   fail('sign_in_refused',refusal(body.error,target,target.protocol));
  }
  // Shown in a browser and a terminal: only a plain code, and only a page of the host the owner chose.
  if(!/^[A-Za-z0-9-]{4,32}$/.test(body.user_code as string))fail('sign_in_refused','호스트가 읽을 수 없는 일회용 코드를 보냈습니다.');
  let verificationUri=at.verify;
  try{const url=new URL(String(body.verification_uri));if(url.origin===new URL(target.origin).origin&&!url.username&&!url.password)verificationUri=url.href;}catch{/* the host's usual page */}
  const seconds=(value:unknown,fallback:number,most:number)=>Math.min(most,typeof value==='number'&&value>0?value:fallback);
  return {code:body.device_code as string,userCode:body.user_code as string,verificationUri,clientId:app.clientId,interval:seconds(body.interval,5,60),expiresAt:this.sources.now().getTime()+seconds(body.expires_in,900,1800)*1000};
 }

 /** RFC 8628 §3.4–3.5: asks no faster than told, five seconds slower after each slow_down or lost connection, until the code ends. */
 private async poll(target:Plan,device:Device,signal:AbortSignal):Promise<SignedIn>{
  let interval=device.interval;
  for(;;){
   await this.wait(interval*1000,signal);signal.throwIfAborted();
   if(this.sources.now().getTime()>=device.expiresAt)fail('expired_token',refusal('expired_token',target,target.protocol));
   let reply:GitHttpReply;
   try{reply=await this.http(endpoints(target).token,{method:'POST',headers:form,caBundle:target.caBundle,signal,body:new URLSearchParams({client_id:device.clientId,device_code:device.code,grant_type:deviceGrant}).toString()});}
   catch(error){if(signal.aborted)throw error;interval=Math.min(60,interval+5);continue;}
   const body=replyFields(reply.body),token=literalToken(body.access_token);
   if(token)return {token,stored:token,grant:this.grantFrom(body,device.clientId)};
   if(body.error==='authorization_pending')continue;
   if(body.error==='slow_down'||reply.status===429||reply.status>=500){interval=Math.min(120,Math.max(interval+5,typeof body.interval==='number'?body.interval:0));continue;}
   fail(typeof body.error==='string'&&/^[a-z_]{1,40}$/.test(body.error)?body.error:'sign_in_refused',refusal(body.error,target,target.protocol));
  }
 }
 private grantFrom(body:Record<string,unknown>,clientId:string):GitGrant{
  return {clientId,refreshToken:literalToken(body.refresh_token),expiresAt:secondsFrom(this.sources.now(),body.expires_in),scopes:typeof body.scope==='string'?body.scope.split(/[\s,]+/).filter(Boolean).slice(0,60):null};
 }
 /** A new token for a refresh token; null when the host says the sign-in is over (anything less certain throws, and is tried again). */
 async renew(target:GitLoginTarget,clientId:string,refreshToken:string):Promise<{token:string;grant:GitGrant}|null>{
  let reply:GitHttpReply;
  try{reply=await this.http(endpoints(target).token,{method:'POST',headers:form,caBundle:target.caBundle,body:new URLSearchParams({client_id:clientId,grant_type:'refresh_token',refresh_token:refreshToken}).toString()});}
  catch{throw new AppError('unreachable','로그인을 갱신하지 못했습니다: '+target.origin+'에 연결할 수 없습니다.',502);}
  const body=replyFields(reply.body),token=literalToken(body.access_token);
  if(token)return {token,grant:this.grantFrom(body,clientId)};
  if(/^(bad_refresh_token|invalid_grant|invalid_client|unauthorized_client|incorrect_client_credentials)$/.test(String(body.error)))return null;
  throw new AppError('unreachable','로그인을 갱신하지 못했습니다 (HTTP '+reply.status+').',502);
 }

 private async typedToken(plan:Plan):Promise<SignedIn>{
  const stored=plan.token!;
  return {token:isSecretRef(stored)?await resolveSecret(stored):stored,stored,grant:null};
 }
 /**
  * The token gh or glab holds for the host, asked of that CLI itself. Its refresh token is left alone: it works once, and using it here
  * would sign the owner's CLI out.
  */
 private async importToken(plan:Plan):Promise<SignedIn>{
  const cli=gitLoginCli(plan.kind),url=new URL(plan.origin);
  const out=cli==='gh'?await this.sources.run('gh',['auth','token','--hostname='+url.hostname],{timeoutMs:15_000})
   :await this.sources.run('glab',['auth','git-credential','get'],{timeoutMs:15_000,input:'protocol='+url.protocol.slice(0,-1)+'\nhost='+url.host+'\n\n'});
  if(out.code===null)fail('cli_missing',cli+' CLI를 실행할 수 없습니다. 설치되어 있는지 확인하세요.');
  const fields=new Map(out.stdout.split('\n').map(line=>{const at=line.indexOf('=');return [line.slice(0,at),line.slice(at+1).trim()] as const;}));
  const token=out.code===0?literalToken(cli==='gh'?out.stdout.trim():fields.get('password')):null;
  if(!token)throw new AppError('cli_signed_out',cli+' CLI가 '+url.host+'에 로그인되어 있지 않습니다. 터미널에서 '+cli+' auth login을 하거나 다른 방법을 고르세요.',422);
  const ends=Number(fields.get('password_expiry_utc'));
  return {token,stored:token,grant:ends>0?{clientId:null,refreshToken:null,scopes:null,expiresAt:new Date(ends*1000).toISOString()}:null};
 }

 /** Whose token it is; also refuses one that cannot do what it is for, before anything is saved. */
 private async account(plan:Plan,signedIn:SignedIn,signal:AbortSignal):Promise<string|null>{
  const reply=await this.http(apiBase(plan)+'/user',{headers:bearer(signedIn.token),caBundle:plan.caBundle,signal}),body=replyFields(reply.body);
  // A GitLab token made for git alone may not ask who it is; the connection test says so.
  if(reply.status===403&&plan.protocol==='https')return null;
  if(reply.status===401||reply.status===403)fail('unauthorized','토큰이 거부되었습니다 (HTTP '+reply.status+'). 만료와 권한('+scopesText(plan.kind,plan.protocol)+')을 확인하세요.');
  if(reply.status!==200||!reply.body)fail('api_error',plan.origin+'의 API가 응답하지 않습니다 (HTTP '+reply.status+').');
  // GitHub lists a classic or OAuth token's scopes; a fine-grained token has none to list and is tried as it is.
  const scopes=reply.headers['x-oauth-scopes']?.split(',').map(item=>item.trim()).filter(Boolean);
  if(plan.upload&&scopes?.length&&!scopes.some(scope=>scope==='admin:public_key'||scope==='write:public_key'))fail('missing_scope','이 토큰으로는 SSH 키를 등록할 수 없습니다. write:public_key 권한이 필요합니다.'+(plan.method==='import'?' 터미널에서 gh auth refresh --hostname '+new URL(plan.origin).hostname+' --scopes write:public_key 를 한 뒤 다시 하거나 다른 방법을 고르세요.':''));
  return accountName(body.login)??accountName(body.username);
 }

 /** Puts the public key on the account; false when it is there already. */
 private async uploadKey(plan:Plan,token:string,publicKey:string):Promise<boolean>{
  const base=apiBase(plan)+'/user/keys',[type,blob]=publicKey.trim().split(/\s+/),request={headers:bearer(token),caBundle:plan.caBundle};
  const refused=(status:number)=>{if(status===401||status===403||status===404)fail('missing_scope','호스트가 SSH 키 등록을 거부했습니다 (HTTP '+status+'). 토큰에 '+scopesText(plan.kind,'ssh')+' 권한'+(isGitHub(plan.kind)?'(fine-grained 토큰은 Git SSH keys 쓰기)':'')+'이 있는지 확인하세요.');};
  const registered=async()=>{
   for(let page=1;page<=10;page++){
    const reply=await this.http(base+'?per_page=100&page='+page,request);refused(reply.status);
    if(reply.status!==200||!Array.isArray(reply.body))fail('api_error','등록된 SSH 키를 확인하지 못했습니다 (HTTP '+reply.status+').');
    const keys=reply.body as unknown[];
    if(keys.some(item=>{const [otherType,otherBlob]=String(replyFields(item).key??'').trim().split(/\s+/);return otherType===type&&otherBlob===blob;}))return true;
    if(keys.length<100)return false;
   }
   return false;
  };
  if(await registered())return false;
  const reply=await this.http(base,{...request,method:'POST',headers:{...request.headers,...json},body:JSON.stringify({title:plan.keyTitle,key:type+' '+blob,...isGitHub(plan.kind)?{}:{usage_type:'auth'}})});
  if(reply.status===201)return true;
  refused(reply.status);
  if(reply.status===400||reply.status===422){
   if(await registered())return false;
   if(/already/.test(JSON.stringify(reply.body)))fail('key_in_use','이 공개 키는 다른 계정이나 배포 키로 이미 등록되어 있습니다. 새 키를 만들어 쓰세요.');
  }
  return fail('api_error','SSH 키를 등록하지 못했습니다 (HTTP '+reply.status+').');
 }
}
