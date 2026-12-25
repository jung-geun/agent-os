import {randomUUID} from 'node:crypto';
import {mkdir,chmod,readFile,rename,writeFile,unlink} from 'node:fs/promises';
import {constants} from 'node:fs';
import {open,readdir} from 'node:fs/promises';
import {AgentSshIdentity,AUTHORIZE_SCRIPT} from './ssh-identity.ts';
import {SshAgentLocator,describeAgentSource,describeRejection,type SshAgentLocation} from './ssh-agent-socket.ts';
import {homedir} from 'node:os';
import {join} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {payloadHash,requireOwner} from '@agent-os/contracts/security';
import {ShellActor} from '@agent-os/contracts/shell';
import {SshExecInput,SshHostConfiguration,SshHostName,SshHostRegisterInput,SshHostRemoveInput,SshHostScanInput,SshPort,SshUser} from '@agent-os/contracts/remote-hosts';
import {appendEvent,type Database,type Sql} from '@agent-os/db';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {hostPolicy} from './host-approval-policy.ts';
import {requestHeaders} from './settings.ts';
import {SshGrants,connectionOff,connectionStateUnreadable,withSignal} from './ssh-grants.ts';
import {SSH_ADD,SSH_AGENT_REQUIRED,SSH_BINARY,SSH_CONFIG_LIMITS,SSH_KEYGEN,SSH_KEYSCAN,knownHostsLine,knownHostsName,parseHostKeys,parseSshConfig,parseSshG,runProcess,sshEnvironment,sshExecArgv,sshFailure,withPinnedKnownHosts,type SshConfigSource} from '../../host-bridge/src/ssh.ts';

/**
 * The on/off switches of the registered servers (설정 › SSH 연결): `{version:1,off:{<host id>:<since>}}`. A server without an entry is on —
 * registrations made before there was a switch keep exactly the agent access they had. Kept out of the database rows so an older AgentOS
 * still reads those after a rollback (it has no switch: a server switched off here is reachable again there).
 */
export const SSH_SWITCHES_FILE='ssh-switches.json';
const SwitchesFile=z.object({version:z.literal(1),off:z.record(z.uuid(),z.string().max(40))});
export interface SshSwitchStore {get(name:string):Promise<string|undefined>;setAtomic(name:string,value:string):Promise<void>}
export interface SshHostOptions {/** Private store with the switches; without one every registered server is on (tests). */store?:SshSwitchStore;privateDir:string;home?:string;env?:NodeJS.ProcessEnv;run?:typeof runProcess;config?:SshConfigSource;identity?:AgentSshIdentity;/** Finds the host user's ssh-agent when SSH_AUTH_SOCK is missing from Control's environment. */agent?:Pick<SshAgentLocator,'locate'|'invalidate'>}
/** How a control-side connection authenticates: the host user's own ssh-agent/keys, or AgentOS's own generated identity only. */
export const SshAuth=z.enum(['host-user','agentos-key']);
export type SshAuth=z.infer<typeof SshAuth>;
export type SshStage={id:'ssh'|'docker'|'api';state:'ok'|'failed'|'skipped';detail:string};
const DOCKER_PROBE=['docker','version','--format','{{.Server.Version}}'];
/** Remote `docker version` diagnostics after the SSH session itself succeeded; remote text is classified, never echoed. */
function dockerProbeFailure(code:number|null,output:string):string{
 if(code===127||/command not found|docker: not found|No such file or directory/i.test(output))return '원격 서버의 비대화형 셸 PATH에서 docker 명령을 찾지 못했습니다. Docker를 설치하거나 PATH를 확인하세요.';
 if(/permission denied.*docker\.sock|docker\.sock.*permission denied/is.test(output))return '원격 사용자에게 Docker 소켓 권한이 없습니다. 이 사용자를 docker 그룹에 추가하거나 rootless Docker를 사용하세요.';
 if(/Cannot connect to the Docker daemon|Is the docker daemon running/i.test(output))return '원격 서버의 Docker 데몬이 실행 중이 아닙니다.';
 return '원격 docker version이 실패했습니다 (종료 코드 '+String(code)+').';
}
export interface SshAgentAuthority {actor:{kind:'main';id:string};/** Authenticated source identity (connection + credential hash), never model input. */binding:string;assertCurrent():Promise<void>}
const TEST_ARGV=['uname','-sm'];
/** The requested auth, else the host's own (remote VMs use AgentOS's key), else the host user's keys. */
const authInput=(value:unknown,config?:SshHostConfiguration):SshAuth=>z.object({auth:SshAuth.optional()}).strict().parse(value??{}).auth??config?.auth??'host-user';
/** Reads only regular files, bounded, without following FIFOs or devices. Never used for key files. */
const fileSource:SshConfigSource={
 read:async path=>{try{const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK);try{if(!(await file.stat()).isFile())return undefined;const buffer=Buffer.alloc(SSH_CONFIG_LIMITS.bytes+1),{bytesRead}=await file.read(buffer,0,buffer.length,0);return buffer.toString('utf8',0,bytesRead);}finally{await file.close();}}catch{return undefined;}},
 list:async directory=>{try{return await readdir(directory);}catch{return [];}},
};
/** Read-only comparison against concrete registered aliases. An incomplete scan proves nothing. No ssh, key scan, or process spawn. */
export async function configuredHostAliases(home=homedir(),source:SshConfigSource=fileSource):Promise<ReadonlySet<string>|null>{
 let complete=true;
 try{
  const listing=await parseSshConfig({read:async path=>{const text=await source.read(path);if(text===undefined)complete=false;return text;},
   list:async path=>{const names=await source.list(path);if(!names.length)complete=false;return names;}},home);
  return complete&&!listing.truncated&&!listing.warnings.length?new Set(listing.aliases.map(item=>item.alias)):null;
 }catch{return null;}
}
const publicHost=(row:Record<string,unknown>)=>{const config=SshHostConfiguration.parse(row.configuration);return {id:String(row.id),alias:config.alias,label:config.label,user:config.user,host:config.host,port:config.port,source:config.source,hostKey:{type:config.hostKey.type,fingerprint:config.hostKey.fingerprint},auth:config.auth??'host-user',revision:Number(row.revision),createdAt:row.created_at};};

/**
 * Owner-approved SSH hosts. Agent executions use the host user's own ssh-agent/keys; owner-console Docker connections may instead use
 * AgentOS's own generated identity. Never reads the user's private keys, never returns any private key, never asks for or stores passwords.
 */
