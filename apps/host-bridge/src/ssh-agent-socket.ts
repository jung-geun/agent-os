import {execFile} from 'node:child_process';
import {lstat,readdir} from 'node:fs/promises';
import {dirname,isAbsolute,join} from 'node:path';
import {SSH_ADD,runProcess,sshEnvironment} from './ssh.ts';

export type SshAgentSource='env'|'launchctl'|'launchd'|'openssh'|'known';
export type SshAgentRejection='not_socket'|'not_owner'|'unsafe_parent'|'unresponsive'|'refused'|'stale';
export interface SshAgentLocation {socket:string|null;source:SshAgentSource|null;rejected:{source:SshAgentSource;path:string;reason:SshAgentRejection}[]}
export interface SshAgentLocatorOptions {
 home:string;env:NodeJS.ProcessEnv;run?:typeof runProcess;
 /** `launchctl getenv SSH_AUTH_SOCK` of the user's launchd domain (macOS); undefined when unset or unavailable. */
 launchctl?:()=>Promise<string|undefined>;
 /** Directories holding launchd's per-login `com.apple.launchd.*` listener directories (default: /private/tmp, then /private/var/run). */
 tmpRoot?:string|readonly string[];uid?:number;platform?:NodeJS.Platform;now?:()=>number;
}
const POSITIVE_TTL=60_000,NEGATIVE_TTL=15_000,PROBE_TIMEOUT=3000;
/** Where password-manager agents (1Password, Secretive) put their socket, relative to the home directory. Used only after the system agents. */
export const KNOWN_AGENT_SOCKETS=[
 'Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock',
 '.1password/agent.sock',
 'Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh',
] as const;
/** Older macOS releases put launchd's listener directories in /private/tmp; current ones (seen on macOS 27) in /private/var/run. */
const LAUNCHD_ROOTS=['/private/tmp','/private/var/run'] as const;

function launchctlGetenv():Promise<string|undefined>{
 return new Promise(resolve=>{execFile('/bin/launchctl',['getenv','SSH_AUTH_SOCK'],{timeout:3000,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}},(error,stdout)=>{const value=String(stdout??'').trim();resolve(!error&&value?value:undefined);});});
}

/**
 * Finds the host user's ssh-agent when Control itself was started without SSH_AUTH_SOCK (launchd services and detached supervisors do not
 * inherit the login shell environment). An explicit SSH_AUTH_SOCK is used as-is while its socket exists; one left over from an ended login
 * session (path gone or not a socket) is reported as stale and discovery runs instead. The candidates are, in order: the launchd user
 * domain (`launchctl getenv SSH_AUTH_SOCK`), launchd's default `/private/{tmp,var/run}/com.apple.launchd.*\/Listeners`, and OpenSSH ≥ 10.1's default
 * `~/.ssh/agent/s.*`, then the 1Password and Secretive agent sockets. A discovered candidate is accepted only if it is a socket owned by this user in a directory owned by this user that
 * nobody else can write, and if an agent actually answers on it (`ssh-add -l` exit 0/1 within 3 s); a stale or hung agent is skipped.
 * Only the socket path is used; no key material is read.
 */
