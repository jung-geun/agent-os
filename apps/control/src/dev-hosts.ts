import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {chmod,mkdir,open,readdir,rename,symlink,unlink,writeFile} from 'node:fs/promises';
import {arch,cpus,freemem,homedir,loadavg,platform,release,tmpdir,totalmem,userInfo} from 'node:os';
import {join,posix} from 'node:path';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {SshAlias,SshHostKeyType,SshHostName,SshPort,SshUser} from '@agent-os/contracts/remote-hosts';
import {SSH_BINARY,SSH_CONFIG_LIMITS,SSH_KEYGEN,SSH_KEYSCAN,knownHostsName,parseHostKeys,parseSshConfig,parseSshG,remoteCommand,runProcess,sshEnvironment,sshFailure,type SshConfigSource} from '../../host-bridge/src/ssh.ts';
import {SandboxConnections,type ConnectionStatus,type LaunchMaster} from './sandbox-connection.ts';
import {SshAgentLocator} from './ssh-agent-socket.ts';
import {SshGrants,connectionOff,connectionStateUnreadable,withSignal} from './ssh-grants.ts';
import {SshKeyStore,type SshKeyInfo} from './ssh-private-key.ts';

/*
 * 개발 컴퓨터 (docs/sandboxes.md): other computers the owner connected — Mac minis on the LAN, SSH servers — that agents use as
 * development environments. The registry lives in private state (`dev-hosts.json`); candidates are the concrete Host aliases of the
 * host user's ~/.ssh/config. Nothing is used until the owner switches a host on, which pins its SSH host key (from known_hosts or a
 * scan the owner confirmed). Every connection is the system ssh with the owner's own config and ssh-agent (AgentOS never reads key
 * files), forced non-interactive (BatchMode) against the pinned key: a changed key stops the host and tells the owner.
 * Work happens under the remote user's home: `~/agentos-work/` by default (macOS /Users/<user>, Linux /home/<user>).
 */

export const LOCAL_HOST='local';
export const DEV_HOSTS_FILE='dev-hosts.json';
/** Tools whose presence and version a host reports. */
export const DEV_TOOLS=['bash','git','node','python3','docker','rsync'] as const;
export const DEFAULT_WORK_ROOT='~/agentos-work';
/** Paths a remote push never carries: key material and the usual build output (node_modules, dist; .git unless asked). */
export const SECRET_EXCLUDES=['.ssh/','.gnupg/','id_rsa*','id_dsa*','id_ecdsa*','id_ed25519*','*.pem','*.p12','*.pfx','*.ppk','.agentos/'] as const;
export const DEFAULT_EXCLUDES=['node_modules','dist','.git'] as const;

const SafePath=/^[A-Za-z0-9._/~+@-]+$/;
const WorkRoot=z.string().trim().min(1).max(512).refine(value=>(value==='~'||value.startsWith('~/')||value.startsWith('/'))&&SafePath.test(value)&&!value.split('/').includes('..'),'작업 루트는 ~/ 또는 / 로 시작하고 영문·숫자·._-+@/ 만 쓸 수 있습니다 (공백·.. 불가)');
const HostKey=z.object({type:SshHostKeyType,key:z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/),fingerprint:z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/)});
export const DevHostFacts=z.object({
 os:z.string().max(40),osVersion:z.string().max(120),arch:z.string().max(40),cpus:z.number().int().min(0),memoryMb:z.number().int().min(0),
 home:z.string().max(512),user:z.string().max(64),shell:z.string().max(200),diskFreeMb:z.number().int().nullable(),
 tools:z.record(z.string(),z.string().max(100)),
});
export type DevHostFacts=z.infer<typeof DevHostFacts>;
export const DevHostStatus=z.object({online:z.boolean(),load:z.array(z.number()).max(3).nullable(),memAvailableMb:z.number().int().nullable(),checkedAt:z.string(),error:z.string().max(400).nullable(),/** Error code of a failed check (ssh_auth_failed …); absent in older files. */code:z.string().max(60).optional()});
export type DevHostStatus=z.infer<typeof DevHostStatus>;
const Entry=z.object({
 sandboxFull:z.boolean().optional(),
 label:z.string().trim().min(1).max(100),enabled:z.boolean(),workRoot:WorkRoot,hostKey:HostKey.nullable(),
 facts:DevHostFacts.nullable(),status:DevHostStatus.nullable(),
 /** Why the host was switched off by AgentOS itself (a changed host key); the owner clears it by switching the host on again. */
 blocked:z.string().max(400).nullable(),addedAt:z.string(),updatedAt:z.string(),
});
/** A connection the owner typed in (not an alias of ~/.ssh/config): where it goes and how it signs in. The key itself is in SshKeyStore. */
const Manual=z.object({user:SshUser,host:SshHostName,port:SshPort,key:z.object({id:z.uuid(),type:z.string().max(40),fingerprint:z.string().max(80)}).nullable()});
export type ManualConnection=z.infer<typeof Manual>;
export type DevHostEntry=z.infer<typeof Entry>&{manual?:ManualConnection};
const RegistryFile=z.object({version:z.literal(1),hosts:z.record(z.string(),Entry)});
/**
 * Typed-in connections live in their own file. dev-hosts.json keeps exactly its earlier shape and only ~/.ssh/config aliases, so an older
 * AgentOS reads it as before after a rollback (and never sees an entry it could not connect to).
 */
export const CONNECTIONS_FILE='ssh-connections.json';
const ConnectionsFile=z.object({version:z.literal(1),hosts:z.record(z.string(),Entry.extend({manual:Manual}))});
interface Registry {version:1;hosts:Record<string,DevHostEntry>}
export const DevHostSaveInput=z.object({sandboxFull:z.boolean().optional(),enabled:z.boolean().optional(),label:z.string().trim().min(1).max(100).optional(),workRoot:WorkRoot.optional(),confirmFingerprint:z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/).optional()}).strict();
export const DevHostAliasInput=z.union([SshAlias,z.literal(LOCAL_HOST)]);

/** Reads only regular files, bounded, never key files (same rule as ssh-hosts.ts). */
const fileSource:SshConfigSource={
 read:async path=>{try{const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK);try{if(!(await file.stat()).isFile())return undefined;const buffer=Buffer.alloc(SSH_CONFIG_LIMITS.bytes+1),{bytesRead}=await file.read(buffer,0,buffer.length,0);return buffer.toString('utf8',0,bytesRead);}finally{await file.close();}}catch{return undefined;}},
 list:async directory=>{try{return await readdir(directory);}catch{return [];}},
};

/** Aliases that look like infrastructure (cloud compute/storage nodes, hosts behind a jump host): listed, but folded away and off by default. */
export function looksInfra(alias:string,proxied:boolean):boolean{return proxied||/^(node|storage|compute|controller|ceph|osd|kvm|hv)[-_]?\d+$/i.test(alias);}

// ---- detection ----------------------------------------------------------------------------------------------------------------

/**
 * POSIX sh, so it also runs where bash is missing (it then reports no bash). Prints key=value lines only; the login shell's PATH is used
 * for the tool lookup, as an interactive session of that user would see it (Homebrew, nvm …).
 */
