import {inspectInstances,digest} from './cloud-resource-monitor.ts';
import {CloudLedger,testName,type ResourcePlan,type PlanChild} from './cloud-resources.ts';
import {createHash,randomUUID} from 'node:crypto';
import {isIP} from 'node:net';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {SshHostName} from '@agent-os/contracts/remote-hosts';
import {REMOTE_VM_AGENT_PREFIX,REMOTE_VM_CREDENTIAL_DEFAULT_DAYS,REMOTE_VM_DEFAULT_MAX_CREATED,RemoteVmAccountInput,RemoteVmCredentialInput,RemoteVmAccountRemove,RemoteVmAccountPatch,RemoteVmAgentManage,RemoteVmAgentManagePatch,RemoteVmConnectInput,RemoteVmCreateInput,RemoteVmDeleteInput,RemoteVmFloatingIpInput,RemoteVmId,RemoteVmName,RemoteVmPowerInput,RemoteVmProvider,RemoteVmSshAccessInput,RemoteVmSshCidr,remoteVmAgentManageDefaults,remoteVmProviderLabels,type RemoteVmAccountView,type RemoteVmAgentConnectResult,type RemoteVmAgentManageView,type RemoteVmConnectResult,type RemoteVmOptions,type RemoteVmTopology,type RemoteVmView} from '@agent-os/contracts/remote-vm';
import {appendEvent,type Database} from '@agent-os/db';
import type {PrivateStore} from './config.ts';
import {describeSecret,resolveSecret} from './secret-ref.ts';
import type {SshHostService} from './ssh-hosts.ts';
import type {AgentSshIdentity} from './ssh-identity.ts';
import {AwsDriver} from './remote-vm-aws.ts';
import {GcpDriver,parseServiceAccountKey} from './remote-vm-gcp.ts';
import {OpenStackDriver} from './remote-vm-openstack.ts';
import {KeystoneSession,credentialState,type IssuedCredential,type KeystoneLogin} from './remote-vm-openstack-login.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {cloudChildName,checkedBaseUrl,cloudRequest,guessLoginUser,isPrivateV4,localRouteSource,matchingFingerprints,parseConsoleHostKeys,tagValue,type CloudDriver,type CloudRemoveReport,type CloudVm,type Fetcher} from './remote-vm-common.ts';

/*
 * Remote VMs: the owner connects cloud accounts (AWS, GCP, OpenStack), lists, creates, powers and deletes VMs, and "connects" a VM to
 * AgentOS by registering it through the existing SSH host path (SshHostService.register: live ssh-keyscan + pinned fingerprint).
 * The fingerprint is taken from the cloud console output (cloud-init's host key block) when available; otherwise the owner confirms the
 * fingerprint shown on screen. VMs AgentOS creates get only AgentOS's own ed25519 public key (AgentSshIdentity) and their SSH host record
 * authenticates with that key.
 * Secrets (cloud keys, passwords) stay in the private store as the value or a SecretRef; views, events and errors show only "set".
 *
 * Agent VMs: where the owner switched an account's agentManage on (the owner's prior consent, no per-VM confirm), the remote_vm tool may
 * create VMs (name prefix agent-, markers agentos.createdBy=agent / agentos.session / agentos.reason, at most maxVms live agent VMs and
 * the account's maxCreated, only allowedSizes), connect them (console-pinned keys only, never an unconfirmed fingerprint) and delete them.
 * Only VMs whose local record says createdBy=agent may be deleted by the agent: VMs the owner created or connected stay with the owner.
 * With autoDeleteHours set, an hourly sweep (startAutoDelete) deletes agent VMs older than that. Switched off: none of this happens.
 */

const FILE='remote-vm.json';
const Stamp=z.string();
/** An application credential AgentOS made with the owner's login (never one the owner typed in); its secret is in the account's secrets. */
const IssuedRef=z.object({id:z.string(),name:z.string(),expiresAt:Stamp}).strict();
type IssuedRef=z.infer<typeof IssuedRef>;
const Issued=IssuedRef.extend({
 userId:z.string(),username:z.string(),projectId:z.string(),project:z.string(),createdAt:Stamp,
 /** Older ones that could not be deleted yet. */
 leftovers:z.array(IssuedRef),
 /** The last expiry notice sent to the owner. */
 warned:z.enum(['soon','expired']).optional(),
}).strict();
const refOf=({id,name,expiresAt}:IssuedRef):IssuedRef=>({id,name,expiresAt});
const StoredAccount=z.object({
 id:z.uuid(),provider:RemoteVmProvider,label:z.string(),createdAt:Stamp,updatedAt:Stamp,maxCreated:z.number().int(),
 settings:z.record(z.string(),z.string()),secrets:z.record(z.string(),z.string()),
 lastTest:z.object({ok:z.boolean(),at:Stamp,detail:z.string()}).nullable(),
 /** Absent in files written before agent VM management: off. */
 agentManage:RemoteVmAgentManage.optional(),
 issued:Issued.optional(),
}).strict();
type StoredAccount=z.infer<typeof StoredAccount>;
const StoredVm=z.object({
 accountId:z.uuid(),vmId:z.string(),name:z.string(),managed:z.boolean(),createdAt:Stamp,deletedAt:Stamp.nullable(),
 loginUser:z.string().nullable(),extras:z.record(z.string(),z.string()),sshHostId:z.string().nullable(),alias:z.string().nullable(),
 /** Who made a managed VM (absent in older files: the owner). Only createdBy=agent may be deleted by the agent. */
 createdBy:z.enum(['owner','agent']).optional(),
 agent:z.object({sessionId:z.string(),runId:z.string().nullable(),reason:z.string()}).strict().optional(),
 /** Agent create asked for a floating IP: attached when the VM is running (connect step). floatingNetwork: OpenStack external network. */
 floatingIp:z.boolean().optional(),floatingNetwork:z.string().optional(),
}).strict();
type StoredVm=z.infer<typeof StoredVm>;
const State=z.object({version:z.literal(1),accounts:z.array(StoredAccount),vms:z.array(StoredVm)}).strict();
type State=z.infer<typeof State>;
const empty=():State=>({version:1,accounts:[],vms:[]});
/** SSH host key confirmations agents asked for (needs_confirmation), decided by the owner or a Discord manager (discord-vm-hostkeys.ts). */
const KEYS_FILE='remote-vm-hostkeys.json';
const HOST_KEY_TTL=24*3600_000;
const HostKeyRequest=z.object({
 id:z.uuid(),accountId:z.uuid(),account:z.string().max(200),provider:RemoteVmProvider,vmId:z.string().max(200),vmName:z.string().max(200),address:z.string().max(200),user:z.string().max(100),
 keys:z.array(z.object({type:z.string().max(60),fingerprint:z.string().max(200)})).min(1).max(10),reason:z.string().max(2000),
 actor:z.object({kind:z.string().max(40),id:z.string().max(200)}),sessionId:z.string().max(200).nullable(),runId:z.string().max(200).nullable(),requester:z.string().max(300),
 state:z.enum(['pending','connected','rejected','expired','failed']),createdAt:Stamp,expiresAt:Stamp,resolvedAt:Stamp.nullable(),
 decidedBy:z.string().max(100).nullable(),alias:z.string().max(100).nullable(),error:z.string().max(1000).nullable(),
}).strict();
export type RemoteVmHostKeyRequest=z.infer<typeof HostKeyRequest>;
const KeysState=z.object({version:z.literal(1),items:z.array(HostKeyRequest).max(100)}).strict();
/** A host key request as the Discord card shows it: plus whether its VM is gone and when the VM is deleted automatically. */
export interface RemoteVmHostKeyView extends RemoteVmHostKeyRequest {vmDeleted:boolean;autoDeleteAt:string|null}
/** The key a confirmation pins: ed25519 when offered (what cloud-init prints first), else the first one. */
export const preferredHostKey=(keys:{type:string;fingerprint:string}[])=>keys.find(key=>/ed25519/i.test(key.type))??keys[0]!;
const sameKeys=(a:{fingerprint:string}[],b:{fingerprint:string}[])=>a.map(key=>key.fingerprint).sort().join(',')===b.map(key=>key.fingerprint).sort().join(',');

const SECRET_FIELDS={aws:['accessKeyId','secretAccessKey','sessionToken'],gcp:['serviceAccountKey'],openstack:['password','applicationCredentialSecret']} as const;
const SETTING_FIELDS={aws:['region'],gcp:['project','zone','clientEmail'],openstack:['authUrl','region','method','username','userDomainName','userDomainId','projectName','projectId','projectDomainName','projectDomainId','applicationCredentialId']} as const;
const BILLING_WARNING='클라우드 VM은 만드는 순간부터 크기·디스크·공인 IP·트래픽에 따라 과금됩니다. 정지해도 디스크와 고정 IP 요금은 계속 나갈 수 있습니다.';

export interface RemoteVmEndpoints {
 /** EC2 Query API base per region (tests); default https://ec2.<region>.amazonaws.com/ */
 aws?:(region:string)=>string;
 gcpToken?:string;gcpCompute?:string;
 /** Where "my public IP" is asked (default https://checkip.amazonaws.com/); null turns the lookup off. */
 checkIp?:string|null;
 /** The local source address of the route to a host (default: UDP connect + socket.address()); tests inject a private one. */
 routeSource?:(host:string)=>Promise<string|null>;
}
export interface RemoteVmServiceOptions {
 notifyOwner?:(text:string)=>Promise<void>;
 store:Pick<PrivateStore,'get'|'set'>;db:Database;ssh:SshHostService;identity?:AgentSshIdentity;
 resolve?:(value:string)=>Promise<string>;fetch?:Fetcher;endpoints?:RemoteVmEndpoints;
 /** Tests only: plain http to loopback fake clouds. */
 allowInsecureLoopback?:boolean;pollMs?:number;waitMs?:number;
}
export interface RemoteVmAgentActor {kind:string;id:string}
/** The run an agent action belongs to (the tool checked role, requester and taint before calling). */
export interface RemoteVmAgentContext {actor:RemoteVmAgentActor;sessionId:string;runId?:string;/** requesterLabel() of the run, for the audit. */requester:string}
export interface RemoteVmAgentCreateInput {account?:string;name:string;image:string;size:string;diskGb?:number;network?:string;sshCidr?:string;userData?:string;reason:string;floatingIp?:boolean;floatingNetwork?:string;environment?:'test'|'production'|undefined;removalAt?:string|undefined}
type Remover={kind:'owner';principal:Principal}|{kind:'agent';ctx:RemoteVmAgentContext}|{kind:'auto';hours:number};
const AUTO_DELETE_INTERVAL=3600_000,AUTO_DELETE_FIRST=60_000;
/** SshHostService calls made for the agent or the cleanup (the policy was checked here): recorded as created_by agent:remote-vm…. */
const internalPrincipal=(id:string):Principal=>({id,kind:'owner',delegated:true,permissions:[],prefixes:[]});
const manageOf=(account:{agentManage?:RemoteVmAgentManage|undefined}):RemoteVmAgentManageView=>{const stored=account.agentManage;return stored?{enabled:stored.enabled,maxVms:stored.maxVms,allowedSizes:[...stored.allowedSizes??[]],autoDeleteHours:stored.autoDeleteHours??null,allowFloatingIp:stored.allowFloatingIp??true}:remoteVmAgentManageDefaults();};
const mergedManage=(account:{agentManage?:RemoteVmAgentManage|undefined},patch:z.infer<typeof RemoteVmAgentManagePatch>):RemoteVmAgentManage=>{
 const merged=RemoteVmAgentManage.parse({...manageOf(account),...patch});
 return {...merged,allowedSizes:[...new Set(merged.allowedSizes??[])],autoDeleteHours:merged.autoDeleteHours??null,allowFloatingIp:merged.allowFloatingIp??true};
};
const isAgentVm=(record:StoredVm|undefined):boolean=>!!record&&record.managed&&!record.deletedAt&&record.createdBy==='agent';
const disabled=(label:string)=>new AppError('remote_vm_agent_disabled','계정 '+label+'에서는 에이전트 VM 관리가 꺼져 있습니다. 소유자나 Discord 관리자에게 켜 달라고 요청하세요: 관리자가 요청한 실행이면 agentos_settings의 remoteVm.<계정 id>.agentManage로 바꿀 수 있고(켜기는 confirm 필요), 웹 콘솔(설정 → 원격 VM → 계정 카드 → 에이전트 VM 관리)에서도 됩니다',403);

const now=()=>new Date().toISOString();
const messageOf=(error:unknown)=>error instanceof AppError?error.message:'알 수 없는 오류';
const PRIVATE_PATH_NOTE='사설 경로입니다. 연결이 안 되면 ssh_access로 실제 출발지를 추가하세요 (NAT·VPN 너머의 출발지는 이 호스트에서 알 수 없습니다).';
const SSH_FAIL_CODES=new Set(['ssh_host_unreachable','ssh_connection_failed']);
/** SSH source CIDR the agent or owner passes to ssh_access: /8../32 IPv4, never 0.0.0.0/0 (RemoteVmSshCidr). */
function sshCidrOf(value:string){
 const parsed=RemoteVmSshCidr.safeParse(value);
 if(!parsed.success||parsed.data.startsWith('0.'))throw new AppError('invalid_input','SSH 허용 CIDR '+JSON.stringify(value.slice(0,40))+': IPv4 CIDR(/8~/32)이어야 합니다 (예: 203.0.113.7/32). 0.0.0.0/0처럼 전체 공개나 /8보다 넓은 범위는 허용하지 않습니다',422);
 return parsed.data;
}
const agentWho=(ctx:RemoteVmAgentContext)=>({actor:{kind:ctx.actor.kind,id:ctx.actor.id},sessionId:ctx.sessionId,runId:ctx.runId??null,requester:ctx.requester});
const vmIdOf=(value:string)=>RemoteVmId.parse(value);

export class RemoteVmService{
 private chain:Promise<unknown>=Promise.resolve();
 private creating=new Map<string,number>();
 private creatingAgent=new Map<string,number>();
 private timers:NodeJS.Timeout[]=[];
 private sweeping=false;
 private drivers=new Map<string,{stamp:string;driver:CloudDriver}>();
 constructor(private readonly options:RemoteVmServiceOptions){}
 private get identity(){const identity=this.options.identity??this.options.ssh.options.identity;if(!identity)throw new AppError('runtime_unavailable','AgentOS SSH 키 저장소가 구성되지 않았습니다',503);return identity;}

