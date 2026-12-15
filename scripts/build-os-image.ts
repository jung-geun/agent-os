import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {chmod,mkdir,readFile,rename,rm,stat,truncate,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

/*
 * build-os-image: the AgentOS OS edition (Fedora bootc image with AgentOS inside) and bootable disks made from it.
 *
 *   tsx scripts/build-os-image.ts image [--tag localhost/agentos-os:dev] [--version V] [--vendor DIR] [--hardware vm|pc] [--platform linux/arm64] [--no-cache]
 *   tsx scripts/build-os-image.ts disk  [--tag …] [--method bib|bootc] [--size 30G] [--ssh-key FILE.pub] [--out DIR] [--target-imgref REF] [--registry HOST:PORT]
 *   tsx scripts/build-os-image.ts push  [--tag …] [--registry 127.0.0.1:5050] [--as NAME:TAG]
 *   tsx scripts/build-os-image.ts registry start|stop|status [--port 5050]
 *   tsx scripts/build-os-image.ts check   static checks of infra/os/image/Containerfile
 *
 * image: `docker build` (BuildKit) of infra/os/image/Containerfile with the checkout as context and the vendored tarballs
 *        (pnpm-lock.yaml file:vendor/…, sha512-checked here first) as the named context "vendor".
 * disk:  raw disk for UEFI virtual machines (scripts/linux-vm.ts create --os-image) in <vm home>/os-image/<version>/disk.raw.
 *        bib   = quay.io/centos-bootc/bootc-image-builder (--privileged). It reads the image from containers-storage, so the
 *                image goes registry → skopeo → a containers-storage volume first (Docker has no containers-storage).
 *                https://github.com/osbuild/bootc-image-builder · https://osbuild.org/docs/bootc/
 *        bootc = the image's own installer: `bootc install to-disk --via-loopback --generic-image` in a privileged
 *                container, reading the image from the local registry (--source-imgref) instead of podman storage.
 *                https://bootc.dev/bootc/bootc-installation.7.html
 *        SSH: root gets --ssh-key (default: a new key pair in <out>/ssh/), bib through [[customizations.user]] root key,
 *        bootc through --root-ssh-authorized-keys. The installed system follows --target-imgref for `bootc upgrade`.
 * push / registry: a local registry (container agentos-os-registry, registry:2, port 5050; macOS AirPlay Receiver holds 5000) that VMs reach at the
 *        Virtualization.framework NAT gateway (192.168.64.1:5050) for `bootc switch` / `bootc upgrade`.
 *
 * Disk space: needs 20 GB free; the image is ~6–8 GB in Docker, the raw disk is sparse. Memory: one heavy step at a time.
 * Never removes agent-os-* images or volumes; cleans only its own containers and dangling images.
 */

export const repoRoot=fileURLToPath(new URL('..',import.meta.url)).replace(/\/$/,'');
export const containerfile=join(repoRoot,'infra/os/image/Containerfile');
export const defaults={tag:'localhost/agentos-os:dev',hardware:'vm',platform:'linux/arm64',method:'bib',size:'30G',registryPort:5050,
 bib:'quay.io/centos-bootc/bootc-image-builder:latest',skopeo:'quay.io/skopeo/stable:latest',registryImage:'docker.io/library/registry:2',
 registryName:'agentos-os-registry',storageVolume:'agentos-os-bib-storage',vmGateway:'192.168.64.1'} as const;
const GiB=1024**3,MiB=1024**2;

export class UsageError extends Error {constructor(message:string){super(message);this.name='UsageError';}}

export type Command=
 |{kind:'help'}
 |{kind:'check'}
 |{kind:'image';tag:string;version:string;vendor:string;hardware:'vm'|'pc';platform:string;noCache:boolean}
 |{kind:'disk';tag:string;method:'bib'|'bootc';sizeBytes:number;sshKey:string|null;out:string|null;targetImgref:string|null;registry:string}
 |{kind:'push';tag:string;registry:string;as:string|null}
 |{kind:'registry';action:'start'|'stop'|'status';port:number};

export const usage=`build-os-image — AgentOS OS edition (Fedora bootc) image and disks

  image    [--tag ${defaults.tag}] [--version V] [--vendor DIR] [--hardware vm|pc] [--platform ${defaults.platform}] [--no-cache]
           build the OCI image (Docker BuildKit); V defaults to <package.json version>-<UTC yyyymmdd.HHMM>
  disk     [--tag …] [--method bib|bootc] [--size ${defaults.size}] [--ssh-key FILE.pub] [--out DIR] [--target-imgref REF] [--registry HOST:PORT]
           raw UEFI disk in <vm home>/os-image/<version>/ (bib = bootc-image-builder, bootc = bootc install to-disk --via-loopback)
  push     [--tag …] [--registry 127.0.0.1:${defaults.registryPort}] [--as agentos-os:TAG]   copy the image to the local registry
  registry start|stop|status [--port ${defaults.registryPort}]   local registry container ${defaults.registryName} (for bootc switch/upgrade)
  check    static checks of infra/os/image/Containerfile

Vendor tarballs: --vendor, else AGENTOS_VENDOR_DIR, else ~/code/agent-os/vendor (checked against pnpm-lock.yaml sha512).
Output: AGENTOS_VM_HOME (default ~/Library/Application Support/AgentOS/vm)/os-image/.`;

export function parseSize(text:string):number{
 const match=/^(\d+(?:\.\d+)?)\s*([MGT])(?:i?B)?$/i.exec(text.trim());
 if(!match)throw new UsageError('크기는 30G, 40GiB 같은 형식입니다: '+text);
 const unit={M:MiB,G:GiB,T:1024*GiB}[match[2]!.toUpperCase() as 'M'|'G'|'T'];
 return Math.round(Number(match[1])*unit/MiB)*MiB;
}
/** <package version>-<UTC yyyymmdd.HHMM>: one line for /usr/lib/agentos/image-version and an OCI tag. */
export function imageVersion(packageVersion:string,now:Date=new Date()):string{
 const p=(n:number)=>String(n).padStart(2,'0');
 return packageVersion+'-'+now.getUTCFullYear()+p(now.getUTCMonth()+1)+p(now.getUTCDate())+'.'+p(now.getUTCHours())+p(now.getUTCMinutes());
}
const versionPattern=/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const tagPattern=/^[a-z0-9][a-z0-9._\/:-]{0,200}$/;
export function packageVersion(root=repoRoot):string{return (JSON.parse(readFileSync(join(root,'package.json'),'utf8')) as {version:string}).version;}
export function defaultVendorDir(env:NodeJS.ProcessEnv=process.env):string{return resolve(env.AGENTOS_VENDOR_DIR??join(homedir(),'code/agent-os/vendor'));}
export function osImageHome(env:NodeJS.ProcessEnv=process.env):string{
 return join(env.AGENTOS_VM_HOME?resolve(env.AGENTOS_VM_HOME):join(homedir(),'Library/Application Support/AgentOS/vm'),'os-image');
}

/** Pure argument parsing (tested). */
export function parseCommand(argv:readonly string[],now:Date=new Date(),env:NodeJS.ProcessEnv=process.env):Command{
 const [action,...rest]=argv;
 if(!action||action==='help'||action==='--help'||action==='-h')return {kind:'help'};
 let parsed;
 try{
  parsed=parseArgs({args:[...rest],allowPositionals:true,strict:true,options:{
   tag:{type:'string'},version:{type:'string'},vendor:{type:'string'},hardware:{type:'string'},platform:{type:'string'},'no-cache':{type:'boolean'},
   method:{type:'string'},size:{type:'string'},'ssh-key':{type:'string'},out:{type:'string'},'target-imgref':{type:'string'},registry:{type:'string'},
   as:{type:'string'},port:{type:'string'},
  }});
 }catch(error){throw new UsageError(error instanceof Error?error.message:String(error));}
 const {values,positionals}=parsed;
 const only=(allowed:readonly string[])=>{
  const extra=Object.entries(values).filter(([key,value])=>value!==undefined&&!allowed.includes(key)).map(([key])=>'--'+key);
  if(extra.length)throw new UsageError(action+'에는 '+extra.join(', ')+' 옵션을 쓸 수 없습니다.');
 };
 const tag=values.tag??defaults.tag;
 if(!tagPattern.test(tag))throw new UsageError('--tag 형식이 잘못되었습니다: '+tag);
 const registry=values.registry??'127.0.0.1:'+defaults.registryPort;
 if(!/^[a-z0-9.-]+:\d{1,5}$/i.test(registry))throw new UsageError('--registry는 HOST:PORT입니다: '+registry);
 if(action!=='registry'&&positionals.length)throw new UsageError(action+'는 위치 인수를 받지 않습니다: '+positionals.join(' '));
 switch(action){
  case 'check':only([]);return {kind:'check'};
  case 'image':{
   only(['tag','version','vendor','hardware','platform','no-cache']);
   const version=values.version??imageVersion(packageVersion(),now);
   if(!versionPattern.test(version))throw new UsageError('--version은 영문·숫자·._+- 64자 이하입니다: '+version);
   const hardware=values.hardware??defaults.hardware;
   if(hardware!=='vm'&&hardware!=='pc')throw new UsageError('--hardware는 vm 또는 pc입니다.');
   const platform=values.platform??defaults.platform;
   if(platform!=='linux/arm64'&&platform!=='linux/amd64')throw new UsageError('--platform은 linux/arm64 또는 linux/amd64입니다.');
   return {kind:'image',tag,version,vendor:resolve(values.vendor??defaultVendorDir(env)),hardware,platform,noCache:Boolean(values['no-cache'])};
  }
  case 'disk':{
   only(['tag','method','size','ssh-key','out','target-imgref','registry']);
   const method=values.method??defaults.method;
   if(method!=='bib'&&method!=='bootc')throw new UsageError('--method는 bib 또는 bootc입니다.');
   const sizeBytes=parseSize(values.size??defaults.size);
   if(sizeBytes<12*GiB||sizeBytes>2048*GiB)throw new UsageError('--size는 12G~2T입니다 (이미지 ~7 GB + /var).');
   return {kind:'disk',tag,method,sizeBytes,sshKey:values['ssh-key']?resolve(values['ssh-key']):null,out:values.out?resolve(values.out):null,
    targetImgref:values['target-imgref']??null,registry};
  }
  case 'push':{
   only(['tag','registry','as']);
   if(values.as!==undefined&&!/^[a-z0-9][a-z0-9._\/-]*:[A-Za-z0-9._-]+$/.test(values.as))throw new UsageError('--as는 NAME:TAG입니다: '+values.as);
   return {kind:'push',tag,registry,as:values.as??null};
  }
  case 'registry':{
   only(['port']);
   const sub=positionals[0];
   if(positionals.length!==1||(sub!=='start'&&sub!=='stop'&&sub!=='status'))throw new UsageError('registry start|stop|status');
   const port=values.port===undefined?defaults.registryPort:Number(values.port);
   if(!Number.isInteger(port)||port<1024||port>65535)throw new UsageError('--port는 1024~65535입니다.');
   return {kind:'registry',action:sub,port};
  }
  default:throw new UsageError('알 수 없는 명령: '+action+'\n\n'+usage);
 }
}

// ---------- vendor tarballs ----------

/** file:vendor/… tarballs pinned in pnpm-lock.yaml with their sha512 integrity. */
export function lockfileVendorTarballs(lockfile:string):Map<string,string>{
 const found=new Map<string,string>();
 for(const match of lockfile.matchAll(/resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+), tarball: file:vendor\/([A-Za-z0-9._@+-]+)\}/g))found.set(match[2]!,match[1]!);
 return found;
}
export const sriSha512=(data:Buffer)=>'sha512-'+createHash('sha512').update(data).digest('base64');
/** Every lockfile-pinned tarball must be in dir with the pinned sha512; returns the checked names. */
export async function verifyVendor(dir:string,lockfile:string):Promise<string[]>{
 const wanted=lockfileVendorTarballs(lockfile),checked:string[]=[];
 for(const [name,integrity] of wanted){
  const data=await readFile(join(dir,name)).catch(()=>{throw new UsageError('vendor 파일이 없습니다: '+join(dir,name)+' (--vendor 또는 AGENTOS_VENDOR_DIR)');});
  const actual=sriSha512(data);
  if(actual!==integrity)throw new UsageError('sha512 불일치: '+name+' lockfile '+integrity+', 실제 '+actual);
  checked.push(name);
 }
 return checked;
}