export const DETECT_SCRIPT=[
 'echo agentos-detect=1',
 'os=$(uname -s); echo "os=$os"; echo "arch=$(uname -m)"; echo "home=$HOME"; echo "user=$(id -un)"; echo "shell=${SHELL:-}"',
 'if [ "$os" = Darwin ]; then',
 ' echo "osVersion=macOS $(sw_vers -productVersion 2>/dev/null)"; echo "cpus=$(sysctl -n hw.ncpu 2>/dev/null)"; echo "memBytes=$(sysctl -n hw.memsize 2>/dev/null)"',
 ' echo "load=$(sysctl -n vm.loadavg 2>/dev/null | tr -d \'{}\')"',
 ' echo "memAvailBytes=$(vm_stat 2>/dev/null | awk \'/page size of/{s=$8} /Pages free/{f=$3} /Pages inactive/{i=$3} /Pages speculative/{p=$3} END{gsub(/\\./,"",f);gsub(/\\./,"",i);gsub(/\\./,"",p);if(s)printf "%.0f",(f+i+p)*s}\')"',
 'else',
 ' if [ -r /etc/os-release ]; then . /etc/os-release; fi; echo "osVersion=${PRETTY_NAME:-$os $(uname -r)}"',
 ' echo "cpus=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)"',
 ' echo "memKb=$(awk \'/^MemTotal:/{print $2}\' /proc/meminfo 2>/dev/null)"; echo "memAvailKb=$(awk \'/^MemAvailable:/{print $2}\' /proc/meminfo 2>/dev/null)"',
 ' echo "load=$(cut -d" " -f1-3 /proc/loadavg 2>/dev/null)"',
 'fi',
 'echo "diskFreeKb=$(df -Pk "$HOME" 2>/dev/null | awk \'NR==2{print $4}\')"',
 'P=$("${SHELL:-/bin/sh}" -lc \'printf %s "$PATH"\' </dev/null 2>/dev/null); if [ -n "$P" ]; then PATH=$P; export PATH; fi',
 'for t in '+DEV_TOOLS.join(' ')+'; do',
 ' if command -v "$t" >/dev/null 2>&1; then',
 '  case $t in python3) v=$(python3 --version 2>&1);; *) v=$("$t" --version 2>&1 </dev/null | head -n 1);; esac',
 '  echo "tool.$t=$(printf %s "$v" | head -n 1 | tr -d \'\\r\' | cut -c1-80)"',
 ' fi',
 'done',
].join('\n');

const num=(value:string|undefined)=>{const parsed=Number((value??'').trim());return Number.isFinite(parsed)&&(value??'').trim()!==''?parsed:null;};
/** Facts and status from DETECT_SCRIPT output; null when the output is not the script's (marker missing). */
export function parseDetect(output:string,now=new Date()):{facts:DevHostFacts;status:DevHostStatus}|null{
 const values=new Map<string,string>();
 for(const line of output.split(/\r?\n/)){const at=line.indexOf('=');if(at>0&&/^[a-zA-Z][\w.-]*$/.test(line.slice(0,at))&&!values.has(line.slice(0,at)))values.set(line.slice(0,at),line.slice(at+1).trim());}
 if(values.get('agentos-detect')!=='1')return null;
 const memBytes=num(values.get('memBytes')),memKb=num(values.get('memKb')),availBytes=num(values.get('memAvailBytes')),availKb=num(values.get('memAvailKb')),disk=num(values.get('diskFreeKb'));
 const load=(values.get('load')??'').trim().split(/\s+/).map(Number).filter(Number.isFinite).slice(0,3);
 const tools:Record<string,string>={};
 for(const name of DEV_TOOLS){const version=values.get('tool.'+name);if(version!==undefined)tools[name]=version.slice(0,100)||'(버전 모름)';}
 const clip=(value:string|undefined,max:number)=>(value??'').slice(0,max);
 return {
  facts:{os:clip(values.get('os'),40)||'unknown',osVersion:clip(values.get('osVersion'),120),arch:clip(values.get('arch'),40),cpus:Math.max(0,Math.floor(num(values.get('cpus'))??0)),
   memoryMb:Math.round(memBytes!==null?memBytes/1048576:memKb!==null?memKb/1024:0),home:clip(values.get('home'),512),user:clip(values.get('user'),64),shell:clip(values.get('shell'),200),
   diskFreeMb:disk===null?null:Math.round(disk/1024),tools},
  status:{online:true,load:load.length?load:null,memAvailableMb:availBytes!==null?Math.round(availBytes/1048576):availKb!==null?Math.round(availKb/1024):null,checkedAt:now.toISOString(),error:null},
 };
}

// ---- ssh / rsync arguments -------------------------------------------------------------------------------------------------------

