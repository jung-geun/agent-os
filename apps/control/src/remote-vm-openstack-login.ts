import {randomBytes} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {cleanCloudText,checkedBaseUrl,cloudRequest,joinUrl,responseJson,type CloudResponse,type Fetcher} from './remote-vm-common.ts';
import {isSecretRef} from './secret-ref.ts';

/*
 * OpenStack login with a password and an optional one-time (TOTP) code, and the application credential made with that login.
 * The password, the code and the token live only in this object: nothing here stores or logs them, and errors have them removed.
 * Sources:
 *   Multi-factor login, auth receipts (401 + Openstack-Auth-Receipt, required_auth_methods): https://docs.openstack.org/keystone/latest/admin/auth-receipts.html
 *   TOTP method:                    https://docs.openstack.org/keystone/latest/admin/auth-totp.html
 *   Application credentials API:    https://docs.openstack.org/api-ref/identity/v3/#application-credentials
 * A restricted application credential can neither create nor delete application credentials, so both need a fresh login by the owner.
 */

/** Keystone auth URL with /v3 (owners often paste the bare :5000 address). */
export function keystoneV3(url:string){const base=url.replace(/\/+$/,'');return /\/v3$/.test(base)?base:base+'/v3';}

export interface KeystoneLogin {
 authUrl:string;password?:string|undefined;passcode?:string|undefined;
 /** An ID wins over the name (and its domain) next to it. */
 userId?:string|undefined;username?:string|undefined;userDomainId?:string|undefined;userDomainName?:string|undefined;
 projectId?:string|undefined;projectName?:string|undefined;projectDomainId?:string|undefined;projectDomainName?:string|undefined;
}
export interface KeystoneOptions {fetch?:Fetcher|undefined;allowInsecureLoopback?:boolean|undefined;timeoutMs?:number|undefined}
export interface IssuedCredential {id:string;name:string;secret:string;expiresAt:string}

const domainOf=(id:string|undefined,name:string|undefined)=>id?{id}:{name:name??'Default'};
/** Project-scoped body of POST /v3/auth/tokens: methods password, plus totp when a code is given. */
export function passwordAuthBody(login:KeystoneLogin){
 if(!(login.userId||login.username)||!login.password)throw new AppError('invalid_input','OpenStack 사용자 이름과 비밀번호가 필요합니다',422);
 if(!login.projectId&&!login.projectName)throw new AppError('invalid_input','OpenStack 프로젝트 이름 또는 ID가 필요합니다',422);
 const user=login.userId?{id:login.userId}:{name:login.username,domain:domainOf(login.userDomainId,login.userDomainName)};
 return {auth:{identity:{methods:login.passcode?['password','totp']:['password'],password:{user:{...user,password:login.password}},...login.passcode?{totp:{user:{...user,passcode:login.passcode}}}:{}},
  scope:{project:login.projectId?{id:login.projectId}:{name:login.projectName,domain:domainOf(login.projectDomainId,login.projectDomainName)}}}};
}
/** Keystone accepted what was sent but its MFA rules want more (401 with a receipt): say which, or null when it is an ordinary refusal. */
export function mfaError(response:Pick<CloudResponse,'status'|'headers'>,body:unknown,sentCode:boolean):AppError|null{
 if(response.status!==401)return null;
 const raw=(body as {required_auth_methods?:unknown}|null)?.required_auth_methods;
 const rules=Array.isArray(raw)?raw.filter((rule):rule is unknown[]=>Array.isArray(rule)&&rule.length>0).map(rule=>rule.map(String)):[];
 if(!response.headers.get('openstack-auth-receipt')&&!rules.length)return null;
 const codeIsEnough=!rules.length||rules.some(rule=>rule.includes('totp')&&rule.every(method=>method==='password'||method==='totp'));
 if(!sentCode&&codeIsEnough)return new AppError('remote_vm_otp_required','이 계정은 OTP(다중 인증)가 켜져 있습니다. 인증 앱의 일회용 코드를 입력하세요',409);
 return new AppError('remote_vm_mfa_unsupported','이 계정에는 AgentOS가 지원하지 않는 인증 방법이 더 필요합니다'+(rules.length?' ('+cleanCloudText(rules.map(rule=>rule.join('+')).join(' 또는 '),[],120)+')':'')+'. 클라우드 콘솔에서 애플리케이션 자격 증명을 만들어 직접 입력하세요',409);
}

const DAY=24*3600_000;
/** Warn in the last 7 days, or the last quarter of a short life. */
export function credentialState(item:{createdAt:string;expiresAt:string},at=Date.now()):'ok'|'soon'|'expired'{
 const end=Date.parse(item.expiresAt),left=end-at;
 return left<=0?'expired':left<=Math.min(7*DAY,(end-Date.parse(item.createdAt))/4)?'soon':'ok';
}
/** Keystone writes UTC times without a zone. */
const utc=(value:unknown)=>typeof value==='string'?Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(value)?value:value+'Z'):NaN;
const ID=/^[A-Za-z0-9_-]{1,64}$/;

