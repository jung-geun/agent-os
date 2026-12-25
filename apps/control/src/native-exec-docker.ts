import {execLoadEnv,execWorkers} from './exec-load.ts';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {access,lstat,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {resolveLocalDockerEndpoint} from '@agent-os/runtime/docker-context';
import {ownedSocket} from './docker-endpoints.ts';
import {pathInside as inside} from './path-inside.ts';

/*
 * exec in a short-lived Docker container (agent.execSandbox = docker; docs/exec-sandbox.md).
 *
 * One container per command (`docker run --rm`), never reused: nothing a command leaves behind outside the mounted folders survives it.
 * The container sees only what the mount plan below grants, at the same absolute paths as on the host (`-v /abs:/abs`, `-w` the same
 * cwd), so paths in the agent's messages mean the same thing inside and out. The root filesystem is read-only, /tmp is a tmpfs, every
 * capability is dropped, privileges cannot be regained (no-new-privileges), and pids, memory and CPU are capped. The command runs as
 * the host user's uid:gid. The container gets exactly the environment listed in containerEnv: the docker CLI only forwards
 * `-e NAME=value` pairs it is given, and the CLI itself runs with a minimal environment, so no AgentOS credential can reach it.
 *
 * The Docker daemon is found the way the rest of AgentOS finds it (resolveLocalDockerEndpoint: DOCKER_HOST / the current docker
 * context, local Unix sockets only), and otherwise at the sockets Docker Desktop, colima, OrbStack and Rancher Desktop create;
 * a socket must belong to this user (ownedSocket, docker-endpoints.ts) or be the system socket owned by root.
 */

/** Same-path containment as native-agent-tools.ts `inside`. */
const overlaps=(a:string,b:string)=>inside(a,b)||inside(b,a);
const unavailable=(message:string)=>new AppError('service_unavailable',message,503);

export interface ContainerRequest {
 scope:'host'|'workspace';
 /** Canonical workspace root (always mounted read-write). */
 root:string;
 /** Canonical protected AgentOS state: never mounted; hidden under an empty tmpfs where a mounted tree contains it. */
 protectedRoots:readonly string[];
 /** Canonical working directory; must lie in a mounted tree. */
 cwd:string;
 command:string;
 image:string;
 network:'none'|'bridge';
 /** Host home folder for host scope (default: the OS account's home). Tests pass their own. */
 home?:string;
}
/** What execCommand spawns instead of bash, plus how to remove the container whatever happened to the CLI. */
export interface ContainerLauncher {file:string;args:string[];env:Record<string,string>;cleanup:()=>Promise<void>;label:string;
 /** The command that removes the container, for a job taken over after a restart. */remove:{file:string;args:string[];env:Record<string,string>};
 /** The container's name (agentos-exec-…), labelled ai.agent-os.exec=1. */
 name:string}

/** Host folders that hold container engine sockets and VM disks: hidden too when home is mounted read-only (host scope). */
const engineDirs=['.docker','.colima','.orbstack','.lima','.rd','Library/Containers/com.docker.docker','Library/Group Containers/group.com.docker',
 // Linux: rootless Docker's data root and Podman's storage/configuration live in the home folder too.
 ...process.platform==='linux'?['.local/share/docker','.local/share/containers','.config/containers']:[]];

export interface MountPlan {binds:{path:string;readonly:boolean}[];masks:string[];home:string;homeWritable:boolean}
/**
 * Which host folders a containerised command sees.
 * - workspace scope: the workspace, read-write. Nothing else of the host.
 * - host scope: the home folder and the workspace. Docker can only add mounts, never carve a hole into one, so protected state that lies
 *   in the home folder is hidden by mounting an empty tmpfs over it; that only holds while the home mount is read-only (otherwise a
 *   command could rename an ancestor of the protected folder and the next container would mount it unmasked). So: protected state
 *   outside the home folder → home read-write (the closest to "the whole machine" a container gets); protected state inside it →
 *   home read-only with the protected folders and the container engines' folders masked, and only the workspace writable.
 * Either way protected state must not overlap a read-write mount; then exec is refused instead.
 */
export async function sandboxMounts(request:Pick<ContainerRequest,'scope'|'root'|'protectedRoots'|'cwd'|'home'>):Promise<MountPlan>{
 const {root,protectedRoots,cwd}=request;
 for(const path of protectedRoots)if(overlaps(root,path))throw unavailable('exec is turned off for the container sandbox: protected AgentOS state ('+path+') overlaps the agent workspace, which would be mounted writable');
 let plan:MountPlan;
 if(request.scope==='workspace')plan={binds:[{path:root,readonly:false}],masks:[],home:root,homeWritable:true};
 else{
  const home=await realpath(request.home??homedir());
  if(protectedRoots.some(path=>inside(path,home)))throw unavailable('exec is turned off for the container sandbox: the home folder lies inside protected AgentOS state');
  const underHome=protectedRoots.filter(path=>inside(home,path)),homeWritable=underHome.length===0;
  const binds=[{path:home,readonly:!homeWritable}];
  if(!homeWritable||!inside(home,root))binds.push({path:root,readonly:false});
  const masks:string[]=[];
  if(!homeWritable)for(const path of [...underHome,...engineDirs.map(dir=>join(home,dir))]){
   // A mask needs an existing mount point; on a read-only home a missing folder cannot be created by the command either.
   if(inside(root,path)||!(await lstat(path).catch(()=>undefined))?.isDirectory())continue;
   masks.push(path);
  }
  plan={binds,masks,home,homeWritable};
 }
 if(!plan.binds.some(bind=>inside(bind.path,cwd))||plan.masks.some(mask=>inside(mask,cwd)))throw new AppError('invalid_input','The container sandbox only mounts '+plan.binds.map(bind=>bind.path).join(' and ')+'; start the command in one of them (cwd '+cwd+' is not visible inside the container)',422);
 for(const path of [...plan.binds.map(bind=>bind.path),...plan.masks])if(/[\n\r\0]/.test(path))throw new AppError('invalid_input','A mounted path contains a line break',422);
 return plan;
}

/** The only environment a command gets inside a container. HOME is the workspace (workspace scope) or the mounted home folder. */
export function containerEnv(home:string):Record<string,string>{
 return {HOME:home,PATH:'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',LANG:'C.UTF-8',TERM:'dumb',TMPDIR:'/tmp'};
}
/** One field of a `--mount` value: the docker CLI parses it as CSV, so commas and quotes are quoted. */
export const mountField=(text:string)=>/[",]/.test(text)?'"'+text.replaceAll('"','""')+'"':text;
/** A reference like `node:24-bookworm-slim`, `ghcr.io/org/img:tag` or `name@sha256:…`; never something the CLI would read as a flag. */
export const imagePattern=/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[a-f0-9]{64})?$/;
export const containerLimits={memory:'2g',cpus:2,pids:512,tmp:'512m',pullMs:600_000,staleMs:20*60_000} as const;

const run=(file:string,args:string[],options:{env:Record<string,string>;timeout:number;signal?:AbortSignal|undefined;maxBuffer?:number})=>new Promise<{code:number;stdout:string;stderr:string}>(done=>{
 execFile(file,args,{env:options.env,timeout:options.timeout,maxBuffer:options.maxBuffer??1024*1024,...options.signal?{signal:options.signal}:{}},(error,stdout,stderr)=>{
  const reported=(error as {code?:unknown}|null)?.code;
  done({code:!error?0:typeof reported==='number'?reported:-1,stdout:String(stdout),stderr:String(stderr)});
 });
});
export async function firstExecutable(candidates:readonly string[]):Promise<string|null>{
 for(const candidate of candidates){if(!isAbsolute(candidate))continue;try{await access(candidate,constants.X_OK);return candidate;}catch{}}
 return null;
}
export const pathCandidates=(name:string,extra:readonly string[])=>[...(process.env.PATH??'').split(':').filter(Boolean).map(dir=>join(dir,name)),...extra];

export interface DockerCli {bin:string;host:string;socket:string;env:Record<string,string>;cpus:number;runtimes:string[];os:string;source:string}
export type DockerProbe={ok:true;cli:DockerCli}|{ok:false;reason:string;install:string};
const dockerInstall='Docker Desktop(https://docs.docker.com/desktop/), OrbStack, colima(brew install colima docker) 중 하나를 설치·실행하세요 (Linux: Docker Engine).';

async function dockerSocket(home:string):Promise<{socket:string;source:string}|null>{
 // The same selection as AgentOS's own Docker console (DOCKER_HOST, then the current docker context); local Unix sockets only.
 try{const selected=await resolveLocalDockerEndpoint();return {socket:await ownedSocket(selected.socketPath),source:'docker context '+(selected.context??'(DOCKER_HOST)')};}catch{}
 const candidates:[string,string][]=[[join(home,'.docker/run/docker.sock'),'Docker Desktop'],[join(home,'.orbstack/run/docker.sock'),'OrbStack'],[join(home,'.colima/default/docker.sock'),'colima'],[join(home,'.colima/docker.sock'),'colima'],[join(home,'.rd/docker.sock'),'Rancher Desktop'],...process.env.XDG_RUNTIME_DIR?[[join(process.env.XDG_RUNTIME_DIR,'docker.sock'),'rootless Docker'] as [string,string]]:[],['/var/run/docker.sock','system Docker'],['/run/docker.sock','system Docker']];
 for(const [path,source] of candidates){
  try{return {socket:await ownedSocket(path),source};}
  catch{
   // The system daemon's socket belongs to root (access through the docker group).
   const real=await realpath(path).catch(()=>null),info=real?await lstat(real).catch(()=>null):null;
   if(real&&info?.isSocket()&&info.uid===0)return {socket:real,source};
  }
 }
 return null;
}
let dockerProbe:{at:number;ttl:number;value:Promise<DockerProbe>}|undefined;
/** Whether a Docker daemon is usable from here; cached 5 minutes when it is, 15 s when it is not. */
export function probeDocker(fresh=false):Promise<DockerProbe>{
 const now=Date.now();
 if(dockerProbe&&!fresh&&now-dockerProbe.at<dockerProbe.ttl)return dockerProbe.value;
 const value=(async():Promise<DockerProbe>=>{
  const home=homedir();
  const bin=await firstExecutable(pathCandidates('docker',['/usr/local/bin/docker','/opt/homebrew/bin/docker','/Applications/Docker.app/Contents/Resources/bin/docker',join(home,'.orbstack/bin/docker'),join(home,'.rd/bin/docker'),'/usr/bin/docker']));
  if(!bin)return {ok:false,reason:'docker 명령을 찾지 못했습니다.',install:dockerInstall};
  const found=await dockerSocket(home);
  if(!found)return {ok:false,reason:'Docker 데몬 소켓을 찾지 못했습니다 (Docker Desktop/OrbStack/colima가 실행 중인지 확인).',install:dockerInstall};
  // Credential helpers (docker-credential-desktop) sit next to the CLI; HOME lets the CLI read ~/.docker/config.json for pulls.
  const env={PATH:[...new Set([dirname(bin),'/usr/local/bin','/opt/homebrew/bin','/usr/bin','/bin','/usr/sbin','/sbin'])].join(':'),HOME:home,LANG:'C'};
  const host='unix://'+found.socket;
  const info=await run(bin,['--host',host,'info','--format','{{.OSType}}|{{.NCPU}}|{{range $k,$v := .Runtimes}}{{$k}},{{end}}'],{env,timeout:15_000});
  if(info.code!==0)return {ok:false,reason:'Docker 데몬이 응답하지 않습니다 ('+found.source+'): '+info.stderr.trim().split('\n')[0]?.slice(0,200),install:dockerInstall};
  const [os='',cpus='',runtimes='']=info.stdout.trim().split('|');
  if(os!=='linux')return {ok:false,reason:'Docker 데몬이 Linux 컨테이너 모드가 아닙니다 ('+os+').',install:dockerInstall};
  return {ok:true,cli:{bin,host,socket:found.socket,env,cpus:Math.max(1,Number(cpus)||1),runtimes:runtimes.split(',').filter(Boolean),os,source:found.source}};
 })().catch(error=>({ok:false as const,reason:'Docker 확인 중 오류: '+(error instanceof Error?error.message:String(error)).slice(0,200),install:dockerInstall}));
 const entry={at:now,ttl:15_000,value};
 dockerProbe=entry;
 void value.then(result=>{if(result.ok)entry.ttl=300_000;});
 return value;
}

const ensured=new Map<string,Promise<void>>();
/** Pulls the image once per daemon, outside the command's time limit (exec uses --pull never, so a run never pulls by surprise). */
export function ensureImage(file:string,base:string[],env:Record<string,string>,image:string,signal?:AbortSignal):Promise<void>{
 const key=base.join(' ')+'|'+image;
 let done=ensured.get(key);
 if(!done){
  done=(async()=>{
   if((await run(file,[...base,'image','inspect','--format','{{.Id}}',image],{env,timeout:20_000})).code===0)return;
   const pulled=await run(file,[...base,'pull','-q',image],{env,timeout:containerLimits.pullMs,signal});
   if(pulled.code!==0)throw unavailable('exec could not get the sandbox image '+image+': '+(pulled.stderr.trim().split('\n').at(-1)??'').slice(0,300));
  })();
  ensured.set(key,done);
  done.catch(()=>{if(ensured.get(key)===done)ensured.delete(key);});
 }
 return done;
}

const swept=new Set<string>();
/** Removes exec containers a crashed Control left behind (older than any exec may run). Once per daemon and process. */
function sweepStale(cli:DockerCli){
 if(swept.has(cli.host))return;swept.add(cli.host);
 void (async()=>{
  const listed=await run(cli.bin,['--host',cli.host,'ps','-a','--filter','label=ai.agent-os.exec=1','--format','{{.Names}} {{.Label "ai.agent-os.exec.started"}}'],{env:cli.env,timeout:20_000});
  const old=listed.stdout.split('\n').map(line=>line.trim().split(' ')).filter(([name,started])=>name&&Number(started)>0&&Date.now()-Number(started)>containerLimits.staleMs).map(([name])=>name!);
  if(old.length)await run(cli.bin,['--host',cli.host,'rm','-f',...old],{env:cli.env,timeout:30_000});
 })().catch(()=>undefined);
}

/**
 * Removes the container (`rm -f`, which also kills it). Called when the command is stopped (the CLI may not have created it yet) and
 * again after the CLI exited; a create or start request the daemon was still handling then is caught by one more removal a few
 * seconds later. Removing a container that is gone is a no-op.
 */
export function containerCleanup(remove:()=>Promise<unknown>):()=>Promise<void>{
 let late:NodeJS.Timeout|undefined;
 return async()=>{
  await remove().catch(()=>undefined);
  clearTimeout(late);late=setTimeout(()=>{void remove().catch(()=>undefined);},5000);late.unref();
 };
}

/** `docker run` for one command; `runtime` selects an OCI runtime such as runsc (gVisor) or kata (lightvm on Linux). */
export async function dockerLauncher(request:ContainerRequest,signal?:AbortSignal,runtime?:string):Promise<ContainerLauncher>{
 const probe=await probeDocker();
 if(!probe.ok)throw unavailable('exec is turned off: the Docker sandbox is not available — '+probe.reason+' '+probe.install);
 const cli=probe.cli;
 if(runtime&&!cli.runtimes.includes(runtime))throw unavailable('exec is turned off: the Docker daemon has no '+runtime+' runtime');
 if(!imagePattern.test(request.image))throw new AppError('invalid_input','Invalid sandbox image reference: '+request.image.slice(0,200),422);
 const plan=await sandboxMounts(request);
 const base=['--host',cli.host];
 await ensureImage(cli.bin,base,cli.env,request.image,signal);
 sweepStale(cli);
 const name='agentos-exec-'+randomUUID().replaceAll('-','').slice(0,16),uid=process.getuid?.()??1000,gid=process.getgid?.()??1000;
 const args=[...base,'run','--rm','--name',name,'--label','ai.agent-os.exec=1','--label','ai.agent-os.exec.started='+Date.now(),
  '--pull','never','--init','--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size='+containerLimits.tmp,
  '--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit',String(containerLimits.pids),
  '--memory',containerLimits.memory,'--memory-swap',containerLimits.memory,'--cpus',String(Math.min(containerLimits.cpus,cli.cpus)),'--cpu-shares','512',
  '--user',uid+':'+gid,'--network',request.network,'--log-driver','none','--hostname','agentos-exec',
  ...runtime?['--runtime',runtime]:[],
  ...plan.binds.flatMap(bind=>['--mount','type=bind,'+mountField('source='+bind.path)+','+mountField('target='+bind.path)+(bind.readonly?',readonly':'')]),
  ...plan.masks.flatMap(mask=>['--mount','type=tmpfs,'+mountField('target='+mask)+',tmpfs-size=4k,tmpfs-mode=0500']),
  '-w',request.cwd,
  ...Object.entries({...containerEnv(plan.home),...execLoadEnv(Math.min(execWorkers(),containerLimits.cpus))}).flatMap(([key,value])=>['-e',key+'='+value]),
  '--entrypoint','/bin/bash',request.image,'-c',request.command];
 return {file:cli.bin,args,env:cli.env,name,label:(runtime?runtime+' ':'')+'docker '+request.image+(request.scope==='host'?' (home '+(plan.homeWritable?'rw':'ro')+')':''),
  remove:{file:cli.bin,args:[...base,'rm','-f',name],env:cli.env},
  cleanup:containerCleanup(()=>run(cli.bin,[...base,'rm','-f',name],{env:cli.env,timeout:30_000}))};
}