export const pinnedAlias=(alias:string)=>'agentos-dev-'+alias;
/** Where a typed-in connection goes; ssh then reads no config file (`-F /dev/null`). `identities`: key files in order; `only`: the owner's key for it alone. */
export interface ManualSsh {user:string;host:string;port:number;identities:string[];only:boolean}
function manualOptions(manual:ManualSsh,quote:boolean):string[]{
 for(const path of manual.identities)if(!/^(\/|~\/)/.test(path)||/["%\0\n]/.test(path)||!quote&&/\s/.test(path))throw new AppError('invalid_input','SSH identity path must be absolute and plain',422);
 return ['HostName='+SshHostName.parse(manual.host),'User='+SshUser.parse(manual.user),'Port='+SshPort.parse(manual.port),'ProxyCommand=none','ProxyJump=none',
  ...manual.identities.map(path=>'IdentityFile='+(quote?'"'+path+'"':path)),...manual.only?['IdentitiesOnly=yes','IdentityAgent=none']:[]];
}
const noConfig=(manual?:ManualSsh)=>manual?['-F','/dev/null']:[];
const hostKeyAlgorithms=(type:string)=>type==='ssh-rsa'?'rsa-sha2-512,rsa-sha2-256':type;
/**
 * `-o` options of every dev-host connection, on top of the owner's ~/.ssh/config for the alias (User, Port, HostName, IdentityFile,
 * ProxyJump stay the owner's): never prompts, only the pinned host key, no forwarding, no shared control socket (a master opened
 * elsewhere would skip the host key check).
 */
export function devSshOptions(hostKeyType:string,knownHostsFile:string,alias:string,connectTimeoutSeconds=10,quote=true,manual?:ManualSsh):string[]{
 if(!knownHostsFile.startsWith('/')||/["%\0\n]/.test(knownHostsFile))throw new AppError('invalid_input','Pinned known_hosts path must be absolute and plain',422);
 return [...manual?manualOptions(manual,quote):[],'BatchMode=yes','ConnectTimeout='+Math.max(1,Math.min(30,Math.floor(connectTimeoutSeconds))),'StrictHostKeyChecking=yes','UserKnownHostsFile='+(quote?'"'+knownHostsFile+'"':knownHostsFile),'GlobalKnownHostsFile=/dev/null',
  'HostKeyAlias='+pinnedAlias(alias),'HostKeyAlgorithms='+hostKeyAlgorithms(hostKeyType),'UpdateHostKeys=no','CheckHostIP=no','VerifyHostKeyDNS=no','KnownHostsCommand=none',
  'PasswordAuthentication=no','KbdInteractiveAuthentication=no','ForwardAgent=no','ForwardX11=no','ClearAllForwardings=yes','PermitLocalCommand=no','RemoteCommand=none','RequestTTY=no',
  'ControlMaster=no','ControlPath=none','Tunnel=no','ServerAliveInterval=15','ServerAliveCountMax=3','LogLevel=ERROR'];
}
/** Argument array for /usr/bin/ssh (spawned with shell:false). The remote argv is quoted element by element (remoteCommand), so no element is ever interpreted. */
export function devSshArgv(alias:string,hostKeyType:string,knownHostsFile:string,remoteArgv:readonly string[],options:{connectTimeoutSeconds?:number;stdin?:boolean;manual?:ManualSsh|undefined}={}):string[]{
 SshAlias.parse(alias);
 return ['-T',...options.stdin?[]:['-n'],'-a','-x',...noConfig(options.manual),...devSshOptions(hostKeyType,knownHostsFile,alias,options.connectTimeoutSeconds??10,true,options.manual).flatMap(option=>['-o',option]),'--',alias,remoteCommand(remoteArgv)];
}
/** The `-e` command rsync starts ssh with (rsync splits it at spaces, so the pinned file lives in a path without any). */
export function devRsyncShell(alias:string,hostKeyType:string,knownHostsFile:string,manual?:ManualSsh):string{
 if(!/^\/[A-Za-z0-9._/-]+$/.test(knownHostsFile))throw new AppError('invalid_input','rsync needs a pinned known_hosts path without spaces',422);
 return [SSH_BINARY,'-T','-a','-x',...noConfig(manual),...devSshOptions(hostKeyType,knownHostsFile,alias,10,false,manual).flatMap(option=>['-o',option])].join(' ');
}
export interface RsyncPlan {direction:'push'|'pull';alias:string;local:string;remote:string;delete:boolean;excludes:readonly string[]}
/** rsync argument array: contents of `local`/ to `remote`/ (push) or back (pull). A pull never deletes local files. */
export function devRsyncArgs(plan:RsyncPlan,shell:string):string[]{
 if(!SafePath.test(plan.remote)||!plan.remote.startsWith('/'))throw new AppError('invalid_input','Remote path must be absolute and plain',422);
 SshAlias.parse(plan.alias);
 const local=plan.local.replace(/\/+$/,'')+'/',remote=plan.alias+':'+plan.remote.replace(/\/+$/,'')+'/';
 return ['-a',...plan.direction==='push'&&plan.delete?['--delete']:[],...[...SECRET_EXCLUDES,...plan.excludes].flatMap(pattern=>['--exclude',pattern]),'-e',shell,'--',...plan.direction==='push'?[local,remote]:[remote,local]];
}

/**
 * Runs `bash -c command` in `cwd` under the work root (created on first use), with the login shell's PATH. The command is its own process
 * group (set -m, switched off again right after); a watcher reads the ssh channel's stdin, which AgentOS keeps open and never writes: when the local ssh ends (timeout,
 * cancel), stdin closes and the watcher stops the whole group, so nothing keeps running on the remote computer.
 */
export const EXEC_WRAPPER=[
 'mkdir -p -- "$1" 2>/dev/null',
 'cd -- "$2" 2>/dev/null || { echo "agentos: no such working directory on this computer: $2" >&2; exit 97; }',
 'P=$("${SHELL:-/bin/sh}" -lc \'printf %s "$PATH"\' </dev/null 2>/dev/null); if [ -n "$P" ]; then export PATH="$P"; fi',
 'exec 3<&0',
 'set -m',
 'bash -c "$3" </dev/null &',
 'job=$!',
 // Job control only to give the command its own process group: off again, so bash prints no job notices into the output.
 'set +m',
 '( read -r _ <&3; kill -TERM -- -"$job" 2>/dev/null; sleep 3; kill -KILL -- -"$job" 2>/dev/null ) >/dev/null 2>&1 &',
 'watch=$!',
 'wait "$job"; code=$?',
 'kill "$watch" 2>/dev/null',
 'exit "$code"',
].join('\n');
export function remoteExecArgv(root:string,cwd:string,command:string):string[]{return ['bash','-c',EXEC_WRAPPER,'agentos-exec',root,cwd,command];}

// ---- paths on the remote computer ------------------------------------------------------------------------------------------------

const expandHome=(path:string,home:string)=>path==='~'?home:path.startsWith('~/')?posix.join(home,path.slice(2)):path;
export const insidePosix=(root:string,path:string)=>{const a=posix.normalize(root).replace(/\/+$/,''),b=posix.normalize(path);return b===a||b.startsWith(a+'/');};
/** The work root as an absolute path of the remote user's home. */
export function resolveWorkRoot(workRoot:string,home:string):string{return posix.normalize(expandHome(workRoot,home)).replace(/\/+$/,'')||'/';}
/** A command's working directory: relative to the work root (default), `~` paths in the remote home, absolute as given. */
export function resolveRemoteCwd(root:string,home:string,cwd?:string):string{
 if(cwd===undefined||cwd==='.'||cwd==='')return root;
 if(/[\0\n\r]/.test(cwd))throw new AppError('invalid_input','cwd contains a control character',422);
 const expanded=expandHome(cwd,home);
 return posix.normalize(expanded.startsWith('/')?expanded:posix.join(root,expanded));
}
/** Places a remote write may go besides the work root without asking. */
const scratch=['/tmp','/var/tmp','/private/tmp','/dev'];
const writeLike=/(^|[\s;&|(`])(rm|mv|cp|tee|mkdir|rmdir|touch|chmod|chown|chgrp|ln|dd|truncate|install|rsync|scp|unzip|tar|curl\s[^;|&]*-o|wget|git\s+(clone|init|worktree)|sed\s+-i|perl\s+-p?i|npm\s+(i|install)\s+-g|pip3?\s+install|brew|apt(-get)?|systemctl|launchctl|crontab|docker\s+(run|rm|rmi|volume|system))\b|>>?|\bsudo\b/;
/**
 * Why a remote command may write outside the host's work root, or null: a working directory outside it, or a write-like command that
 * names a path outside it. A heuristic that only decides whether to ask (the remote computer has no sandbox); docs/sandboxes.md says so.
 */
export function outsideWorkRoot(command:string,cwd:string,root:string,home:string):string|null{
 if(!insidePosix(root,cwd))return '작업 루트('+root+') 밖의 폴더에서 실행: '+cwd;
 if(/\bsudo\b/.test(command))return 'sudo를 씁니다';
 if(!writeLike.test(command))return null;
 for(const match of command.matchAll(/(?:^|[\s=:'"(<>|;&])((?:~|\.\.|\/)[^\s'"`;|&()<>]*)/g)){
  const raw=match[1]!;if(raw==='~'&&!/\bcd\b/.test(command))continue;
  const path=posix.normalize(raw.startsWith('/')?raw:raw.startsWith('~')?expandHome(raw,home):posix.join(cwd,raw));
  if(insidePosix(root,path)||scratch.some(base=>insidePosix(base,path)))continue;
  return '작업 루트('+root+') 밖의 경로에 쓸 수 있는 명령: '+raw;
 }
 return null;
}

// ---- the service -----------------------------------------------------------------------------------------------------------------

type Run=typeof runProcess;
export interface DevHostServiceOptions {
 /** PrivateStore-like: dev-hosts.json. */
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>;/** Preferred: another generation never reads a half-written file. */setAtomic?(name:string,value:string):Promise<void>};
 /** AgentOS's own key, tried by typed-in connections without a key of their own (ssh-identity.ts); null: none was made. */
 identityFile?:()=>Promise<string|null>;
 /** Private directory for the pinned known_hosts files (never reachable by agents). */
 privateDir:string;
 launchMaster?:LaunchMaster;
 home?:string;env?:NodeJS.ProcessEnv;run?:Run;config?:SshConfigSource;
 agent?:Pick<SshAgentLocator,'locate'|'invalidate'>;
 /** The owner notification path (a changed host key). */
 notifyOwner?:(text:string)=>Promise<void>;
 now?:()=>Date;
 onError?:(error:unknown)=>void;
}
export interface DevHostCandidate {alias:string;registered:boolean;infra:boolean;proxied:boolean;user:string|null;hostname:string|null;port:number|null}
export interface DevHostKeyView {type:string;fingerprint:string;known:boolean;scanned:boolean}
export interface DevHostView {sandboxFull?:boolean;connection?:ConnectionStatus;alias:string;label:string;enabled:boolean;usable:boolean;workRoot:string;workRootPath:string|null;fingerprint:string|null;facts:DevHostFacts|null;status:DevHostStatus|null;blocked:string|null;updatedAt:string;manual?:{user:string;host:string;port:number;key:SshKeyInfo|null}}
type Effective={user:string;hostname:string;port:number;proxied:boolean;hostKeyAlias:string|null};

export class DevHostService{
 private registry:Registry={version:1,hosts:{}};private loaded=false;private writing:Promise<unknown>=Promise.resolve();
 /** The file texts the registry in memory came from; another text on disk was written by another AgentOS generation. */
 private seen=new Map<string,string>();
 /** Why the on/off state cannot be read; while set, every connection counts as off and nothing is written over the file. */
 private unreadable:string|null=null;
 private readonly grants=new SshGrants();private readonly closers=new Set<(alias:string)=>void>();
 /** Counts switch-offs, so a switch-on that was still connecting never wins over a later switch-off. */
 private readonly offs=new Map<string,number>();
 private timer:NodeJS.Timeout|undefined;
 readonly keys:SshKeyStore;
 private readonly home:string;private readonly env:NodeJS.ProcessEnv;private readonly run:Run;private readonly source:SshConfigSource;private readonly agent:Pick<SshAgentLocator,'locate'|'invalidate'>;
 private effectiveCache=new Map<string,{at:number;value:Effective|null}>();
 private refreshing=new Map<string,Promise<void>>();
 private syncLocks=new Map<string,Promise<unknown>>();
 private local:{facts:DevHostFacts;status:DevHostStatus}|null=null;
 readonly connections:SandboxConnections;
 constructor(readonly options:DevHostServiceOptions){
  this.home=options.home??homedir();this.env=options.env??process.env;this.run=options.run??runProcess;this.source=options.config??fileSource;
  this.keys=new SshKeyStore(options.privateDir);
  this.connections=new SandboxConnections(join(options.privateDir,'sandbox-sockets'),async alias=>{
   const key=this.require(alias).entry.hostKey!,pin=await this.pinnedFile(alias,key),env=await this.sshEnv();
   const manual=await this.manualSsh(alias);
   if(this.require(alias).entry.hostKey?.fingerprint!==key.fingerprint)throw new AppError('forbidden','접속 중 호스트 구성이 바뀌었습니다.',403);
   return {alias,options:devSshOptions(key.type,pin,alias,10,true,manual),env,...manual?{config:'/dev/null'}:{}};
  },DevHostService.keyChanged,alias=>this.blockForKeyChange(alias),options.launchMaster);
  this.agent=options.agent??new SshAgentLocator({home:this.home,env:this.env,run:this.run});
 }
 private now(){return this.options.now?.()??new Date();}
 private get knownDir(){return join(this.options.privateDir,'dev-hosts-known');}

 // -- registry
 async load(){
  await this.reconcile();
  this.loaded=true;return this;
 }
 private async ready(){if(!this.loaded)await this.load();}
 private serial<T>(work:()=>Promise<T>):Promise<T>{const next=this.writing.then(work,work);this.writing=next.catch(()=>{});return next;}
 /**
  * Takes over what is on disk now (another generation may have written it). Unreadable, broken or vanished state closes everything.
  * `except`: an entry this process is changing itself. False: the state cannot be read.
  */
 private async adopt(except?:string,retry=true):Promise<boolean>{
  try{
   const [dev,typed]=await Promise.all([this.options.store.get(DEV_HOSTS_FILE),this.options.store.get(CONNECTIONS_FILE)]),seen=this.seen;
   const now=new Map<string,string>();if(typeof dev==='string')now.set(DEV_HOSTS_FILE,dev);if(typeof typed==='string')now.set(CONNECTIONS_FILE,typed);
   const same=(name:string)=>now.get(name)===seen.get(name);
   if(this.unreadable===null&&same(DEV_HOSTS_FILE)&&same(CONNECTIONS_FILE))return true;
   for(const name of seen.keys())if(!now.has(name))throw new Error(name+' 파일이 없어졌습니다');
   const hosts:Record<string,DevHostEntry>={};
   for(const [name,schema] of [[DEV_HOSTS_FILE,RegistryFile],[CONNECTIONS_FILE,ConnectionsFile]] as const){
    const text=now.get(name);if(typeof text!=='string')continue;
    let value:unknown;try{value=JSON.parse(text);}catch{throw new Error(name+' is not JSON');}
    const parsed=schema.safeParse(value);if(!parsed.success)throw new Error(name+' is not readable');
    Object.assign(hosts,parsed.data.hosts);
   }
   this.unreadable=null;this.seen=now;this.merge(hosts,except);return true;
  }catch(error){
   // v0.1.48 rewrites the file in place: while it still runs beside this one, a read may meet a half-written file. Once more, then closed.
   if(retry&&this.unreadable===null){await new Promise(done=>setTimeout(done,100));return this.adopt(except,false);}
   if(this.unreadable===null){
    this.unreadable='SSH 연결 상태 파일을 읽을 수 없습니다 ('+(error instanceof Error?error.message:'알 수 없는 오류').slice(0,200)+')';this.options.onError?.(new Error(this.unreadable));
    for(const alias of new Set([...Object.keys(this.registry.hosts),...this.grants.keys()]))this.revoke(alias,connectionStateUnreadable());
   }
   return false;
  }
 }
 /** Entries keep their identity: a check in progress writes its result into the entry it started with. */
 private merge(next:Record<string,DevHostEntry>,except?:string){
  const hosts=this.registry.hosts,permission=(entry:DevHostEntry|undefined)=>entry&&DevHostService.on(entry)?JSON.stringify([entry.hostKey!.fingerprint,entry.manual??null,entry.sandboxFull===true]):null;
  for(const alias of new Set([...Object.keys(hosts),...Object.keys(next)])){
   if(alias===except)continue;
   const before=Object.hasOwn(hosts,alias)?hosts[alias]:undefined,after=Object.hasOwn(next,alias)?next[alias]:undefined,was=permission(before),label=before?.label??alias;
   if(!after)delete hosts[alias];
   else if(before){for(const name of Object.keys(before))delete (before as Record<string,unknown>)[name];Object.assign(before,after);}
   else hosts[alias]=after;
   if(was!==null&&was!==permission(after))this.revoke(alias,connectionOff(label));
  }
 }
 /** Called before every agent use and by watch(): a switch-off made in another generation ends this one's sessions too. */
 async reconcile(){await this.serial(()=>this.adopt());}
 watch(intervalMs=2000){clearInterval(this.timer);this.timer=setInterval(()=>void this.reconcile(),intervalMs);this.timer.unref();}
 unwatch(){clearInterval(this.timer);}
 /** The reason no connection may be used, or null. */
 get stateError(){return this.unreadable;}
 /** Writes the registry. `alias`: the entry this change is about; every other entry follows the file. Without it: check results only. */
 private persist(alias?:string){
  return this.serial(async()=>{
   if(!await this.adopt(alias))throw connectionStateUnreadable();
   const entries=Object.entries(this.registry.hosts),store=this.options.store;
   for(const [name,typed] of [[DEV_HOSTS_FILE,false],[CONNECTIONS_FILE,true]] as const){
    const hosts=Object.fromEntries(entries.filter(([,entry])=>!!entry.manual===typed)),text=JSON.stringify({version:1,hosts});
    if(text===this.seen.get(name)||!this.seen.has(name)&&!Object.keys(hosts).length)continue;
    try{if(store.setAtomic)await store.setAtomic(name,text);else await store.set(name,text);}catch(error){this.options.onError?.(error);throw error;}
    this.seen.set(name,text);
   }
  });
 }
 /** Ends everything that runs over a connection now: commands, copies, shells, forwards and the shared master. */
 private revoke(alias:string,reason:Error){
  this.offs.set(alias,(this.offs.get(alias)??0)+1);this.grants.revoke(alias,reason);this.connections.close(alias);
  for(const close of this.closers)close(alias);
 }
 /** Aborted when the connection is switched off, blocked, removed or its state becomes unreadable. Take it together with `require`. */
 signal(alias:string):AbortSignal{return this.grants.signal(alias);}
 onRevoke(close:(alias:string)=>void){this.closers.add(close);}
 private static on(entry:DevHostEntry){return entry.enabled&&!!entry.hostKey&&!entry.blocked;}
 entry(alias:string):DevHostEntry|undefined{return Object.hasOwn(this.registry.hosts,alias)?this.registry.hosts[alias]:undefined;}
 /** Hosts the agent may use now (switched on, key pinned, not stopped by a key change). */
 usable():[string,DevHostEntry][]{return this.unreadable!==null?[]:Object.entries(this.registry.hosts).filter(([,entry])=>DevHostService.on(entry));}
 entries():[string,DevHostEntry][]{return Object.entries(this.registry.hosts);}
 usableCount(){return this.usable().length;}
 view(alias:string,entry:DevHostEntry):DevHostView{
  return {alias,sandboxFull:entry.sandboxFull===true,connection:this.connections.status(alias),label:entry.label,enabled:entry.enabled,usable:this.unreadable===null&&DevHostService.on(entry),workRoot:entry.workRoot,workRootPath:entry.facts?.home?resolveWorkRoot(entry.workRoot,entry.facts.home):null,
   fingerprint:entry.hostKey?.fingerprint??null,facts:entry.facts,status:entry.status,blocked:entry.blocked,updatedAt:entry.updatedAt,
   ...entry.manual?{manual:{user:entry.manual.user,host:entry.manual.host,port:entry.manual.port,key:entry.manual.key?{type:entry.manual.key.type,fingerprint:entry.manual.key.fingerprint}:null}}:{}};
 }

 // -- ssh plumbing
 private async sshEnv(){const location=await this.agent.locate(),{SSH_AUTH_SOCK:_unused,...rest}=this.env;return sshEnvironment(true,location.socket?{...rest,SSH_AUTH_SOCK:location.socket}:rest);}
 private async pinnedFile(alias:string,key:z.infer<typeof HostKey>):Promise<string>{
  await mkdir(this.knownDir,{recursive:true,mode:0o700});await chmod(this.knownDir,0o700);
  const path=join(this.knownDir,SshAlias.parse(alias)+'.known_hosts'),line=pinnedAlias(alias)+' '+key.type+' '+key.key+'\n';
  const temp=path+'.'+randomUUID()+'.tmp';await writeFile(temp,line,{mode:0o600,flag:'wx'});await rename(temp,path);
  return path;
 }
 /** ssh arguments of a typed-in connection; undefined for ~/.ssh/config aliases. */
 async manualSsh(alias:string):Promise<ManualSsh|undefined>{
  const manual=this.entry(alias)?.manual;if(!manual)return undefined;
  const {user,host,port}=manual;
  if(manual.key)return {user,host,port,identities:[await this.keys.file(manual.key.id)],only:true};
  const own=await this.options.identityFile?.().catch(()=>null);
  return {user,host,port,identities:[...own?[own]:[],'~/.ssh/id_ed25519','~/.ssh/id_ecdsa','~/.ssh/id_rsa'],only:false};
 }
 /** rsync splits its ssh command at spaces: private key paths get a link without any for the time of one call (never a copy of the key). */
 private async withPlainIdentities<T>(manual:ManualSsh|undefined,work:(manual:ManualSsh|undefined)=>Promise<T>):Promise<T>{
  if(!manual)return work(undefined);
  const dir=join(tmpdir(),'agentos-dev-hosts');await mkdir(dir,{recursive:true,mode:0o700});await chmod(dir,0o700);
  const links:string[]=[];
  try{
   const identities:string[]=[];
   for(const path of manual.identities){if(!path.startsWith('/')){identities.push(path);continue;}const link=join(dir,randomUUID()+'.identity');await symlink(path,link);links.push(link);identities.push(link);}
   return await work({...manual,identities});
  }finally{for(const link of links)await unlink(link).catch(()=>{});}
 }
 /** A single-use copy of the pin in the system temp directory (no spaces in the path, for rsync's -e); removed after use. */
 private async withTempPin<T>(alias:string,key:z.infer<typeof HostKey>,work:(path:string)=>Promise<T>):Promise<T>{
  const dir=join(tmpdir(),'agentos-dev-hosts');await mkdir(dir,{recursive:true,mode:0o700});await chmod(dir,0o700);
  const path=join(dir,randomUUID()+'.known_hosts');await writeFile(path,pinnedAlias(alias)+' '+key.type+' '+key.key+'\n',{mode:0o600,flag:'wx'});
  try{return await work(path);}finally{await unlink(path).catch(()=>{});}
 }
 /** Effective user/host/port of a config alias from `ssh -G` (never connects); identity file paths are never read or returned. */
 async effective(alias:string,maxAgeMs=300_000):Promise<Effective|null>{
  const manual=this.entry(alias)?.manual;if(manual)return {user:manual.user,hostname:manual.host,port:manual.port,proxied:false,hostKeyAlias:null};
  if(!SshAlias.safeParse(alias).success)return null;
  const cached=this.effectiveCache.get(alias);if(cached&&Date.now()-cached.at<maxAgeMs)return cached.value;
  const result=await this.run(SSH_BINARY,['-G','--',alias],{env:sshEnvironment(false,this.env),timeoutMs:5000,maxOutput:262144}).catch(()=>null);
  let value:Effective|null=null;
  if(result&&result.code===0){const g=parseSshG(result.output);value={user:g.user,hostname:g.hostname,port:g.port,proxied:g.proxy,hostKeyAlias:g.hostKeyAlias};}
  this.effectiveCache.set(alias,{at:Date.now(),value});return value;
 }
 private async configAliases(){return parseSshConfig(this.source,this.home);}
 private async requireAlias(alias:string){
  if(this.entry(alias)?.manual)return;
  const parsed=SshAlias.safeParse(alias);if(!parsed.success)throw new AppError('invalid_input','SSH 별칭 형식이 아닙니다',422);
  const listing=await this.configAliases();
  if(!listing.aliases.some(item=>item.alias===alias))throw new AppError('not_found','~/.ssh/config에서 이 별칭(Host)을 찾지 못했습니다: '+alias,404);
 }
 /** Host keys for an alias: the owner's known_hosts entries and (direct hosts only) a fresh scan. */
 async hostKeys(_alias:string,target:Effective){
  const knownName=target.hostKeyAlias&&/^[A-Za-z0-9._-]{1,253}$/.test(target.hostKeyAlias)?target.hostKeyAlias:knownHostsName(target.hostname,target.port);
  const known=await this.run(SSH_KEYGEN,['-F',knownName],{env:sshEnvironment(false,this.env),timeoutMs:5000,maxOutput:262144}).catch(()=>null);
  const knownKeys=known&&known.code===0?parseHostKeys(known.output).filter(key=>!key.revoked):[];
  let scanned:typeof knownKeys=[];
  if(!target.proxied&&/^[A-Za-z0-9.:_-]{1,253}$/.test(target.hostname)){
   const scan=await this.run(SSH_KEYSCAN,['-T','5','-p',String(target.port),'-t','ed25519,ecdsa,rsa','--',target.hostname],{env:sshEnvironment(false,this.env),timeoutMs:15000,maxOutput:65536}).catch(()=>null);
   scanned=scan?parseHostKeys(scan.output).filter(key=>!key.revoked):[];
  }
  const knownSet=new Set(knownKeys.map(key=>key.fingerprint)),scanSet=new Set(scanned.map(key=>key.fingerprint));
  const all=new Map<string,{type:string;key:string;fingerprint:string}>();for(const key of [...knownKeys,...scanned])all.set(key.fingerprint,key);
  const mismatch=knownKeys.length>0&&scanned.length>0&&!scanned.some(key=>knownSet.has(key.fingerprint));
  const found=scanned.find(key=>knownSet.has(key.fingerprint))??(target.proxied?knownKeys[0]:undefined);
  const trusted=found?HostKey.safeParse({type:found.type,key:found.key,fingerprint:found.fingerprint}):null;
  return {knownName,mismatch,trusted:trusted?.success?trusted.data:null,keys:[...all.values()].map(key=>({type:key.type,fingerprint:key.fingerprint,known:knownSet.has(key.fingerprint),scanned:scanSet.has(key.fingerprint)})),raw:all};
 }
 /** One BatchMode command against the pinned key; `classify` reports a changed host key (and stops the host when it is registered). */
 private async sshRun(alias:string,key:z.infer<typeof HostKey>,argv:readonly string[],options:{timeoutMs:number;maxOutput:number;signal?:AbortSignal}){
  const env=await this.sshEnv(),manual=await this.manualSsh(alias);
  return this.withTempPin(alias,key,async file=>this.run(SSH_BINARY,devSshArgv(alias,key.type,file,argv,{connectTimeoutSeconds:10,manual}),{env,timeoutMs:options.timeoutMs,maxOutput:options.maxOutput,...options.signal?{signal:options.signal}:{}}));
 }
 /** Whether an ssh result means the pinned host key no longer matches. */
 static keyChanged(code:number|null,output:string):boolean{
  if(sshFailure(code,output)?.code==='ssh_host_key_mismatch')return true;
  const lines=output.trim().split(/\r?\n/).filter(Boolean);
  return code===255&&lines.length<=2&&lines.some(line=>/^Unable to negotiate with .* no matching host key type found/.test(line));
 }
 /** A changed host key: the host is switched off at once and the owner is told (notification path), never silently re-pinned. */
 async blockForKeyChange(alias:string){
  const entry=this.entry(alias);if(!entry||entry.blocked)return;
  const at=this.now().toISOString();entry.enabled=false;entry.blocked='호스트 키가 고정한 키('+(entry.hostKey?.fingerprint??'?')+')와 다릅니다 ('+at+'). 서버 재설치가 확실하면 연결 시험 후 새 지문을 확인하고 다시 켜세요.';entry.updatedAt=at;
  this.revoke(alias,new AppError('ssh_host_key_mismatch','SSH 호스트 키가 고정한 키와 달라 연결을 닫았습니다. 소유자가 확인해야 합니다.',409));
  await this.persist(alias).catch(()=>{});
  await this.options.notifyOwner?.('⚠ 개발 컴퓨터 "'+entry.label+'"('+alias+')의 SSH 호스트 키가 AgentOS가 고정한 키와 다릅니다. 중간자 공격일 수 있어 이 컴퓨터를 끄고 에이전트 작업을 멈췄습니다. 서버가 재설치된 것이 확실하면 설정 › SSH 연결에서 연결 시험으로 새 지문을 확인한 뒤 다시 켜세요.').catch(error=>this.options.onError?.(error));
 }
 private async detect(alias:string,key:z.infer<typeof HostKey>,signal?:AbortSignal):Promise<{facts:DevHostFacts;status:DevHostStatus}>{
  const result=await this.sshRun(alias,key,['/bin/sh','-c',DETECT_SCRIPT],{timeoutMs:25000,maxOutput:65536,...signal?{signal}:{}});
  if(DevHostService.keyChanged(result.code,result.output)){await this.blockForKeyChange(alias);throw new AppError('ssh_host_key_mismatch','호스트 키가 고정한 키와 다릅니다. 이 컴퓨터를 끄고 소유자에게 알렸습니다.',409);}
  if(result.timedOut)throw new AppError('ssh_connection_failed','연결 확인 시간이 초과되었습니다 (25초).',504);
  const failure=sshFailure(result.code,result.output);
  if(failure&&failure.effects==='none')throw new AppError(failure.code,failure.message,502);
  const parsed=parseDetect(result.output,this.now());
  if(!parsed)throw new AppError('ssh_connection_failed','탐지 결과를 읽지 못했습니다 (종료 코드 '+String(result.code)+'). 원격 셸 설정을 확인하세요.',502);
  return parsed;
 }
 /** This computer's facts (node's os module and the same tool lookup). */
 async localFacts():Promise<{facts:DevHostFacts;status:DevHostStatus}>{
  const probe=await this.run('/bin/sh',['-c',DETECT_SCRIPT],{env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:this.home,SHELL:this.env.SHELL??'/bin/sh',LANG:'en_US.UTF-8'},timeoutMs:15000,maxOutput:16384}).catch(()=>null);
  const detected=probe?parseDetect(probe.output,this.now()):null;
  if(detected){this.local=detected;return detected;}
  const tools:Record<string,string>={};
  const now=this.now().toISOString(),[l1,l5,l15]=loadavg();
  this.local={facts:{os:platform()==='darwin'?'Darwin':platform()==='linux'?'Linux':platform(),osVersion:platform()+' '+release(),arch:arch(),cpus:cpus().length,memoryMb:Math.round(totalmem()/1048576),home:this.home,user:userInfo().username,shell:this.env.SHELL??'',diskFreeMb:null,tools},
   status:{online:true,load:[l1!,l5!,l15!].map(value=>Math.round(value*100)/100),memAvailableMb:Math.round(freemem()/1048576),checkedAt:now,error:null}};
  return this.local;
 }

 // -- owner API
 async overview(owner:Principal){
  requireOwner(owner);await this.ready();
  const listing=await this.configAliases();
  const candidates:DevHostCandidate[]=[];
  const queue=[...listing.aliases];const workers=Array.from({length:4},async()=>{
   for(let item=queue.shift();item;item=queue.shift()){const effective=await this.effective(item.alias);candidates.push({alias:item.alias,registered:!!this.entry(item.alias),infra:looksInfra(item.alias,effective?.proxied??false),proxied:effective?.proxied??false,user:effective?.user||null,hostname:effective?.hostname||null,port:effective?.port??null});}
  });
  await Promise.all(workers);
  const order=new Map(listing.aliases.map((item,index)=>[item.alias,index]));candidates.sort((a,b)=>(order.get(a.alias)??0)-(order.get(b.alias)??0));
  return {local:{alias:LOCAL_HOST,...await this.localFacts()},hosts:Object.entries(this.registry.hosts).map(([alias,entry])=>this.view(alias,entry)),candidates,warnings:listing.warnings,truncated:listing.truncated,defaultWorkRoot:DEFAULT_WORK_ROOT};
 }
 /** 연결 시험: effective target, host keys (known_hosts / scan / pin), and — when a key is trusted — a detection over BatchMode ssh. */
 async probe(owner:Principal,alias:string){
  requireOwner(owner);await this.ready();await this.reconcile();await this.requireAlias(alias);
  const target=await this.effective(alias,0);if(!target)throw new AppError('invalid_input','ssh -G로 별칭의 설정을 읽지 못했습니다',422);
  const keys=await this.hostKeys(alias,target),entry=this.entry(alias),pinned=entry?.hostKey??null;
  const pinStill=pinned?(keys.raw.has(pinned.fingerprint)||target.proxied&&keys.keys.length===0):false;
  if(pinned&&keys.keys.some(k=>k.scanned)&&!keys.keys.some(k=>k.scanned&&k.fingerprint===pinned.fingerprint))await this.blockForKeyChange(alias);
  const state=entry?.blocked?'changed':pinned?(pinStill?'pinned':'changed'):keys.mismatch?'mismatch':keys.trusted?(keys.keys.some(key=>key.scanned)?'known':'known-only'):keys.keys.length?'unknown':'unreachable';
  const use=state==='pinned'?pinned:state==='known'||state==='known-only'?keys.trusted:null;
  let detected:{facts:DevHostFacts;status:DevHostStatus}|null=null,error:string|null=null,code:string|undefined;
  if(use){try{detected=await this.detect(alias,use);}catch(failure){error=failure instanceof Error?failure.message:'연결 실패';code=failure instanceof AppError?failure.code:undefined;}}
  if(entry&&detected){entry.facts=detected.facts;entry.status=detected.status;entry.updatedAt=this.now().toISOString();await this.persist(alias);}
  else if(entry&&error){entry.status={online:false,load:null,memAvailableMb:null,checkedAt:this.now().toISOString(),error:error.slice(0,400),...code?{code}:{}};await this.persist(alias);}
  return {alias,target:{user:target.user,hostname:target.hostname,port:target.port,proxied:target.proxied},
   hostKey:{state,knownHostsName:keys.knownName,keys:keys.keys,pinned:pinned?.fingerprint??null,suggested:(use??null)?.fingerprint??null},
   facts:detected?.facts??null,status:detected?.status??null,error,...code?{code}:{},defaultWorkRoot:DEFAULT_WORK_ROOT};
 }
 /** Switch on/off, rename, change the work root. Switching on pins the key the owner confirmed (fresh: known_hosts and scan) and detects the host. */
 async save(owner:Principal,alias:string,value:unknown){
  requireOwner(owner);await this.ready();const input=DevHostSaveInput.parse(value??{});
  if(alias===LOCAL_HOST)throw new AppError('invalid_input','이 컴퓨터(local)는 항상 쓸 수 있어 설정할 것이 없습니다',422);
  // Off first, and before anything that can wait or fail: it must also work when the alias has left ~/.ssh/config.
  if(input.enabled===false){const entry=this.entry(alias);if(entry){entry.enabled=false;if(entry.status?.error)entry.status=null;entry.updatedAt=this.now().toISOString();this.revoke(alias,connectionOff(entry.label));await this.persist(alias);}}
  await this.reconcile();
  if(this.unreadable!==null)throw connectionStateUnreadable();
  if(!this.entry(alias)||input.enabled===true)await this.requireAlias(alias);
  const now=this.now().toISOString(),existing=this.entry(alias),offs=this.offs.get(alias)??0;
  const entry:DevHostEntry=existing??{label:alias,enabled:false,workRoot:DEFAULT_WORK_ROOT,hostKey:null,facts:null,status:null,blocked:null,addedAt:now,updatedAt:now};
  if(input.label)entry.label=input.label;
  if(input.workRoot)entry.workRoot=input.workRoot;
  if(input.enabled===true){
   const target=await this.effective(alias,0);if(!target)throw new AppError('invalid_input','ssh -G로 별칭의 설정을 읽지 못했습니다',422);
   const keys=await this.hostKeys(alias,target);
   const wanted=input.confirmFingerprint??(entry.hostKey&&!entry.blocked?entry.hostKey.fingerprint:undefined);
   if(!wanted)throw new AppError('invalid_input','켜려면 연결 시험에서 본 호스트 키 지문을 확인해 주세요 (confirmFingerprint)',422);
   if(keys.mismatch)throw new AppError('ssh_host_key_mismatch','~/.ssh/known_hosts의 키와 지금 서버가 제시한 키가 다릅니다. 중간자 공격 가능성이 있어 켜지 않았습니다. 서버 재설치가 확실하면 ssh-keygen -R '+keys.knownName+' 후 다시 시험하세요',409);
   if(!keys.raw.size)throw new AppError('ssh_host_unreachable','서버의 SSH 호스트 키를 받지 못했습니다. 주소·포트·네트워크를 확인하세요',503);
   const key=keys.raw.get(wanted);
   if(!key)throw new AppError('ssh_host_key_mismatch','확인한 지문이 지금 서버가 제시한 키(또는 known_hosts의 키)와 다릅니다. 고정하지 않았습니다',409);
   const pinned=HostKey.parse({type:key.type,key:key.key,fingerprint:key.fingerprint});
   // A switch-off meanwhile ends this attempt and wins.
   const overtaken=()=>{if((this.offs.get(alias)??0)!==offs)throw new AppError('revision_conflict','켜는 동안 이 연결이 꺼지거나 바뀌었습니다. 다시 확인하세요.',409);};
   const detected=await this.detect(alias,pinned,this.signal(alias)).catch(async error=>{
    if(!existing?.blocked)overtaken();
    if(existing&&error instanceof AppError&&!existing.blocked){existing.status={online:false,load:null,memAvailableMb:null,checkedAt:this.now().toISOString(),error:error.message.slice(0,400),code:error.code};await this.persist(alias).catch(()=>{});}
    throw error;
   });
   if(!detected.facts.tools.bash)throw new AppError('invalid_input','이 컴퓨터에 bash가 없어 명령을 실행할 수 없습니다',422);
   if(!detected.facts.home.startsWith('/'))throw new AppError('invalid_input','원격 사용자의 홈 디렉터리를 알 수 없습니다',422);
   overtaken();
   if(entry.hostKey?.fingerprint!==pinned.fingerprint)entry.sandboxFull=false;
   entry.hostKey=pinned;entry.facts=detected.facts;entry.status=detected.status;entry.blocked=null;entry.enabled=true;
   await this.pinnedFile(alias,pinned);
  }else if(input.enabled===false)entry.enabled=false;
  if(input.enabled!==undefined||input.workRoot)this.connections.close(alias);
  if(typeof input.sandboxFull==='boolean'){entry.sandboxFull=input.sandboxFull;this.connections.close(alias);}
  entry.updatedAt=now;this.registry.hosts[alias]=entry;await this.persist(alias);
  return this.view(alias,entry);
 }
 /** Forgets the host (registry and pin); nothing on the remote computer is touched. */
 async remove(owner:Principal,alias:string){
  requireOwner(owner);await this.ready();
  if(!this.entry(alias))throw new AppError('not_found','등록된 개발 컴퓨터가 아닙니다',404);
  const entry=this.entry(alias)!;
  entry.enabled=false;this.revoke(alias,connectionOff(entry.label));delete this.registry.hosts[alias];await this.persist(alias);
  if(entry.manual?.key)await this.keys.remove(entry.manual.key.id);
  await unlink(join(this.knownDir,SshAlias.parse(alias)+'.known_hosts')).catch(()=>{});
  return {removed:true};
 }

 /**
  * A typed-in connection: adds it (off, with the host key the owner confirmed) or changes where it goes and how it signs in. Whatever ran
  * over it ends; switching it on again is a separate step that connects first. The caller has checked the owner and scanned the key.
  */
 async putManual(owner:Principal,alias:string,value:{label:string;manual:ManualConnection;hostKey:{type:string;key:string;fingerprint:string}}){
  requireOwner(owner);await this.ready();await this.reconcile();if(this.unreadable!==null)throw connectionStateUnreadable();
  SshAlias.parse(alias);const now=this.now().toISOString(),existing=this.entry(alias);
  if(existing&&!existing.manual)throw new AppError('revision_conflict','같은 이름의 ~/.ssh/config 연결이 있습니다',409);
  const manual=Manual.parse(value.manual),hostKey=HostKey.parse({type:value.hostKey.type,key:value.hostKey.key,fingerprint:value.hostKey.fingerprint}),oldKey=existing?.manual?.key?.id;
  const entry:DevHostEntry=existing??{label:value.label,enabled:false,workRoot:DEFAULT_WORK_ROOT,hostKey,facts:null,status:null,blocked:null,addedAt:now,updatedAt:now};
  if(existing)this.revoke(alias,connectionOff(existing.label));
  if(entry.hostKey?.fingerprint!==hostKey.fingerprint)entry.sandboxFull=false;
  Object.assign(entry,{label:value.label,enabled:false,hostKey,manual,status:null,blocked:null,updatedAt:now});
  this.registry.hosts[alias]=entry;await this.persist(alias);
  if(oldKey&&oldKey!==manual.key?.id)await this.keys.remove(oldKey);
  return this.view(alias,entry);
 }
 async configAlias(alias:string){return (await this.configAliases()).aliases.some(item=>item.alias===alias);}

 // -- agent side
 /** The host for a run's call, or an error the model can act on. */
 require(alias:string):{entry:DevHostEntry;root:string;home:string}{
  if(this.unreadable!==null)throw connectionStateUnreadable();
  const entry=this.entry(alias);
  if(!entry)throw new AppError('not_found','개발 컴퓨터 "'+alias+'"가 없습니다. dev_hosts로 목록을 보세요.',404);
  if(entry.blocked)throw new AppError('ssh_host_key_mismatch','개발 컴퓨터 "'+alias+'"는 호스트 키가 바뀌어 멈췄습니다. 소유자가 확인해야 합니다. 다른 방법으로 접속하지 마세요.',409);
  if(!entry.enabled||!entry.hostKey)throw new AppError('forbidden','개발 컴퓨터 "'+alias+'"는 꺼져 있습니다. 소유자가 설정 › SSH 연결에서 켜야 씁니다.',403);
  const home=entry.facts?.home;if(!home)throw new AppError('invalid_input','개발 컴퓨터 "'+alias+'"의 홈 디렉터리를 아직 모릅니다. 소유자가 연결 시험을 다시 해야 합니다.',409);
  return {entry,root:resolveWorkRoot(entry.workRoot,home),home};
 }
 /** A registered build host does not become an unrestricted sandbox as a side effect of an upgrade. */
 requireSandbox(alias:string){
  const target=this.require(alias);
  if(target.entry.sandboxFull!==true)throw new AppError('forbidden','소유자가 설정 › SSH 연결에서 이 호스트를 전체 권한 샌드박스로 허용해야 합니다.',403);
  return target;
 }
 /** Launch plan of one remote exec: ssh argv (stdin kept open for the remote watcher), env, and the remote cwd. */
 async execPlan(alias:string,input:{command:string;cwd?:string}){
  await this.reconcile();const {entry,root,home}=this.require(alias),signal=this.signal(alias),cwd=resolveRemoteCwd(root,home,input.cwd);
  if(this.connections.status(alias).state!=='disconnected')return {...await this.connections.channel(alias,remoteExecArgv(root,cwd,input.command)),cwd,root,signal,label:entry.label+' ('+alias+')'};
  const file=await this.pinnedFile(alias,entry.hostKey!),manual=await this.manualSsh(alias);
  return {file:SSH_BINARY,args:devSshArgv(alias,entry.hostKey!.type,file,remoteExecArgv(root,cwd,input.command),{stdin:true,manual}),env:await this.sshEnv(),cwd,root,signal,label:entry.label+' ('+alias+', '+(entry.facts?.os??'?')+')'};
 }
 /** Remote load and memory, refreshed when older than `maxAgeMs` (parallel, bounded by the detection timeout). */
 async refresh(maxAgeMs=60_000,signal?:AbortSignal){
  await this.ready();await this.reconcile();
  await Promise.all(this.usable().map(([alias,entry])=>{
   if(entry.status&&Date.now()-Date.parse(entry.status.checkedAt)<maxAgeMs)return Promise.resolve();
   const pending=this.refreshing.get(alias)??this.detect(alias,entry.hostKey!,withSignal(this.signal(alias),signal)).then(result=>{entry.facts=result.facts;entry.status=result.status;},error=>{entry.status={online:false,load:null,memAvailableMb:null,checkedAt:this.now().toISOString(),error:(error instanceof Error?error.message:'연결 실패').slice(0,400),...error instanceof AppError?{code:error.code}:{}};}).finally(()=>this.refreshing.delete(alias));
   this.refreshing.set(alias,pending);return pending;
  }));
  await this.persist().catch(()=>{});
 }
 /** rsync between a local directory and a folder under the host's work root; one sync per remote folder at a time. */
 async sync(alias:string,input:{direction:'push'|'pull';local:string;remote:string;delete:boolean;excludes:readonly string[];timeoutMs:number;signal?:AbortSignal}){
  await this.reconcile();const {entry,root,home}=this.require(alias),granted=this.signal(alias),signal=withSignal(granted,input.signal),remote=resolveRemoteCwd(root,home,input.remote);
  if(!insidePosix(root,remote)||remote===root&&input.direction==='push'&&input.delete)throw new AppError('forbidden','원격 경로는 작업 루트('+root+') 안의 폴더여야 합니다'+(remote===root?' (작업 루트 전체를 --delete로 덮어쓰지 않습니다)':''),403);
  if(!SafePath.test(remote))throw new AppError('invalid_input','원격 경로에는 영문·숫자·._-+@/ 만 쓸 수 있습니다',422);
  const key=entry.hostKey!,lockKey=alias+':'+remote,before=this.syncLocks.get(lockKey)??Promise.resolve();
  const work=before.catch(()=>{}).then(async()=>{
   granted.throwIfAborted();const env=await this.sshEnv();
   if(input.direction==='push'){
    const made=await this.sshRun(alias,key,['mkdir','-p','--',remote],{timeoutMs:20000,maxOutput:4096,signal});
    granted.throwIfAborted();
    if(DevHostService.keyChanged(made.code,made.output)){await this.blockForKeyChange(alias);throw new AppError('ssh_host_key_mismatch','호스트 키가 고정한 키와 다릅니다. 이 컴퓨터를 끄고 소유자에게 알렸습니다.',409);}
    if(made.code!==0)throw new AppError('ssh_connection_failed','원격 폴더를 만들지 못했습니다: '+made.output.trim().slice(0,300),502);
   }
   const started=Date.now();
   const result=await this.withPlainIdentities(await this.manualSsh(alias),manual=>this.withTempPin(alias,key,file=>this.run(rsyncBinary(),devRsyncArgs({direction:input.direction,alias,local:input.local,remote,delete:input.delete,excludes:input.excludes},devRsyncShell(alias,key.type,file,manual)),{env,timeoutMs:input.timeoutMs,maxOutput:256*1024,signal})));
   granted.throwIfAborted();
   if(DevHostService.keyChanged(result.code,result.output)){await this.blockForKeyChange(alias);throw new AppError('ssh_host_key_mismatch','호스트 키가 고정한 키와 다릅니다. 이 컴퓨터를 끄고 소유자에게 알렸습니다.',409);}
   return {...result,remote,root,ms:Date.now()-started};
  });
  const settled=work.catch(()=>{});this.syncLocks.set(lockKey,settled);
  try{return await work;}finally{if(this.syncLocks.get(lockKey)===settled)this.syncLocks.delete(lockKey);}
 }
}
/** The system rsync (macOS: openrsync). Never resolved through a caller PATH. */
export function rsyncBinary():string{return '/usr/bin/rsync';}