export class KeystoneSession{
 private constructor(private readonly base:string,private readonly token:string,private readonly secrets:readonly string[],private readonly options:KeystoneOptions,
  readonly userId:string,readonly username:string,readonly projectId:string,readonly project:string){}
 static async login(login:KeystoneLogin,options:KeystoneOptions={}):Promise<KeystoneSession>{
  checkedBaseUrl(login.authUrl,options.allowInsecureLoopback===true,'OpenStack 인증');
  const base=keystoneV3(login.authUrl),url=joinUrl(base,'auth/tokens'),secrets=[login.password??'',login.passcode??''];
  const response=await cloudRequest(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(passwordAuthBody(login))},{fetch:options.fetch,timeoutMs:options.timeoutMs});
  const body=responseJson(response,url,'OpenStack 인증(Keystone)',secrets) as {token?:{user?:{id?:string;name?:string};project?:{id?:string;name?:string}};error?:{message?:string}};
  const mfa=mfaError(response,body,!!login.passcode);if(mfa)throw mfa;
  // Keystone does not say which part was wrong, on purpose.
  if(response.status===401&&login.passcode)throw new AppError('remote_vm_otp_rejected','비밀번호나 일회용 코드가 맞지 않습니다. 이미 쓴 코드일 수도 있으니 인증 앱에 새 코드가 나온 뒤 다시 시도하세요. 계속 거부되면 사용자·프로젝트·도메인과 인증 앱 기기의 시계를 확인하세요',422);
  const token=response.headers.get('x-subject-token');
  if(response.status>=400||!token)throw new AppError('remote_vm_auth_failed','OpenStack 인증 실패 ('+response.status+')'+(body.error?.message?': '+cleanCloudText(body.error.message,secrets):''),401);
  const user=body.token?.user,project=body.token?.project;
  if(!user?.id||!ID.test(user.id)||!project?.id||!ID.test(project.id))throw new AppError('remote_vm_bad_response','OpenStack 인증 응답에서 사용자나 프로젝트를 확인하지 못했습니다',502);
  return new KeystoneSession(base,token,[...secrets,token],options,user.id,String(user.name??login.username??user.id),project.id,String(project.name??login.projectName??project.id));
 }
 private async call(method:string,path:string,body?:unknown){
  const url=joinUrl(this.base,'users/'+this.userId+'/application_credentials'+path);
  const response=await cloudRequest(url,{method,headers:{'x-auth-token':this.token,accept:'application/json',...body?{'content-type':'application/json'}:{}},...body?{body:JSON.stringify(body)}:{}},{fetch:this.options.fetch,timeoutMs:this.options.timeoutMs});
  return {status:response.status,value:responseJson(response,url,'OpenStack 인증(Keystone)',this.secrets) as Record<string,unknown>};
 }
 /** Restricted (it cannot manage credentials or trusts), with an expiry, limited to the project of this login. */
 async createCredential(label:string,days:number):Promise<IssuedCredential>{
  const slug=label.toLowerCase().replaceAll(/[^a-z0-9]+/g,'-').slice(0,40).replaceAll(/^-|-$/g,'')||'account';
  const name='agentos-'+slug+'-'+new Date().toISOString().slice(0,10).replaceAll('-','')+'-'+randomBytes(4).toString('hex');
  const body={application_credential:{name,description:'Created by AgentOS. Removing it disconnects AgentOS from this project.',expires_at:new Date(Date.now()+days*DAY).toISOString().slice(0,19)+'Z',unrestricted:false}};
  let answer:Awaited<ReturnType<KeystoneSession['call']>>;
  // A lost or unusable answer may still have made the credential: remove it by its unique name.
  try{answer=await this.call('POST','',body);}
  catch(error){const left=await this.discard({name});if(error instanceof AppError)throw new AppError(error.code,error.message+left,error.status,error.retryable);throw error;}
  const {status,value}=answer;
  if(status>=400){
   const said=cleanCloudText(String((value.error as {message?:string}|undefined)?.message??''),this.secrets),detail=said?': '+said:'';
   if(status===403)throw new AppError('remote_vm_credential_refused','클라우드 정책이나 개수 제한 때문에 애플리케이션 자격 증명을 만들지 못했습니다'+detail+'. 바뀐 것은 없습니다. 클라우드 관리자에게 허용을 요청하거나, 이미 받은 애플리케이션 자격 증명이 있으면 직접 입력하세요',422);
   throw new AppError('remote_vm_credential_failed','애플리케이션 자격 증명을 만들지 못했습니다 ('+status+')'+detail+(status>=500?await this.discard({name}):''),502);
  }
  const made=(value.application_credential??{}) as {id?:unknown;secret?:unknown;expires_at?:unknown;unrestricted?:unknown;project_id?:unknown},expires=utc(made.expires_at);
  // The secret is stored where a SecretRef is also accepted: one that reads as a reference would open a local file or command.
  if(typeof made.id!=='string'||!ID.test(made.id)||typeof made.secret!=='string'||!made.secret||made.secret.length>4096||isSecretRef(made.secret)||!(expires>Date.now())||made.unrestricted===true||(made.project_id!=null&&made.project_id!==this.projectId))
   throw new AppError('remote_vm_bad_response','클라우드가 요청과 다른 애플리케이션 자격 증명을 돌려줘 쓰지 않았습니다'+await this.discard({name}),502);
  return {id:made.id,name,secret:made.secret,expiresAt:new Date(expires).toISOString()};
 }
 /** True when the credential is gone (deleted now or already absent). Never throws. */
 async deleteCredential(id:string):Promise<boolean>{
  if(ID.test(id))try{const {status}=await this.call('DELETE','/'+id);return status===404||status>=200&&status<300;}catch{/* unknown: still there */}
  return false;
 }
 /** Undo a creation; the text says what to clean up by hand when that could not be confirmed. */
 async discard(item:{id?:string;name:string}):Promise<string>{
  const left='. 클라우드에 '+item.name+' 자격 증명이 남아 있으면 클라우드 콘솔에서 지우세요';
  if(item.id)return await this.deleteCredential(item.id)?'':left;
  try{
   const {status,value}=await this.call('GET','?'+new URLSearchParams({name:item.name}).toString()),list=value.application_credentials;
   let clean=status===200&&Array.isArray(list);
   if(clean)for(const found of list as {id?:string;name?:string}[])if(found.name===item.name)clean=await this.deleteCredential(String(found.id))&&clean;
   return clean?'':left;
  }catch{return left;}
 }
}