 /* ---------- private state ---------- */
 private async read():Promise<State>{const text=await this.options.store.get(FILE);if(!text)return empty();try{return State.parse(JSON.parse(text));}catch{throw new AppError('remote_vm_state_invalid','원격 VM 설정 파일을 읽지 못했습니다',500);}}
 /** Read-modify-write, one at a time. */
 private mutate<T>(work:(state:State)=>Promise<T>|T):Promise<T>{
  const next=this.chain.then(async()=>{const state=await this.read(),result=await work(state);await this.options.store.set(FILE,JSON.stringify(state));return result;});
  this.chain=next.then(()=>{this.changed();},()=>undefined);return next;
 }
 private keysChain:Promise<unknown>=Promise.resolve();
 private async readKeys(){const text=await this.options.store.get(KEYS_FILE);if(!text)return {version:1 as const,items:[] as RemoteVmHostKeyRequest[]};try{return KeysState.parse(JSON.parse(text));}catch{throw new AppError('remote_vm_state_invalid','원격 VM 호스트 키 요청 파일을 읽지 못했습니다',500);}}
 /** Read-modify-write of the host key requests, one at a time; pending ones past their time become expired, the newest 100 are kept. */
 private mutateKeys<T>(work:(items:RemoteVmHostKeyRequest[])=>Promise<T>|T):Promise<T>{
  const next=this.keysChain.then(async()=>{
   const state=await this.readKeys(),result=await work(state.items),at=now();
   for(const item of state.items)if(item.state==='pending'&&item.expiresAt<=at){item.state='expired';item.resolvedAt=at;}
   state.items=state.items.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,100);
   await this.options.store.set(KEYS_FILE,JSON.stringify(state));return result;
  });
  this.keysChain=next.then(()=>{this.changed();},()=>undefined);return next;
 }
 private readonly listeners=new Set<()=>void>();
 /** Called after every change of the VM records or the host key requests (the Discord host key cards follow them with it). */
 onChange(listener:()=>void){this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};}
 private changed(){for(const listener of this.listeners){try{listener();}catch{/* an observer never breaks the service */}}}
 private async account(id:string){const parsed=z.uuid().safeParse(id);const found=parsed.success?(await this.read()).accounts.find(item=>item.id===parsed.data):undefined;if(!found)throw new AppError('not_found','클라우드 계정을 찾지 못했습니다',404);return found;}
 private view(account:StoredAccount,state:State):RemoteVmAccountView{
  const secrets:RemoteVmAccountView['secrets']={};
  for(const field of SECRET_FIELDS[account.provider])secrets[field]=describeSecret(account.secrets[field]);
  return {id:account.id,provider:account.provider,label:account.label,createdAt:account.createdAt,updatedAt:account.updatedAt,settings:{...account.settings},secrets,maxCreated:account.maxCreated,
   created:state.vms.filter(vm=>vm.accountId===account.id&&vm.managed&&!vm.deletedAt).length,lastTest:account.lastTest,
   agentManage:manageOf(account),agentCreated:state.vms.filter(vm=>vm.accountId===account.id&&isAgentVm(vm)).length,
   credential:account.issued?{id:account.issued.id,name:account.issued.name,user:account.issued.username,project:account.issued.project,createdAt:account.issued.createdAt,expiresAt:account.issued.expiresAt,state:credentialState(account.issued),leftovers:account.issued.leftovers.map(({name,expiresAt})=>({name,expiresAt}))}:null};
 }
 private async audit(type:string,payload:Record<string,unknown>){await appendEvent(this.options.db.sql,{type,payload});}

 /* ---------- accounts ---------- */
 async accounts(owner:Principal){
  requireOwner(owner);const state=await this.read();
  return {accounts:state.accounts.map(account=>this.view(account,state)),providers:RemoteVmProvider.options.map(id=>({id,label:remoteVmProviderLabels[id]})),defaultMaxCreated:REMOTE_VM_DEFAULT_MAX_CREATED,billingWarning:BILLING_WARNING};
 }
 /** Checks format (and, for GCP, reads the key to learn the project and client email). No cloud call: use test for that. */
 private async normalize(input:RemoteVmAccountInput):Promise<{settings:Record<string,string>;secrets:Record<string,string>}>{
  if(input.provider==='aws')return {settings:{region:input.region},secrets:{accessKeyId:input.accessKeyId,secretAccessKey:input.secretAccessKey,...input.sessionToken?{sessionToken:input.sessionToken}:{}}};
  if(input.provider==='gcp'){
   const key=parseServiceAccountKey(await this.resolve(input.serviceAccountKey,'서비스 계정 키'));
   const project=input.project??key.project_id;if(!project)throw new AppError('invalid_input','GCP 프로젝트 ID를 입력하세요 (키에 project_id가 없습니다)',422);
   return {settings:{project:z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/).parse(project),zone:input.zone,clientEmail:key.client_email},secrets:{serviceAccountKey:input.serviceAccountKey}};
  }
  checkedBaseUrl(input.authUrl,this.options.allowInsecureLoopback===true,'OpenStack 인증');
  if(input.method==='password'&&(!input.username||!input.password||!(input.projectName||input.projectId)))throw new AppError('invalid_input','비밀번호 인증에는 사용자 이름, 비밀번호, 프로젝트 이름(또는 ID)이 필요합니다',422);
  if(input.method==='application_credential'&&(!input.applicationCredentialId||!input.applicationCredentialSecret))throw new AppError('invalid_input','애플리케이션 자격 증명 ID와 비밀값이 필요합니다',422);
  const settings:Record<string,string>={authUrl:input.authUrl,method:input.method};
  for(const field of ['region','username','userDomainName','userDomainId','projectName','projectId','projectDomainName','projectDomainId','applicationCredentialId'] as const){const value=input[field];if(value)settings[field]=value;}
  if(input.method==='application_credential')for(const field of ['username','userDomainName','userDomainId','projectName','projectId','projectDomainName','projectDomainId'])delete settings[field];
  else delete settings.applicationCredentialId;
  return {settings,secrets:input.method==='password'?{password:input.password!}:{applicationCredentialSecret:input.applicationCredentialSecret!}};
 }
 private async resolve(value:string,label:string){
  try{return await(this.options.resolve??resolveSecret)(value);}
  catch(error){if(error instanceof AppError)throw new AppError(error.code,label+': '+error.message,error.status);throw new AppError('secret_ref_unresolved',label+': 참조 해석 실패',422);}
 }
 private checkNew(state:State,label:string){if(state.accounts.length>=20)throw new AppError('capacity_exceeded','클라우드 계정은 20개까지 등록할 수 있습니다',409);if(state.accounts.some(item=>item.label===label))throw new AppError('revision_conflict','같은 이름의 계정이 있습니다',409);}
 async addAccount(owner:Principal,value:unknown){
  requireOwner(owner);const input=RemoteVmAccountInput.parse(value),{settings,secrets}=await this.normalize(input);
  if(input.provider==='openstack'){
   if(input.passcode&&input.method!=='password')throw new AppError('invalid_input','일회용 코드는 비밀번호 인증에만 씁니다',422);
   if(input.passcode)return this.addWithCode(owner,input.label,input.maxCreated,settings,secrets.password!,input.passcode,input.credentialDays??REMOTE_VM_CREDENTIAL_DEFAULT_DAYS);
   if(input.method==='password')await this.refuseMfa(settings,secrets.password!);
  }
  const account:StoredAccount={id:randomUUID(),provider:input.provider,label:input.label,createdAt:now(),updatedAt:now(),maxCreated:input.maxCreated??REMOTE_VM_DEFAULT_MAX_CREATED,settings,secrets,lastTest:null};
  const view=await this.mutate(state=>{this.checkNew(state,account.label);state.accounts.push(account);return this.view(account,state);});
  await this.audit('remote_vm.account_added',{accountId:account.id,provider:account.provider,label:account.label,settings:publicSettings(account),secrets:Object.fromEntries(Object.keys(secrets).map(key=>[key,'설정됨'])),owner:owner.id});
  return view;
 }

 /* ---------- OpenStack: password + one-time code → application credential (owner only, never an agent) ---------- */
 private readonly issuing=new Set<string>();
 /** Making and deleting credentials is the owner's own act: agents and delegated principals are refused here as well as in the routes. */
 private ownerAct(owner:Principal){requireOwner(owner);if(owner.delegated||currentAgentAuthority())throw new AppError('forbidden','애플리케이션 자격 증명은 소유자가 직접 만들거나 지워야 합니다',403);}
 /** One credential change per account at a time (a double click must not make two). */
 private async exclusive<T>(key:string,work:()=>Promise<T>):Promise<T>{
  if(this.issuing.has(key))throw new AppError('revision_conflict','이 계정의 자격 증명을 바꾸는 중입니다. 잠시 뒤 다시 확인하세요',409);
  this.issuing.add(key);try{return await work();}finally{this.issuing.delete(key);}
 }
 private get keystoneOptions(){return {fetch:this.options.fetch,allowInsecureLoopback:this.options.allowInsecureLoopback===true};}
 private async login(login:KeystoneLogin,timeoutMs?:number){return KeystoneSession.login({...login,password:await this.resolve(login.password??'','OpenStack 비밀번호')},{...this.keystoneOptions,timeoutMs});}
 /** Before a password is stored: an account with MFA needs a code, and its password must not be kept. Other failures show up in the test. */
 private async refuseMfa(settings:Record<string,string>,password:string){
  try{await this.login({...settings,authUrl:settings.authUrl!,password},8000);}
  catch(error){if(error instanceof AppError&&['remote_vm_otp_required','remote_vm_mfa_unsupported'].includes(error.code))throw error;}
 }
 /** Logs in, makes the credential, proves it works and hands it to save; when anything after the creation fails, it is deleted again. */
 private async issue<T>(login:KeystoneLogin,label:string,days:number,region:string|undefined,save:(connection:{settings:Record<string,string>;secrets:Record<string,string>;issued:z.infer<typeof Issued>})=>Promise<T>):Promise<{session:KeystoneSession;created:IssuedCredential;saved:T}>{
  const session=await this.login(login),created=await session.createCredential(label,days);
  try{
   await new OpenStackDriver({authUrl:login.authUrl,method:'application_credential',applicationCredentialId:created.id,applicationCredentialSecret:created.secret},this.keystoneOptions).authenticate();
   const saved=await save({
    settings:{authUrl:login.authUrl,...region?{region}:{},method:'application_credential',applicationCredentialId:created.id},secrets:{applicationCredentialSecret:created.secret},
    issued:{...refOf(created),createdAt:now(),userId:session.userId,username:session.username,projectId:session.projectId,project:session.project,leftovers:[]}});
   return {session,created,saved};
  }catch(error){
   const left=await session.discard({id:created.id,name:created.name}),known=error instanceof AppError?error:new AppError('remote_vm_credential_failed','저장하지 못했습니다',500);
   throw new AppError(known.code,'새 애플리케이션 자격 증명으로 바꾸지 못했습니다: '+known.message+left,known.status);
  }
 }
 private async addWithCode(owner:Principal,label:string,maxCreated:number|undefined,settings:Record<string,string>,password:string,passcode:string,days:number){
  this.ownerAct(owner);
  return this.exclusive('new:'+label,async()=>{
   this.checkNew(await this.read(),label);
   const id=randomUUID();
   const {created,saved}=await this.issue({...settings,authUrl:settings.authUrl!,password,passcode},label,days,settings.region,connection=>this.mutate(state=>{
    this.checkNew(state,label);
    const account:StoredAccount={id,provider:'openstack',label,createdAt:now(),updatedAt:now(),maxCreated:maxCreated??REMOTE_VM_DEFAULT_MAX_CREATED,lastTest:null,...connection};
    state.accounts.push(account);return this.view(account,state);
   }));
   await this.audit('remote_vm.account_added',{accountId:id,provider:'openstack',label,settings:saved.settings,secrets:{applicationCredentialSecret:'설정됨'},owner:owner.id});
   await this.audit('remote_vm.credential_issued',{accountId:id,credential:created.name,expiresAt:created.expiresAt,days,renewed:false,owner:owner.id});
   return saved;
  });
 }
 /** Deletes credentials AgentOS made, except one another account still uses. Returns those that are still there. */
 private async revoke(session:KeystoneSession,accountId:string,items:IssuedRef[]):Promise<IssuedRef[]>{
  const used=new Set((await this.read()).accounts.filter(item=>item.id!==accountId).map(item=>item.settings.applicationCredentialId)),left:IssuedRef[]=[];
  for(const item of items)if(used.has(item.id)||!await session.deleteCredential(item.id))left.push(item);
  return left;
 }
 /** Deleting a credential also ends its tokens: not while a VM is being made or cleaned up with it. */
 private vmWork(id:string){return this.creating.has(id)||this.sweeping;}
 /** First switch from a stored password, or renewal: the new credential comes first, the old one is deleted only after the new one is saved. */
 async issueCredential(owner:Principal,id:string,value:unknown){
  this.ownerAct(owner);const input=RemoteVmCredentialInput.parse(value),days=input.days??REMOTE_VM_CREDENTIAL_DEFAULT_DAYS;
  return this.exclusive(id,async()=>{
   const account=await this.account(id),old=account.issued;
   if(account.provider!=='openstack'||!old&&account.settings.method!=='password')throw new AppError('invalid_input','비밀번호로 연결했거나 AgentOS가 만든 자격 증명을 쓰는 OpenStack 계정에서만 할 수 있습니다',422);
   const password=input.password??account.secrets.password;if(!password)throw new AppError('invalid_input','비밀번호를 입력하세요. AgentOS는 이 계정의 비밀번호를 저장하지 않습니다',422);
   const authUrl=account.settings.authUrl!,who:KeystoneLogin=old?{authUrl,userId:old.userId,projectId:old.projectId}:{...account.settings,authUrl};
   const stale=old?[...old.leftovers,refOf(old)]:[];
   const {session,created}=await this.issue({...who,password,passcode:input.passcode},account.label,days,account.settings.region,connection=>this.mutate(state=>{
    const item=state.accounts.find(entry=>entry.id===id);if(!item)throw new AppError('not_found','클라우드 계정을 찾지 못했습니다',404);
    if(JSON.stringify([item.settings,item.secrets])!==JSON.stringify([account.settings,account.secrets]))throw new AppError('revision_conflict','그사이 계정 설정이 바뀌었습니다. 다시 시도하세요',409);
    Object.assign(item,connection,{updatedAt:now(),lastTest:null});item.issued!.leftovers=stale;
   }));
   this.drivers.delete(id);
   // What stays now is tried again at the next renewal or when the account is disconnected.
   const left=stale.length&&!this.vmWork(id)?await this.revoke(session,id,stale):stale;
   const view=await this.mutate(state=>{const item=state.accounts.find(entry=>entry.id===id);if(!item)throw new AppError('not_found','클라우드 계정을 찾지 못했습니다',404);if(item.issued?.id===created.id)item.issued.leftovers=left;return this.view(item,state);});
   await this.audit('remote_vm.credential_issued',{accountId:id,credential:created.name,expiresAt:created.expiresAt,days,renewed:!!old,deleted:stale.length-left.length,left:left.map(item=>item.name),owner:owner.id});
   return view;
  });
 }
 /** Tells the owner once when a credential AgentOS made is about to expire and once when it has. */
 async noticeCredentialExpiry(at=Date.now()){
  const notify=this.options.notifyOwner;if(!notify)return;
  for(const account of (await this.read()).accounts){
   const issued=account.issued;if(!issued)continue;
   const state=credentialState(issued,at);if(state==='ok'||issued.warned===state)continue;
   await notify('OpenStack 계정 '+account.label+'의 애플리케이션 자격 증명이 '+(state==='expired'?'만료됐습니다':'곧 만료됩니다')+' ('+issued.expiresAt.slice(0,10)+'). 설정 → 원격 VM의 계정 카드에서 갱신하세요.');
   await this.mutate(next=>{const item=next.accounts.find(entry=>entry.id===account.id);if(item?.issued?.id===issued.id)item.issued.warned=state;});
  }
 }
 async updateAccount(owner:Principal,id:string,value:unknown){
  requireOwner(owner);const patch=RemoteVmAccountPatch.parse(value),current=await this.account(id);
  // Agent VM management alone: no credential re-validation, the connection test result stays.
  if(patch.agentManage&&Object.entries(patch).every(([key,item])=>key==='agentManage'||item===undefined))return this.setAgentManage(owner,current.id,patch.agentManage);
  // Rebuild the full input (stored values + patch) and validate it like a new account; an absent secret keeps the stored one.
  const merged:Record<string,unknown>={provider:current.provider,label:patch.label??current.label,...current.settings,...current.secrets};
  delete merged.clientEmail;
  for(const [key,item] of Object.entries(patch))if(item!==undefined&&key!=='maxCreated'&&key!=='label'&&key!=='agentManage')merged[key]=item;
  if(patch.sessionToken==='')delete merged.sessionToken;
  const allowed=new Set(Object.keys(current.provider==='aws'?RemoteVmAccountInput.options[0].shape:current.provider==='gcp'?RemoteVmAccountInput.options[1].shape:RemoteVmAccountInput.options[2].shape));
  for(const key of Object.keys(patch))if(patch[key as keyof typeof patch]!==undefined&&key!=='agentManage'&&!allowed.has(key))throw new AppError('invalid_input',key+'는 '+remoteVmProviderLabels[current.provider]+' 계정에 없는 항목입니다',422);
  for(const key of Object.keys(merged))if(!allowed.has(key))delete merged[key];
  const {settings,secrets}=await this.normalize(RemoteVmAccountInput.parse(merged));
  if(settings.method==='password'&&(secrets.password!==current.secrets.password||JSON.stringify(settings)!==JSON.stringify(current.settings)))await this.refuseMfa(settings,secrets.password!);
  // The owner typed in another credential: the one AgentOS made is no longer this account's and stays in the cloud until it expires.
  const replaced=current.issued&&(settings.applicationCredentialId!==current.issued.id||secrets.applicationCredentialSecret!==current.secrets.applicationCredentialSecret)?current.issued:undefined;
  const changed=Object.keys(patch).filter(key=>patch[key as keyof typeof patch]!==undefined);
  const view=await this.mutate(state=>{
   const account=state.accounts.find(item=>item.id===current.id);if(!account)throw new AppError('not_found','클라우드 계정을 찾지 못했습니다',404);
   // A renewal finished meanwhile: writing the older connection back would drop the new credential.
   if(account.settings.applicationCredentialId!==current.settings.applicationCredentialId)throw new AppError('revision_conflict','그사이 자격 증명이 바뀌었습니다. 다시 시도하세요',409);
   if(patch.label&&state.accounts.some(item=>item.id!==account.id&&item.label===patch.label))throw new AppError('revision_conflict','같은 이름의 계정이 있습니다',409);
   Object.assign(account,{label:patch.label??account.label,maxCreated:patch.maxCreated??account.maxCreated,settings,secrets,updatedAt:now(),lastTest:null});
   if(replaced)delete account.issued;
   if(patch.agentManage)account.agentManage=mergedManage(account,patch.agentManage);
   return this.view(account,state);
  });
  this.drivers.delete(current.id);
  await this.audit('remote_vm.account_updated',{accountId:current.id,provider:current.provider,changed:changed.map(key=>(SECRET_FIELDS[current.provider] as readonly string[]).includes(key)?key+'(비밀값 교체)':key),...patch.agentManage?{agentManage:{old:manageOf(current),new:view.agentManage}}:{},...replaced?{credentialsLeft:[replaced,...replaced.leftovers].map(item=>item.name)}:{},owner:owner.id});
  return view;
 }
 /** Owner only: switch agent VM management of an account on/off and set its limits (merged onto the stored or default values). */
 async setAgentManage(owner:Principal,id:string,value:unknown){
  requireOwner(owner);const patch=RemoteVmAgentManagePatch.parse(value);
  let old:RemoteVmAgentManageView=remoteVmAgentManageDefaults(),label='';
  const view=await this.mutate(state=>{
   const account=state.accounts.find(item=>item.id===id);if(!account)throw new AppError('not_found','클라우드 계정을 찾지 못했습니다',404);
   old=manageOf(account);label=account.label;account.agentManage=mergedManage(account,patch);account.updatedAt=now();
   return this.view(account,state);
  });
  await this.audit('remote_vm.agent_manage_changed',{accountId:id,label,old,new:view.agentManage,owner:owner.id});
  return view;
 }
 async removeAccount(owner:Principal,id:string,value:unknown){
  requireOwner(owner);const {confirm,password,passcode}=RemoteVmAccountRemove.parse(value);
  return this.exclusive(id,async()=>{
   const current=await this.account(id),made=current.issued?[refOf(current.issued),...current.issued.leftovers]:[];
   if(current.label!==confirm)throw new AppError('invalid_input','제거할 계정 이름을 정확히 입력하세요',422);
   let left=made;
   if(password){
    this.ownerAct(owner);
    if(!current.issued)throw new AppError('invalid_input','AgentOS가 만든 자격 증명이 없는 계정입니다. 비밀번호 없이 제거하세요',422);
    if(this.vmWork(id))throw new AppError('revision_conflict','이 계정으로 VM 작업을 하는 중입니다. 끝난 뒤 다시 시도하세요',409);
    // A refused login stops here with the account intact: retry with a new code, or disconnect without deleting.
    left=await this.revoke(await this.login({authUrl:current.settings.authUrl!,userId:current.issued.userId,projectId:current.issued.projectId,password,passcode}),id,made);
   }
   const vms=await this.mutate(state=>{
    if(!state.accounts.some(item=>item.id===id))throw new AppError('not_found','클라우드 계정을 찾지 못했습니다',404);
    state.accounts=state.accounts.filter(item=>item.id!==id);
    const count=state.vms.filter(vm=>vm.accountId===id&&vm.managed&&!vm.deletedAt).length;state.vms=state.vms.filter(vm=>vm.accountId!==id);return count;
   });
   this.drivers.delete(id);
   await this.audit('remote_vm.account_removed',{accountId:id,provider:current.provider,label:current.label,leftRunning:vms,...made.length?{credentialsDeleted:made.length-left.length,credentialsLeft:left.map(item=>item.name)}:{},owner:owner.id});
   const note=[
    vms?'AgentOS가 만든 VM '+vms+'대는 클라우드에 그대로 남아 있고 계속 과금될 수 있습니다. 클라우드 콘솔에서 확인하세요. 연결된 SSH 서버 등록은 SSH 연결 화면에서 제거할 수 있습니다.':'',
    left.length?'클라우드에 애플리케이션 자격 증명이 남아 있습니다: '+left.map(item=>item.name+' (만료 '+item.expiresAt.slice(0,10)+')').join(', ')+'. 바로 없애려면 클라우드 콘솔에서 지우세요.':'',
   ].filter(Boolean).join(' ');
   return {removed:true,leftRunning:vms,credentialsLeft:left.map(({name,expiresAt})=>({name,expiresAt})),note};
  });
 }
 /** The driver of an account with its secrets resolved now (SecretRefs are re-read when they change: cached 60 s by the resolver). */
 private async driver(account:StoredAccount):Promise<CloudDriver>{
  if(account.issued&&credentialState(account.issued)==='expired')throw new AppError('remote_vm_credential_expired','계정 '+account.label+'의 애플리케이션 자격 증명이 '+account.issued.expiresAt.slice(0,10)+'에 만료됐습니다. 소유자가 설정 → 원격 VM의 계정 카드에서 갱신해야 합니다',409);
  const stamp=account.updatedAt,cached=this.drivers.get(account.id);if(cached&&cached.stamp===stamp)return cached.driver;
  const common={fetch:this.options.fetch,allowInsecureLoopback:this.options.allowInsecureLoopback===true};
  const secret=(field:string,label:string)=>{const value=account.secrets[field];if(!value)throw new AppError('invalid_input',label+'이(가) 설정되지 않았습니다',422);return this.resolve(value,label);};
  let driver:CloudDriver;
  if(account.provider==='aws'){
   const region=account.settings.region!;
   driver=new AwsDriver({region,accessKeyId:await secret('accessKeyId','AWS 액세스 키 ID'),secretAccessKey:await secret('secretAccessKey','AWS 비밀 액세스 키'),...account.secrets.sessionToken?{sessionToken:await secret('sessionToken','AWS 세션 토큰')}:{}},{...common,pollMs:this.options.pollMs,...this.options.endpoints?.aws?{endpoint:this.options.endpoints.aws(region)}:{}});
  }else if(account.provider==='gcp'){
   driver=new GcpDriver({project:account.settings.project!,zone:account.settings.zone!,key:parseServiceAccountKey(await secret('serviceAccountKey','서비스 계정 키'))},{...common,pollMs:this.options.pollMs,waitMs:this.options.waitMs,tokenUrl:this.options.endpoints?.gcpToken,computeUrl:this.options.endpoints?.gcpCompute});
  }else{
   const s=account.settings;
   driver=new OpenStackDriver({authUrl:s.authUrl!,region:s.region,method:s.method==='application_credential'?'application_credential':'password',username:s.username,userDomainName:s.userDomainName,userDomainId:s.userDomainId,projectName:s.projectName,projectId:s.projectId,projectDomainName:s.projectDomainName,projectDomainId:s.projectDomainId,applicationCredentialId:s.applicationCredentialId,
    ...s.method==='application_credential'?{applicationCredentialSecret:await secret('applicationCredentialSecret','애플리케이션 자격 증명 비밀값')}:{password:await secret('password','OpenStack 비밀번호')}},common);
  }
  this.drivers.set(account.id,{stamp,driver});return driver;
 }
 async testAccount(owner:Principal,id:string){
  requireOwner(owner);const account=await this.account(id),started=Date.now();
  let result:{ok:boolean;detail:string},code:string|undefined;
  try{result={ok:true,detail:await(await this.driver(account)).test()};}
  catch(error){this.drivers.delete(account.id);code=error instanceof AppError?error.code:undefined;result={ok:false,detail:error instanceof AppError?error.message:'연결 확인 중 알 수 없는 오류가 났습니다'};}
  const lastTest={...result,at:now()};
  await this.mutate(state=>{const item=state.accounts.find(entry=>entry.id===account.id);if(item)item.lastTest=lastTest;});
  await this.audit('remote_vm.account_tested',{accountId:account.id,provider:account.provider,ok:result.ok,owner:owner.id});
  return {...lastTest,...code?{code}:{},ms:Date.now()-started};
 }

 /* ---------- VMs ---------- */
 private async activeAliases(){try{return new Set((await this.options.ssh.agentHosts()).items.map(item=>item.alias));}catch{return new Set<string>();}}
 private vmView(vm:CloudVm,record:StoredVm|undefined,aliases:Set<string>,account?:StoredAccount):RemoteVmView{
  const managed=record?.managed===true&&!record.deletedAt,hours=account?manageOf(account).autoDeleteHours:null;
  return {id:vm.id,name:vm.name,state:vm.state,rawState:vm.rawState,publicIp:vm.publicIp,privateIp:vm.privateIp,size:vm.size,location:vm.location,image:vm.image,launchedAt:vm.launchedAt,
   managed,createdBy:managed?record!.createdBy??'owner':null,
   autoDeleteAt:isAgentVm(record)&&hours&&account&&manageOf(account).enabled?new Date(Date.parse(record!.createdAt)+hours*3600_000).toISOString():null,
   connected:record?.sshHostId&&record.alias&&aliases.has(record.alias)?{sshHostId:record.sshHostId,alias:record.alias}:null,
   loginUser:record?.loginUser??(vm.image?guessLoginUser(vm.image):null)};
 }
 /** Managed VMs that the cloud no longer has (deleted elsewhere) stop counting toward the limits. */
 private async reconcile(account:StoredAccount,vms:CloudVm[]){
  const observed=new Map(vms.map(vm=>[vm.id,vm])),ended=new Set<string>(),snapshot=await this.read();
  for(const record of snapshot.vms){if(record.accountId!==account.id||!record.managed||record.deletedAt)continue;
   const vm=observed.get(record.vmId);if(vm?.state==='terminated')ended.add(record.vmId);
   else if(!vm)try{if((await(await this.driver(account)).get(record.vmId)).state==='terminated')ended.add(record.vmId);}catch(error){if(gone(error))ended.add(record.vmId);}
  }
  if(!ended.size)return snapshot;
  return this.mutate(state=>{for(const record of state.vms)if(record.accountId===account.id&&!record.deletedAt&&ended.has(record.vmId))record.deletedAt=now();return state;});
 }
 async listVms(owner:Principal,id:string){
  requireOwner(owner);const account=await this.account(id),vms=await(await this.driver(account)).list(),aliases=await this.activeAliases();
  const state=await this.reconcile(account,vms);
  const records=new Map(state.vms.filter(item=>item.accountId===account.id).map(item=>[item.vmId,item]));
  const current=state.accounts.find(item=>item.id===account.id)??account,view=this.view(current,state);
  return {vms:vms.map(vm=>this.vmView(vm,records.get(vm.id),aliases,current)),created:view.created,maxCreated:current.maxCreated,agentCreated:view.agentCreated,agentManage:view.agentManage};
 }
 /** Owner: the port-and-cable picture of an OpenStack account's networks. Only reads; no record, event or provider change. */
 async topology(owner:Principal,id:string):Promise<RemoteVmTopology>{
  requireOwner(owner);const account=await this.account(id);
  if(account.provider!=='openstack')throw new AppError('invalid_input','네트워크 연결은 OpenStack 계정에서만 볼 수 있습니다',422);
  return (await this.driver(account)).topology!();
 }
 async createOptions(owner:Principal,id:string):Promise<RemoteVmOptions&{billingWarning:string;loginUserNote:string}>{
  requireOwner(owner);return this.optionsOf(await this.account(id));
 }
 private async optionsOf(account:StoredAccount):Promise<RemoteVmOptions&{billingWarning:string;loginUserNote:string}>{
  const driver=await this.driver(account);
  const [images,sizes,networks]=await Promise.all([driver.images(),driver.sizes(),driver.networks().catch(()=>[])]);
  const notes=account.provider==='aws'?['기본 VPC의 기본 서브넷에 공인 IP와 함께 만듭니다. 다른 서브넷을 쓰려면 서브넷 ID(subnet-…)를 입력하세요.','보안 그룹은 VM마다 새로 만들고 SSH(22)만 지정한 CIDR에서 허용합니다(ssh_access로 바꿀 수 있습니다).','공인 IP는 만들 때 자동으로 붙습니다. 추가 Elastic IP는 attach_floating_ip로 붙이고, AgentOS가 할당한 것만 삭제 때 반납합니다.']
   :account.provider==='gcp'?['방화벽 규칙(agentos-ssh-…)을 VM 태그에만 적용해 SSH(22)를 지정한 CIDR에서만 허용합니다. 프로젝트의 default 네트워크에 이미 있는 다른 허용 규칙(default-allow-ssh 등)은 그대로입니다. 허용 CIDR은 ssh_access로 바꿀 수 있습니다.','AgentOS 공개 키는 인스턴스 메타데이터 ssh-keys에 로그인 사용자 이름과 함께 넣습니다.']
   :['보안 그룹을 새로 만들고 SSH(22)만 지정한 CIDR에서 허용합니다.','플로팅 IP: create의 floatingIp:true, 또는 VM이 ACTIVE가 된 뒤 attach_floating_ip(웹: VM 카드 "플로팅 IP 연결")로 붙입니다. 프로젝트에 할당만 되고 놀고 있는 플로팅 IP를 먼저 재사용하고, 없으면 외부 네트워크에서 새로 할당합니다(외부망이 여러 개면 floatingNetwork). AgentOS가 새로 할당한 IP만 VM 삭제 때 반납하고, 재사용한 IP나 소유자가 붙인 IP는 연결만 풀고 남깁니다.','SSH 허용 CIDR은 공인 IP와 이 호스트의 로컬 출발지를 함께 넣습니다. 사내망·VPN 너머면 실제 출발지가 다를 수 있으니 안 되면 ssh_access로 CIDR을 추가하세요.','디스크 크기를 정하면 볼륨에서 부팅합니다(Cinder 필요). 비우면 flavor의 루트 디스크를 씁니다.'];
  return {images,sizes,networks,defaultDiskGb:driver.defaultDiskGb,notes,billingWarning:BILLING_WARNING,loginUserNote:account.provider==='gcp'?'GCP는 지정한 로그인 사용자(기본 agentos)에게 키를 넣습니다.':'로그인 사용자는 이미지 기본 사용자입니다(Ubuntu: ubuntu).'};
 }
 async createVm(owner:Principal,id:string,value:unknown){
  requireOwner(owner);const input=RemoteVmCreateInput.parse(value);
  if(input.confirm!==true)throw new AppError('confirmation_required','VM 생성은 과금됩니다. 크기 '+input.size+(input.diskGb?' · 디스크 '+input.diskGb+'GB':'')+'를 확인하고 confirm:true로 다시 요청하세요. '+BILLING_WARNING,428);
  const {confirm:_confirm,...spec}=input;
  const result=await this.createCore(await this.account(id),spec,{kind:'owner',principal:owner});
  return {vm:result.vm,tracked:result.tracked,billingWarning:BILLING_WARNING,next:'VM이 부팅되고 cloud-init이 끝나면(보통 1~3분) "연결"로 SSH 서버에 등록하세요. 호스트 키는 콘솔 출력에서 읽어 고정합니다.'};
 }
 /**
  * Limit checks (in-flight creations count, so two requests never pass together), the cloud call, the local record and the audit.
  * The agent additionally has its own limit (maxVms live agent VMs) and its VMs carry the agentos.* markers.
  */
 private async createCore(account:StoredAccount,input:Omit<RemoteVmCreateInput,'confirm'>,by:{kind:'owner';principal:Principal}|{kind:'agent';ctx:RemoteVmAgentContext;reason:string;maxVms:number}){
  const environment=input.environment??(by.kind==='agent'?'test':'production');
  if(environment==='test')input={...input,name:testName(input.name)};
  const agent=by.kind==='agent'?by:undefined;
  const state=await this.read(),live=state.vms.filter(vm=>vm.accountId===account.id&&vm.managed&&!vm.deletedAt),active=live.length+(this.creating.get(account.id)??0);
  if(active>=account.maxCreated)throw new AppError('remote_vm_limit','이 계정에서 AgentOS가 만든 VM이 이미 '+active+'대로 상한('+account.maxCreated+'대)에 도달했습니다. '+(agent?'에이전트가 만든 VM 중 쓰지 않는 것을 지우거나 소유자에게 상한을 늘려 달라고 요청하세요':'사용하지 않는 VM을 삭제하거나 계정 설정에서 상한을 바꾸세요'),409);
  if(agent){const mine=live.filter(vm=>vm.createdBy==='agent').length+(this.creatingAgent.get(account.id)??0);if(mine>=agent.maxVms)throw new AppError('remote_vm_agent_limit','에이전트가 이 계정에 만든 VM이 이미 '+mine+'대로 에이전트 상한('+agent.maxVms+'대)에 도달했습니다. 다 쓴 에이전트 VM을 delete로 지우거나 소유자에게 상한을 늘려 달라고 요청하세요',409);}
  if(live.some(vm=>vm.name===input.name))throw new AppError('revision_conflict','같은 이름으로 AgentOS가 만든 VM이 있습니다',409);
  const bump=(map:Map<string,number>,delta:number)=>{const next=(map.get(account.id)??0)+delta;if(next>0)map.set(account.id,next);else map.delete(account.id);};
  bump(this.creating,1);if(agent)bump(this.creatingAgent,1);
  try{
   const driver=await this.driver(account),{identity,created}=await this.identity.ensure();
   if(created)await this.audit('ssh.identity_created',{fingerprint:identity.fingerprint,...agent?{actor:{kind:agent.ctx.actor.kind,id:agent.ctx.actor.id}}:{owner:by.kind==='owner'?by.principal.id:''}});
   const loginUser=input.loginUser??(account.provider==='gcp'?'agentos':'ubuntu');
   const reason=agent?tagValue(agent.reason,250):'',settings=account.settings;
   const hours=agent?manageOf(account).autoDeleteHours:null;
   const plan:ResourcePlan={provider:account.provider,account:account.id,user:settings.username??settings.clientEmail,domain:settings.userDomainName??settings.projectDomainName,project:settings.projectId??settings.projectName??settings.project,region:settings.zone??settings.region,...await driver.resourceScope?.(),network:input.network,kind:'instance',name:input.name,purpose:input.purpose??(reason||'Owner VM'),environment,session:agent?.ctx.sessionId,run:agent?.ctx.runId,requester:by.kind==='owner'?by.principal.id:by.ctx.requester,removal:input.removalAt??(hours?new Date(Date.now()+hours*3600_000).toISOString():undefined)};
   await this.checkLedgerInput({plan,reason});
   const ledger=this.ledger,ticket=await ledger.plan(plan,true);
   const planChild:PlanChild=(kind,name,options)=>ledger.plan({...plan,kind,name,parent:ticket.id,...options},true);
   const keyName=(environment==='test'?'tarsus-for-testing-':'agentos-')+'key-'+ticket.id;
   const tags={...ticket.tags,classification:environment==='test'?'for testing':'production',...agent?{'agentos.createdBy':'agent','agentos.session':tagValue(agent.ctx.sessionId,120),'agentos.reason':reason}:{}};
   const result=await driver.create({...input,description:ticket.description,publicKey:identity.publicKey,keyName,loginUser,tags,planChild});
   await ticket.created(result.vm.id);if(result.network)await this.options.db.sql`UPDATE cloud_resources SET network_ref=${result.network} WHERE id=${ticket.id} OR (parent_id=${ticket.id} AND kind='port')`;
   const record:StoredVm={accountId:account.id,vmId:result.vm.id,name:input.name,managed:true,createdAt:now(),deletedAt:null,loginUser,extras:result.extras,sshHostId:null,alias:null,
    createdBy:agent?'agent':'owner',...agent?{agent:{sessionId:agent.ctx.sessionId,runId:agent.ctx.runId??null,reason}}:{}};
   await this.mutate(state=>{state.vms=state.vms.filter(vm=>!(vm.accountId===account.id&&vm.vmId===record.vmId));state.vms.push(record);});
   // user-data may hold secrets of the owner: only whether it was given is recorded.
   await this.audit('remote_vm.created',{accountId:account.id,provider:account.provider,vmId:record.vmId,name:input.name,size:input.size,image:input.image,diskGb:input.diskGb??driver.defaultDiskGb,sshCidr:input.sshCidr,...input.extraSshCidrs?.length?{extraSshCidrs:input.extraSshCidrs}:{},userData:input.userData?'제공됨':'없음',keyFingerprint:identity.fingerprint,
    createdBy:record.createdBy,...agent?{actor:{kind:agent.ctx.actor.kind,id:agent.ctx.actor.id},sessionId:agent.ctx.sessionId,runId:agent.ctx.runId??null,requester:agent.ctx.requester,reason}:{owner:by.kind==='owner'?by.principal.id:''}});
   const tracked=await this.options.db.sql`SELECT id,provider,source,account_id,provider_account,account_user,domain_name,project,region,kind,provider_id,name,network_ref,state,removal_at FROM cloud_resources WHERE id=${ticket.id} OR parent_id=${ticket.id} OR parent_id IN (SELECT id FROM cloud_resources WHERE parent_id=${ticket.id}) ORDER BY created_at,id`;
   return {vm:this.vmView(result.vm,record,new Set(),account),record,tracked};
  }finally{bump(this.creating,-1);if(agent)bump(this.creatingAgent,-1);}
 }
 /** Observe rather than adopt an existing VM. This row never grants agent management or changes provider metadata. */
 private async trackTarget(account:StoredAccount,driver:CloudDriver,vm:CloudVm,operation:string,who:Record<string,unknown>){
  const sql=this.options.db.sql,scope=await driver.resourceScope?.();
  const [prior]=await sql`SELECT * FROM cloud_resources WHERE account_id=${account.id} AND provider=${account.provider} AND kind='instance' AND provider_id=${vm.id} AND state<>'deleted' AND COALESCE(source,'')=${scope?.source??''} AND COALESCE(project,'')=${scope?.project??''} AND COALESCE(provider_account,'')=${scope?.providerAccount??''} ORDER BY created_at DESC LIMIT 1`;
  if(prior?.provisioned_here&&prior.id!==vm.tags.ledger)throw new AppError('revision_conflict','공급자 소유 표식이 바뀐 VM을 변경하지 않습니다',409);
  const actor=typeof who.requester==='string'?who.requester:typeof who.owner==='string'?who.owner:'AgentOS';
  let id=prior?.id as string|undefined;if(!id){
   const ticket=await this.ledger.plan({provider:account.provider,account:account.id,...scope,kind:'instance',name:vm.name,environment:vm.tags.environment==='test'?'test':'production',purpose:'Observed VM: '+operation,requester:actor,session:typeof who.sessionId==='string'?who.sessionId:undefined,run:typeof who.runId==='string'?who.runId:undefined});
   await ticket.created(vm.id);id=ticket.id;
  }
  const receipt={ledgerId:id,provider:account.provider,account:account.id,...scope,instance:vm.id,operation,requester:actor};
  await this.audit('cloud_resources.change_planned',Object.fromEntries(Object.entries(receipt).filter(([,v])=>v!==undefined)));return receipt;
 }
 async power(owner:Principal,id:string,vmId:string,value:unknown){
  requireOwner(owner);const {action}=RemoteVmPowerInput.parse(value),account=await this.account(id),vm=vmIdOf(vmId);
  const driver=await this.driver(account),tracked=await this.trackTarget(account,driver,await driver.get(vm),action,{owner:owner.id});await driver.power(vm,action);
  await this.audit('remote_vm.power',{accountId:account.id,provider:account.provider,vmId:vm,action,actor:'owner',owner:owner.id});
  return {ok:true,action,vmId:vm,tracked};
 }
 async deleteVm(owner:Principal,id:string,vmId:string,value:unknown){
  requireOwner(owner);const {confirm}=RemoteVmDeleteInput.parse(value),account=await this.account(id),target=vmIdOf(vmId),driver=await this.driver(account);
  const vm=await driver.get(target);
  return this.confirmDelete(owner,account,driver,vm,confirm);
 }
 /** The ledger screen cannot delete an imported-but-unverified target, a replacement VM of the same name, or anything by arbitrary provider ID. */
 async deleteLedgerVm(owner:Principal,id:string,value:unknown){
  requireOwner(owner);const [row]=await this.options.db.sql`SELECT * FROM cloud_resources WHERE id=${z.uuid().parse(id)} AND kind='instance' AND provider_id IS NOT NULL AND state<>'deleted'`;
  if(!row?.provisioned_here)throw new AppError('not_found','이 설치에서 만든 VM 원장 항목이 없습니다',404);
  const account=await this.account(row.account_id),driver=await this.driver(account),scope=await driver.resourceScope?.();
  if(row.provider!==account.provider||!scope||row.source!==scope.source||(row.provider_account??null)!==(scope.providerAccount??null)||(row.project??null)!==(scope.project??null)||(row.region??null)!==(scope.region??null)||(row.domain_name??null)!==(scope.domain??null)||(row.account_user??null)!==(scope.user??null))throw new AppError('revision_conflict','클라우드 원본 계정이나 프로젝트가 달라 삭제하지 않습니다',409);
  const vm=await driver.get(vmIdOf(row.provider_id));if(vm.tags.ledger!==row.id||vm.tags.agentos!=='managed')throw new AppError('revision_conflict','공급자의 원장 표식이 달라 삭제하지 않습니다',409);
  return this.confirmDelete(owner,account,driver,vm,RemoteVmDeleteInput.parse(value).confirm);
 }
 private confirmDelete(owner:Principal,account:StoredAccount,driver:CloudDriver,vm:CloudVm,confirm:string){
  if(confirm!==vm.name&&confirm!==vm.id)throw new AppError('invalid_input','삭제할 VM 이름(또는 ID)을 정확히 입력하세요',422);
  return this.removeCore(account,driver,vm,{kind:'owner',principal:owner});
 }
 /** Deletes the VM with what AgentOS made next to it (security group / firewall) and its SSH host record; marks the local record deleted. */
 private async removeCore(account:StoredAccount,driver:CloudDriver,vm:CloudVm,by:Remover){
  const target=vm.id,records=(await this.read()).vms.filter(item=>item.accountId===account.id&&item.vmId===target),record=records.find(item=>!item.deletedAt)??records[0];
  const tracked=await this.trackTarget(account,driver,vm,'delete',by.kind==='owner'?{owner:by.principal.id}:by.kind==='agent'?agentWho(by.ctx):{requester:'auto-delete'});
  await this.options.db.sql`UPDATE cloud_resources SET state='deleting',delete_requested=1 WHERE id=${tracked.ledgerId}`;
  const children=await this.options.db.sql`SELECT id,provider_id,kind FROM cloud_resources WHERE parent_id=${tracked.ledgerId} AND provisioned_here=1 AND state<>'deleted'`;
  for(const child of children){
   // A detached/owner EIP stays allocated. Implicit addresses, boot disks, ports and the VM's own firewall are requested for removal.
   const id=child.provider_id as string|null;
   if(!['volume','port','security_group'].includes(child.kind)&&!(child.kind==='floating_ip'&&id&&(id.includes('/')||id===record?.extras.allocationId||id===record?.extras.floatingIpId)))continue;
   await this.options.db.sql`UPDATE cloud_resources SET delete_requested=1,state='deleting' WHERE id=${child.id} OR (parent_id=${child.id} AND provisioned_here=1 AND state<>'deleted')`;
  }
  const report:CloudRemoveReport=(await driver.remove(target,record?.managed?record.extras:{}))??{released:[],warnings:[]};
  let observed='deleting';try{if((await driver.get(target)).state==='terminated')observed='deleted';}catch(error){observed=gone(error)?'deleted':'unknown';}
  await this.options.db.sql`UPDATE cloud_resources SET state=${observed} WHERE id=${tracked.ledgerId} AND delete_requested=1`;
  let sshRemoved=false;
  const principal=by.kind==='owner'?by.principal:internalPrincipal(by.kind==='agent'?'agent:remote-vm:'+by.ctx.actor.id:'agent:remote-vm:auto-delete');
  if(observed==='deleted'&&record?.sshHostId&&record.alias){try{await this.options.ssh.remove(principal,record.sshHostId,{confirm:record.alias});sshRemoved=true;}catch{/* already removed */}}
  await this.mutate(state=>{const item=state.vms.find(entry=>entry.accountId===account.id&&entry.vmId===target);if(item&&observed==='deleted'){item.deletedAt=now();item.sshHostId=null;item.alias=null;}});
  const who=by.kind==='owner'?{owner:by.principal.id}:by.kind==='agent'?{actor:{kind:by.ctx.actor.kind,id:by.ctx.actor.id},sessionId:by.ctx.sessionId,runId:by.ctx.runId??null,requester:by.ctx.requester}:{actor:{kind:'auto-delete',id:'remote-vm'},autoDeleteHours:by.hours,createdAt:record?.createdAt??null};
  await this.audit(observed!=='deleted'?'remote_vm.deletion_pending':by.kind==='auto'?'remote_vm.auto_deleted':'remote_vm.deleted',{accountId:account.id,provider:account.provider,vmId:target,name:vm.name,managed:record?.managed===true,createdBy:record?.managed?record.createdBy??'owner':null,sshHostRemoved:sshRemoved,...report.released.length?{floatingIpsReleased:report.released}:{},...report.warnings.length?{floatingIpWarnings:report.warnings}:{},...who});
  for(const address of report.released)await this.audit('remote_vm.floating_ip_released',{accountId:account.id,provider:account.provider,vmId:target,name:vm.name,address,via:'delete',...who});
  return {deleted:observed==='deleted',vmId:target,sshHostRemoved:sshRemoved,floating:report,ledgerState:observed,tracked};
 }
 /** Host key fingerprints cloud-init printed on the VM's console (empty before it booted). */
 async hostKeys(owner:Principal,id:string,vmId:string){
  requireOwner(owner);const account=await this.account(id),text=await(await this.driver(account)).consoleOutput(vmIdOf(vmId));
  return {fingerprints:parseConsoleHostKeys(text).fingerprints,consoleBytes:Buffer.byteLength(text)};
 }
 /** GCP: put AgentOS's public key into an existing VM's ssh-keys metadata so the agentos-key connection works. */
 async installKey(owner:Principal,id:string,vmId:string,value:unknown){
  requireOwner(owner);const {user}=z.object({user:z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/)}).strict().parse(value),account=await this.account(id),driver=await this.driver(account);
  if(!driver.installKey)throw new AppError('invalid_input',remoteVmProviderLabels[account.provider]+'는 실행 중인 VM에 키를 넣는 API가 없습니다. SSH 연결 화면의 "AgentOS 키 설치"를 쓰거나 호스트 사용자 키로 연결하세요',422);
  const tracked=await this.trackTarget(account,driver,await driver.get(vmIdOf(vmId)),'install_key',{owner:owner.id});
  const {identity}=await this.identity.ensure();await driver.installKey(vmIdOf(vmId),user,identity.publicKey);
  await this.audit('remote_vm.key_installed',{accountId:account.id,vmId,user,fingerprint:identity.fingerprint,owner:owner.id});
  return {installed:true,user,fingerprint:identity.fingerprint,tracked};
 }
 /**
  * Registers the VM as an AgentOS SSH host through SshHostService.register (which re-scans and pins only a fingerprint the live server
  * presents). The fingerprint comes from the console when cloud-init printed it; otherwise the owner must confirm one on screen.
  */
 async connect(owner:Principal,id:string,vmId:string,value:unknown):Promise<RemoteVmConnectResult>{
  requireOwner(owner);const input=RemoteVmConnectInput.parse(value),account=await this.account(id),target=vmIdOf(vmId),driver=await this.driver(account);
  return this.connectCore(owner,account,driver,await driver.get(target),input,{owner:owner.id});
 }
 private async connectCore(owner:Principal,account:StoredAccount,driver:CloudDriver,vm:CloudVm,input:RemoteVmConnectInput,who:Record<string,unknown>):Promise<RemoteVmConnectResult>{
  const target=vm.id,record=(await this.read()).vms.find(item=>item.accountId===account.id&&item.vmId===target&&!item.deletedAt);
  if(vm.state!=='running')throw new AppError('invalid_input','VM이 실행 중이 아닙니다 (현재 '+vm.rawState+'). 시작한 뒤 연결하세요',409);
  const address=input.address??vm.publicIp??vm.privateIp;
  if(!address||!SshHostName.safeParse(address).success)throw new AppError('invalid_input','VM의 접속 주소(IP)를 찾지 못했습니다. 공인 IP(또는 플로팅 IP)를 붙이거나(VM 카드의 "플로팅 IP 연결") 주소를 직접 입력하세요',422);
  const user=input.user??record?.loginUser??guessLoginUser(vm.image),port=input.port??22,auth=input.auth??(record?.managed?'agentos-key':'host-user');
  if(auth==='agentos-key')await this.identity.ensure();
  const sshTarget=user+'@'+(isIP(address)===6?'['+address+']':address)+':'+port;
  const consoleKeys=parseConsoleHostKeys(await driver.consoleOutput(target).catch(()=>''));
  let scan:Awaited<ReturnType<SshHostService['scan']>>;
  try{scan=await this.options.ssh.scan(owner,{alias:input.alias,target:sshTarget},{byOwner:typeof who.owner==='string'});}
  catch(error){
   if(error instanceof AppError&&SSH_FAIL_CODES.has(error.code))throw new AppError(error.code,error.message+' — '+await this.connectHint(driver,vm,address,record,false),error.status);
   throw error;
  }
  const live=scan.keys.map(key=>({type:key.type,fingerprint:key.fingerprint}));
  let fingerprint:string,pinnedFrom:'console'|'owner';
  const matches=matchingFingerprints(consoleKeys,live);
  if(consoleKeys.fingerprints.length&&!matches.length)throw new AppError('ssh_host_key_mismatch','VM 콘솔에 찍힌 호스트 키와 지금 '+address+'가 제시한 키가 다릅니다. 중간자 공격이나 주소 재사용일 수 있어 등록하지 않았습니다',409);
  if(input.confirmFingerprint){
   if(!live.some(key=>key.fingerprint===input.confirmFingerprint))throw new AppError('ssh_host_key_mismatch','확인한 지문이 서버가 지금 제시한 호스트 키와 다릅니다',409);
   if(consoleKeys.fingerprints.length&&!matches.some(item=>item.fingerprint===input.confirmFingerprint))throw new AppError('ssh_host_key_mismatch','확인한 지문이 VM 콘솔의 호스트 키와 다릅니다',409);
   fingerprint=input.confirmFingerprint;pinnedFrom=matches.length?'console':'owner';
  }else if(matches.length){fingerprint=matches[0]!.fingerprint;pinnedFrom='console';}
  else return {state:'needs_confirmation',reason:'VM 콘솔 출력에서 cloud-init의 호스트 키 지문을 찾지 못했습니다(부팅 직후이거나 콘솔 출력이 꺼져 있음). 아래 지문을 클라우드 콘솔의 직렬 출력이나 VM 안의 ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub 결과와 비교해 확인한 뒤 고정하세요. 잠시 후 다시 시도하면 콘솔에서 자동으로 읽을 수도 있습니다.',user,address,keys:live};
  const tracked=await this.trackTarget(account,driver,vm,'connect',who);
  const host=await this.options.ssh.register(owner,{target:sshTarget,alias:input.alias,label:input.label??vm.name+' ('+remoteVmProviderLabels[account.provider]+')',confirmFingerprint:fingerprint},{auth,byOwner:typeof who.owner==='string'});
  await this.options.db.sql`UPDATE cloud_resources SET ssh_host_id=${host.id} WHERE id=${tracked.ledgerId}`;
  await this.mutate(state=>{
   const existing=state.vms.find(item=>item.accountId===account.id&&item.vmId===target&&!item.deletedAt);
   if(existing){existing.sshHostId=host.id;existing.alias=host.alias;existing.loginUser=user;}
   else state.vms.push({accountId:account.id,vmId:target,name:vm.name,managed:false,createdAt:now(),deletedAt:null,loginUser:user,extras:{},sshHostId:host.id,alias:host.alias});
  });
  await this.audit('remote_vm.connected',{accountId:account.id,provider:account.provider,vmId:target,hostId:host.id,alias:host.alias,target:sshTarget,fingerprint,pinnedFrom,auth,...who});
  await this.settleHostKeys(account.id,target,host.alias,typeof who.confirmedBy==='string'?who.confirmedBy:typeof who.owner==='string'?'web':null);
  return {state:'connected',host:{id:host.id,alias:host.alias,fingerprint},pinnedFrom,user,address};
 }
 /** This host's public IPv4 as a /32 suggestion for the SSH rule: asked from AWS's checkip endpoint, else the browser's address when public. */
 async publicIp(owner:Principal,requestIp?:string){
  requireOwner(owner);
  const host=await this.hostCidr();if(host)return {cidr:host,source:'checkip.amazonaws.com (이 AgentOS 호스트의 공인 IP)'};
  if(requestIp&&isIP(requestIp)===4&&isPublicV4(requestIp))return {cidr:requestIp+'/32',source:'브라우저 접속 주소 (AgentOS 호스트와 다를 수 있음)'};
  return {cidr:null,source:'확인하지 못함: AgentOS 호스트의 공인 IP를 직접 입력하세요'};
 }

 /**
  * The SSH sources a new VM allows by default: this host's public IP /32 and, for OpenStack, the local source address of the route to the
  * Keystone host. A private route (VPN, company network) means the cloud may see yet another address (NAT): note says so.
  */
 private async defaultSshCidrs(account:StoredAccount):Promise<{cidrs:string[];note:string|null}>{
  const cidrs:string[]=[],host=await this.hostCidr();let note:string|null=null;
  if(account.provider==='openstack'&&account.settings.authUrl){
   let source:string|null=null;
   try{source=await(this.options.endpoints?.routeSource??localRouteSource)(new URL(account.settings.authUrl).hostname);}catch{/* unknown */}
   if(source&&isPrivateV4(source)){cidrs.push(...host?[host]:[],source+'/32');note=PRIVATE_PATH_NOTE+' 이 호스트가 OpenStack으로 가는 경로의 로컬 출발지: '+source+'.';}
   else{if(host)cidrs.push(host);if(source&&isPublicV4(source)&&!cidrs.includes(source+'/32'))cidrs.push(source+'/32');}
  }else if(host)cidrs.push(host);
  return {cidrs:[...new Set(cidrs)],note};
 }
 /** This AgentOS host's public IPv4 /32 (the default SSH rule), or null when it cannot be learned. */
 private async hostCidr():Promise<string|null>{
  const endpoint=this.options.endpoints?.checkIp===undefined?'https://checkip.amazonaws.com/':this.options.endpoints.checkIp;
  if(!endpoint)return null;
  try{const response=await cloudRequest(checkedBaseUrl(endpoint,this.options.allowInsecureLoopback===true,'공인 IP 확인').toString(),{method:'GET'},{fetch:this.options.fetch,timeoutMs:5000,maxBytes:256});const ip=response.text.trim();if(response.status===200&&isIP(ip)===4&&isPublicV4(ip))return ip+'/32';}catch{/* unknown */}
  return null;
 }

 /* ---------- agent (remote_vm tool) ---------- */
 private async pick(account?:string){
  const state=await this.read();
  const found=account?state.accounts.find(item=>item.id===account||item.label===account):state.accounts.length===1?state.accounts[0]:undefined;
  if(!found)throw new AppError('not_found',account?'클라우드 계정을 찾지 못했습니다: '+account:'계정이 여러 개입니다. account(이름 또는 ID)를 주세요: '+state.accounts.map(item=>item.label).join(', '),404);
  return found;
 }
 async agentList(account?:string){
  const state=await this.read(),targets=account?[await this.pick(account)]:state.accounts,aliases=await this.activeAliases();
  const out:{account:string;provider:string;vms?:RemoteVmView[];error?:string}[]=[];
  for(const item of targets.slice(0,10)){
   try{const records=new Map(state.vms.filter(vm=>vm.accountId===item.id).map(vm=>[vm.vmId,vm]));out.push({account:item.label,provider:item.provider,vms:(await(await this.driver(item)).list()).map(vm=>this.vmView(vm,records.get(vm.id),aliases,item))});}
   catch(error){out.push({account:item.label,provider:item.provider,error:error instanceof AppError?error.message:'조회 실패'});}
  }
  return out;
 }
 private async agentTarget(account:string|undefined,vm:string){
  const item=await this.pick(account),driver=await this.driver(item);
  const vms=await driver.list(),found=vms.find(entry=>entry.id===vm)??vms.find(entry=>entry.name===vm);
  if(!found)throw new AppError('not_found','VM을 찾지 못했습니다: '+vm,404);
  return {account:item,driver,vm:found};
 }
 async agentStatus(account:string|undefined,vm:string){const {account:item,vm:found}=await this.agentTarget(account,vm),record=(await this.read()).vms.find(entry=>entry.accountId===item.id&&entry.vmId===found.id);return {account:item.label,provider:item.provider,vm:this.vmView(found,record,await this.activeAliases(),item)};}
 /** Start/stop only VMs AgentOS created or connected; anything else stays with the owner. */
 async agentPower(actor:RemoteVmAgentActor,account:string|undefined,vm:string,action:'start'|'stop'){
  const {account:item,driver,vm:found}=await this.agentTarget(account,vm);
  const record=(await this.read()).vms.find(entry=>entry.accountId===item.id&&entry.vmId===found.id&&!entry.deletedAt);
  if(!record)throw new AppError('forbidden','이 VM은 AgentOS가 만들거나 연결한 VM이 아니라서 에이전트가 시작·정지할 수 없습니다. 소유자에게 요청하세요',403);
  const tracked=await this.trackTarget(item,driver,found,action,{requester:actor.id});await driver.power(found.id,action);
  await this.audit('remote_vm.power',{accountId:item.id,provider:item.provider,vmId:found.id,action,actor:{kind:actor.kind,id:actor.id}});
  return {account:item.label,vm:found.name,id:found.id,action,previousState:found.state,tracked};
 }
 /** What the agent may create in an account: images, sizes (narrowed to allowedSizes), networks, default SSH CIDR, limits. No secrets. */
 async agentOptions(account:string|undefined){
  const item=await this.pick(account),manage=manageOf(item),state=await this.read(),view=this.view(item,state);
  const base={account:item.label,provider:item.provider,agentManage:manage,agentCreated:view.agentCreated,created:view.created,maxCreated:item.maxCreated};
  if(!manage.enabled)return {...base,enabled:false as const};
  const options=await this.optionsOf(item),allowed=manage.allowedSizes;
  const sizes=allowed.length?[...options.sizes.filter(size=>allowed.includes(size.id)),...allowed.filter(id=>!options.sizes.some(size=>size.id===id)).map(id=>({id,description:'소유자가 허용한 크기'}))]:options.sizes;
  return {...base,enabled:true as const,images:options.images,sizes,networks:options.networks,defaultDiskGb:options.defaultDiskGb,notes:options.notes,loginUserNote:options.loginUserNote,...await this.defaultSshCidrs(item).then(found=>({defaultSshCidr:found.cidrs[0]??null,defaultSshCidrs:found.cidrs,sshNote:found.note}))};
 }
 /**
  * The agent creates a VM in an account whose agentManage is on (the owner's prior consent; no confirm). Name gets the agent- prefix,
  * sizes outside allowedSizes are refused, maxVms and maxCreated both apply, SSH defaults to this host's public IP /32. Then one connect
  * attempt (usually "booting" right after creation).
  */
 async agentCreate(ctx:RemoteVmAgentContext,raw:RemoteVmAgentCreateInput){
  const account=await this.pick(raw.account),manage=manageOf(account);
  if(!manage.enabled)throw disabled(account.label);
  const reason=raw.reason.trim();if(!reason)throw new AppError('invalid_input','reason(왜 이 VM이 필요한지)을 주세요',422);
  const name=raw.name.startsWith('tarsus-')||raw.name.startsWith(REMOTE_VM_AGENT_PREFIX)?raw.name:REMOTE_VM_AGENT_PREFIX+raw.name;
  const parsedName=RemoteVmName.safeParse(name);if(!parsedName.success)throw new AppError('invalid_input','VM 이름 '+name+': 영문 소문자로 시작하고 소문자·숫자·- 만 쓸 수 있습니다 (agent- 포함 최대 63자)',422);
  if(manage.allowedSizes.length&&!manage.allowedSizes.includes(raw.size))throw new AppError('remote_vm_agent_size','크기 '+raw.size+'는 이 계정에서 에이전트에게 허용되지 않았습니다. 허용된 크기: '+manage.allowedSizes.join(', '),403);
  if(raw.floatingIp&&!manage.allowFloatingIp)throw new AppError('remote_vm_agent_floating_disabled','계정 '+account.label+'에서는 에이전트의 플로팅 IP 연결이 꺼져 있습니다. 소유자나 Discord 관리자에게 켜 달라고 하거나(agentos_settings remoteVm.<계정 id>.agentManage의 allowFloatingIp, 또는 웹 콘솔 계정 카드) floatingIp 없이 만드세요',403);
  const detected=raw.sshCidr?{cidrs:[raw.sshCidr],note:null}:await this.defaultSshCidrs(account),sshCidr=detected.cidrs[0];
  if(!sshCidr)throw new AppError('invalid_input','이 호스트의 공인 IP를 확인하지 못했습니다. sshCidr(예: 이 호스트가 VM에 닿는 주소의 /32 또는 사설망 /24)를 직접 주세요',422);
  const parsed=RemoteVmCreateInput.safeParse({name:parsedName.data,environment:raw.environment,removalAt:raw.removalAt,image:raw.image,size:raw.size,sshCidr,...detected.cidrs.length>1?{extraSshCidrs:detected.cidrs.slice(1)}:{},...raw.diskGb!==undefined?{diskGb:raw.diskGb}:{},...raw.network?{network:raw.network}:{},...raw.userData?{userData:raw.userData}:{}});
  if(!parsed.success)throw new AppError('invalid_input',parsed.error.issues.map(issue=>issue.path.join('.')+': '+issue.message).join('; '),422);
  // Records of agent VMs deleted elsewhere must not hold the limit.
  try{await this.reconcile(account,await(await this.driver(account)).list());}catch{/* the create call reports a broken account */}
  const created=await this.createCore(account,parsed.data,{kind:'agent',ctx,reason,maxVms:manage.maxVms});
  if(raw.floatingIp)await this.mutate(state=>{const item=state.vms.find(entry=>entry.accountId===account.id&&entry.vmId===created.vm.id&&!entry.deletedAt);if(item){item.floatingIp=true;if(raw.floatingNetwork)item.floatingNetwork=raw.floatingNetwork;}});
  let connection:RemoteVmAgentConnectResult|{state:'failed';reason:string};
  try{connection=await this.agentConnectVm(ctx,account,created.vm.id);}catch(error){connection={state:'failed',reason:messageOf(error)};}
  return {account:account.label,provider:account.provider,vm:created.vm,tracked:created.tracked,connection,sshCidrs:[parsed.data.sshCidr,...parsed.data.extraSshCidrs??[]],sshNote:detected.note,floatingNote:raw.floatingIp&&account.provider!=='openstack'?'이 클라우드는 만들 때 공인 IP를 자동으로 붙이므로 플로팅 IP를 따로 붙이지 않습니다.':null,autoDeleteHours:manage.autoDeleteHours,agentCreated:(await this.agentCount(account.id)),maxVms:manage.maxVms};
 }
 private async agentCount(accountId:string){return (await this.read()).vms.filter(vm=>vm.accountId===accountId&&isAgentVm(vm)).length;}
 /** Retry the SSH registration of an agent VM (boot takes a while). */
 async agentConnect(ctx:RemoteVmAgentContext,account:string|undefined,vm:string){
  const {account:item,vm:found}=await this.agentTarget(account,vm);
  if(!manageOf(item).enabled)throw disabled(item.label);
  const record=(await this.read()).vms.find(entry=>entry.accountId===item.id&&entry.vmId===found.id&&!entry.deletedAt);
  if(!isAgentVm(record))throw new AppError('forbidden','이 VM은 에이전트가 만든 VM이 아닙니다. 소유자의 VM 연결은 웹 콘솔에서 소유자가 합니다',403);
  return {account:item.label,vm:found.name,id:found.id,connection:await this.agentConnectVm(ctx,item,found.id,found)};
 }
 /**
  * connected: the console's cloud-init host key matched the live keyscan and the VM is now an SSH host (alias returned);
  * needs_confirmation: no host key on the console yet: a request is kept and the owner or a Discord manager confirms the fingerprint
  *  (Discord card, discord-vm-hostkeys.ts, or the web console's connect), or a later retry finds the keys on the console;
  * booting: not running yet, no address yet, or SSH does not answer yet.
  */
 private async agentConnectVm(ctx:RemoteVmAgentContext,account:StoredAccount,vmId:string,known?:CloudVm,confirm?:{fingerprint:string;by:string}):Promise<RemoteVmAgentConnectResult>{
  const driver=await this.driver(account),vm=known??await driver.get(vmId);
  const record=(await this.read()).vms.find(entry=>entry.accountId===account.id&&entry.vmId===vm.id&&!entry.deletedAt),aliases=await this.activeAliases();
  if(record?.sshHostId&&record.alias&&aliases.has(record.alias)){await this.settleHostKeys(account.id,vm.id,record.alias,confirm?.by??null);return {state:'connected',host:{id:record.sshHostId,alias:record.alias,fingerprint:''},pinnedFrom:'console',user:record.loginUser??'',address:vm.publicIp??vm.privateIp??'',already:true};}
  if(vm.state!=='running')return {state:'booting',reason:'VM이 아직 실행 중이 아닙니다 (현재 '+(vm.rawState||vm.state)+'). 1~3분 뒤 connect로 다시 시도하세요'};
  const who={actor:{kind:ctx.actor.kind,id:ctx.actor.id},sessionId:ctx.sessionId,runId:ctx.runId??null,requester:ctx.requester,createdBy:'agent',...confirm?{confirmedBy:confirm.by}:{}};
  // Asked for at create: a floating IP once the VM runs (OpenStack; AWS/GCP already have a public address).
  let floatingAddress:string|undefined,floatingNote='';
  if(record?.floatingIp&&!vm.publicIp&&driver.attachFloatingIp){
   try{floatingAddress=(await this.attachCore(account,driver,vm,record,{network:record.floatingNetwork,track:true},agentWho(ctx))).address;}
   catch(error){floatingNote=' 플로팅 IP를 붙이지 못했습니다: '+messageOf(error)+' (attach_floating_ip로 다시 시도하세요)';}
  }
  const address=floatingAddress??vm.publicIp??vm.privateIp;
  if(!address||!SshHostName.safeParse(address).success)return {state:'booting',reason:'VM에 아직 IP가 없습니다. 잠시 뒤 다시 시도하세요'+(account.provider==='openstack'?' (외부에서 닿으려면 플로팅 IP가 필요할 수 있습니다: attach_floating_ip)':'')+floatingNote};
  let alias=vm.name.replace(/[^A-Za-z0-9_.-]+/g,'-').slice(0,63);
  if(aliases.has(alias))alias=alias.slice(0,54)+'-'+createHash('sha256').update(vm.id).digest('hex').slice(0,8);
  try{
   const result=await this.connectCore(internalPrincipal('agent:remote-vm:'+ctx.actor.id),account,driver,vm,{alias,label:vm.name+' ('+remoteVmProviderLabels[account.provider]+', 에이전트)',auth:'agentos-key',...floatingAddress?{address:floatingAddress}:{},...confirm?{confirmFingerprint:confirm.fingerprint}:{}},who);
   return result.state==='needs_confirmation'?await this.noteHostKey(ctx,account,vm,result):result;
  }catch(error){
   if(error instanceof AppError&&SSH_FAIL_CODES.has(error.code))return {state:'booting',reason:'SSH가 아직 응답하지 않습니다 ('+error.message+'). cloud-init이 끝나면(보통 1~3분) 다시 시도하세요. '+await this.connectHint(driver,vm,address,record,true)+floatingNote};
   throw error;
  }
 }
 /** Why SSH to the address may fail, in order of likelihood: only a private IP (needs a floating IP); closed port 22 (the security group's source CIDRs). */
 private async connectHint(driver:CloudDriver,vm:CloudVm,address:string,record:StoredVm|undefined,agent:boolean):Promise<string>{
  const parts:string[]=[];
  if(!vm.publicIp&&address===vm.privateIp)parts.push('힌트: 이 VM에는 사설 IP('+address+')만 있습니다. 이 호스트에서 그 사설망에 닿지 않으면 플로팅(외부) IP가 필요합니다 ('+(agent?'attach_floating_ip':'VM 카드의 "플로팅 IP 연결"')+').');
  let cidrs:string[]=[];
  if(record?.managed&&driver.sshCidrs){try{cidrs=await driver.sshCidrs(record.extras);}catch{/* unknown */}}
  parts.push('힌트: 포트 22가 닫혀 있다면 보안 그룹의 SSH 허용 CIDR'+(cidrs.length?'('+cidrs.join(', ')+')':'')+'에 이 호스트의 실제 출발지가 들어 있는지 확인하세요'+(record?.managed?' ('+(agent?'ssh_access':'VM 카드의 "SSH 허용 CIDR"')+'로 추가; 사내망·VPN·NAT를 거치면 공인 IP와 다른 주소로 보입니다).':'.'));
  return parts.join(' ');
 }

 /* ---------- floating IP and SSH sources ---------- */
 /**
  * Attaches a floating/public address. track: the address AgentOS allocates is remembered in the VM record and given back at delete
  * (agent); an owner's attach is never tracked, so deleting the VM leaves it allocated. An address that is already there is kept.
  */
 private async attachCore(account:StoredAccount,driver:CloudDriver,vm:CloudVm,record:StoredVm|undefined,options:{network?:string|undefined;track:boolean},who:Record<string,unknown>){
  if(!driver.attachFloatingIp)throw new AppError('invalid_input',remoteVmProviderLabels[account.provider]+'에서는 플로팅 IP를 붙일 수 없습니다',422);
  if(vm.state!=='running')throw new AppError('remote_vm_conflict','플로팅 IP는 실행 중인 VM에만 붙일 수 있습니다 (현재 '+(vm.rawState||vm.state)+')',409);
  if(vm.publicIp)return {address:vm.publicIp,already:true,allocated:false,tracked:false};
  const target=await this.trackTarget(account,driver,vm,'attach_address',who);
  const planAddress=async()=>{
   const [parent]=await this.options.db.sql`SELECT * FROM cloud_resources WHERE id=${target.ledgerId}`;
   return new CloudLedger(this.options.db).plan({provider:account.provider,account:account.id,kind:'floating_ip',name:cloudChildName(parent?.environment==='test'?testName(vm.name):vm.name,'-ip-'+randomUUID().slice(0,8)),purpose:parent?.purpose??'External VM address',parent:parent?.id,environment:parent?.environment??'production',region:account.settings.zone??account.settings.region,user:account.settings.username??account.settings.clientEmail,project:account.settings.projectId??account.settings.projectName??account.settings.project,domain:account.settings.userDomainName,...await driver.resourceScope?.(),network:options.network,requester:String(who.requester??who.owner??'owner'),session:typeof who.sessionId==='string'?who.sessionId:undefined,run:typeof who.runId==='string'?who.runId:undefined,removal:parent?.removal_at??undefined},true);
  };
  const result=await driver.attachFloatingIp(vm.id,{planAddress,network:options.network,extras:record?.managed?record.extras:undefined});
  // Observing an owner's idle address is not permission to release it (only extras from a fresh allocation grant that).
  if(!result.allocated&&result.providerId){
   const sql=this.options.db.sql,[known]=await sql`SELECT id FROM cloud_resources WHERE account_id=${account.id} AND kind='floating_ip' AND provider_id=${result.providerId} AND state<>'deleted' AND COALESCE(source,'')=${target.source??''} AND COALESCE(project,'')=${target.project??''}`;
   if(!known){const t=await this.ledger.plan({provider:account.provider,account:account.id,source:target.source,providerAccount:target.providerAccount,user:target.user,domain:target.domain,project:target.project,region:target.region,kind:'floating_ip',name:result.address,parent:target.ledgerId,environment:'production',purpose:'Existing address (reused, not owned)',requester:target.requester});await t.created(result.providerId);}
  }
  const tracked=options.track&&Object.keys(result.extras).length>0&&!!record;
  if(tracked)await this.mutate(state=>{const item=state.vms.find(entry=>entry.accountId===account.id&&entry.vmId===vm.id&&!entry.deletedAt);if(item)Object.assign(item.extras,result.extras);});
  await this.audit('remote_vm.floating_ip_attached',{accountId:account.id,provider:account.provider,vmId:vm.id,name:vm.name,address:result.address,allocated:result.allocated,reused:!result.allocated,releasedAtDelete:tracked,...who});
  return {address:result.address,already:false,allocated:result.allocated,tracked,receipt:{...target,addressId:result.providerId??null,address:result.address}};
 }
 private async detachCore(account:StoredAccount,driver:CloudDriver,vm:CloudVm,record:StoredVm|undefined,options:{release:boolean;any:boolean},who:Record<string,unknown>){
  if(!driver.detachFloatingIp)throw new AppError('invalid_input',remoteVmProviderLabels[account.provider]+'에서는 플로팅 IP를 뗄 수 없습니다',422);
  const receipt=await this.trackTarget(account,driver,vm,'detach_address',who);
  const result=await driver.detachFloatingIp(vm.id,record?.managed?record.extras:{},options);
  for(const releasedId of result.releasedIds??[])await this.options.db.sql`UPDATE cloud_resources SET delete_requested=1,state='deleting' WHERE account_id=${account.id} AND kind='floating_ip' AND provider_id=${releasedId} AND state<>'deleted' AND COALESCE(source,'')=${receipt.source??''} AND COALESCE(project,'')=${receipt.project??''}`;
  if(result.clearExtras.length)await this.mutate(state=>{const item=state.vms.find(entry=>entry.accountId===account.id&&entry.vmId===vm.id&&!entry.deletedAt);if(item)for(const key of result.clearExtras)delete item.extras[key];});
  await this.audit('remote_vm.floating_ip_detached',{accountId:account.id,provider:account.provider,vmId:vm.id,name:vm.name,address:result.address,released:result.released,...who});
  if(result.released)await this.audit('remote_vm.floating_ip_released',{accountId:account.id,provider:account.provider,vmId:vm.id,name:vm.name,address:result.address,via:'detach',...who});
  return {...result,receipt};
 }
 private async sshAccessCore(account:StoredAccount,driver:CloudDriver,vm:CloudVm,record:StoredVm|undefined,input:{cidr:string;mode:'add'|'replace'},who:Record<string,unknown>){
  if(!record?.managed||!driver.updateSshAccess)throw new AppError('forbidden','SSH 허용 CIDR은 AgentOS가 만든 VM(AgentOS가 만든 보안 그룹/방화벽)만 바꿉니다',403);
  const tracked=await this.trackTarget(account,driver,vm,'update_ssh',who);
  const rule=async(cidr:string)=>{
   const [parent]=await this.options.db.sql`SELECT environment,purpose,removal_at FROM cloud_resources WHERE id=${tracked.ledgerId}`;
   const [group]=await this.options.db.sql`SELECT id FROM cloud_resources WHERE parent_id=${tracked.ledgerId} AND kind='security_group' AND provider_id=${record.extras.securityGroupId??null} LIMIT 1`;
   return this.ledger.plan({kind:'other',subkind:'security_group_rule',name:(parent!.environment==='test'?testName(vm.name):vm.name)+'-ssh-'+cidr.replace(/[^a-z0-9]/g,'-'),environment:parent!.environment,purpose:parent!.purpose,removal:parent!.removal_at??undefined,parent:group?.id??tracked.ledgerId,provider:account.provider,account:account.id,source:tracked.source,project:tracked.project,region:tracked.region,user:tracked.user,domain:tracked.domain,providerAccount:tracked.providerAccount,requester:tracked.requester,session:typeof who.sessionId==='string'?who.sessionId:undefined,run:typeof who.runId==='string'?who.runId:undefined},true);
  };
  const cidr=sshCidrOf(input.cidr),result=await driver.updateSshAccess(record.extras,[cidr],input.mode,rule);
  await this.audit('remote_vm.ssh_access_changed',{accountId:account.id,provider:account.provider,vmId:vm.id,name:vm.name,mode:input.mode,cidr,before:result.before,after:result.after,...who});
  return {cidr,mode:input.mode,before:result.before,after:result.after,tracked};
 }
 /** Owner (web console): attach or detach a floating IP of any VM of the account; what the owner attaches is never given back at delete. */
 async floatingIp(owner:Principal,id:string,vmId:string,value:unknown){
  requireOwner(owner);const input=RemoteVmFloatingIpInput.parse(value),account=await this.account(id),driver=await this.driver(account),vm=await driver.get(vmIdOf(vmId));
  const record=(await this.read()).vms.find(item=>item.accountId===account.id&&item.vmId===vm.id&&!item.deletedAt),who={actor:'owner',owner:owner.id};
  if(input.action==='attach')return {action:'attach' as const,...await this.attachCore(account,driver,vm,record,{network:input.network,track:false},who)};
  const result=await this.detachCore(account,driver,vm,record,{release:input.release===true,any:true},who);
  return {action:'detach' as const,address:result.address,released:result.released,receipt:{...result.receipt,releasedIds:result.releasedIds??[]}};
 }
 /** Owner (web console): add to or replace the SSH sources of a VM AgentOS created. */
 async sshAccess(owner:Principal,id:string,vmId:string,value:unknown){
  requireOwner(owner);const input=RemoteVmSshAccessInput.parse(value),account=await this.account(id),driver=await this.driver(account),vm=await driver.get(vmIdOf(vmId));
  const record=(await this.read()).vms.find(item=>item.accountId===account.id&&item.vmId===vm.id&&!item.deletedAt);
  return this.sshAccessCore(account,driver,vm,record,input,{actor:'owner',owner:owner.id});
 }
 /** The agent attaches or detaches a floating IP of a VM it created (account must have agentManage on; attach also allowFloatingIp). */
 async agentFloatingIp(ctx:RemoteVmAgentContext,account:string|undefined,vm:string,input:{action:'attach'|'detach';release?:boolean|undefined;network?:string|undefined}){
  const {account:item,driver,vm:found}=await this.agentTarget(account,vm),manage=manageOf(item);
  if(!manage.enabled)throw disabled(item.label);
  const record=(await this.read()).vms.find(entry=>entry.accountId===item.id&&entry.vmId===found.id&&!entry.deletedAt);
  if(!isAgentVm(record))throw new AppError('forbidden','이 VM('+found.name+')은 에이전트가 만든 VM이 아니라서 플로팅 IP를 바꿀 수 없습니다. 소유자가 웹 콘솔에서 합니다',403);
  if(input.action==='attach'){
   if(!manage.allowFloatingIp)throw new AppError('remote_vm_agent_floating_disabled','계정 '+item.label+'에서는 에이전트의 플로팅 IP 연결이 꺼져 있습니다. 소유자나 Discord 관리자에게 켜 달라고 요청하세요(agentos_settings remoteVm.<계정 id>.agentManage의 allowFloatingIp, 또는 웹 콘솔 계정 카드)',403);
   return {account:item.label,vm:found.name,id:found.id,action:'attach' as const,...await this.attachCore(item,driver,found,record,{network:input.network,track:true},agentWho(ctx))};
  }
  const result=await this.detachCore(item,driver,found,record,{release:input.release===true,any:false},agentWho(ctx));
  return {account:item.label,vm:found.name,id:found.id,action:'detach' as const,address:result.address,released:result.released,receipt:{...result.receipt,releasedIds:result.releasedIds??[]}};
 }
 /** The agent changes the SSH sources of the security group it created for its own VM. */
 async agentSshAccess(ctx:RemoteVmAgentContext,account:string|undefined,vm:string,input:{cidr:string;mode:'add'|'replace'}){
  const {account:item,driver,vm:found}=await this.agentTarget(account,vm);
  if(!manageOf(item).enabled)throw disabled(item.label);
  const record=(await this.read()).vms.find(entry=>entry.accountId===item.id&&entry.vmId===found.id&&!entry.deletedAt);
  if(!isAgentVm(record))throw new AppError('forbidden','이 VM('+found.name+')은 에이전트가 만든 VM이 아니라서 SSH 허용 CIDR을 바꿀 수 없습니다. 소유자가 웹 콘솔에서 합니다',403);
  return {account:item.label,vm:found.name,id:found.id,...await this.sshAccessCore(item,driver,found,record,input,agentWho(ctx))};
 }
 /** The agent deletes a VM it created (local record createdBy=agent). VMs the owner created or only connected are refused. */
 async agentDelete(ctx:RemoteVmAgentContext,account:string|undefined,vm:string){
  const {account:item,driver,vm:found}=await this.agentTarget(account,vm);
  if(!manageOf(item).enabled)throw disabled(item.label);
  const record=(await this.read()).vms.find(entry=>entry.accountId===item.id&&entry.vmId===found.id&&!entry.deletedAt);
  if(!isAgentVm(record))throw new AppError('forbidden','이 VM('+found.name+')은 에이전트가 만든 VM이 아니라서 지울 수 없습니다. '+(record?.managed?'소유자가 만든 VM입니다.':record?'소유자가 연결한 VM입니다.':'AgentOS가 만든 VM이 아닙니다.')+' 삭제는 소유자가 웹 콘솔에서 합니다',403);
  const result=await this.removeCore(item,driver,found,{kind:'agent',ctx});
  return {account:item.label,vm:found.name,...result};
 }

 /* ---------- host key confirmations (needs_confirmation of agent VMs) ---------- */
 /**
  * An agent's connect found no host key on the VM's console: the fingerprints the live server presents are kept as a request the owner
  * (web console "연결") or a Discord manager (discord-vm-hostkeys.ts) confirms. The same keys again reuse the request; keys a manager
  * rejected are refused until the request expires (24 h), so the agent cannot ask again and again.
  */
 private async noteHostKey(ctx:RemoteVmAgentContext,account:StoredAccount,vm:CloudVm,result:Extract<RemoteVmConnectResult,{state:'needs_confirmation'}>):Promise<RemoteVmAgentConnectResult>{
  const at=now();
  const noted=await this.mutateKeys(items=>{
   const same=items.filter(item=>item.accountId===account.id&&item.vmId===vm.id&&item.expiresAt>at);
   const rejected=same.find(item=>item.state==='rejected'&&sameKeys(item.keys,result.keys));
   if(rejected)return {request:rejected,created:false};
   const pending=same.find(item=>item.state==='pending');
   if(pending&&sameKeys(pending.keys,result.keys)){pending.address=result.address;pending.user=result.user;return {request:pending,created:false};}
   if(pending){pending.state='expired';pending.resolvedAt=at;pending.error='서버가 다른 호스트 키를 제시해 새 요청으로 바꿨습니다';}
   const request:RemoteVmHostKeyRequest={id:randomUUID(),accountId:account.id,account:account.label,provider:account.provider,vmId:vm.id,vmName:vm.name,address:result.address,user:result.user,keys:result.keys.slice(0,10),reason:result.reason.slice(0,2000),
    actor:{kind:ctx.actor.kind,id:ctx.actor.id},sessionId:ctx.sessionId||null,runId:ctx.runId??null,requester:ctx.requester.slice(0,300),state:'pending',createdAt:at,expiresAt:new Date(Date.parse(at)+HOST_KEY_TTL).toISOString(),resolvedAt:null,decidedBy:null,alias:null,error:null};
   items.push(request);return {request,created:true};
  });
  const request=noted.request;
  if(request.state==='rejected')throw new AppError('remote_vm_host_key_rejected','소유자(또는 Discord 관리자)가 이 VM이 제시한 호스트 키를 거부했습니다'+(request.error?' ('+request.error+')':'')+'. 다시 연결을 시도하지 말고 요청자에게 알리세요. VM이 필요 없으면 delete로 지우세요',409);
  if(noted.created)await this.audit('remote_vm.host_key_requested',{requestId:request.id,accountId:account.id,provider:account.provider,vmId:vm.id,name:vm.name,address:request.address,fingerprints:request.keys.map(key=>key.fingerprint),...agentWho(ctx)});
  return {...result,reason:result.reason+' 확인 요청 #'+request.id.slice(0,8)+'을(를) Discord 관리자에게 카드로 보냈습니다(웹 콘솔 → 원격 VM → 연결에서도 확인할 수 있습니다).'};
 }
 /** A registration happened (console keys, the owner's connect or a confirmation): pending requests of that VM are done. */
 private async settleHostKeys(accountId:string,vmId:string,alias:string,by:string|null){
  const keys=await this.readKeys().catch(()=>null);
  if(!keys?.items.some(item=>item.accountId===accountId&&item.vmId===vmId&&item.state==='pending'))return;
  await this.mutateKeys(items=>{const at=now();for(const item of items)if(item.accountId===accountId&&item.vmId===vmId&&item.state==='pending'){item.state='connected';item.resolvedAt=at;item.alias=alias;item.decidedBy=by;}}).catch(()=>undefined);
 }
 /** Every request kept (pending ones first), with whether the VM is gone and when it is deleted automatically. Read only; no secrets. */
 async hostKeyRequests():Promise<RemoteVmHostKeyView[]>{
  const [keys,state]=await Promise.all([this.readKeys(),this.read()]),at=now();
  return keys.items.map(item=>{
   const record=state.vms.find(vm=>vm.accountId===item.accountId&&vm.vmId===item.vmId&&!vm.deletedAt),account=state.accounts.find(entry=>entry.id===item.accountId);
   const manage=account?manageOf(account):null,hours=manage?.enabled?manage.autoDeleteHours:null;
   return {...item,keys:item.keys.map(key=>({...key})),actor:{...item.actor},state:item.state==='pending'&&item.expiresAt<=at?'expired' as const:item.state,vmDeleted:!record||!account,autoDeleteAt:record&&hours&&isAgentVm(record)?new Date(Date.parse(record.createdAt)+hours*3600_000).toISOString():null};
  });
 }
 /**
  * The owner or a Discord manager confirms the fingerprint of a pending request (`by` names them for the audit, e.g. "discord:<id>").
  * Exactly the agent's connect runs again with that fingerprint: SshHostService re-scans the live server and pins it only if the server
  * still presents it (and the console, once it shows keys, agrees). Not answering yet: the request stays pending.
  */
 async confirmHostKey(by:string,id:string,fingerprint?:string){
  const request=(await this.readKeys()).items.find(item=>item.id===z.uuid().parse(id));
  if(!request)throw new AppError('not_found','호스트 키 확인 요청을 찾지 못했습니다',404);
  if(request.state!=='pending'||request.expiresAt<=now())throw new AppError('stale_approval','이미 처리되었거나 만료된 요청입니다',409);
  const chosen=fingerprint??preferredHostKey(request.keys).fingerprint;
  if(!request.keys.some(key=>key.fingerprint===chosen))throw new AppError('invalid_input','이 요청에 없는 지문입니다',422);
  const fail=async(message:string)=>{await this.mutateKeys(items=>{const item=items.find(entry=>entry.id===request.id);if(item?.state==='pending'){item.state='failed';item.resolvedAt=now();item.decidedBy=by;item.error=message.slice(0,1000);}});return new AppError('remote_vm_host_key_failed',message,409);};
  const state=await this.read(),account=state.accounts.find(item=>item.id===request.accountId);
  if(!account)throw await fail('클라우드 계정이 제거되었습니다');
  const record=state.vms.find(item=>item.accountId===account.id&&item.vmId===request.vmId&&!item.deletedAt);
  if(!isAgentVm(record))throw await fail('VM이 삭제되었거나 에이전트가 만든 VM이 아닙니다');
  let vm:CloudVm;
  try{vm=await(await this.driver(account)).get(request.vmId);}catch(error){if(gone(error))throw await fail('클라우드에 VM이 없습니다');throw error;}
  const ctx:RemoteVmAgentContext={actor:request.actor,sessionId:request.sessionId??'',...request.runId?{runId:request.runId}:{},requester:request.requester};
  let result:RemoteVmAgentConnectResult;
  try{result=await this.agentConnectVm(ctx,account,vm.id,vm,{fingerprint:chosen,by});}
  catch(error){if(error instanceof AppError&&error.code==='ssh_host_key_mismatch')throw await fail(error.message);throw error;}
  if(result.state!=='connected')throw new AppError('remote_vm_not_ready','VM이 지금은 연결할 수 없습니다: '+result.reason+' 잠시 뒤 다시 확인하세요(요청은 그대로 남아 있습니다)',409);
  await this.audit('remote_vm.host_key_confirmed',{requestId:request.id,accountId:account.id,vmId:vm.id,name:vm.name,fingerprint:chosen,alias:result.host.alias,by});
  return {state:'connected' as const,alias:result.host.alias,fingerprint:chosen};
 }
 /** The owner or a Discord manager refuses the keys: nothing is registered and the agent's next connect with the same keys is refused. */
 async rejectHostKey(by:string,id:string,reason?:string){
  const request=await this.mutateKeys(items=>{
   const item=items.find(entry=>entry.id===z.uuid().parse(id));
   if(!item)throw new AppError('not_found','호스트 키 확인 요청을 찾지 못했습니다',404);
   if(item.state!=='pending'||item.expiresAt<=now())throw new AppError('stale_approval','이미 처리되었거나 만료된 요청입니다',409);
   item.state='rejected';item.resolvedAt=now();item.decidedBy=by;item.error=reason?'사유: '+reason.slice(0,500):null;return {...item};
  });
  await this.audit('remote_vm.host_key_rejected',{requestId:request.id,accountId:request.accountId,vmId:request.vmId,name:request.vmName,by,...reason?{reason:reason.slice(0,500)}:{}});
  return {state:'rejected' as const};
 }
 /** Agent VM management of every account (the agentos_settings rows, remote-vm-settings.ts). No secrets. */
 async agentManageAccounts(){const state=await this.read();return state.accounts.map(account=>({id:account.id,label:account.label,provider:account.provider,agentManage:manageOf(account),agentCreated:this.view(account,state).agentCreated}));}

 /* ---------- automatic deletion of old agent VMs ---------- */
 /**
  * Deletes agent VMs older than their account's autoDeleteHours (accounts with agent VM management on). A VM the cloud no longer has is
  * just marked deleted. Failures are audited and retried at the next sweep. `at` is injectable for tests.
  */
 async sweepAgentVms(at:Date=new Date()){
  const state=await this.read(),results:{account:string;vmId:string;name:string;outcome:'deleted'|'gone'|'failed';error?:string}[]=[];
  for(const account of state.accounts){
   const manage=manageOf(account),hours=manage.autoDeleteHours;if(!manage.enabled||!hours)continue;
   const due=state.vms.filter(vm=>vm.accountId===account.id&&isAgentVm(vm)&&Date.parse(vm.createdAt)+hours*3600_000<=at.getTime());
   for(const record of due){
    try{
     const driver=await this.driver(account);let vm:CloudVm|null=null;
     try{vm=await driver.get(record.vmId);}catch(error){if(!gone(error))throw error;}
     if(!vm||vm.state==='terminated'){
      await this.mutate(next=>{const item=next.vms.find(entry=>entry.accountId===account.id&&entry.vmId===record.vmId&&!entry.deletedAt);if(item)item.deletedAt=now();});
      await this.audit('remote_vm.auto_deleted',{accountId:account.id,provider:account.provider,vmId:record.vmId,name:record.name,alreadyGone:true,autoDeleteHours:hours});
      results.push({account:account.label,vmId:record.vmId,name:record.name,outcome:'gone'});continue;
     }
     await this.removeCore(account,driver,vm,{kind:'auto',hours});
     results.push({account:account.label,vmId:record.vmId,name:record.name,outcome:'deleted'});
    }catch(error){
     this.drivers.delete(account.id);
     await this.audit('remote_vm.auto_delete_failed',{accountId:account.id,provider:account.provider,vmId:record.vmId,name:record.name,autoDeleteHours:hours,error:messageOf(error)}).catch(()=>undefined);
     results.push({account:account.label,vmId:record.vmId,name:record.name,outcome:'failed',error:messageOf(error)});
    }
   }
  }
  return results;
 }
 /** Never resolve references or contact a provider merely to screen free-form fields. Compare the configured secret values,
  * and ask already-loaded drivers to compare resolved values privately; only a generic refusal can escape this boundary. */
 async checkLedgerInput(value:unknown){
  const strings:string[]=[];const visit=(v:unknown)=>{if(typeof v==='string')strings.push(v);else if(Array.isArray(v))v.forEach(visit);else if(v&&typeof v==='object')Object.values(v).forEach(visit);};visit(value);
  const joined=strings.join('\n'),exact=new Set(strings);
  const matches=(secret:string)=>!!secret&&(secret.length<4?exact.has(secret):joined.includes(secret));
  for(const account of (await this.read()).accounts){
   const found=Object.values(account.secrets).some(secret=>matches(secret));
   const driver=this.drivers.get(account.id)?.driver;
   if(found||driver?.containsSecret?.(joined))throw new AppError('invalid_input','원장에 인증 정보를 기록할 수 없습니다',422);
   const raw=account.secrets.serviceAccountKey;if(raw?.startsWith('{')){let key:unknown;try{key=JSON.parse(raw);}catch{/* A reference, not JSON. */}
    if(key&&typeof key==='object'&&'private_key' in key&&typeof key.private_key==='string'&&matches(key.private_key))throw new AppError('invalid_input','원장에 인증 정보를 기록할 수 없습니다',422);}
  }
 }
 get ledger(){return new CloudLedger(this.options.db);}
 async monitorResources(){
  const holder=randomUUID(),sql=this.options.db.sql,at=Date.now();
  const [lease]=await sql`INSERT INTO cloud_resource_monitor_lease(id,holder,expires_at) VALUES(1,${holder},${at+3600000}) ON CONFLICT(id) DO UPDATE SET holder=excluded.holder,expires_at=excluded.expires_at WHERE cloud_resource_monitor_lease.expires_at<${at} RETURNING id`;
  if(!lease)return;
  try{
  const accounts=(await this.read()).accounts.filter(a=>Object.values(a.secrets).some(Boolean));
  for(const account of accounts){try{await inspectInstances(this.ledger,account,()=>this.driver(account));}catch{
   await sql`UPDATE cloud_resources SET state='unknown' WHERE account_id=${account.id} AND provider=${account.provider} AND state<>'deleted'`;
  }}
  await this.options.db.sql`UPDATE cloud_resources SET state='unknown' WHERE state NOT IN ('deleted','unknown') AND (provider || ':' || account_id) NOT IN ${this.options.db.sql(accounts.length?accounts.map(a=>a.provider+':'+a.id):[''])}`;
  if(this.options.notifyOwner)await digest(this.ledger,this.options.notifyOwner,async(sql,summary)=>{await appendEvent(sql,{type:'cloud_resources.digest',payload:{...summary}});});
  }finally{await sql`DELETE FROM cloud_resource_monitor_lease WHERE id=1 AND holder=${holder}`;}
 }
 /** Hourly sweep inside Control (first one a minute after start); timers never keep the process alive. */
 startAutoDelete(options:{intervalMs?:number;firstMs?:number}={}){
  if(this.timers.length)return;
  const tick=()=>{if(this.sweeping)return;this.sweeping=true;void this.sweepAgentVms().catch(()=>undefined).then(()=>this.noticeCredentialExpiry()).catch(()=>undefined).then(()=>this.monitorResources()).catch(()=>undefined).finally(()=>{this.sweeping=false;});};
  this.timers.push(setTimeout(tick,options.firstMs??AUTO_DELETE_FIRST),setInterval(tick,options.intervalMs??AUTO_DELETE_INTERVAL));
  for(const timer of this.timers)timer.unref();
 }
 stopAutoDelete(){for(const timer of this.timers){clearTimeout(timer);clearInterval(timer);}this.timers=[];}
}
/** The cloud says the VM does not exist (GCP/OpenStack 404, EC2 InvalidInstanceID.NotFound). */
function gone(error:unknown){return error instanceof AppError&&(error.code==='not_found'||(error.details as {cloudCode?:string}|undefined)?.cloudCode==='InvalidInstanceID.NotFound');}
function publicSettings(account:StoredAccount){const out:Record<string,string>={};for(const key of SETTING_FIELDS[account.provider])if(account.settings[key])out[key]=account.settings[key]!;return out;}
function isPublicV4(ip:string){
 const [a,b]=ip.split('.').map(Number) as [number,number];
 return !(a===10||a===127||a===0||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127);
}