export class SshAgentLocator {
 private cached?:{at:number;value:SshAgentLocation};private pending?:Promise<SshAgentLocation>;
 private readonly run:typeof runProcess;private readonly uid:number|undefined;
 constructor(private readonly options:SshAgentLocatorOptions){this.run=options.run??runProcess;this.uid=options.uid??process.getuid?.();}
 private now(){return this.options.now?.()??Date.now();}
 async locate():Promise<SshAgentLocation>{
  const explicit=this.options.env.SSH_AUTH_SOCK;
  const stale=explicit&&isAbsolute(explicit)?await lstat(explicit).then(stat=>!stat.isSocket(),(error:NodeJS.ErrnoException)=>error.code==='ENOENT'||error.code==='ENOTDIR'):false;
  if(explicit&&isAbsolute(explicit)&&!stale)return {socket:explicit,source:'env',rejected:[]};
  if(this.cached&&this.now()-this.cached.at<(this.cached.value.socket?POSITIVE_TTL:NEGATIVE_TTL))return this.cached.value;
  this.pending??=this.discover(stale&&explicit?[{source:'env',path:explicit,reason:'stale'}]:[]).then(value=>{this.cached={at:this.now(),value};return value;}).finally(()=>{this.pending=undefined;});
  return this.pending;
 }
 /** Forget the cached answer, e.g. after the owner started an agent and asked to check again. */
 invalidate(){this.cached=undefined;}
 private async candidates():Promise<{source:SshAgentSource;path:string}[]>{
  const list:{source:SshAgentSource;path:string}[]=[],platform=this.options.platform??process.platform;
  if(platform==='darwin'){
   const launchd=await (this.options.launchctl??launchctlGetenv)().catch(()=>undefined);
   if(launchd&&isAbsolute(launchd))list.push({source:'launchctl',path:launchd});
   const roots=this.options.tmpRoot===undefined?LAUNCHD_ROOTS:typeof this.options.tmpRoot==='string'?[this.options.tmpRoot]:this.options.tmpRoot;
   for(const root of roots)for(const name of (await readdir(root).catch(()=>[] as string[])).filter(item=>/^com\.apple\.launchd\.[A-Za-z0-9]+$/.test(item)).sort())list.push({source:'launchd',path:join(root,name,'Listeners')});
  }
  const own=join(this.options.home,'.ssh','agent'),entries=(await readdir(own).catch(()=>[] as string[])).filter(item=>/^s\.[A-Za-z0-9]+\.agent\.[A-Za-z0-9]+$/.test(item));
  const dated=await Promise.all(entries.map(async name=>({name,mtime:await lstat(join(own,name)).then(stat=>stat.mtimeMs,()=>0)})));
  for(const item of dated.sort((a,b)=>b.mtime-a.mtime))list.push({source:'openssh',path:join(own,item.name)});
  for(const relative of KNOWN_AGENT_SOCKETS)list.push({source:'known',path:join(this.options.home,relative)});
  return list.filter((item,index)=>list.findIndex(other=>other.path===item.path)===index);
 }
 private async discover(initial:SshAgentLocation['rejected']=[]):Promise<SshAgentLocation>{
  const rejected:SshAgentLocation['rejected']=[...initial];
  for(const candidate of await this.candidates()){
   const reason=await this.verify(candidate.path);
   if(!reason)return {socket:candidate.path,source:candidate.source,rejected};
   if(reason!=='missing')rejected.push({...candidate,reason});
  }
  return {socket:null,source:null,rejected};
 }
 private async verify(path:string):Promise<SshAgentRejection|'missing'|undefined>{
  const stat=await lstat(path).catch(()=>undefined);if(!stat)return 'missing';
  if(!stat.isSocket())return 'not_socket';
  if(this.uid!==undefined&&stat.uid!==this.uid)return 'not_owner';
  const parent=await lstat(dirname(path)).catch(()=>undefined);
  if(!parent||!parent.isDirectory()||(this.uid!==undefined&&parent.uid!==this.uid)||(parent.mode&0o022)!==0)return 'unsafe_parent';
  const probe=await this.run(SSH_ADD,['-l'],{env:{...sshEnvironment(false,this.options.env),SSH_AUTH_SOCK:path},timeoutMs:PROBE_TIMEOUT,maxOutput:65536}).catch(()=>undefined);
  if(!probe||probe.timedOut)return 'unresponsive';
  return probe.code===0||probe.code===1?undefined:'refused';
 }
}

/**
 * The environment of the ssh adapter's child process: the minimal ssh environment plus SSH_AUTH_SOCK, the bridge's own or else the one
 * discovered for the host user. No other adapter (xcodebuild, osascript, …) and no other variable of the bridge process gets it.
 */
export async function sshAdapterEnvironment(agent:Pick<SshAgentLocator,'locate'>,source:NodeJS.ProcessEnv=process.env):Promise<Record<string,string>>{
 const socket=(await agent.locate().catch(()=>undefined))?.socket;
 return sshEnvironment(true,socket?{...source,SSH_AUTH_SOCK:socket}:source);
}

const sourceLabel:Record<SshAgentSource,string>={env:'SSH_AUTH_SOCK 환경 변수',launchctl:'launchd 사용자 환경(launchctl getenv)',launchd:'launchd 기본 소켓',openssh:'OpenSSH 기본 위치(~/.ssh/agent)',known:'1Password·Secretive ssh-agent 소켓'};
const reasonLabel:Record<SshAgentRejection,string>={not_socket:'소켓이 아님',not_owner:'다른 사용자 소유',unsafe_parent:'디렉터리 권한이 안전하지 않음',unresponsive:'ssh-agent가 응답하지 않음(멈췄거나 잠김)',refused:'연결 거부(종료된 ssh-agent)',stale:'소켓이 없음(끝난 로그인 세션의 SSH_AUTH_SOCK)'};
export const describeAgentSource=(source:SshAgentSource)=>sourceLabel[source];
export const describeRejection=(reason:SshAgentRejection)=>reasonLabel[reason];