// ---------- Containerfile checks ----------

/** Lines the OS image must keep (edition contract, app location, service, multi-stage build). Returns what is missing. */
export const requiredContainerfileLines:readonly [string,RegExp][]=[
 ['fedora-bootc base',/^FROM quay\.io\/fedora\/fedora-bootc:\$\{FEDORA_VERSION\}\s*$/m],
 ['FEDORA_VERSION=45',/^ARG FEDORA_VERSION=45$/m],
 ['build stage',/^FROM \S+ AS app-build$/m],
 ['frozen lockfile install',/pnpm install --frozen-lockfile/],
 ['web console build',/pnpm build:web/],
 ['host bridge build',/scripts\/build-host-bridge\.ts/],
 ['exec helper build',/scripts\/build-exec-sandbox\.ts/],
 ['vendor named context',/COPY --from=vendor /],
 ['app in /usr/lib/agentos/app',/COPY --from=app-build \/src \/usr\/lib\/agentos\/app$/m],
 ['edition file "os"',/printf 'os\\n' > \/usr\/lib\/agentos\/edition/],
 ['image-version file',/> \/usr\/lib\/agentos\/image-version/],
 ['os-release VARIANT',/VARIANT="AgentOS"/],
 ['os-release VARIANT_ID',/VARIANT_ID=agentos/],
 ['os-release edited in /usr/lib',/\/usr\/lib\/os-release/],
 ['system service',/\/usr\/lib\/systemd\/system\/agentos\.service/],
 ['service enabled',/systemctl enable agentos\.service/],
 ['sysusers',/\/usr\/lib\/sysusers\.d\//],
 ['tmpfiles',/\/usr\/lib\/tmpfiles\.d\/agentos-os\.conf/],
 ['packages',/nodejs24[\s\S]*chromium|chromium[\s\S]*nodejs24/],
 ['kiosk greetd',/\/etc\/greetd\/config\.toml/],
 ['bootc lint',/^RUN bootc container lint/m],
];
export function checkContainerfile(text:string):string[]{
 const missing=requiredContainerfileLines.filter(([,pattern])=>!pattern.test(text)).map(([name])=>name);
 // Build tools must not reach the final image: no compiler in any dnf install of the last stage.
 const finalStage=text.slice(text.lastIndexOf('\nFROM '));
 for(const install of finalStage.matchAll(/dnf -y install([^;]*)/g))
  if(/(?:^|\s)(?:cargo|rust|gcc|gcc-c\+\+|clang|make)(?=\s|\\|$)/.test(install[1]!)){missing.push('no compilers in the final stage');break;}
 return missing;
}

// ---------- commands (pure argument builders, tested) ----------

export function dockerBuildArgs(command:Extract<Command,{kind:'image'}>,root=repoRoot):string[]{
 return ['build','--progress=plain','--platform',command.platform,'-f',join(root,'infra/os/image/Containerfile'),
  '--build-context','vendor='+command.vendor,'--build-arg','IMAGE_VERSION='+command.version,'--build-arg','HARDWARE='+command.hardware,
  ...(command.noCache?['--no-cache']:[]),'-t',command.tag,'-t',command.tag.replace(/:[^:/]+$/,'')+':'+command.version,root];
}
/** Registry reference of an image tag: localhost/agentos-os:dev -> 127.0.0.1:5050/agentos-os:dev. */
export function registryRef(tag:string,registry:string,as:string|null=null):string{
 const name=as??tag.replace(/^localhost\//,'').replace(/^[^/]+\.[^/]+\//,'');
 return registry+'/'+name;
}
export function bibConfig(sshPublicKey:string,sizeBytes:number):string{
 const key=sshPublicKey.trim();
 if(!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-\S+) [A-Za-z0-9+/=]+( .*)?$/.test(key))throw new UsageError('SSH 공개 키 형식이 아닙니다');
 return `# bootc-image-builder configuration (scripts/build-os-image.ts disk --method bib)
[[customizations.user]]
name = "root"
key = ${JSON.stringify(key)}

[[customizations.filesystem]]
mountpoint = "/"
minsize = "${Math.floor(sizeBytes/GiB)-2} GiB"
`;
}
export function bibRunArgs(input:{tag:string;out:string;config:string;volume:string;bib:string;targetArch:string}):string[]{
 return ['run','--rm','--privileged','--cgroupns=host','--security-opt','label=type:unconfined_t','-v',input.config+':/config.toml:ro','-v',input.out+':/output',
  '-v',input.volume+':/var/lib/containers/storage',input.bib,'--type','raw','--rootfs','xfs','--target-arch',input.targetArch,'--local',input.tag];
}
export function bootcInstallArgs(input:{tag:string;out:string;sourceImgref:string;targetImgref:string;authorizedKeys:string;registryInsecure:boolean}):string[]{
 return ['run','--rm','--privileged','--pid=host','--network=host','--security-opt','label=type:unconfined_t','-v','/dev:/dev','-v',input.out+':/output',
  '-v',input.authorizedKeys+':/run/agentos/authorized_keys:ro',...(input.registryInsecure?['-e','REGISTRY_INSECURE=1']:[]),'--entrypoint','/bin/bash',input.tag,'-c',
  // An insecure (http) local registry needs containers-registries.conf(5) for the source fetch inside this container only.
  (input.registryInsecure?`mkdir -p /etc/containers/registries.conf.d && printf '[[registry]]\\nlocation = "%s"\\ninsecure = true\\n' "${input.sourceImgref.replace(/^docker:\/\//,'').split('/')[0]}" > /etc/containers/registries.conf.d/50-agentos-build.conf && `:'')+
  'exec bootc install to-disk --generic-image --via-loopback --wipe --filesystem xfs --source-imgref '+input.sourceImgref+' --target-imgref '+input.targetImgref+
  ' --target-no-signature-verification --skip-fetch-check --root-ssh-authorized-keys /run/agentos/authorized_keys /output/disk.raw'];
}

/** Python (Xcode CLT python3) that frees all-zero 1 MiB ranges of a file in place with fcntl(F_PUNCHHOLE) (APFS, sys/fcntl.h).
 *  bootc-image-builder writes /output through Docker Desktop's file sharing, which fills most holes of the raw disk. */
export const punchHolesPython=`import fcntl,os,struct,sys
F_PUNCHHOLE=99  # struct fpunchhole {uint32 fp_flags; uint32 reserved; off_t fp_offset; off_t fp_length;}
fd=os.open(sys.argv[1],os.O_RDWR); size=os.fstat(fd).st_size; chunk=1<<20; zero=bytes(chunk); off=0; start=None; freed=0
def punch(a,b):
    global freed
    fcntl.fcntl(fd,F_PUNCHHOLE,struct.pack('IIqq',0,0,a,b-a)); freed+=b-a
while off<size:
    try: data=os.lseek(fd,off,os.SEEK_DATA)
    except OSError: break
    if data>off:
        if start is not None: punch(start,off); start=None
        off=data; continue
    b=os.pread(fd,chunk,off)
    if not b: break
    if b==zero[:len(b)]:
        if start is None: start=off
    elif start is not None: punch(start,off); start=None
    off+=len(b)
if start is not None: punch(start,min(off,size))
os.close(fd); print(freed)
`;
async function punchHoles(path:string,io:Io):Promise<void>{
 if(process.platform!=='darwin')return;
 const result=await run('/usr/bin/python3',['-c',punchHolesPython,path],{quiet:true});
 if(result.code===0)io.err('0 블록 hole punch: '+(Number(result.stdout.trim())/GiB).toFixed(2)+' GiB 반환');
 else io.err('경고: hole punch 실패 (디스크는 그대로 쓸 수 있습니다)');
}

// ---------- process helpers ----------

interface Io {out:(text:string)=>void;err:(text:string)=>void}
function run(command:string,args:string[],options:{input?:Buffer|string;quiet?:boolean;env?:NodeJS.ProcessEnv}={}):Promise<{code:number;stdout:string}>{
 return new Promise((done,failed)=>{
  const child=spawn(command,args,{stdio:[options.input===undefined?'ignore':'pipe','pipe','pipe'],env:options.env??process.env});
  let stdout='';
  child.stdout!.on('data',(chunk:Buffer)=>{stdout+=chunk.toString();if(!options.quiet)process.stdout.write(chunk);});
  child.stderr!.on('data',(chunk:Buffer)=>{if(!options.quiet)process.stderr.write(chunk);});
  if(options.input!==undefined)child.stdin?.end(options.input);
  child.on('error',failed);child.on('exit',code=>done({code:code??1,stdout}));
 });
}
async function must(command:string,args:string[],what:string,options:{quiet?:boolean}={}):Promise<string>{
 const result=await run(command,args,options);
 if(result.code!==0)throw new Error(what+' 실패 (종료 코드 '+result.code+'): '+command+' '+args.join(' ').slice(0,300));
 return result.stdout;
}
function freeBytes(path:string):number{
 const result=spawnSync('/bin/df',['-k',path],{encoding:'utf8'});
 const fields=result.stdout?.trim().split('\n').at(-1)?.split(/\s+/)??[];
 return Number(fields[3]??0)*1024;
}
/** Minimum free space before a heavy step: 20 GiB, or AGENTOS_OS_MIN_FREE_GB (never below 8). */
export function minimumFree(env:NodeJS.ProcessEnv=process.env):number{
 const value=Number(env.AGENTOS_OS_MIN_FREE_GB??20);
 return Math.max(8,Number.isFinite(value)?value:20)*GiB;
}
function requireFreeSpace(path:string,io:Io,minimum=minimumFree()){
 const free=freeBytes(path);
 io.err('디스크 여유: '+(free/GiB).toFixed(1)+' GiB ('+path+')');
 if(free&&free<minimum)throw new Error('디스크 여유가 '+(minimum/GiB)+' GiB 미만입니다 ('+(free/GiB).toFixed(1)+' GiB). 공간을 비운 뒤 다시 실행하세요.');
}
async function imageLabel(tag:string,label:string):Promise<string>{
 return (await must('docker',['image','inspect',tag,'--format','{{index .Config.Labels "'+label+'"}}'],'docker image inspect',{quiet:true})).trim();
}
async function removeDangling(io:Io){
 // Only untagged images; never `docker image prune -a` (agent-os-agent:0.1.0 / agent-os-mem0:0.1.0 must stay).
 const result=await run('docker',['image','prune','-f'],{quiet:true});
 io.err('dangling 이미지 정리: '+(result.stdout.trim().split('\n').at(-1)??''));
}
const seconds=(start:number)=>Math.round((Date.now()-start)/1000);
async function appendRecord(path:string,entry:Record<string,unknown>){
 let list:unknown[]=[];
 try{list=JSON.parse(await readFile(path,'utf8')) as unknown[];}catch{}
 list.push({at:new Date().toISOString(),...entry});
 await writeFile(path,JSON.stringify(list,null,2)+'\n',{mode:0o600});
}

// ---------- commands ----------

async function buildImage(command:Extract<Command,{kind:'image'}>,io:Io):Promise<number>{
 const problems=checkContainerfile(await readFile(containerfile,'utf8'));
 if(problems.length)throw new Error('Containerfile 검사 실패: '+problems.join(', '));
 requireFreeSpace(homedir(),io);
 const checked=await verifyVendor(command.vendor,await readFile(join(repoRoot,'pnpm-lock.yaml'),'utf8'));
 io.err('vendor sha512 확인: '+checked.join(', ')+' ('+command.vendor+')');
 const start=Date.now();
 await must('docker',dockerBuildArgs(command),'docker build');
 const size=Number((await must('docker',['image','inspect',command.tag,'--format','{{.Size}}'],'inspect',{quiet:true})).trim());
 await removeDangling(io);
 const home=osImageHome();await mkdir(home,{recursive:true,mode:0o700});
 await appendRecord(join(home,'builds.json'),{kind:'image',tag:command.tag,version:command.version,seconds:seconds(start),sizeBytes:size,platform:command.platform});
 io.out('이미지: '+command.tag+' ('+command.version+'), '+(size/1e9).toFixed(2)+' GB, '+seconds(start)+' s');
 return 0;
}

async function ensureRegistry(port:number,io:Io):Promise<void>{
 const state=(await run('docker',['inspect','-f','{{.State.Running}}',defaults.registryName],{quiet:true})).stdout.trim();
 if(state==='true')return;
 if(state==='false'){await must('docker',['start',defaults.registryName],'registry start',{quiet:true});return;}
 // Published on all interfaces so VMs reach it at the NAT gateway; data in the container's anonymous volume (removed with the container).
 await must('docker',['run','-d','--name',defaults.registryName,'--restart','no','-p',port+':5000',defaults.registryImage],'registry run',{quiet:true});
 io.err('로컬 레지스트리 시작: '+defaults.registryName+' :'+port);
}
async function registry(command:Extract<Command,{kind:'registry'}>,io:Io):Promise<number>{
 if(command.action==='start'){await ensureRegistry(command.port,io);io.out('registry: 127.0.0.1:'+command.port+' (VM에서는 '+defaults.vmGateway+':'+command.port+')');return 0;}
 if(command.action==='stop'){await run('docker',['rm','-f','-v',defaults.registryName],{quiet:true});io.out('registry 지움 ('+defaults.registryName+')');return 0;}
 const result=await run('docker',['inspect','-f','{{.State.Status}}',defaults.registryName],{quiet:true});
 io.out(result.code===0?defaults.registryName+': '+result.stdout.trim():defaults.registryName+': 없음');
 return 0;
}
async function push(command:Extract<Command,{kind:'push'}>,io:Io):Promise<number>{
 await ensureRegistry(Number(command.registry.split(':')[1]),io);
 const ref=registryRef(command.tag,command.registry,command.as);
 const start=Date.now();
 await must('docker',['tag',command.tag,ref],'docker tag',{quiet:true});
 // Docker Desktop treats 127.0.0.1:<port> registries as insecure (http) by default.
 await must('docker',['push',ref],'docker push');
 await run('docker',['image','rm',ref],{quiet:true}); // only the extra tag
 io.out('push: '+ref+' ('+seconds(start)+' s); VM: '+ref.replace(/^127\.0\.0\.1|^localhost/,defaults.vmGateway));
 return 0;
}

async function disk(command:Extract<Command,{kind:'disk'}>,io:Io):Promise<number>{
 const version=await imageLabel(command.tag,'org.opencontainers.image.version');
 if(!version)throw new UsageError(command.tag+' 에 버전 라벨이 없습니다 (image 명령으로 빌드했는지 확인)');
 const out=command.out??join(osImageHome(),version);
 await mkdir(out,{recursive:true,mode:0o700});
 requireFreeSpace(out,io);
 const target=join(out,'disk.raw');
 if(existsSync(target))throw new UsageError('이미 있습니다: '+target+' (지우거나 --out을 바꾸세요)');
 // SSH key for root on the installed system.
 let publicKey:string;
 if(command.sshKey)publicKey=await readFile(command.sshKey,'utf8');
 else{
  const sshDir=join(out,'ssh'),key=join(sshDir,'id_ed25519');
  await mkdir(sshDir,{recursive:true,mode:0o700});
  if(!existsSync(key))await must('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-C','agentos-os-'+version,'-f',key],'ssh-keygen',{quiet:true});
  publicKey=await readFile(key+'.pub','utf8');
 }
 const imageName=command.tag.replace(/^localhost\//,'').replace(/:[^:/]+$/,'');
 const pushedRef=registryRef(command.tag,command.registry,imageName+':'+version);
 const targetImgref=command.targetImgref??defaults.vmGateway+':'+command.registry.split(':')[1]+'/'+imageName+':latest';
 const start=Date.now();
 // Both methods read the image from the local registry (Docker keeps images in its own store, not in containers-storage).
 await push({kind:'push',tag:command.tag,registry:command.registry,as:imageName+':'+version},io);
 await push({kind:'push',tag:command.tag,registry:command.registry,as:imageName+':latest'},io);
 const arch=(await must('docker',['image','inspect',command.tag,'--format','{{.Architecture}}'],'inspect',{quiet:true})).trim();
 const record:Record<string,unknown>={kind:'disk',method:command.method,tag:command.tag,version,targetImgref,out};
 try{
  if(command.method==='bib'){
   const config=join(out,'bib-config.toml');
   await writeFile(config,bibConfig(publicKey,command.sizeBytes),{mode:0o600});
   await run('docker',['volume','create',defaults.storageVolume],{quiet:true});
   io.err('containers-storage 볼륨으로 복사 (skopeo): '+pushedRef);
   await must('docker',['run','--rm','--privileged','--network=host','-v',defaults.storageVolume+':/var/lib/containers/storage',defaults.skopeo,
    'copy','--src-tls-verify=false','docker://'+pushedRef,'containers-storage:'+command.tag],'skopeo copy');
   io.err('bootc-image-builder 실행 (raw, xfs, '+arch+')');
   await must('docker',bibRunArgs({tag:command.tag,out,config,volume:defaults.storageVolume,bib:defaults.bib,targetArch:arch==='arm64'?'aarch64':arch}),'bootc-image-builder');
   const produced=join(out,'image','disk.raw');
   if(!existsSync(produced))throw new Error('bootc-image-builder 결과가 없습니다: '+produced);
   await rename(produced,target);await rm(join(out,'image'),{recursive:true,force:true});await rm(join(out,'manifest-raw.json'),{force:true});
  }else{
   const keys=join(out,'authorized_keys');
   await writeFile(keys,publicKey.trim()+'\n',{mode:0o600});
   // bootc install to-disk --via-loopback needs the file to exist with the final (sparse) size.
   await writeFile(target,'',{mode:0o600});await truncate(target,command.sizeBytes);
   await must('docker',bootcInstallArgs({tag:command.tag,out,sourceImgref:'docker://'+pushedRef,targetImgref,authorizedKeys:keys,registryInsecure:true}),'bootc install to-disk');
  }
  await chmod(target,0o600);
  await punchHoles(target,io);
 }catch(error){
  await rm(target,{force:true});
  throw error;
 }finally{
  if(command.method==='bib')await run('docker',['volume','rm','-f',defaults.storageVolume],{quiet:true});
  await removeDangling(io);
 }
 const info=await stat(target);
 Object.assign(record,{seconds:seconds(start),sizeBytes:info.size,allocatedBytes:info.blocks*512,disk:target});
 await appendRecord(join(osImageHome(),'builds.json'),record);
 await writeFile(join(out,'disk.json'),JSON.stringify({...record,sshKey:command.sshKey??join(out,'ssh/id_ed25519'),user:'root'},null,2)+'\n',{mode:0o600});
 io.out('디스크: '+target+'\n  '+(info.size/GiB).toFixed(0)+' GiB (sparse, 실사용 '+(info.blocks*512/GiB).toFixed(2)+' GiB), '+seconds(start)+' s, 업데이트 원본 '+targetImgref+
  '\n  VM: node --import ./node_modules/tsx/dist/loader.mjs scripts/linux-vm.ts create --name os --os-image --image "'+target+'"');
 return 0;
}

export async function main(argv:readonly string[]=process.argv.slice(2),io:Io={out:t=>{process.stdout.write(t+'\n');},err:t=>{process.stderr.write(t+'\n');}}):Promise<number>{
 let command:Command;
 try{command=parseCommand(argv);}catch(error){if(error instanceof UsageError){io.err(error.message);return 2;}throw error;}
 try{
  switch(command.kind){
   case 'help':io.out(usage);return 0;
   case 'check':{const missing=checkContainerfile(await readFile(containerfile,'utf8'));if(missing.length){io.err('빠진 항목: '+missing.join(', '));return 1;}io.out('Containerfile ok ('+requiredContainerfileLines.length+' checks)');return 0;}
   case 'image':return await buildImage(command,io);
   case 'disk':return await disk(command,io);
   case 'push':return await push(command,io);
   case 'registry':return await registry(command,io);
  }
 }catch(error){
  if(error instanceof UsageError){io.err(error.message);return 2;}
  io.err('실패: '+(error instanceof Error?error.message:String(error)));
  return 1;
 }
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=await main();
