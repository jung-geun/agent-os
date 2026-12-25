import {execLoadEnv,execWorkers} from './exec-load.ts';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {dirname} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {containerCleanup,containerEnv,containerLimits,dockerLauncher,firstExecutable,imagePattern,mountField,pathCandidates,probeDocker,sandboxMounts,type ContainerLauncher,type ContainerRequest} from './native-exec-docker.ts';

/*
 * exec in a light VM (agent.execSandbox = lightvm; docs/exec-sandbox.md): a kernel of its own per command instead of a shared one.
 *
 * macOS — Apple `container` (Containerization: every container is its own lightweight VM; macOS 26 or later):
 *   https://github.com/apple/container  ·  CLI flags: https://github.com/apple/container/blob/main/docs/command-reference.md
 *   (`container run --rm --read-only --tmpfs --cap-drop --uid/--gid --cpus --memory --mount type=bind,source=,target=,readonly
 *    -w -e --entrypoint --init --name --label`, `container delete --force`, `container system status`, `container image pull`).
 *   The same mount plan as the Docker backend (native-exec-docker.ts sandboxMounts). It has no "no network" mode
 *   (`--network` names a vmnet network; docs/networking.md), so agent.execSandboxNetwork=none refuses it rather than pretend.
 *   Not exercised on this development Mac (the CLI is not installed there); it is detected and only used where `container system
 *   status` succeeds.
 * macOS — Lima (`limactl`, https://lima-vm.io/docs/reference/limactl_shell/): detected and reported, not run. A Lima instance is one
 *   long-lived VM shared by every command, its default template mounts the whole home folder (protected AgentOS state included) and
 *   a command started over `limactl shell` (ssh) is not reliably killed with it. The safe way to use Lima is as a Docker host
 *   (colima, or `limactl start template:docker`), which the Docker backend already picks up through its docker context/socket.
 * Linux — Docker with a VM-grade OCI runtime: Kata Containers (a microVM per container, https://katacontainers.io/docs/) or gVisor
 *   (`runsc`, a user-space kernel, https://gvisor.dev/docs/user_guide/quick_start/docker/: `docker run --runtime=runsc`). Read from
 *   `docker info` .Runtimes; then exec is the Docker backend plus `--runtime`.
 */

export type LightVmTool='apple-container'|'kata'|'runsc';
export type LightVmProbe={ok:true;tool:LightVmTool;detail:string;bin?:string;runtime?:string}|{ok:false;reason:string;install:string;found?:string};
const kataRuntimes=['kata','kata-runtime','kata-qemu','kata-clh','kata-fc','io.containerd.kata.v2'];

const run=(file:string,args:string[],timeout:number,signal?:AbortSignal)=>new Promise<{code:number;stdout:string;stderr:string}>(done=>{
 execFile(file,args,{timeout,maxBuffer:1024*1024,env:{PATH:dirname(file)+':/usr/bin:/bin:/usr/sbin:/sbin',HOME:homedir(),LANG:'C'},...signal?{signal}:{}},(error,stdout,stderr)=>{
  const reported=(error as {code?:unknown}|null)?.code;
  done({code:!error?0:typeof reported==='number'?reported:-1,stdout:String(stdout),stderr:String(stderr)});
 });
});