export class SshHostService{
 private readonly home:string;private readonly env:NodeJS.ProcessEnv;private readonly run:typeof runProcess;private readonly source:SshConfigSource;private readonly agent:Pick<SshAgentLocator,'locate'|'invalidate'>;private probes=0;
 private readonly grants=new SshGrants();private readonly closers=new Set<(id:string)=>void>();private readonly forcedOff=new Set<string>();private switchesSeen=false;private switching:Promise<unknown>=Promise.resolve();private timer:NodeJS.Timeout|undefined;
 /** The owner's own key for a server of this alias (dev-hosts.ts typed-in connections); null: the usual keys. */
 keyFile:(alias:string)=>Promise<string|null>=async()=>null;
 /** Whether host:port belongs to a connection that is switched off elsewhere (dev-hosts.ts), so agents cannot register it anew. */
 offElsewhere:(host:string,port:number)=>Promise<boolean>=async()=>false;
 /** The development computers' state cannot be read: the one list of connections counts as off altogether. */
 unreadableElsewhere:()=>boolean=()=>false;
 /** Whether the connection of this name is stopped for a changed host key (dev-hosts.ts): one name, one state. */
 blockedElsewhere:(alias:string)=>boolean=()=>false;
 private closing=false;private readonly active=new Set<{controller:AbortController;done:Promise<unknown>}>();
 constructor(readonly db:Database,readonly options:SshHostOptions){this.home=options.home??homedir();this.env=options.env??process.env;this.run=options.run??runProcess;this.source=options.config??fileSource;this.agent=options.agent??new SshAgentLocator({home:this.home,env:this.env,run:this.run});}
 private get knownHostsDir(){return join(this.options.privateDir,'ssh-known-hosts');}
 private get pinnedDir(){return join(this.options.privateDir,'ssh-pinned-hosts');}
 private get identityStore(){if(!this.options.identity)throw new AppError('runtime_unavailable','AgentOS SSH 키 저장소가 구성되지 않았습니다',503);return this.options.identity;}
 /** Stable per-host pinned known_hosts for long-lived/pooled sessions (ssh may re-read it on every respawn); rewritten atomically only when it differs. */
 private async pinnedFile(id:string,config:SshHostConfiguration){
  await mkdir(this.pinnedDir,{recursive:true,mode:0o700});await chmod(this.pinnedDir,0o700);
  const path=join(this.pinnedDir,z.uuid().parse(id)+'.known_hosts'),line=knownHostsLine(config);
  if(await readFile(path,'utf8').catch(()=>null)!==line){const temp=path+'.'+randomUUID()+'.tmp';await writeFile(temp,line,{mode:0o600,flag:'wx'});await rename(temp,path);}
  return path;
 }
 private async authOptions(auth:SshAuth){return auth==='agentos-key'?{identityFile:await this.identityStore.identityFile()}:{};}
 // -- on/off
 /** Ids of the servers that are off; null when that cannot be read (then none may be used). */
 async offHosts():Promise<ReadonlySet<string>|null>{
  if(!this.options.store)return new Set(this.forcedOff);
  try{
   const text=await this.options.store.get(SSH_SWITCHES_FILE);
   if(typeof text!=='string')return this.switchesSeen?null:new Set(this.forcedOff);
   this.switchesSeen=true;return new Set([...Object.keys(SwitchesFile.parse(JSON.parse(text)).off),...this.forcedOff]);
  }catch{return null;}
 }
 /** Every use of a server except the owner's own connection test and key installation. The signal ends the use when it is switched off. */
 async allowed(id:string,label:string,alias?:string):Promise<AbortSignal>{
  if(alias&&this.blockedElsewhere(alias))throw new AppError('ssh_host_key_mismatch','SSH 연결 "'+label+'"은(는) 호스트 키가 바뀌어 멈췄습니다. 소유자가 설정 › SSH 연결에서 확인해야 합니다. 다른 방법으로 접속하지 마세요.',409);
  const signal=this.grants.signal(id),off=this.unreadableElsewhere()?null:await this.offHosts();
  if(off===null||off.has(id)){const reason=off===null?connectionStateUnreadable():connectionOff(label);this.grants.revoke(id,reason);throw reason;}
  signal.throwIfAborted();return signal;
 }
 onOff(close:(id:string)=>void){this.closers.add(close);}
 private end(id:string,reason:Error){this.grants.revoke(id,reason);for(const close of this.closers)close(id);}
 async setEnabled(owner:Principal,id:string,enabled:boolean){
  requireOwner(owner);const row=await this.find(this.db.sql,{id}),config=SshHostConfiguration.parse(row.configuration),store=this.options.store;
  if(!store)throw new AppError('service_unavailable','SSH 연결 스위치 저장소가 구성되지 않았습니다',503);
  if(!enabled){this.forcedOff.add(id);this.end(id,connectionOff(config.label));}
  const write=async()=>{
   const current=await this.offHosts();if(current===null)throw connectionStateUnreadable();
   const text=await store.get(SSH_SWITCHES_FILE),off=typeof text==='string'?{...SwitchesFile.parse(JSON.parse(text)).off}:{};
   if(enabled)delete off[id];else off[id]??=new Date().toISOString();
   await store.setAtomic(SSH_SWITCHES_FILE,JSON.stringify({version:1,off}));this.switchesSeen=true;this.forcedOff.delete(id);
  };
  const next=this.switching.then(write,write);this.switching=next.catch(()=>{});await next;
  // Approvals given while it was on do not come back to life when it is switched on again.
  if(!enabled)await this.revokeApprovals(this.db.sql,id);
  await appendEvent(this.db.sql,{type:enabled?'ssh.host_enabled':'ssh.host_disabled',payload:{hostId:id,alias:config.alias,owner:owner.id}});
 }
 private async revokeApprovals(sql:Sql,id:string){
  await sql`UPDATE approvals SET state='revoked' WHERE resource_id=${id} AND state IN ('pending','approved')`;
  await sql`UPDATE agent_host_approvals SET state='expired',resolved_at=COALESCE(resolved_at,now()) WHERE execution_kind='ssh-retry' AND body->>'hostId'=${id} AND state IN ('pending','approved')`;
 }
 /** Another AgentOS generation may have written the switches: what runs here over a server that is off now ends. */
 async reconcile(){const ids=this.grants.keys();if(!ids.length)return;const off=this.unreadableElsewhere()?null:await this.offHosts();for(const id of ids)if(off===null||off.has(id))this.end(id,off===null?connectionStateUnreadable():connectionOff(id));}
 watch(intervalMs=2000){clearInterval(this.timer);this.timer=setInterval(()=>void this.reconcile(),intervalMs);this.timer.unref();}
 /** Key and environment of a connection: the owner's key for this alias alone, else `auth` as before. */
 private async access(config:SshHostConfiguration,auth:SshAuth):Promise<{extra:{identityFile?:string};env:Record<string,string>}>{
  const own=auth===(config.auth??SshAuth.options[0])?await this.keyFile(config.alias):null;
  return own?{extra:{identityFile:own},env:sshEnvironment(false,this.env)}:{extra:await this.authOptions(auth),env:await this.authEnv(auth)};
 }
 /** Control's environment with the located ssh-agent socket (explicit SSH_AUTH_SOCK, or one discovered and verified at runtime). */
 private async agentEnv():Promise<{env:NodeJS.ProcessEnv;location:SshAgentLocation}>{const location=await this.agent.locate(),{SSH_AUTH_SOCK:_stale,...rest}=this.env;return {env:location.socket?{...rest,SSH_AUTH_SOCK:location.socket}:rest,location};}
 private async hostUserEnv(){return sshEnvironment(true,(await this.agentEnv()).env);}
 private async authEnv(auth:SshAuth){return auth==='host-user'?this.hostUserEnv():sshEnvironment(false,this.env);}
 private authFailure(auth:SshAuth,failure:{code:string;message:string}){return failure.code==='ssh_auth_failed'&&auth==='agentos-key'?{...failure,message:'AgentOS 공개 키 인증이 거부되었습니다. 원격 사용자의 ~/.ssh/authorized_keys에 AgentOS 공개 키가 설치되어 있는지 확인하세요.'}:failure;}
 private async bounded<T>(work:()=>Promise<T>):Promise<T>{if(this.probes>=2)throw new AppError('revision_conflict','다른 SSH 확인이 진행 중입니다. 잠시 후 다시 시도하세요',409);this.probes++;try{return await work();}finally{this.probes--;}}
 /** Every control-side ssh run is abortable and joined by close(); new runs are refused once shutdown begins. */
 private async tracked<T>(signal:AbortSignal|undefined,work:(signal:AbortSignal)=>Promise<T>):Promise<T>{
  if(this.closing)throw new AppError('runtime_unavailable','AgentOS가 종료 중이라 SSH를 시작하지 않았습니다',503);
  const controller=new AbortController(),done=work(signal?AbortSignal.any([signal,controller.signal]):controller.signal),entry={controller,done:done.catch(()=>{})};
  this.active.add(entry);try{return await done;}finally{this.active.delete(entry);}
 }
 /** Aborts in-flight ssh process groups (recorded as uncertain) and waits until their audit is written. */
 async close(){this.closing=true;clearInterval(this.timer);const entries=[...this.active];for(const entry of entries)entry.controller.abort(new Error('AgentOS control shutdown'));await Promise.all(entries.map(entry=>entry.done));}
 private async rows(sql:Sql=this.db.sql){return sql`SELECT * FROM host_resources WHERE kind='ssh' AND revoked_at IS NULL ORDER BY created_at`;}
 private async find(sql:Sql,where:{id?:string;alias?:string}){const [row]=where.id?await sql`SELECT * FROM host_resources WHERE id=${z.uuid().parse(where.id)} AND kind='ssh' AND revoked_at IS NULL`:await sql`SELECT * FROM host_resources WHERE kind='ssh' AND configuration->>'alias'=${where.alias!} AND revoked_at IS NULL`;if(!row)throw new AppError('ssh_host_not_found','소유자가 승인한 SSH 서버를 찾을 수 없습니다',404);return row;}
 /** ssh-agent fingerprints only; identity comments (which can contain paths) are dropped. */
 async agentStatus(){
  const {env,location}=await this.agentEnv(),found=location.socket?{source:location.source,socket:location.socket}:{source:null,socket:null};
  const tried=location.rejected.map(item=>item.path.replace(this.home,'~')+' · '+describeRejection(item.reason));
  if(!location.socket)return {state:'no_socket' as const,identities:[],...found,rejected:tried,message:(location.rejected.some(item=>item.source==='env')?'AgentOS 제어 프로세스의 SSH_AUTH_SOCK이 가리키는 소켓이 없고(끝난 로그인 세션의 값)':'AgentOS 제어 프로세스 환경에 SSH_AUTH_SOCK이 없고')+', launchd와 기본 위치(~/.ssh/agent)에서도 응답하는 ssh-agent를 찾지 못했습니다.'+(tried.length?' 확인한 소켓: '+tried.join(', ')+'.':'')+' 암호문 없는 키 파일(~/.ssh/config의 IdentityFile 또는 기본 키)로는 계속 접속할 수 있습니다. 암호문이 있는 키를 쓰려면 터미널에서 ssh-agent를 시작하고 ssh-add로 키를 등록한 뒤 다시 확인하세요.'};
  const result=await this.run(SSH_ADD,['-l'],{env:sshEnvironment(true,env),timeoutMs:5000,maxOutput:65536});
  const via=location.source==='env'?'':' ('+describeAgentSource(location.source!)+'에서 찾음)';
  if(result.code===1)return {state:'no_identities' as const,identities:[],...found,rejected:tried,message:'ssh-agent'+via+'에 등록된 키가 없습니다. 암호문 없는 키 파일로는 계속 접속할 수 있고, 암호문이 있는 키는 '+SSH_AGENT_REQUIRED};
  if(result.code!==0){this.agent.invalidate();return {state:'unavailable' as const,identities:[],...found,rejected:tried,message:'ssh-agent'+via+'에 연결하지 못했습니다'+(result.timedOut?' (응답 없음)':'')+'.'};}
  const identities=result.output.split('\n').map(line=>/^(\d+) (SHA256:[A-Za-z0-9+/]{43}) .*\(([A-Z0-9-]+)\)\s*$/.exec(line.trim())).filter(match=>match!==null).map(match=>({bits:Number(match[1]),fingerprint:match[2]!,type:match[3]!}));
  return {state:'available' as const,identities,...found,rejected:tried,message:via?'SSH_AUTH_SOCK이 없어 '+describeAgentSource(location.source!)+'의 ssh-agent를 사용합니다.':null};
 }
 async overview(owner:Principal,options:{refresh?:boolean}={}){
  requireOwner(owner);if(options.refresh)this.agent.invalidate();
  const [agent,listing,hosts]=await Promise.all([this.agentStatus(),parseSshConfig(this.source,this.home),this.rows()]);
  const registered=new Set(hosts.map(row=>String(row.configuration.alias)));
  return {agent,config:{aliases:listing.aliases.map(item=>({alias:item.alias,registered:registered.has(item.alias)})),skipped:listing.skipped,warnings:listing.warnings,truncated:listing.truncated},hosts:hosts.map(publicHost)};
 }
 /** Effective destination for an owner choice. Config aliases are resolved with `ssh -G` (no connection); proxied aliases are refused. */
 private async candidate(input:z.infer<typeof SshHostScanInput>){
  const existing=await this.rows();if(existing.some(row=>row.configuration.alias===input.alias))throw new AppError('revision_conflict','이미 등록된 SSH 별칭입니다. 다시 확인하려면 먼저 등록을 제거하세요',409);
  const listing=await parseSshConfig(this.source,this.home),inConfig=listing.aliases.some(item=>item.alias===input.alias);
  if('target' in input){if(inConfig)throw new AppError('revision_conflict','~/.ssh/config에 같은 별칭이 있습니다. 다른 별칭을 사용하세요',409);return {alias:input.alias,...input.target,source:'manual' as const,hostKeyAlias:null};}
  if(!inConfig)throw new AppError('not_found','~/.ssh/config에서 이 별칭을 찾지 못했습니다',404);
  const result=await this.run(SSH_BINARY,['-G','--',input.alias],{env:sshEnvironment(false,this.env),timeoutMs:5000,maxOutput:262144});
  if(result.code!==0)throw new AppError('invalid_input','ssh -G로 별칭의 유효 설정을 확인하지 못했습니다',422);
  const effective=parseSshG(result.output);
  if(effective.proxy)throw new AppError('invalid_input','ProxyJump/ProxyCommand를 쓰는 별칭은 지원하지 않습니다. 직접 접속 가능한 주소의 별칭만 등록하세요',422);
  const parsed=z.object({user:SshUser,host:SshHostName,port:SshPort}).safeParse({user:effective.user,host:effective.hostname,port:effective.port});
  if(!parsed.success)throw new AppError('invalid_input','별칭의 유효 사용자·호스트·포트가 안전한 형식이 아닙니다',422);
  return {alias:input.alias,...parsed.data,source:'config' as const,hostKeyAlias:effective.hostKeyAlias};
 }
 private async scanKeys(target:{host:string;port:number;hostKeyAlias:string|null}){
  const scanned=await this.run(SSH_KEYSCAN,['-T','5','-p',String(target.port),'-t','ed25519,ecdsa,rsa',target.host],{env:sshEnvironment(false,this.env),timeoutMs:15000,maxOutput:65536});
  const keys=parseHostKeys(scanned.output).filter(key=>!key.revoked);
  if(!keys.length)throw new AppError('ssh_host_unreachable','서버의 SSH 호스트 키를 받지 못했습니다. 주소·포트·네트워크를 확인하세요',503);
  const knownName=target.hostKeyAlias&&/^[A-Za-z0-9._-]{1,253}$/.test(target.hostKeyAlias)?target.hostKeyAlias:knownHostsName(target.host,target.port);
  const known=await this.run(SSH_KEYGEN,['-F',knownName],{env:sshEnvironment(false,this.env),timeoutMs:5000,maxOutput:262144});
  const knownKeys=known.code===0?parseHostKeys(known.output):[];
  const knownHosts=!knownKeys.length?'absent' as const:knownKeys.some(item=>!item.revoked&&keys.some(key=>key.fingerprint===item.fingerprint))?'match' as const:'mismatch' as const;
  return {keys,knownHosts,knownName,knownKeys:knownKeys.filter(item=>!item.revoked)};
 }
 /** An agent's request (remote_vm connect) must not open a second way to an address the owner switched off. */
 private async refuseOff(target:{host:string;port:number}){
  const off=await this.offHosts();if(off===null)throw connectionStateUnreadable();
  const same=(await this.rows()).some(row=>off.has(String(row.id))&&row.configuration.host===target.host&&Number(row.configuration.port)===target.port);
  if(same||await this.offElsewhere(target.host,target.port))throw connectionOff(target.host);
 }
 async scan(owner:Principal,value:unknown,options:{byOwner?:boolean}={}){
  requireOwner(owner);const input=SshHostScanInput.parse(value);
  return this.bounded(async()=>{
   const target=await this.candidate(input);if(!options.byOwner)await this.refuseOff(target);
   const {keys,knownHosts,knownName,knownKeys}=await this.scanKeys(target),knownSet=new Set(knownKeys.map(item=>item.fingerprint));
   // A mismatch is never overridable here: the owner sees the stale known_hosts fingerprints and the exact command that removes them after verifying the new key.
   return {alias:target.alias,user:target.user,host:target.host,port:target.port,source:target.source,knownHosts,knownHostsName:knownName,
    keys:keys.map(key=>({type:key.type,fingerprint:key.fingerprint,known:knownSet.has(key.fingerprint)})),
    ...knownHosts==='mismatch'?{knownKeys:knownKeys.map(item=>({type:item.type,fingerprint:item.fingerprint})),resolve:'ssh-keygen -R '+(/^[A-Za-z0-9._-]+$/.test(knownName)?knownName:"'"+knownName+"'")}:{}};
  });
 }
 /** Pins only the PUBLIC key whose fingerprint the owner explicitly confirmed against a fresh scan. */
 async register(owner:Principal,value:unknown,options:{auth?:SshAuth;byOwner?:boolean}={}){
  requireOwner(owner);const input=SshHostRegisterInput.parse(value);
  return this.bounded(async()=>{
   const target=await this.candidate(input);if(!options.byOwner)await this.refuseOff(target);
   const {keys,knownHosts,knownName}=await this.scanKeys(target),key=keys.find(item=>item.fingerprint===input.confirmFingerprint);
   if(!key)throw new AppError('ssh_host_key_mismatch','확인한 지문이 현재 서버가 제시한 호스트 키와 다릅니다. 고정하지 않았습니다. 지문을 다시 확인하세요',409);
   if(knownHosts==='mismatch')throw new AppError('ssh_host_key_mismatch','~/.ssh/known_hosts의 기존 키와 서버가 제시한 키가 다릅니다. 중간자 공격 가능성이 있어 등록하지 않았습니다. 서버가 재설치되어 키가 바뀐 것이 확실하면 터미널에서 ssh-keygen -R '+knownName+' 로 오래된 기록을 지운 뒤 다시 확인하세요',409);
   const config=SshHostConfiguration.parse({kind:'ssh',alias:target.alias,label:input.label??target.alias,user:target.user,host:target.host,port:target.port,source:target.source,hostKey:{type:key.type,key:key.key,fingerprint:key.fingerprint},...options.auth==='agentos-key'?{auth:'agentos-key'}:{}});
   return this.insert(owner,config);
  });
 }
 private async insert(owner:Principal,config:SshHostConfiguration){
   try{return await this.db.tx(async sql=>{const [row]=await sql`INSERT INTO host_resources(name,kind,configuration,content_hash,created_by) VALUES(${'SSH '+config.alias},'ssh',${sql.json(config)},${payloadHash(config)},${owner.id}) RETURNING *`;await appendEvent(sql,{type:'ssh.host_registered',payload:{hostId:row!.id,alias:config.alias,target:config.user+'@'+config.host+':'+config.port,fingerprint:config.hostKey.fingerprint,owner:owner.id}});return publicHost(row!);});}
   catch(error){if(error instanceof Error&&'code' in error&&error.code==='23505')throw new AppError('revision_conflict','이미 등록된 SSH 별칭입니다',409);throw error;}
 }
 /** 설정 › SSH 연결: a server whose host key the owner just confirmed (ssh-connections.ts scanned it): added, or changed in place so remote agents and Docker endpoints keep their server. */
 async putPinned(owner:Principal,value:{alias:string;label:string;user:string;host:string;port:number;hostKey:{type:string;key:string;fingerprint:string}},id?:string){
  requireOwner(owner);
  const old=id?SshHostConfiguration.parse((await this.find(this.db.sql,{id})).configuration):null;
  const config=SshHostConfiguration.parse({kind:'ssh',alias:value.alias,label:value.label,user:value.user,host:value.host,port:value.port,source:old?.source??'manual',hostKey:{type:value.hostKey.type,key:value.hostKey.key,fingerprint:value.hostKey.fingerprint},...old?.auth?{auth:old.auth}:{}});
  if(!id)return this.insert(owner,config);
  if(old!.label===config.label&&payloadHash({...old,label:''})===payloadHash({...config,label:''}))return publicHost(await this.find(this.db.sql,{id}));
  if(payloadHash({...old,label:''})!==payloadHash({...config,label:''}))this.end(id,new AppError('ssh_connection_changed','SSH 연결이 바뀌어 실행을 멈췄습니다.',409));
  return this.db.tx(async sql=>{
   await this.revokeApprovals(sql,id);
   const [row]=await sql`UPDATE host_resources SET configuration=${sql.json(config)},content_hash=${payloadHash(config)},revision=revision+1 WHERE id=${id} AND kind='ssh' AND revoked_at IS NULL RETURNING *`;
   if(!row)throw new AppError('ssh_host_not_found','SSH 서버를 찾을 수 없습니다',404);
   await appendEvent(sql,{type:'ssh.host_changed',payload:{hostId:id,alias:config.alias,target:config.user+'@'+config.host+':'+config.port,fingerprint:config.hostKey.fingerprint,owner:owner.id}});return publicHost(row);
  });
 }
 async rename(owner:Principal,id:string,label:string){requireOwner(owner);const config=SshHostConfiguration.parse((await this.find(this.db.sql,{id})).configuration);return this.putPinned(owner,{...config,label},id);}
 /** Where the registered servers are (for the command check, no owner needed; never shown). */
 async targets(){return (await this.rows()).map(row=>{const config=SshHostConfiguration.parse(row.configuration);return {id:String(row.id),alias:config.alias,host:config.host,port:config.port};});}
 /** Every registered server with its switch; `off` null: the switches cannot be read. */
 async connections(owner:Principal){requireOwner(owner);const [rows,off]=await Promise.all([this.rows(),this.offHosts()]);return {items:rows.map(row=>({...publicHost(row),enabled:off!==null&&!off.has(String(row.id))})),readable:off!==null};}
 /** Owner-initiated BatchMode probe of the fixed harmless argv against the pinned key. */
 async test(owner:Principal,id:string,value?:unknown){
  requireOwner(owner);const row=await this.find(this.db.sql,{id}),config=SshHostConfiguration.parse(row.configuration),auth=authInput(value,config),{extra,env}=await this.access(config,auth);
  return this.bounded(async()=>{
   const result=await this.tracked(undefined,signal=>withPinnedKnownHosts(this.knownHostsDir,config,knownHosts=>this.run(SSH_BINARY,sshExecArgv(config,knownHosts,TEST_ARGV,10,extra),{env,timeoutMs:20000,maxOutput:4096,signal})));
   const raw=result.timedOut?{code:'ssh_connection_failed',message:'SSH 연결 확인 시간이 초과되었습니다.'}:sshFailure(result.code,result.output),failure=raw&&this.authFailure(auth,raw);
   const outcome=failure?{ok:false as const,error:{code:failure.code,message:failure.message}}:{ok:true as const,exitCode:result.code,uname:result.output.trim().slice(0,200)};
   await appendEvent(this.db.sql,{type:'ssh.host_tested',payload:{hostId:id,alias:config.alias,auth,ok:outcome.ok,...failure?{code:failure.code}:{}}});
   return {...outcome,alias:config.alias,auth,fingerprint:config.hostKey.fingerprint,agent:env.SSH_AUTH_SOCK?'socket':'no_socket'};
  });
 }
 async remove(owner:Principal,id:string,value:unknown){
  requireOwner(owner);const {confirm}=SshHostRemoveInput.parse(value);
  this.end(z.uuid().parse(id),new AppError('ssh_host_not_found','SSH 서버 등록이 제거되었습니다',404));
  return this.db.tx(async sql=>{
   const row=await this.find(sql,{id});if(row.configuration.alias!==confirm)throw new AppError('invalid_input','제거할 SSH 별칭을 정확히 입력하세요',422);
   await sql`UPDATE host_resources SET revoked_at=now(),revision=revision+1 WHERE id=${row.id} AND revoked_at IS NULL`;
   await sql`UPDATE host_grants SET revoked_at=now(),revision=revision+1 WHERE resource_id=${row.id} AND revoked_at IS NULL`;
   await sql`UPDATE approvals SET state='revoked' WHERE resource_id=${row.id} AND state IN ('pending','approved')`;
   await sql`UPDATE agent_host_approvals SET state='expired',resolved_at=COALESCE(resolved_at,now()) WHERE execution_kind='ssh-retry' AND body->>'hostId'=${String(row.id)} AND state IN ('pending','approved')`;
   await appendEvent(sql,{type:'ssh.host_removed',payload:{hostId:row.id,alias:confirm,owner:owner.id}});return {removed:true};
  }).then(async result=>{await unlink(join(this.pinnedDir,String(id)+'.known_hosts')).catch(()=>{});return result;});
 }
 /** Public half of AgentOS's own SSH identity, or null before the owner creates it. */
 async identity(owner:Principal){requireOwner(owner);return {identity:await this.identityStore.status()};}
 async createIdentity(owner:Principal){
  requireOwner(owner);const {identity,created}=await this.identityStore.ensure();
  if(created)await appendEvent(this.db.sql,{type:'ssh.identity_created',payload:{fingerprint:identity.fingerprint,owner:owner.id}});
  return {identity,created};
 }
 async regenerateIdentity(owner:Principal,value:unknown){
  requireOwner(owner);z.object({confirm:z.literal('regenerate')}).strict().parse(value);
  const previous=await this.identityStore.status(),identity=await this.identityStore.regenerate();
  await appendEvent(this.db.sql,{type:'ssh.identity_regenerated',payload:{previous:previous?.fingerprint??null,fingerprint:identity.fingerprint,owner:owner.id}});
  return {identity,created:true};
 }
 /**
  * ssh-copy-id over the host user's EXISTING key access: appends AgentOS's public key to the remote authorized_keys (idempotent),
  * then proves the new key alone authenticates. Passwords are never requested; without existing access use the copy/paste snippet instead.
  */
 async installKey(owner:Principal,id:string){
  requireOwner(owner);const row=await this.find(this.db.sql,{id}),config=SshHostConfiguration.parse(row.configuration);
  const identity=await this.identityStore.status();if(!identity)throw new AppError('ssh_identity_missing','AgentOS SSH 키를 먼저 만드세요',409);
  return this.bounded(async()=>{
   const own=await this.keyFile(config.alias),env=own?sshEnvironment(false,this.env):await this.hostUserEnv(),result=await this.tracked(undefined,signal=>withPinnedKnownHosts(this.knownHostsDir,config,knownHosts=>this.run(SSH_BINARY,sshExecArgv(config,knownHosts,['sh','-c',AUTHORIZE_SCRIPT,'agentos-authorize',identity.publicKey],15,own?{identityFile:own}:{}),{env,timeoutMs:30000,maxOutput:4096,signal})));
   const failure=result.timedOut?{code:'ssh_key_install_uncertain',message:'SSH 키 설치 시간이 초과되었습니다. 설치 여부가 불확실하니 연결 확인으로 점검하세요.',effects:'unknown' as const}:sshFailure(result.code,result.output);
   const installed=!failure&&result.code===0&&result.output.includes('agentos-key-installed');
   let verified=false;
   if(installed){const probe=await this.tracked(undefined,signal=>withPinnedKnownHosts(this.knownHostsDir,config,async knownHosts=>this.run(SSH_BINARY,sshExecArgv(config,knownHosts,TEST_ARGV,10,await this.authOptions('agentos-key')),{env:await this.authEnv('agentos-key'),timeoutMs:20000,maxOutput:4096,signal})));verified=probe.code===0;}
   await appendEvent(this.db.sql,{type:'ssh.key_installed',payload:{hostId:id,alias:config.alias,fingerprint:identity.fingerprint,installed,verified,owner:owner.id,...failure?{code:failure.code}:{}}});
   if(failure)throw new AppError(failure.code==='ssh_auth_failed'?'ssh_auth_failed':failure.code,failure.code==='ssh_auth_failed'?'호스트 사용자의 기존 SSH 키로 접속하지 못해 자동 설치할 수 없습니다. 공개 키를 복사해 원격 서버의 ~/.ssh/authorized_keys에 붙여 넣거나 터미널에서 ssh-copy-id 명령을 실행하세요.':failure.message,failure.effects==='none'?422:502);
   if(!installed)throw new AppError('ssh_key_install_failed','원격 서버에서 authorized_keys를 갱신하지 못했습니다 (종료 코드 '+String(result.code)+'). 원격 셸과 홈 디렉터리 권한을 확인하세요.',502);
   return {alias:config.alias,fingerprint:identity.fingerprint,installed,verified};
  });
 }
 /** Display identity of a registered host for Docker endpoint records; throws once revoked. */
 async describe(id:string){const config=SshHostConfiguration.parse((await this.find(this.db.sql,{id})).configuration);return {alias:config.alias,user:config.user,host:config.host,port:config.port,fingerprint:config.hostKey.fingerprint};}
 /** Hardened `docker system dial-stdio` argv against the pinned key. Re-read per request, so a revoked host stops new Docker requests at once. */
 async dockerDial(id:string,auth:SshAuth){
  const row=await this.find(this.db.sql,{id}),config=SshHostConfiguration.parse(row.configuration);await this.allowed(id,config.label,config.alias);const {extra,env}=await this.access(config,auth);
  return {args:sshExecArgv(config,await this.pinnedFile(id,config),['docker','system','dial-stdio'],10,{...extra,stdin:true}),env};
 }
 /** Staged reachability check for a Docker-over-SSH endpoint: SSH session (pinned key + auth), then remote docker CLI and daemon. */
 async dockerProbe(id:string,auth:SshAuth):Promise<SshStage[]>{
  const row=await this.find(this.db.sql,{id}),config=SshHostConfiguration.parse(row.configuration);
  const allowed=await this.allowed(id,config.label,config.alias);let extra,env:Record<string,string>;try{({extra,env}=await this.access(config,auth));}catch(error){return [{id:'ssh',state:'failed',detail:error instanceof AppError?error.message:'AgentOS SSH 키를 사용할 수 없습니다.'},{id:'docker',state:'skipped',detail:'SSH 단계 실패로 건너뜀'}];}
  const result=await this.bounded(()=>this.tracked(allowed,signal=>withPinnedKnownHosts(this.knownHostsDir,config,knownHosts=>this.run(SSH_BINARY,sshExecArgv(config,knownHosts,DOCKER_PROBE,10,extra),{env,timeoutMs:25000,maxOutput:8192,signal}))));
  const raw=result.timedOut?{code:'ssh_connection_failed',message:'SSH 연결 확인 시간이 초과되었습니다.',effects:'none' as const}:sshFailure(result.code,result.output);
  // Exit 255 with unrecognised output may still be an ssh failure (e.g. a pre-auth banner): never present it as a passed SSH stage.
  if(raw&&raw.effects==='unknown')return [{id:'ssh',state:'failed',detail:'ssh가 255로 종료했습니다. SSH 연결 실패인지 원격 오류인지 구분할 수 없습니다. SSH 연결 화면에서 연결 확인을 실행해 보세요.'},{id:'docker',state:'skipped',detail:'SSH 단계 실패로 건너뜀'}];
  if(raw&&raw.effects==='none')return [{id:'ssh',state:'failed',detail:this.authFailure(auth,raw).message},{id:'docker',state:'skipped',detail:'SSH 단계 실패로 건너뜀'}];
  const sshStage:SshStage={id:'ssh',state:'ok',detail:config.user+'@'+config.host+':'+config.port+' · 고정 호스트 키 '+config.hostKey.fingerprint+' · '+(auth==='agentos-key'?'AgentOS 키 인증':'호스트 사용자 키 인증')};
  if(result.code===0){const version=result.output.trim().split('\n').pop()?.trim()??'';return [sshStage,{id:'docker',state:/^[0-9A-Za-z.+~-]{1,64}$/.test(version)?'ok':'failed',detail:/^[0-9A-Za-z.+~-]{1,64}$/.test(version)?'원격 Docker 서버 '+version:'원격 docker version 응답 형식을 확인하지 못했습니다.'}];}
  return [sshStage,{id:'docker',state:'failed',detail:dockerProbeFailure(result.code,result.output)}];
 }
 /** Owner audit: Pi host-bridge operations and main-agent executions, without remote output. */
 async operations(owner:Principal){
  requireOwner(owner);
  const [bridge,main]=await Promise.all([this.db.sql`SELECT id,agent_id,input->>'alias' AS alias,input->'argv' AS argv,state,exit_code,uncertain_effects,error,created_at,completed_at FROM host_operations WHERE tool_id='ssh_exec' ORDER BY created_at DESC LIMIT 50`,this.db.sql`SELECT seq::text,type,payload,created_at FROM events WHERE type IN ('ssh.exec_started','ssh.exec_result','ssh.approval_requested') ORDER BY seq DESC LIMIT 100`]);
  return {bridge,main};
 }
 /** Agent view: approved alias names and labels only. */
 async agentHosts(){const [rows,off]=await Promise.all([this.rows(),this.offHosts()]);return {items:rows.map(row=>{const config=SshHostConfiguration.parse(row.configuration);return {alias:config.alias,label:config.label,...off===null||off.has(String(row.id))?{off:true as const}:{}};})};}
 /** Remote agent management (remote-agents.ts): the registered hosts with their record revision (part of every plan fingerprint). */
 async remoteAgentHosts(){return (await this.rows()).map(publicHost);}
 /**
  * Material for one server-built command on a registered host (remote-agents-ssh.ts): pinned known_hosts file, the host's auth and its
  * environment. The caller builds the argv with sshExecArgv (BatchMode, pinned key, ClearAllForwardings): never agent-supplied argv.
  */
 async commandContext(id:string){
  const row=await this.find(this.db.sql,{id}),config=SshHostConfiguration.parse(row.configuration),auth=config.auth??'host-user';
  const signal=await this.allowed(id,config.label,config.alias);
  return {config,revision:Number(row.revision),auth,...await this.access(config,auth),knownHosts:await this.pinnedFile(id,config),signal};
 }
 /** Runs remote-agent ssh work under the same shutdown tracking as every other control-side ssh run. */
 async trackedRun<T>(signal:AbortSignal|undefined,work:(signal:AbortSignal)=>Promise<T>):Promise<T>{return this.tracked(signal,work);}
 /**
  * Main-agent ssh_exec. Every call needs a fresh owner approval of this exact alias/argv/limits/host record (all modes, including automatic).
  * The approval authorizes one exact authenticated retry and is consumed atomically; it is never replayed with owner credentials.
  */
 async agentExec(authority:SshAgentAuthority,value:unknown,signal?:AbortSignal){return this.tracked(signal,combined=>this.execute(authority,value,combined));}
 private async execute(authority:SshAgentAuthority,value:unknown,signal:AbortSignal){
  signal.throwIfAborted();
  const actor=ShellActor.parse(authority.actor),input=SshExecInput.parse(value);if(actor.kind==='owner'||!authority.binding)throw new AppError('forbidden','A trusted agent source binding is required for SSH approval',403);
  const row=await this.find(this.db.sql,{alias:input.alias}),config=SshHostConfiguration.parse(row.configuration);
  await this.allowed(String(row.id),config.label,config.alias);
  const body={alias:input.alias,argv:input.argv,timeoutMs:input.timeoutMs,maxOutput:input.maxOutput,hostId:String(row.id),revision:Number(row.revision),target:config.user+'@'+config.host+':'+config.port,fingerprint:config.hostKey.fingerprint};
  const bindingHash=payloadHash(authority.binding),requestHash=payloadHash({actor,bindingHash,body});
  const decision=await this.db.sql.begin(async transaction=>{
   const sql=transaction as unknown as Sql;
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${requestHash},0))`;const policy=await hostPolicy(sql);
   const [current]=await sql`SELECT revision FROM host_resources WHERE id=${row.id} AND revoked_at IS NULL FOR SHARE`;if(!current||Number(current.revision)!==body.revision)throw new AppError('ssh_host_not_found','SSH 서버 등록이 변경되었거나 제거되었습니다',404);
   const [approved]=await sql`UPDATE agent_host_approvals SET consumed_at=now() WHERE id=(SELECT id FROM agent_host_approvals WHERE execution_kind='ssh-retry' AND actor=${sql.json(actor)} AND binding_hash=${bindingHash} AND request_hash=${requestHash} AND state='approved' AND consumed_at IS NULL AND expires_at>now() AND policy_revision=${policy.revision} ORDER BY created_at DESC LIMIT 1 FOR UPDATE) RETURNING id`;
   if(approved){await appendEvent(sql,{type:'ssh.approval_consumed',payload:{id:approved.id,actor,alias:body.alias}});return {kind:'approved' as const,id:String(approved.id)};}
   const [existing]=await sql`SELECT id,state FROM agent_host_approvals WHERE execution_kind='ssh-retry' AND actor=${sql.json(actor)} AND binding_hash=${bindingHash} AND request_hash=${requestHash} AND state IN ('pending','denied') AND expires_at>now() AND policy_revision=${policy.revision} ORDER BY created_at DESC LIMIT 1`;
   if(existing)return {kind:existing.state==='denied'?'denied' as const:'pending' as const,id:String(existing.id)};
   const id=randomUUID();
   await sql`INSERT INTO agent_host_approvals(id,actor,method,path,body,execution_kind,binding_hash,request_hash,policy_revision) VALUES(${id},${sql.json(actor)},'SSH','/ssh/exec',${sql.json(body)},'ssh-retry',${bindingHash},${requestHash},${policy.revision})`;
   await appendEvent(sql,{type:'ssh.approval_requested',payload:{id,actor,alias:body.alias,argv:body.argv,target:body.target,fingerprint:body.fingerprint,timeoutMs:body.timeoutMs}});
   return {kind:'pending' as const,id};
  }) as {kind:'approved'|'pending'|'denied';id:string};
  if(decision.kind!=='approved')throw new AppError(decision.kind==='denied'?'ssh_owner_approval_denied':'ssh_owner_approval_required',decision.kind==='denied'?'소유자가 이 SSH 명령을 거절했습니다. 다시 시도하거나 다른 경로로 우회하지 마세요.':'소유자의 우측 상단 알림에서 이 정확한 SSH 명령의 승인이 필요합니다. 아직 실행되지 않았습니다. 승인 후 정확히 같은 인자로 명시적으로 다시 요청하세요.',409,false,{approvalId:decision.id});
  await authority.assertCurrent();signal?.throwIfAborted();const granted=await this.allowed(String(row.id),config.label,config.alias);
  await appendEvent(this.db.sql,{type:'ssh.exec_started',payload:{approvalId:decision.id,actor,alias:body.alias,argv:body.argv,hostId:body.hostId}});
  let result;
  try{const auth=config.auth??'host-user',{env,extra}=await this.access(config,auth);granted.throwIfAborted();result=await withPinnedKnownHosts(this.knownHostsDir,config,knownHosts=>this.run(SSH_BINARY,sshExecArgv(config,knownHosts,input.argv,Math.ceil(Math.min(input.timeoutMs,30000)/1000),extra),{env,timeoutMs:input.timeoutMs,maxOutput:input.maxOutput,signal:withSignal(granted,signal)}));}
  catch(error){await appendEvent(this.db.sql,{type:'ssh.exec_result',payload:{approvalId:decision.id,actor,alias:body.alias,outcome:'failed',code:granted.aborted?'ssh_connection_off':'ssh_spawn_failed'}});if(granted.aborted)throw granted.reason;throw new AppError('ssh_spawn_failed','ssh를 시작하지 못했습니다',503,false,{approvalId:decision.id,cause:error instanceof Error?error.name:'Error'});}
  const failure=result.timedOut||result.aborted?{code:'ssh_exec_uncertain',message:'SSH 명령이 시간 초과 또는 취소로 중단되었습니다. 원격 효과는 불확실합니다. 자동으로 다시 실행하지 마세요.',effects:'unknown' as const}:sshFailure(result.code,result.output);
  const outcome=!failure?'completed':failure.effects==='none'?'failed':'uncertain';
  await appendEvent(this.db.sql,{type:'ssh.exec_result',payload:{approvalId:decision.id,actor,alias:body.alias,outcome,exitCode:result.code,outputBytes:Buffer.byteLength(result.output),outputHash:payloadHash(result.output),truncated:result.truncated,...failure?{code:failure.code}:{}}});
  if(failure)throw new AppError(failure.effects==='none'?failure.code:'ssh_exec_uncertain',failure.message,failure.effects==='none'?422:502,false,{approvalId:decision.id,uncertainEffects:failure.effects!=='none'});
  // Only a completed command is usage evidence. Never copy argv, output, keys or tokens into the cost ledger.
  await this.db.sql`UPDATE cloud_resources SET last_used_at=${new Date().toISOString()},usage_source='AgentOS SSH' WHERE ssh_host_id=${body.hostId} AND state<>'deleted'`;
  return {approvalId:decision.id,alias:body.alias,exitCode:result.code,output:result.output,truncated:result.truncated};
 }
}
export function registerSshHostRoutes(app:FastifyInstance,{ssh,auth}:{ssh:SshHostService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','SSH 서버 관리는 실제 소유자만 사용할 수 있습니다',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  if(principal.delegated)throw new AppError('forbidden','위임된 주체는 SSH 서버 권한을 보거나 바꿀 수 없습니다',403);return principal;
 };
 const id=(request:FastifyRequest)=>z.object({id:z.uuid()}).parse(request.params).id;
 app.addHook('onRequest',async(request,reply)=>{if(request.url.split('?')[0]?.startsWith('/api/ssh/'))reply.header('cache-control','no-store');});
 app.get('/api/ssh/hosts',async request=>ssh.overview(await owner(request),{refresh:(request.query as {refresh?:unknown}|undefined)?.refresh==='1'}));
 app.post('/api/ssh/hosts/scan',async request=>ssh.scan(await owner(request,true),request.body,{byOwner:true}));
 app.post('/api/ssh/hosts',async request=>ssh.register(await owner(request,true),request.body,{byOwner:true}));
 app.post('/api/ssh/hosts/:id/test',{bodyLimit:1024},async request=>ssh.test(await owner(request,true),id(request),request.body));
 app.post('/api/ssh/hosts/:id/install-key',{bodyLimit:1024},async request=>ssh.installKey(await owner(request,true),id(request)));
 app.get('/api/ssh/identity',async request=>ssh.identity(await owner(request)));
 app.post('/api/ssh/identity',{bodyLimit:1024},async request=>ssh.createIdentity(await owner(request,true)));
 app.post('/api/ssh/identity/regenerate',{bodyLimit:1024},async request=>ssh.regenerateIdentity(await owner(request,true),request.body));
 app.delete('/api/ssh/hosts/:id',async request=>ssh.remove(await owner(request,true),id(request),request.body));
 app.get('/api/ssh/operations',async request=>ssh.operations(await owner(request)));
}