let lightProbe:{at:number;ttl:number;value:Promise<LightVmProbe>}|undefined;
/** Which light-VM tool this machine has, if any; cached like the Docker probe. */
export function probeLightVm(fresh=false):Promise<LightVmProbe>{
 const now=Date.now();
 if(lightProbe&&!fresh&&now-lightProbe.at<lightProbe.ttl)return lightProbe.value;
 const value=(async():Promise<LightVmProbe>=>{
  if(process.platform==='darwin'){
   const bin=await firstExecutable(pathCandidates('container',['/usr/local/bin/container']));
   if(bin){
    const status=await run(bin,['system','status'],10_000);
    if(status.code===0)return {ok:true,tool:'apple-container',bin,detail:'Apple container ('+bin+')'};
    return {ok:false,found:'Apple container',reason:'Apple container가 설치돼 있지만 서비스가 실행 중이 아닙니다.',install:'터미널에서 `container system start`를 실행하세요.'};
   }
   const lima=await firstExecutable(pathCandidates('limactl',['/opt/homebrew/bin/limactl','/usr/local/bin/limactl']));
   const install='macOS 26 이상: Apple container 설치 (https://github.com/apple/container/releases 의 서명된 pkg) 후 `container system start`.';
   if(lima)return {ok:false,found:'Lima',reason:'Lima('+lima+')는 감지했지만 공유 VM이라 명령별 격리 백엔드로 쓰지 않습니다.',install:install+' 또는 Lima를 Docker 호스트로 쓰세요(colima 또는 `limactl start template:docker` 후 docker context 사용) — 그러면 docker 백엔드가 그 VM을 씁니다.'};
   return {ok:false,reason:'Apple container를 찾지 못했습니다.',install};
  }
  if(process.platform==='linux'){
   const docker=await probeDocker();
   const install='Kata Containers(https://katacontainers.io/docs/) 또는 gVisor(`sudo runsc install` 후 Docker 재시작, https://gvisor.dev/docs/user_guide/install/)를 Docker 런타임으로 등록하세요.';
   if(!docker.ok)return {ok:false,reason:'light VM 런타임은 Docker를 통해 쓰는데 Docker를 쓸 수 없습니다: '+docker.reason,install};
   const kata=kataRuntimes.find(name=>docker.cli.runtimes.includes(name));
   if(kata)return {ok:true,tool:'kata',runtime:kata,detail:'Docker + Kata Containers ('+kata+')'};
   if(docker.cli.runtimes.includes('runsc'))return {ok:true,tool:'runsc',runtime:'runsc',detail:'Docker + gVisor (runsc)'};
   return {ok:false,reason:'Docker 런타임에 kata/runsc가 없습니다 (있는 것: '+docker.cli.runtimes.join(', ')+').',install};
  }
  return {ok:false,reason:'이 운영체제에서는 light VM 백엔드를 지원하지 않습니다.',install:'docker 백엔드를 쓰세요.'};
 })().catch(error=>({ok:false as const,reason:'light VM 확인 중 오류: '+(error instanceof Error?error.message:String(error)).slice(0,200),install:''}));
 const entry={at:now,ttl:15_000,value};
 lightProbe=entry;
 void value.then(result=>{if(result.ok)entry.ttl=300_000;});
 return value;
}

/** `container run` for one command (Apple container), or Docker with the Kata/gVisor runtime on Linux. */
export async function lightVmLauncher(request:ContainerRequest,signal?:AbortSignal):Promise<ContainerLauncher>{
 const probe=await probeLightVm();
 if(!probe.ok)throw new AppError('service_unavailable','exec is turned off: no light VM sandbox is available — '+probe.reason+' '+probe.install,503);
 if(probe.tool!=='apple-container'){
  const launcher=await dockerLauncher(request,signal,probe.runtime);
  return {...launcher,label:probe.tool+' '+launcher.label};
 }
 if(request.network==='none')throw new AppError('service_unavailable','exec is turned off: Apple container has no network-less mode, but agent.execSandboxNetwork is none. Set it to bridge or use the docker backend.',503);
 if(!imagePattern.test(request.image))throw new AppError('invalid_input','Invalid sandbox image reference: '+request.image.slice(0,200),422);
 const bin=probe.bin!,plan=await sandboxMounts(request);
 const env={PATH:dirname(bin)+':/usr/bin:/bin:/usr/sbin:/sbin',HOME:homedir(),LANG:'C'};
 await ensureAppleImage(bin,request.image,signal);
 const name='agentos-exec-'+randomUUID().replaceAll('-','').slice(0,16);
 const args=['run','--rm','--name',name,'--label','ai.agent-os.exec=1','--init','--read-only','--tmpfs','/tmp','--cap-drop','ALL',
  '--uid',String(process.getuid?.()??1000),'--gid',String(process.getgid?.()??1000),'--cpus',String(containerLimits.cpus),'--memory',containerLimits.memory.toUpperCase(),
  ...plan.binds.flatMap(bind=>['--mount','type=bind,'+mountField('source='+bind.path)+','+mountField('target='+bind.path)+(bind.readonly?',readonly':'')]),
  ...plan.masks.flatMap(mask=>['--tmpfs',mask]),
  '-w',request.cwd,...Object.entries({...containerEnv(plan.home),...execLoadEnv(Math.min(execWorkers(),containerLimits.cpus))}).flatMap(([key,value])=>['-e',key+'='+value]),
  '--entrypoint','/bin/bash',request.image,'-c',request.command];
 return {file:bin,args,env,name,label:'Apple container '+request.image,remove:{file:bin,args:['delete','--force',name],env},cleanup:containerCleanup(()=>run(bin,['delete','--force',name],30_000))};
}
const appleImages=new Map<string,Promise<void>>();
function ensureAppleImage(bin:string,image:string,signal?:AbortSignal):Promise<void>{
 let done=appleImages.get(image);
 if(!done){
  done=(async()=>{
   if((await run(bin,['image','inspect',image],20_000)).code===0)return;
   const pulled=await run(bin,['image','pull','--progress','none',image],containerLimits.pullMs,signal);
   if(pulled.code!==0)throw new AppError('service_unavailable','exec could not get the sandbox image '+image+': '+pulled.stderr.trim().slice(-300),503);
  })();
  appleImages.set(image,done);
  done.catch(()=>{if(appleImages.get(image)===done)appleImages.delete(image);});
 }
 return done;
}
