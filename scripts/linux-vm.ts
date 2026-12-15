import {spawn,spawnSync,execFile} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {createReadStream,createWriteStream,constants as fsConstants,existsSync,readFileSync} from 'node:fs';
import {access,chmod,copyFile,mkdir,mkdtemp,open,readFile,readdir,rename,rm,rmdir,stat,truncate,writeFile} from 'node:fs/promises';
import {homedir,tmpdir,totalmem,cpus as hostCpuList} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {constants as zlibConstants,inflateRawSync} from 'node:zlib';
import {createInterface} from 'node:readline/promises';

/*
 * `linux-vm`: a Fedora Linux VM on this Mac (Apple Silicon, Virtualization.framework) for running and porting AgentOS on Linux.
 *
 *   tsx scripts/linux-vm.ts create [--name dev] [--disk 30G] [--cpus 2] [--memory 2560] [--image fedora-cloud|PATH] [--share PATH|--no-share]
 *   tsx scripts/linux-vm.ts start|stop|status|ip|provision|sync|agentos|destroy [--name dev]
 *   tsx scripts/linux-vm.ts ssh [--name dev] [--] [command …]
 *
 * The VM is run by infra/vz/vz-linux-runner.swift (built and signed by scripts/build-vz.ts). Each VM keeps its state in
 * ~/Library/Application Support/AgentOS/vm/linux/<name>/ (0700): disk.raw (sparse), efi-vars, machine-id, seed.iso (cloud-init
 * NoCloud), console.log (guest virtio console), runner.log (runner JSON lines), ssh/ (keys of this VM only), vm.json.
 *
 * Image: Fedora Cloud Base "Generic" aarch64 from dl.fedoraproject.org, verified with the release CHECKSUM file (sha256).
 *  - Releases index: https://dl.fedoraproject.org/pub/fedora/linux/releases/
 *  - Images of a release: https://dl.fedoraproject.org/pub/fedora/linux/releases/<N>/Cloud/aarch64/images/ (Fedora-Cloud-<N>-<C>-aarch64-CHECKSUM)
 *  - Verifying downloads: https://fedoraproject.org/security/ and https://docs.fedoraproject.org/en-US/quick-docs/fedora-downloads-verify/
 *  Fedora 45 publishes the aarch64 Generic cloud image only as qcow2 (the only raw.xz is the AmazonEC2 variant, built for
 *  EC2 NVMe/ENA and the Ec2 datasource), so the qcow2 is converted to raw here in Node (no qemu-img on this Mac). A local
 *  .raw, .img, .qcow2 or .raw.xz can be given with --image instead.
 * cloud-init NoCloud: https://cloudinit.readthedocs.io/en/latest/reference/datasources/nocloud.html
 * qcow2 format: https://www.qemu.org/docs/master/interop/qcow2.html
 * /var/db/dhcpd_leases is written by macOS bootpd for the NAT network of Virtualization.framework.
 */

const execFileAsync=promisify(execFile);
export const repoRoot=fileURLToPath(new URL('..',import.meta.url)).replace(/\/$/,'');
export const defaults={name:'dev',disk:'30G',cpus:2,memoryMiB:2560,image:'fedora-cloud'} as const;
/** OS edition VMs run AgentOS, Docker and the Chromium kiosk at once. */
export const osImageMemoryMiB=3072;
export const shareTag='agentos-src';
export const guestUser='agentos';
export const guestShareMount='/mnt/agentos-src';
export const guestRepo='agent-os';
const GiB=1024**3,MiB=1024**2;

export class UsageError extends Error {constructor(message:string){super(message);this.name='UsageError';}}

export interface Io {out:(text:string)=>void;err:(text:string)=>void;tty:boolean;ask?:((question:string)=>Promise<string>)|undefined}
export interface HostLimits {cpus:number;memoryMiB:number}
export const hostLimits=():HostLimits=>({cpus:hostCpuList().length,memoryMiB:Math.floor(totalmem()/MiB)});

export type Command=
 |{kind:'help'}
 |{kind:'create';name:string;diskBytes:number;cpus:number;memoryMiB:number;image:string;share:string|null;osImage?:{sshKey:string|null}}
 |{kind:'start';name:string;gui:boolean;wait:boolean}
 |{kind:'stop';name:string}
 |{kind:'status';name:string;json:boolean}
 |{kind:'ip';name:string}
 |{kind:'forward';name:string;port:number}
 |{kind:'ssh';name:string;args:string[]}
 |{kind:'provision';name:string}
 |{kind:'sync';name:string}
 |{kind:'agentos';name:string;timeoutSeconds:number;install:boolean;foreground:boolean}
 |{kind:'destroy';name:string;yes:boolean}
 |{kind:'os-check';name:string;waitSeconds:number};

export const usage=`linux-vm — Fedora Linux VM on this Mac (Virtualization.framework) for AgentOS on Linux

  create  [--name dev] [--disk 30G] [--cpus 2] [--memory 2560] [--image fedora-cloud|PATH] [--share PATH|--no-share]
          download + verify the newest Fedora Cloud Base aarch64, make disk.raw, ssh keys and the cloud-init seed
  create  --os-image --image DISK.raw [--name os] [--ssh-key PRIVATE_KEY] [--cpus 2] [--memory 3072] [--share PATH]
          a VM from an AgentOS OS edition disk (scripts/build-os-image.ts disk): no cloud-init; SSH as root with the key
          the disk was built with (default <disk folder>/ssh/id_ed25519); the host key is trusted on first use
  start   [--name dev] [--gui] [--no-wait]   start in the background; waits for DHCP and SSH unless --no-wait
  stop    [--name dev]                       ask the guest to power off (forced after 60 s)
  status  [--name dev] [--json]
  ip      [--name dev]
  ssh     [--name dev] [--] [command …]      as user ${guestUser}; no command = interactive shell
  forward [--name dev] [--port 14310]         open the VM's AgentOS (127.0.0.1:4310 inside) at http://127.0.0.1:<port> on this Mac
                                             through an ssh tunnel; Ctrl+C closes it
  provision [--name dev]                     Node 24, pnpm (packageManager), git, gcc/make/python3, rustup, chromium, poppler-utils,
                                             ffmpeg-free, espeak-ng, tmux (idempotent)
  sync    [--name dev]                       working copy -> ~/${guestRepo} in the VM (from virtiofs ${guestShareMount} when mounted,
                                             else rsync over ssh); node_modules, .build, apps/*/dist, .git stay out
  agentos [--name dev] [--timeout 90] [--no-install] [--foreground]
                                             in the VM: pnpm install --frozen-lockfile, tsc --noEmit, agent-os doctor/setup,
                                             host-bridge build when missing, agent-os up (or up --foreground, stopped after
                                             --timeout s), readiness probe, agent-os down, cleanup; log -> <vm>/agentos-attempt.log
  destroy [--name dev] --yes                 delete the VM and its disk (asks for the name on a terminal without --yes)
  os-check [--name os] [--wait 300]          OS edition checks over SSH: edition, image-version, os-release, bootc status,
                                             agentos.service, /health/ready (waits up to --wait s), /api/health, kiosk session

State: ~/Library/Application Support/AgentOS/vm/linux/<name>/ (AGENTOS_VM_HOME overrides …/vm). Runner: .build/vz/vz-linux-runner (pnpm vz:build).`;

const namePattern=/^[a-z][a-z0-9-]{0,30}$/;
export function parseSize(text:string):number{
 const match=/^(\d+(?:\.\d+)?)\s*([MGT])(?:i?B)?$/i.exec(text.trim());
 if(!match)throw new UsageError('크기는 30G, 40GiB, 512M 같은 형식입니다: '+text);
 const unit={M:MiB,G:GiB,T:1024*GiB}[match[2]!.toUpperCase() as 'M'|'G'|'T'];
 return Math.round(Number(match[1])*unit/MiB)*MiB;
}
function intOption(value:string|undefined,name:string,fallback:number,min:number,max:number):number{
 if(value===undefined)return fallback;
 if(!/^\d+$/.test(value))throw new UsageError(name+'는 정수입니다: '+value);
 const number=Number(value);
 if(number<min||number>max)throw new UsageError(name+'는 '+min+'~'+max+' 사이여야 합니다 (받은 값 '+number+')');
 return number;
}

/** Pure argument parsing (tested). host bounds CPU and memory; memory leaves at least 2 GiB to macOS. */
export function parseCommand(argv:readonly string[],host:HostLimits=hostLimits()):Command{
 const [action,...rest]=argv;
 if(!action||action==='help'||action==='--help'||action==='-h')return {kind:'help'};
 if(action==='ssh'){
  // Everything after the VM options is the remote command, passed through untouched (like ssh itself).
  let name:string=defaults.name,index=0;
  while(index<rest.length){
   if(rest[index]==='--name'){name=rest[index+1]??'';index+=2;continue;}
   if(rest[index]?.startsWith('--name=')){name=rest[index]!.slice(7);index+=1;continue;}
   if(rest[index]==='--'){index+=1;}
   break;
  }
  checkName(name);
  return {kind:'ssh',name,args:rest.slice(index)};
 }
 let parsed;
 try{
  parsed=parseArgs({args:[...rest],allowPositionals:true,strict:true,options:{
   name:{type:'string'},disk:{type:'string'},cpus:{type:'string'},memory:{type:'string'},image:{type:'string'},share:{type:'string'},'no-share':{type:'boolean'},
   gui:{type:'boolean'},'no-wait':{type:'boolean'},json:{type:'boolean'},yes:{type:'boolean'},timeout:{type:'string'},'no-install':{type:'boolean'},foreground:{type:'boolean'},port:{type:'string'},
   'os-image':{type:'boolean'},'ssh-key':{type:'string'},wait:{type:'string'},
  }});
 }catch(error){throw new UsageError(error instanceof Error?error.message:String(error));}
 const {values,positionals}=parsed;
 if(positionals.length)throw new UsageError(action+'는 위치 인수를 받지 않습니다: '+positionals.join(' '));
 const name=values.name??defaults.name;
 checkName(name);
 const only=(allowed:readonly string[])=>{
  const extra=Object.entries(values).filter(([key,value])=>value!==undefined&&key!=='name'&&!allowed.includes(key)).map(([key])=>'--'+key);
  if(extra.length)throw new UsageError(action+'에는 '+extra.join(', ')+' 옵션을 쓸 수 없습니다.');
 };
 switch(action){
  case 'create':{
   if(values['os-image']){
    // An AgentOS OS edition disk: the disk size was chosen when it was built (build-os-image disk --size), no cloud-init seed.
    only(['os-image','ssh-key','cpus','memory','image','share','no-share']);
    if(values.share!==undefined&&values['no-share'])throw new UsageError('--share와 --no-share는 함께 쓸 수 없습니다.');
    if(!values.image?.trim()||values.image==='fedora-cloud')throw new UsageError('--os-image에는 --image DISK.raw(scripts/build-os-image.ts disk 결과)가 필요합니다.');
    const cpus=intOption(values.cpus,'--cpus',Math.min(defaults.cpus,host.cpus),1,host.cpus);
    const memoryMiB=intOption(values.memory,'--memory',osImageMemoryMiB,1024,Math.max(1024,host.memoryMiB-2048));
    return {kind:'create',name,diskBytes:0,cpus,memoryMiB,image:resolve(values.image),share:values.share===undefined?null:resolve(values.share),
     osImage:{sshKey:values['ssh-key']===undefined?null:resolve(values['ssh-key'])}};
   }
   if(values['ssh-key']!==undefined)throw new UsageError('--ssh-key는 --os-image와 함께만 씁니다.');
   only(['disk','cpus','memory','image','share','no-share']);
   if(values.share!==undefined&&values['no-share'])throw new UsageError('--share와 --no-share는 함께 쓸 수 없습니다.');
   const diskBytes=parseSize(values.disk??defaults.disk);
   if(diskBytes<8*GiB||diskBytes>2048*GiB)throw new UsageError('--disk는 8G~2T 사이여야 합니다.');
   const cpus=intOption(values.cpus,'--cpus',Math.min(defaults.cpus,host.cpus),1,host.cpus);
   const memoryMiB=intOption(values.memory,'--memory',defaults.memoryMiB,1024,Math.max(1024,host.memoryMiB-2048));
   const image=values.image??defaults.image;
   if(!image.trim())throw new UsageError('--image가 비어 있습니다.');
   const share=values['no-share']?null:resolve(values.share??repoRoot);
   return {kind:'create',name,diskBytes,cpus,memoryMiB,image,share};
  }
  case 'start':only(['gui','no-wait']);return {kind:'start',name,gui:Boolean(values.gui),wait:!values['no-wait']};
  case 'stop':only([]);return {kind:'stop',name};
  case 'status':only(['json']);return {kind:'status',name,json:Boolean(values.json)};
  case 'ip':only([]);return {kind:'ip',name};
  case 'forward':only(['port']);return {kind:'forward',name,port:intOption(values.port,'--port',14310,1024,65535)};
  case 'provision':only([]);return {kind:'provision',name};
  case 'sync':only([]);return {kind:'sync',name};
  case 'agentos':only(['timeout','no-install','foreground']);return {kind:'agentos',name,timeoutSeconds:intOption(values.timeout,'--timeout',90,10,3600),install:!values['no-install'],foreground:Boolean(values.foreground)};
  case 'destroy':only(['yes']);return {kind:'destroy',name,yes:Boolean(values.yes)};
  case 'os-check':only(['wait']);return {kind:'os-check',name,waitSeconds:intOption(values.wait,'--wait',300,0,3600)};
  default:throw new UsageError('알 수 없는 명령: '+action+'\n\n'+usage);
 }
}
function checkName(name:string){if(!namePattern.test(name))throw new UsageError('--name은 소문자로 시작하는 a-z, 0-9, - 31자 이하입니다: '+JSON.stringify(name));}

// ---------- paths and state ----------

export function vmHome(env:NodeJS.ProcessEnv=process.env):string{
 return env.AGENTOS_VM_HOME?resolve(env.AGENTOS_VM_HOME):join(homedir(),'Library/Application Support/AgentOS/vm');
}
export function vmPaths(home:string,name:string){
 const dir=join(home,'linux',name),ssh=join(dir,'ssh');
 return {home,dir,images:join(home,'images'),disk:join(dir,'disk.raw'),diskTemp:join(dir,'disk.raw.tmp'),efiVars:join(dir,'efi-vars'),machineId:join(dir,'machine-id'),
  seed:join(dir,'seed.iso'),seedStaging:join(dir,'cloud-init'),consoleLog:join(dir,'console.log'),runnerLog:join(dir,'runner.log'),lock:join(dir,'runner.lock'),
  config:join(dir,'vm.json'),attemptLog:join(dir,'agentos-attempt.log'),provisionLog:join(dir,'provision.log'),
  ssh,key:join(ssh,'id_ed25519'),hostKey:join(ssh,'host_ed25519'),knownHosts:join(ssh,'known_hosts'),sshConfig:join(ssh,'config')};
}
export type VmPaths=ReturnType<typeof vmPaths>;
/** Files a VM directory may contain; destroy refuses anything else. */
export const vmFiles=new Set(['disk.raw','disk.raw.tmp','efi-vars','machine-id','seed.iso','cloud-init','console.log','runner.log','runner.lock','vm.json','agentos-attempt.log','provision.log','ssh']);
export const sshFiles=new Set(['id_ed25519','id_ed25519.pub','host_ed25519','host_ed25519.pub','known_hosts','config']);

export interface VmConfig {
 version:1;name:string;createdAt:string;cpus:number;memoryMiB:number;diskBytes:number;mac:string;share:string|null;user:string;
 hostKeyAlias:string;image:{source:string;file:string;sha256:string|null;url:string|null};instanceId:string;
 /** AgentOS OS edition disk (bootc): no cloud-init seed, root over SSH, host key trusted on first use. */
 osImage?:boolean;
}
export async function readVm(paths:VmPaths):Promise<VmConfig>{
 let text;
 try{text=await readFile(paths.config,'utf8');}catch{throw new UsageError('VM이 없습니다: '+paths.dir+' (먼저 create)');}
 return JSON.parse(text) as VmConfig;
}
async function privateDir(path:string){await mkdir(path,{recursive:true,mode:0o700});await chmod(path,0o700);}
async function writePrivate(path:string,content:string|Buffer){await writeFile(path,content,{mode:0o600});await chmod(path,0o600);}

// ---------- MAC, DHCP leases ----------

/** A random locally administered unicast MAC (first octet x2, x6, xA or xE). */
export function randomMac(bytes:Buffer=randomBytes(6)):string{
 const octets=[...bytes.subarray(0,6)];octets[0]=(octets[0]!&0xfc)|0x02;
 return octets.map(value=>value.toString(16).padStart(2,'0')).join(':');
}
/** Lower-case, two digits per octet. bootpd writes leading zeros dropped (52:54:0:a:b:c). */
export function normalizeMac(text:string):string|undefined{
 const parts=text.trim().toLowerCase().split(':');
 if(parts.length!==6||parts.some(part=>!/^[0-9a-f]{1,2}$/.test(part)))return undefined;
 return parts.map(part=>part.padStart(2,'0')).join(':');
}
export interface DhcpLease {name?:string;ipAddress:string;hwAddress:string;lease:number}
/** Parses /var/db/dhcpd_leases (bootpd): blocks of key=value lines between braces; hw_address is "<type>,<mac>". */
export function parseDhcpLeases(text:string):DhcpLease[]{
 const leases:DhcpLease[]=[];
 for(const block of text.split('{').slice(1)){
  const body=block.split('}')[0]??'';
  const fields=new Map<string,string>();
  for(const line of body.split(/\r?\n/)){const index=line.indexOf('=');if(index>0)fields.set(line.slice(0,index).trim(),line.slice(index+1).trim());}
  const ip=fields.get('ip_address'),hw=normalizeMac((fields.get('hw_address')??'').split(',').at(-1)??'');
  if(!ip||!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)||!hw)continue;
  const lease=Number.parseInt((fields.get('lease')??'0').replace(/^0x/i,''),16);
  leases.push({...fields.get('name')?{name:fields.get('name')!}:{},ipAddress:ip,hwAddress:hw,lease:Number.isFinite(lease)?lease:0});
 }
 return leases;
}
/** The newest lease for mac, or undefined. */
export function leaseIpFor(text:string,mac:string):string|undefined{
 const wanted=normalizeMac(mac);
 if(!wanted)return undefined;
 return parseDhcpLeases(text).filter(lease=>lease.hwAddress===wanted).sort((a,b)=>b.lease-a.lease)[0]?.ipAddress;
}
export const dhcpLeasesPath='/var/db/dhcpd_leases';
async function currentIp(vm:VmConfig):Promise<string|undefined>{
 try{return leaseIpFor(await readFile(dhcpLeasesPath,'utf8'),vm.mac);}catch{return undefined;}
}

// ---------- checksums and the Fedora image ----------

/** "SHA256 (file) = hex" lines of a Fedora CHECKSUM file (the PGP armour around them is ignored). */
export function parseChecksumFile(text:string):Map<string,string>{
 const sums=new Map<string,string>();
 for(const match of text.matchAll(/^SHA256 \(([^)\n]+)\) = ([0-9a-f]{64})$/gm))sums.set(match[1]!,match[2]!);
 return sums;
}
export async function sha256File(path:string):Promise<string>{
 const hash=createHash('sha256');
 await pipeline(createReadStream(path),hash);
 return hash.digest('hex');
}
/** Throws unless the file's sha256 equals the CHECKSUM entry for its name (or for name). */
export async function verifyChecksum(path:string,checksumText:string,name=basename(path)):Promise<string>{
 const expected=parseChecksumFile(checksumText).get(name);
 if(!expected)throw new Error('CHECKSUM 파일에 '+name+' 항목이 없습니다');
 const actual=await sha256File(path);
 if(actual!==expected)throw new Error('sha256 불일치: '+name+' 기대 '+expected+', 실제 '+actual);
 return actual;
}

export const fedoraReleases='https://dl.fedoraproject.org/pub/fedora/linux/releases/';
export interface FedoraImage {release:number;baseUrl:string;file:string;checksumFile:string}
type FetchText=(url:string)=>Promise<string>;
const fetchText:FetchText=async url=>{
 const response=await fetch(url,{signal:AbortSignal.timeout(30_000)});
 if(!response.ok)throw new Error(url+': HTTP '+response.status);
 return await response.text();
};
/** The newest released Fedora with a Cloud Base Generic aarch64 image, from the dl.fedoraproject.org directory listings. */
export async function latestFedoraCloud(get:FetchText=fetchText):Promise<FedoraImage>{
 const index=await get(fedoraReleases);
 const releases=[...new Set([...index.matchAll(/href="(\d+)\/"/g)].map(match=>Number(match[1])))].sort((a,b)=>b-a);
 for(const release of releases.slice(0,3)){
  const baseUrl=fedoraReleases+release+'/Cloud/aarch64/images/';
  let listing;try{listing=await get(baseUrl);}catch{continue;}
  const file=new RegExp('href="(Fedora-Cloud-Base-Generic-'+release+'-[0-9.]+\\.aarch64\\.qcow2)"').exec(listing)?.[1];
  const checksumFile=new RegExp('href="(Fedora-Cloud-'+release+'-[0-9.]+-aarch64-CHECKSUM)"').exec(listing)?.[1];
  if(file&&checksumFile)return {release,baseUrl,file,checksumFile};
 }
 throw new Error('dl.fedoraproject.org에서 Fedora Cloud Base Generic aarch64 이미지를 찾지 못했습니다');
}
async function download(url:string,target:string,io:Io):Promise<string>{
 const response=await fetch(url,{signal:AbortSignal.timeout(60*60_000)});
 if(!response.ok||!response.body)throw new Error(url+': HTTP '+response.status);
 const total=Number(response.headers.get('content-length')??0),hash=createHash('sha256');
 let received=0,reported=0;
 const meter=new Transform({transform(chunk:Buffer,_encoding,callback){
  hash.update(chunk);received+=chunk.length;
  if(total&&received-reported>total/10){reported=received;io.err('  내려받는 중 '+Math.round(received/total*100)+'% ('+Math.round(received/MiB)+' MiB)');}
  callback(null,chunk);
 }});
 await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),meter,createWriteStream(target,{mode:0o600}));
 return hash.digest('hex');
}
/** Returns the verified Generic qcow2 in the image cache, downloading it when missing. Offline, the newest verified cached image is used. */
export async function ensureFedoraImage(images:string,io:Io):Promise<{path:string;sha256:string;url:string}>{
 await privateDir(images);
 let image:FedoraImage;
 try{image=await latestFedoraCloud();}
 catch(error){
  const cached=(await readdir(images)).filter(name=>/^Fedora-Cloud-Base-Generic-\d+-[0-9.]+\.aarch64\.qcow2$/.test(name)).sort().reverse();
  for(const file of cached){
   const release=Number(/Generic-(\d+)-/.exec(file)![1]);
   const checksumFile=(await readdir(images)).find(name=>name.startsWith('Fedora-Cloud-'+release+'-')&&name.endsWith('-aarch64-CHECKSUM'));
   if(!checksumFile)continue;
   io.err('Fedora 목록을 읽지 못해 캐시를 씁니다 ('+(error instanceof Error?error.message:error)+')');
   const sha256=await verifyChecksum(join(images,file),await readFile(join(images,checksumFile),'utf8'));
   return {path:join(images,file),sha256,url:fedoraReleases+release+'/Cloud/aarch64/images/'+file};
  }
  throw error;
 }
 const checksumText=await fetchText(image.baseUrl+image.checksumFile);
 await writePrivate(join(images,image.checksumFile),checksumText);
 const expected=parseChecksumFile(checksumText).get(image.file);
 if(!expected)throw new Error(image.checksumFile+'에 '+image.file+' 항목이 없습니다');
 const path=join(images,image.file),url=image.baseUrl+image.file;
 if(existsSync(path)){
  io.err('캐시된 '+image.file+' sha256 확인 중…');
  if(await sha256File(path)===expected)return {path,sha256:expected,url};
  io.err('캐시 파일의 sha256이 다릅니다. 다시 내려받습니다.');
  await rm(path,{force:true});
 }
 io.err('내려받기: '+url);
 const part=path+'.part';
 await rm(part,{force:true});
 const actual=await download(url,part,io);
 if(actual!==expected){await rm(part,{force:true});throw new Error('sha256 불일치: '+image.file+' 기대 '+expected+', 실제 '+actual);}
 await rename(part,path);
 io.err('sha256 확인됨 ('+expected+', '+image.checksumFile+')');
 return {path,sha256:expected,url};
}

// ---------- disk images ----------

const QCOW_MAGIC=0x514649fb;
/**
 * Converts a qcow2 image (v2/v3, no backing file, no encryption, zlib-compressed or plain clusters) to a sparse raw file.
 * Layout per https://www.qemu.org/docs/master/interop/qcow2.html: L1 -> L2 tables; L2 entry bit 62 = compressed, bit 0 = reads as zeros (v3).
 */
export async function qcow2ToRaw(source:string,target:string,progress?:(fraction:number)=>void):Promise<{virtualSize:number}>{
 const input=await open(source,'r');
 try{
  const header=Buffer.alloc(112);
  await input.read(header,0,header.length,0);
  if(header.readUInt32BE(0)!==QCOW_MAGIC)throw new Error(source+' 는 qcow2가 아닙니다');
  const version=header.readUInt32BE(4);
  if(version!==2&&version!==3)throw new Error('지원하지 않는 qcow2 버전 '+version);
  if(header.readBigUInt64BE(8)!==0n)throw new Error('backing file이 있는 qcow2는 지원하지 않습니다');
  const clusterBits=header.readUInt32BE(20),virtualSize=Number(header.readBigUInt64BE(24)),crypt=header.readUInt32BE(32);
  const l1Size=header.readUInt32BE(36),l1Offset=Number(header.readBigUInt64BE(40));
  if(clusterBits<9||clusterBits>21)throw new Error('잘못된 cluster_bits '+clusterBits);
  if(crypt!==0)throw new Error('암호화된 qcow2는 지원하지 않습니다');
  if(version===3){
   // Incompatible features: bit 0 dirty (refcounts only, data is fine), 1 corrupt, 2 external data file, 3 compression type, 4 extended L2.
   const incompatible=header.readBigUInt64BE(72);
   if(incompatible&~1n)throw new Error('지원하지 않는 qcow2 기능(incompatible_features=0x'+incompatible.toString(16)+')');
  }
  const cluster=2**clusterBits,entriesPerL2=cluster/8,zero=Buffer.alloc(cluster);
  const offsetMask=0x00fffffffffffe00n,compressedShift=BigInt(62-(clusterBits-8));
  const compressedOffsetMask=(1n<<compressedShift)-1n,sectorMask=(1n<<BigInt(clusterBits-8))-1n;
  const l1=Buffer.alloc(l1Size*8);
  await input.read(l1,0,l1.length,l1Offset);
  const output=await open(target,'wx',0o600);
  try{
   await output.truncate(virtualSize);
   const l2=Buffer.alloc(cluster),data=Buffer.alloc(cluster),compressed=Buffer.alloc(cluster*2+512);
   for(let i=0;i<l1Size;i++){
    const l2Offset=Number(l1.readBigUInt64BE(i*8)&offsetMask);
    if(l2Offset===0)continue;
    await input.read(l2,0,cluster,l2Offset);
    for(let j=0;j<entriesPerL2;j++){
     const guest=(i*entriesPerL2+j)*cluster;
     if(guest>=virtualSize)break;
     const length=Math.min(cluster,virtualSize-guest),entry=l2.readBigUInt64BE(j*8);
     let bytes:Buffer;
     if(entry&(1n<<62n)){
      const host=entry&compressedOffsetMask,sectors=Number((entry>>compressedShift)&sectorMask)+1;
      const size=Math.min(sectors*512-Number(host&511n),compressed.length);
      const {bytesRead}=await input.read(compressed,0,size,Number(host));
      bytes=inflateRawSync(compressed.subarray(0,bytesRead),{finishFlush:zlibConstants.Z_SYNC_FLUSH});
      if(bytes.length<length)throw new Error('압축 cluster가 너무 짧습니다 (guest offset '+guest+')');
      bytes=bytes.subarray(0,length);
     }else{
      const host=Number(entry&offsetMask);
      if(entry&1n||host===0)continue; // zero cluster or unallocated (no backing file): stays a hole
      const {bytesRead}=await input.read(data,0,length,host);
      if(bytesRead<length)throw new Error('qcow2 데이터가 잘렸습니다 (host offset '+host+')');
      bytes=data.subarray(0,length);
     }
     if(bytes.equals(zero.subarray(0,length)))continue;
     await output.write(bytes,0,length,guest);
    }
    progress?.((i+1)/l1Size);
   }
  }finally{await output.close();}
  return {virtualSize};
 }finally{await input.close();}
}

const pythonXz=`import lzma,sys
src,dst=sys.argv[1],sys.argv[2]
with lzma.open(src,'rb') as f, open(dst,'xb') as o:
    while True:
        b=f.read(1<<20)
        if not b: break
        if b.count(0)==len(b): o.seek(len(b),1)
        else: o.write(b)
    o.truncate(o.tell())
`;
function which(command:string):string|undefined{
 const found=spawnSync('/usr/bin/which',[command],{encoding:'utf8'});
 return found.status===0?found.stdout.trim()||undefined:undefined;
}
/** .xz -> raw: xz if installed, else Python's lzma (Xcode CLT python3, sparse output), else Docker alpine xz. */
async function decompressXz(source:string,target:string,io:Io){
 const xz=which('xz');
 if(xz){
  const out=await open(target,'wx',0o600);
  try{await new Promise<void>((done,failed)=>{const child=spawn(xz,['-dc',source],{stdio:['ignore',out.fd,'inherit']});child.on('error',failed);child.on('exit',code=>code===0?done():failed(new Error('xz 종료 코드 '+code)));});}
  finally{await out.close();}
  return;
 }
 const python=which('python3');
 if(python&&spawnSync(python,['-c','import lzma'],{stdio:'ignore'}).status===0){
  io.err('xz가 없어 python3 lzma로 풉니다');
  await execFileAsync(python,['-c',pythonXz,source,target],{maxBuffer:1024*1024,timeout:60*60_000});
  await chmod(target,0o600);
  return;
 }
 io.err('xz·python3 lzma가 없어 Docker alpine으로 풉니다');
 await execFileAsync('docker',['run','--rm','-v',dirname(source)+':/in:ro','-v',dirname(target)+':/out','alpine:3','sh','-c','apk add -q xz && xz -dc "/in/$1" > "/out/$2"','sh',basename(source),basename(target)],{maxBuffer:4*1024*1024,timeout:60*60_000});
 await chmod(target,0o600);
}
/** Writes the root disk (raw) from an image spec. Returns what was used. */
async function prepareDisk(spec:string,paths:VmPaths,io:Io):Promise<VmConfig['image']>{
 await rm(paths.diskTemp,{force:true});
 let image:VmConfig['image'];
 if(spec==='fedora-cloud'){
  const fedora=await ensureFedoraImage(paths.images,io);
  io.err('qcow2 → raw 변환 중 (sparse)…');
  await qcow2ToRaw(fedora.path,paths.diskTemp);
  image={source:'fedora-cloud',file:fedora.path,sha256:fedora.sha256,url:fedora.url};
 }else{
  const source=resolve(spec.replace(/^~(?=\/)/,homedir()));
  await access(source,fsConstants.R_OK).catch(()=>{throw new UsageError('이미지를 읽을 수 없습니다: '+source);});
  const magic=Buffer.alloc(6),handle=await open(source,'r');
  try{await handle.read(magic,0,6,0);}finally{await handle.close();}
  if(magic.readUInt32BE(0)===QCOW_MAGIC){io.err('qcow2 → raw 변환 중…');await qcow2ToRaw(source,paths.diskTemp);}
  else if(magic.equals(Buffer.from([0xfd,0x37,0x7a,0x58,0x5a,0x00]))){io.err('xz 푸는 중…');await decompressXz(source,paths.diskTemp,io);}
  else await copyFile(source,paths.diskTemp,fsConstants.COPYFILE_FICLONE); // APFS clone when possible, else a copy
  image={source:'path',file:source,sha256:null,url:null};
 }
 await chmod(paths.diskTemp,0o600);
 // A bootable UEFI disk carries a GPT header at LBA 1.
 const gpt=Buffer.alloc(8),handle=await open(paths.diskTemp,'r');
 try{await handle.read(gpt,0,8,512);}finally{await handle.close();}
 if(gpt.toString('latin1')!=='EFI PART')io.err('경고: 디스크에 GPT가 없습니다. UEFI로 부팅하지 못할 수 있습니다.');
 return image;
}

// ---------- cloud-init ----------

export interface SeedInput {name:string;instanceId:string;authorizedKey:string;hostPrivateKey:string;hostPublicKey:string;share:boolean}
const q=(value:string)=>JSON.stringify(value); // JSON strings are valid YAML double-quoted scalars
const block=(text:string,indent:string)=>text.trimEnd().split('\n').map(line=>indent+line).join('\n');
export function cloudInitUserData(input:SeedInput):string{
 const hostname='agentos-'+input.name;
 const fstab=shareTag+' '+guestShareMount+' virtiofs ro,nofail,x-systemd.device-timeout=5s 0 0';
 return `#cloud-config
# AgentOS Linux VM "${input.name}" (scripts/linux-vm.ts). NoCloud seed; regenerated only by destroy + create.
hostname: ${hostname}
preserve_hostname: false
users:
  - name: ${guestUser}
    gecos: AgentOS
    groups: [wheel]
    shell: /bin/bash
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    lock_passwd: true
    ssh_authorized_keys:
      - ${q(input.authorizedKey.trim())}
disable_root: true
ssh_pwauth: false
# The host key is generated on the Mac so the first SSH connection is already verified (known_hosts has it).
ssh_deletekeys: true
ssh_genkeytypes: [ed25519]
ssh_keys:
  ed25519_private: |
${block(input.hostPrivateKey,'    ')}
  ed25519_public: ${q(input.hostPublicKey.trim())}
growpart:
  mode: auto
  devices: ["/"]
resize_rootfs: true
package_update: false
package_upgrade: false
# cloud-init progress also goes to the virtio console (console.log on the Mac).
output:
  all: "| tee -a /var/log/cloud-init-output.log /dev/hvc0"
bootcmd:
  # Until the kernel command line has console=hvc0 (from the second boot), mirror the journal to the virtio console.
  - [sh, -c, "grep -qw console=hvc0 /proc/cmdline || systemd-run --no-block --collect --unit=agentos-console-mirror sh -c 'exec journalctl -b -f -o short-monotonic > /dev/hvc0' || true"]
  - [mkdir, -p, ${q(guestShareMount)}]
  - [sh, -c, ${q(input.share?`grep -q '^${shareTag} ' /etc/fstab || echo '${fstab}' >> /etc/fstab`:`sed -i '/^${shareTag} /d' /etc/fstab`)}]
runcmd:
  - [sh, -c, ${q(input.share?`timeout 30 mount ${guestShareMount} || true`:'true')}]
  # Kernel and boot messages go to the virtio console (console.log on the Mac) from the next boot; tty1 stays for --gui.
  - [sh, -c, "command -v grubby >/dev/null && grubby --update-kernel=ALL --args='console=tty1 console=hvc0' || true"]
final_message: "agentos-vm ready after $UPTIME s"
`;
}
export function cloudInitMetaData(input:Pick<SeedInput,'name'|'instanceId'>):string{
 return 'instance-id: '+input.instanceId+'\nlocal-hostname: agentos-'+input.name+'\n';
}
/** Writes user-data and meta-data (0600) into a 0700 staging directory. */
export async function writeSeedFiles(dir:string,input:SeedInput):Promise<void>{
 await privateDir(dir);
 await writePrivate(join(dir,'user-data'),cloudInitUserData(input));
 await writePrivate(join(dir,'meta-data'),cloudInitMetaData(input));
}
/** ISO9660+Joliet volume "cidata" (cloud-init NoCloud) via hdiutil. */
export async function makeSeedIso(staging:string,iso:string):Promise<void>{
 await rm(iso,{force:true});
 await execFileAsync('/usr/bin/hdiutil',['makehybrid','-iso','-joliet','-default-volume-name','cidata','-o',iso,staging],{timeout:60_000,maxBuffer:1024*1024});
 await chmod(iso,0o600);
}

// ---------- runner process ----------

export function runnerPath():string{return process.env.AGENTOS_VZ_LINUX_RUNNER??join(repoRoot,'.build/vz/vz-linux-runner');}
async function runnerPid(paths:VmPaths):Promise<number|undefined>{
 let text;
 try{text=await readFile(paths.lock,'utf8');}catch{return undefined;}
 const pid=Number(text.trim());
 if(!Number.isInteger(pid)||pid<=1)return undefined;
 try{process.kill(pid,0);}catch{return undefined;}
 // Guards against a reused pid. Some sandboxes refuse to run ps; then the live pid from the runner's own lock file is trusted.
 const ps=spawnSync('/bin/ps',['-p',String(pid),'-o','comm='],{encoding:'utf8'});
 if(ps.error||ps.status===126||typeof ps.stdout!=='string')return pid;
 return ps.stdout.trim().endsWith('vz-linux-runner')?pid:undefined;
}
interface RunnerEvent {event?:string;state?:string;error?:string;ipAddress?:string;message?:string}
async function runnerEvents(paths:VmPaths,from=0):Promise<RunnerEvent[]>{
 let text;
 try{text=(await readFile(paths.runnerLog,'utf8')).slice(from);}catch{return [];}
 return text.split('\n').filter(Boolean).flatMap(line=>{try{return [JSON.parse(line) as RunnerEvent];}catch{return [{event:'text',message:line}];}});
}
const sleep=(ms:number)=>new Promise(done=>setTimeout(done,ms));

// ---------- ssh ----------

/** Writes an ssh_config for this VM (also used by rsync -e). The host key is pinned via HostKeyAlias + the VM's known_hosts. */
export function sshConfigText(vm:Pick<VmConfig,'hostKeyAlias'|'user'>&{osImage?:boolean|undefined},paths:Pick<VmPaths,'key'|'knownHosts'>,ip:string):string{
 // OS edition disks generate their host key on first boot (no cloud-init to pin one): trust on first use, then pinned.
 return ['Host '+vm.hostKeyAlias,'  HostName '+ip,'  User '+vm.user,'  IdentityFile "'+paths.key+'"','  IdentitiesOnly yes','  UserKnownHostsFile "'+paths.knownHosts+'"',
  '  GlobalKnownHostsFile /dev/null','  HostKeyAlias '+vm.hostKeyAlias,'  StrictHostKeyChecking '+(vm.osImage?'accept-new':'yes'),'  UpdateHostKeys no','  CheckHostIP no','  LogLevel ERROR',
  '  ConnectTimeout 5','  ServerAliveInterval 15','  ServerAliveCountMax 4','  BatchMode yes',''].join('\n');
}
async function sshTarget(paths:VmPaths,vm:VmConfig){
 const ip=await currentIp(vm);
 if(!ip)throw new UsageError('VM의 IP를 찾지 못했습니다 (실행 중인지 확인: status). '+dhcpLeasesPath+'에 '+vm.mac+' 임대가 없습니다.');
 await writePrivate(paths.sshConfig,sshConfigText(vm,paths,ip));
 return {ip,args:['-F',paths.sshConfig,vm.hostKeyAlias]};
}
interface SshRun {code:number;stdout:string}
function runSsh(sshArgs:string[],remote:string[],options:{input?:string|Buffer;inherit?:boolean;tee?:(chunk:string)=>void;interactive?:boolean}={}):Promise<SshRun>{
 return new Promise((done,failed)=>{
  const args=[...(options.interactive?['-t','-o','BatchMode=no']:[]),...sshArgs,...remote];
  const child=spawn('/usr/bin/ssh',args,{stdio:options.interactive?'inherit':[options.input===undefined?'ignore':'pipe','pipe','pipe']});
  let stdout='';
  child.stdout?.on('data',(chunk:Buffer)=>{const text=chunk.toString('utf8');stdout+=text;if(options.inherit)process.stdout.write(text);options.tee?.(text);});
  child.stderr?.on('data',(chunk:Buffer)=>{const text=chunk.toString('utf8');if(options.inherit)process.stderr.write(text);options.tee?.(text);});
  if(options.input!==undefined){child.stdin?.end(options.input);}
  child.on('error',failed);
  child.on('exit',code=>done({code:code??255,stdout}));
 });
}

// ---------- guest scripts ----------

export function packageManagerVersion(root=repoRoot):string{
 const pkg=JSON.parse(readFileSync(join(root,'package.json'),'utf8')) as {packageManager?:string};
 const match=/^pnpm@(\d+\.\d+\.\d+)/.exec(pkg.packageManager??'');
 if(!match)throw new Error('package.json packageManager가 pnpm@x.y.z가 아닙니다');
 return match[1]!;
}
export const guestPackages=['git','gcc','gcc-c++','make','python3','rustup','chromium','poppler-utils','ffmpeg-free','espeak-ng','tmux','rsync','tar','xz','curl','which','procps-ng'];
/** Idempotent provisioning script, run as the guest user through `bash -s`. Node: official linux-arm64 tarball checked against SHASUMS256.txt. */
export function provisionScript(pnpmVersion:string):string{
 return `set -euo pipefail
export LANG=C.UTF-8 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
log(){ printf '\\n== %s\\n' "$*"; }
log "swap: 4 GiB file behind Fedora's zram (a full tsc --noEmit was OOM-killed in a 2.5 GiB VM with zram alone)"
if [ ! -e /var/swap/swapfile ]; then
  sudo mkdir -p /var/swap
  if [ "$(stat -f -c %T /var)" = btrfs ]; then sudo btrfs filesystem mkswapfile --size 4g /var/swap/swapfile; else sudo fallocate -l 4G /var/swap/swapfile && sudo chmod 600 /var/swap/swapfile && sudo mkswap /var/swap/swapfile; fi
fi
grep -q '^/var/swap/swapfile ' /etc/fstab || echo '/var/swap/swapfile none swap defaults,nofail,pri=10 0 0' | sudo tee -a /etc/fstab >/dev/null
sudo swapon -a 2>/dev/null || true
free -m
log "dnf packages"
missing=()
for p in ${guestPackages.join(' ')}; do rpm -q "$p" >/dev/null 2>&1 || missing+=("$p"); done
if [ \${#missing[@]} -gt 0 ]; then echo "installing: \${missing[*]}"; sudo dnf install -y --setopt=install_weak_deps=False "\${missing[@]}"; else echo "all present"; fi
log "Node 24 (https://nodejs.org/dist/latest-v24.x/, SHASUMS256.txt)"
sums=$(curl -fsSL --retry 3 https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt)
file=$(printf '%s\\n' "$sums" | awk '$2 ~ /^node-v24\\.[0-9]+\\.[0-9]+-linux-arm64\\.tar\\.xz$/ {print $2}')
[ -n "$file" ] || { echo "no linux-arm64 tarball in SHASUMS256.txt" >&2; exit 1; }
version=\${file#node-}; version=\${version%-linux-arm64.tar.xz}
if [ "$(/usr/local/bin/node -v 2>/dev/null || true)" = "$version" ]; then echo "node $version already installed"; else
  tmp=$(mktemp -d)
  curl -fsSL --retry 3 -o "$tmp/$file" "https://nodejs.org/dist/$version/$file"
  (cd "$tmp" && printf '%s\\n' "$sums" | awk -v f="$file" '$2==f' | sha256sum -c -)
  sudo rm -rf "/opt/node-$version" && sudo mkdir -p "/opt/node-$version"
  sudo tar -xJf "$tmp/$file" -C "/opt/node-$version" --strip-components=1
  for b in node npm npx corepack; do sudo ln -sfn "/opt/node-$version/bin/$b" "/usr/local/bin/$b"; done
  rm -rf "$tmp"
fi
log "pnpm ${pnpmVersion} via corepack (package.json packageManager)"
sudo /usr/local/bin/corepack enable --install-directory /usr/local/bin pnpm
corepack prepare pnpm@${pnpmVersion} --activate
log "rust (rustup, minimal profile)"
if [ -x "$HOME/.cargo/bin/rustc" ]; then "$HOME/.cargo/bin/rustup" update stable --no-self-update >/dev/null 2>&1 || true; else rustup-init -y --profile minimal --default-toolchain stable; fi
log "versions"
set +e +o pipefail # version probes only: a closed pipe (head) must not fail the run
echo "node $(node -v)  pnpm $(pnpm -v)  $("$HOME/.cargo/bin/rustc" -V)"
git --version; gcc --version | head -1; python3 --version; tmux -V
chromium-browser --version 2>/dev/null || chromium --version 2>/dev/null || true
pdftotext -v 2>&1 | head -1; ffmpeg -version | head -1; espeak-ng --version
uname -a; systemctl --version | head -1
`;
}
// vendor/ is excluded so --delete keeps the tarballs placed by syncVendorTarballs (the working copy may not have them);
// infra/host-tools/target keeps the guest's own cargo build (host-bridge) across syncs.
export const syncExcludes=['node_modules','.build','apps/*/dist','.git','vendor','infra/host-tools/target','.web-builds','.qa','.private*','.env*','coverage','.DS_Store','.probe-tmp-*'];
export function guestSyncScript():string{
 const excludes=syncExcludes.map(item=>"--exclude='"+item+"'").join(' ');
 return `set -euo pipefail
mountpoint -q ${guestShareMount} || sudo mount ${guestShareMount} 2>/dev/null || true
if mountpoint -q ${guestShareMount}; then
  command -v rsync >/dev/null || sudo dnf install -y rsync
  mkdir -p "$HOME/${guestRepo}"
  rsync -a --delete ${excludes} ${guestShareMount}/ "$HOME/${guestRepo}/"
  echo "synced from virtiofs ${guestShareMount} -> ~/${guestRepo} ($(du -sh "$HOME/${guestRepo}" --exclude=node_modules | cut -f1))"
else
  echo NO-VIRTIOFS
fi
`;
}
export function agentosScript(timeoutSeconds:number,install:boolean,foreground=false):string{
 const tsx='node --import ./node_modules/tsx/dist/loader.mjs scripts/agent-os.ts';
 return `set -uo pipefail
cd "$HOME/${guestRepo}" || { echo "~/${guestRepo} missing: run sync first"; exit 1; }
export AGENT_OS_HOME="$HOME/.local/share/agentos" CI=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
step(){ printf '\\n===== %s\\n' "$*"; }
step "environment"; node -v; pnpm -v; uname -a; free -m | head -2
${install?`step "pnpm install --frozen-lockfile"; pnpm install --frozen-lockfile 2>&1 | tail -n 80; echo "exit=\${PIPESTATUS[0]}"`:'step "pnpm install skipped (--no-install)"'}
# --singleThreaded: the default parallel checkers need more memory than the 2.5 GiB VM has.
step "tsc --noEmit --singleThreaded"; timeout 1200 node node_modules/typescript/bin/tsc --noEmit --singleThreaded 2>&1 | tail -n 120; echo "exit=\${PIPESTATUS[0]}"
step "agent-os doctor"; timeout 180 ${tsx} doctor --home "$AGENT_OS_HOME" 2>&1 | tail -n 80; echo "exit=\${PIPESTATUS[0]}"
if [ ! -f "$AGENT_OS_HOME/private/config.json" ]; then
  mkdir -p "$HOME/agentos-vault"
  step "agent-os setup --vault ~/agentos-vault"; timeout 600 ${tsx} setup --home "$AGENT_OS_HOME" --vault "$HOME/agentos-vault" 2>&1 | tail -n 120; echo "exit=\${PIPESTATUS[0]}"
fi
if [ ! -x .build/host-bridge/host-bridge ]; then
  # up refuses to start without the Rust host bridge; provision installed rustup for exactly this build.
  step "pnpm host-bridge:build (missing)"; ~/.cargo/bin/cargo fetch --locked --manifest-path infra/host-tools/Cargo.toml 2>&1 | tail -n 5
  timeout 1800 pnpm host-bridge:build 2>&1 | tail -n 40; echo "exit=\${PIPESTATUS[0]}"
fi
[ -f "$AGENT_OS_HOME/private/operator-paused" ] && echo "note: operator pause present ($(head -c 60 "$AGENT_OS_HOME/private/operator-paused")), left by an earlier down; up clears it, up --foreground waits on it"
probe(){
  echo "control /health/ready: $ready $(head -c 300 /tmp/agentos-ready.txt 2>/dev/null)"
  echo "listening:"; ss -ltnpH 2>/dev/null | awk '{print "  "$4" "$6}'
  echo "processes:"; ps -eo pid,rss,etime,args --sort=-rss | grep -E "node|docker|agent|host-bridge" | grep -v grep | head -12 | cut -c1-200
}
ready=no
${foreground?`step "agent-os up --foreground (stopped after ${timeoutSeconds}s)"
timeout --signal=TERM --kill-after=30 ${timeoutSeconds} ${tsx} up --foreground --home "$AGENT_OS_HOME" > /tmp/agentos-up.log 2>&1 &
up_pid=$!
for _ in $(seq 1 $(( ${timeoutSeconds} / 5 - 1 ))); do
  sleep 5
  if curl -fsS -m 3 http://127.0.0.1:4310/health/ready >/tmp/agentos-ready.txt 2>&1; then ready=yes; break; fi
  kill -0 "$up_pid" 2>/dev/null || break
done
probe
wait "$up_pid"; echo "exit=$? (124 = still running at the timeout)"`:`step "agent-os up (background supervisor, returns at Control readiness; limit ${timeoutSeconds}s)"
started=$(date +%s)
timeout --signal=TERM --kill-after=30 ${timeoutSeconds} ${tsx} up --home "$AGENT_OS_HOME" > /tmp/agentos-up.log 2>&1; echo "exit=$? after $(( $(date +%s) - started ))s (124 = timeout)"
curl -fsS -m 3 http://127.0.0.1:4310/health/ready >/tmp/agentos-ready.txt 2>&1 && ready=yes
probe`}
echo "--- up output: $(wc -l < /tmp/agentos-up.log) lines, distinct lines with counts:"
sort /tmp/agentos-up.log | uniq -c | sort -rn | head -n 40 | cut -c1-400
echo "--- first 60 lines:"; head -n 60 /tmp/agentos-up.log | cut -c1-400
# Stopping the foreground supervisor does not stop Control and the host bridge by itself: they are owned services that
# up/down shut down through Control's maintenance endpoint. Try the real path first, then clean the VM up so the next attempt starts fresh.
step "agent-os down"; timeout 120 ${tsx} down --home "$AGENT_OS_HOME" 2>&1 | tail -n 20 | cut -c1-400; echo "exit=\${PIPESTATUS[0]}"
# Control and the host bridge carry --agent-os-home; the standalone supervisor is "scripts/agent-os.ts up --foreground --home".
pattern="(--agent-os-home|scripts/agent-os\\.ts up --foreground --home) $AGENT_OS_HOME"
owned=$(pgrep -u "$(id -u)" -f -- "$pattern" || true)
if [ -n "$owned" ]; then
  echo "still running after down (SIGTERM, then SIGKILL after 20s):"; ps -o pid,etime,args -p $(echo $owned | tr ' ' ,) | cut -c1-200
  kill -TERM $owned 2>/dev/null; for _ in 1 2 3 4; do sleep 5; pgrep -u "$(id -u)" -f -- "$pattern" >/dev/null || break; done
  pkill -KILL -u "$(id -u)" -f -- "$pattern" && echo "SIGKILL needed" || echo "stopped by SIGTERM"
else echo "no AgentOS process left"; fi
step "logs in $AGENT_OS_HOME/private (*.log only, last 40 lines each)"
for f in "$AGENT_OS_HOME"/private/*.log "$AGENT_OS_HOME"/logs/*.log; do [ -f "$f" ] && { echo "--- $f"; tail -n 40 "$f" | cut -c1-1200; }; done
# exit status of the attempt: 0 when Control answered /health/ready
[ "$ready" = yes ]
`;
}

/** OS edition checks run in the guest as root (bash -s). Waits up to waitSeconds for Control readiness. */
export function osCheckScript(waitSeconds:number):string{
 return `set -uo pipefail
step(){ printf '\\n===== %s\\n' "$*"; }
step "edition"; echo "edition=$(cat /usr/lib/agentos/edition 2>&1) image-version=$(cat /usr/lib/agentos/image-version 2>&1)"
grep -E '^(NAME|VERSION_ID|VARIANT|VARIANT_ID|IMAGE_ID|IMAGE_VERSION)=' /etc/os-release
step "bootc status"; bootc status 2>&1 | head -n 40
step "uptime / memory / disk"; uptime; free -m | head -n 2; df -h / /var 2>/dev/null | uniq
step "agentos.service"; systemctl status agentos --no-pager -l 2>&1 | head -n 20 | cut -c1-220
ready=no
for _ in $(seq 1 $(( ${waitSeconds} / 5 + 1 ))); do
  if out=$(curl -fsS -m 3 http://127.0.0.1:4310/health/ready 2>/dev/null); then ready=yes; break; fi
  sleep 5
done
step "health"; echo "/health/ready: $ready \${out:-}"; echo "/api/health: $(curl -fsS -m 3 http://127.0.0.1:4310/api/health 2>&1 | head -c 300)"
step "kiosk session"; systemctl is-active greetd 2>&1 | sed 's/^/greetd: /'
loginctl list-sessions --no-legend 2>/dev/null | head -n 5
pgrep -a -u agentos-kiosk 2>/dev/null | grep -E 'agentos-session|cage|labwc|chromium|chrome' | grep -v -- '--type=' | cut -c1-200 | head -n 6
tail -n 5 /var/lib/agentos-kiosk/.local/state/agentos/session.log 2>/dev/null
step "failed units"; systemctl --failed --no-legend --no-pager 2>&1 | head -n 10
[ "$ready" = yes ] && [ "$(systemctl is-active agentos)" = active ]
`;
}

// ---------- commands ----------

/** The private key an OS edition disk was built with: --ssh-key, else <disk folder>/ssh/id_ed25519 (scripts/build-os-image.ts disk). */
export function osImageKey(image:string,sshKey:string|null):string{return sshKey??join(dirname(image),'ssh','id_ed25519');}
async function createFromOsImage(command:Extract<Command,{kind:'create'}>&{osImage:{sshKey:string|null}},paths:VmPaths,io:Io):Promise<number>{
 const key=osImageKey(command.image,command.osImage.sshKey);
 const keyText=await readFile(key,'utf8').catch(()=>{throw new UsageError('SSH 개인 키를 읽을 수 없습니다: '+key+' (--ssh-key)');});
 if(!keyText.includes('PRIVATE KEY'))throw new UsageError('개인 키 파일이 아닙니다: '+key);
 await privateDir(paths.home);await privateDir(join(paths.home,'linux'));await privateDir(paths.dir);await privateDir(paths.ssh);
 // APFS clone (instant, shares blocks with the built disk). Node's copyFile(COPYFILE_FICLONE) fell back to a full copy of the
 // 30 GiB sparse disk here and hit ENOSPC, so the clone is made with cp -c (clonefile) and only falls back to prepareDisk.
 await rm(paths.diskTemp,{force:true});
 let image:VmConfig['image'];
 if(spawnSync('/bin/cp',['-c',command.image,paths.diskTemp]).status===0){await chmod(paths.diskTemp,0o600);image={source:'path',file:command.image,sha256:null,url:null};}
 else image=await prepareDisk(command.image,paths,io);
 const size=(await stat(paths.diskTemp)).size;
 await writePrivate(paths.key,keyText);
 if(existsSync(key+'.pub'))await writePrivate(paths.key+'.pub',await readFile(key+'.pub','utf8'));
 await writePrivate(paths.knownHosts,'');
 await rename(paths.diskTemp,paths.disk);
 const vm:VmConfig={version:1,name:command.name,createdAt:new Date().toISOString(),cpus:command.cpus,memoryMiB:command.memoryMiB,diskBytes:size,
  mac:randomMac(),share:command.share,user:'root',hostKeyAlias:'agentos-vm-'+command.name,image:{...image,source:'os-image'},instanceId:'agentos-'+command.name+'-'+randomBytes(4).toString('hex'),osImage:true};
 await writePrivate(paths.config,JSON.stringify(vm,null,2)+'\n');
 io.out('만들었습니다 (AgentOS OS 이미지): '+paths.dir+'\n  디스크 '+Math.round(size/GiB)+' GiB (APFS 복제/sparse), CPU '+vm.cpus+', 메모리 '+vm.memoryMiB+' MiB, MAC '+vm.mac+', SSH root ← '+key+'\n  다음: start [--gui], os-check');
 return 0;
}
async function create(command:Extract<Command,{kind:'create'}>,paths:VmPaths,io:Io):Promise<number>{
 if(command.osImage){
  if(existsSync(paths.config))throw new UsageError('이미 있는 VM입니다: '+paths.dir+' (지우려면 destroy --yes)');
  if(existsSync(paths.dir)&&(await readdir(paths.dir)).some(name=>!vmFiles.has(name)))throw new UsageError(paths.dir+' 에 VM이 아닌 파일이 있습니다');
  return await createFromOsImage({...command,osImage:command.osImage},paths,io);
 }
 if(existsSync(paths.config))throw new UsageError('이미 있는 VM입니다: '+paths.dir+' (지우려면 destroy --yes)');
 if(existsSync(paths.dir)&&(await readdir(paths.dir)).some(name=>!vmFiles.has(name)))throw new UsageError(paths.dir+' 에 VM이 아닌 파일이 있습니다');
 if(command.share&&!(await stat(command.share).catch(()=>undefined))?.isDirectory())throw new UsageError('--share 폴더가 없습니다: '+command.share);
 if(totalmem()<=8*GiB&&command.memoryMiB>3072)io.err('주의: 이 Mac의 메모리는 '+Math.round(totalmem()/GiB)+' GB입니다. VM에 '+command.memoryMiB+' MiB를 주면 macOS·Docker가 스왑할 수 있습니다.');
 await privateDir(paths.home);await privateDir(join(paths.home,'linux'));await privateDir(paths.dir);await privateDir(paths.ssh);
 const image=await prepareDisk(command.image,paths,io);
 const size=(await stat(paths.diskTemp)).size;
 if(size>command.diskBytes)throw new UsageError('이미지('+Math.ceil(size/GiB)+' GiB)가 --disk보다 큽니다');
 await truncate(paths.diskTemp,command.diskBytes); // sparse; cloud-init growpart + resize_rootfs grow / on first boot
 for(const path of [paths.key,paths.key+'.pub',paths.hostKey,paths.hostKey+'.pub'])await rm(path,{force:true});
 await execFileAsync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-C','agentos-vm-'+command.name,'-f',paths.key]);
 await execFileAsync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-C','agentos-vm-'+command.name+'-host','-f',paths.hostKey]);
 for(const path of [paths.key,paths.hostKey,paths.key+'.pub',paths.hostKey+'.pub'])await chmod(path,0o600);
 const hostPublicKey=(await readFile(paths.hostKey+'.pub','utf8')).trim(),hostKeyAlias='agentos-vm-'+command.name;
 await writePrivate(paths.knownHosts,hostKeyAlias+' '+hostPublicKey.split(' ').slice(0,2).join(' ')+'\n');
 const instanceId='agentos-'+command.name+'-'+randomBytes(4).toString('hex');
 await writeSeedFiles(paths.seedStaging,{name:command.name,instanceId,authorizedKey:await readFile(paths.key+'.pub','utf8'),hostPrivateKey:await readFile(paths.hostKey,'utf8'),hostPublicKey,share:Boolean(command.share)});
 await makeSeedIso(paths.seedStaging,paths.seed);
 await rm(paths.seedStaging,{recursive:true,force:true}); // the ISO is the only copy the guest needs; the host key also stays in ssh/
 await rename(paths.diskTemp,paths.disk);
 const vm:VmConfig={version:1,name:command.name,createdAt:new Date().toISOString(),cpus:command.cpus,memoryMiB:command.memoryMiB,diskBytes:command.diskBytes,
  mac:randomMac(),share:command.share,user:guestUser,hostKeyAlias,image,instanceId};
 await writePrivate(paths.config,JSON.stringify(vm,null,2)+'\n');
 io.out('만들었습니다: '+paths.dir+'\n  디스크 '+Math.round(command.diskBytes/GiB)+' GiB (sparse), CPU '+vm.cpus+', 메모리 '+vm.memoryMiB+' MiB, MAC '+vm.mac+(vm.share?', virtiofs '+shareTag+' = '+vm.share+' (읽기 전용)':'')+'\n  다음: start');
 return 0;
}

async function start(command:Extract<Command,{kind:'start'}>,paths:VmPaths,io:Io):Promise<number>{
 const vm=await readVm(paths);
 if(await runnerPid(paths)){io.out('이미 실행 중입니다.');return 0;}
 const runner=runnerPath();
 if(!existsSync(runner))throw new UsageError('실행기가 없습니다: '+runner+' (먼저: pnpm vz:build)');
 const args=['run','--disk',paths.disk,'--efi-vars',paths.efiVars,'--machine-id',paths.machineId,...(existsSync(paths.seed)?['--seed',paths.seed]:[]),'--console-log',paths.consoleLog,
  '--lock',paths.lock,'--mac',vm.mac,'--cpus',String(vm.cpus),'--memory',String(vm.memoryMiB),'--stop-timeout','60',
  ...(vm.share&&existsSync(vm.share)?['--share',vm.share]:[]),...(command.gui?['--gui']:[])];
 const offset=existsSync(paths.runnerLog)?(await stat(paths.runnerLog)).size:0;
 const log=await open(paths.runnerLog,'a',0o600);
 const child=spawn(runner,args,{detached:true,stdio:['ignore',log.fd,log.fd]});
 child.unref();await log.close();
 io.err('시작: pid '+child.pid+' (runner.log, console.log)');
 const deadline=Date.now()+30_000;
 for(;;){
  const events=await runnerEvents(paths,offset);
  const failure=events.find(event=>event.state==='error');
  if(failure)throw new Error('VM 시작 실패: '+failure.error);
  if(events.some(event=>event.state==='running'))break;
  if(Date.now()>deadline)throw new Error('30초 안에 running이 되지 않았습니다 (runner.log 확인)');
  await sleep(500);
 }
 if(!command.wait){io.out('running (기다리지 않음)');return 0;}
 let ip:string|undefined;
 const ipDeadline=Date.now()+180_000;
 while(!(ip=await currentIp(vm))){
  if(!await runnerPid(paths))throw new Error('VM이 멈췄습니다: '+JSON.stringify((await runnerEvents(paths,offset)).slice(-3)));
  if(Date.now()>ipDeadline)throw new Error('3분 안에 DHCP 임대가 생기지 않았습니다 (console.log 확인)');
  await sleep(2000);
 }
 io.err('IP '+ip+' — SSH 기다리는 중 ('+(vm.osImage?'OS 이미지 첫 부팅':'첫 부팅은 cloud-init 때문에 1~3분')+')…');
 const target=await sshTarget(paths,vm);
 const sshDeadline=Date.now()+420_000;
 for(;;){
  const result=await runSsh(target.args,['true']);
  if(result.code===0)break;
  if(Date.now()>sshDeadline)throw new Error('7분 안에 SSH가 열리지 않았습니다');
  if(!await runnerPid(paths))throw new Error('VM이 멈췄습니다');
  await sleep(4000);
 }
 const ready=vm.osImage
  ?await runSsh(target.args,['echo','"image $(cat /usr/lib/agentos/image-version) edition $(cat /usr/lib/agentos/edition)",','"agentos.service $(systemctl is-active agentos)"'])
  :await runSsh(target.args,['cloud-init','status','--wait','>/dev/null','2>&1;','cloud-init','status','--long','2>/dev/null','|','head','-n','3']);
 io.out('준비됨: '+vm.name+' '+target.ip+'\n'+ready.stdout.trim()+'\n  ssh: tsx scripts/linux-vm.ts ssh --name '+vm.name);
 return 0;
}

async function waitForExit(paths:VmPaths,ms:number):Promise<boolean>{
 const deadline=Date.now()+ms;
 while(await runnerPid(paths)){if(Date.now()>deadline)return false;await sleep(1000);}
 return true;
}
async function stop(paths:VmPaths,io:Io):Promise<number>{
 const vm=await readVm(paths);
 const pid=await runnerPid(paths);
 if(!pid){io.out('이미 멈춰 있습니다.');return 0;}
 // Fedora on Virtualization.framework does not act on the platform stop request (VZVirtualMachine.requestStop), so the clean
 // path is `systemctl poweroff` over SSH; the runner exits when the guest stops. SIGTERM (request, then forced stop) is the fallback.
 const ip=await currentIp(vm);
 if(ip){
  const target=await sshTarget(paths,vm).catch(()=>undefined);
  if(target){
   await runSsh(target.args,['sudo','systemctl','poweroff']);
   if(await waitForExit(paths,60_000)){io.out('멈췄습니다 (게스트 poweroff).');return 0;}
   io.err('게스트가 60초 안에 꺼지지 않아 실행기에 종료를 요청합니다.');
  }
 }
 process.kill(pid,'SIGTERM');
 if(!await waitForExit(paths,90_000))throw new Error('90초 안에 멈추지 않았습니다 (pid '+pid+')');
 const last=(await runnerEvents(paths)).filter(event=>event.event==='state').at(-1);
 io.out('멈췄습니다'+(last?.state==='stopped'?'':' ('+JSON.stringify(last)+')')+'.');
 return 0;
}

async function status(command:Extract<Command,{kind:'status'}>,paths:VmPaths,io:Io):Promise<number>{
 const vm=await readVm(paths);
 const pid=await runnerPid(paths),ip=pid?await currentIp(vm):undefined;
 const disk=await stat(paths.disk).catch(()=>undefined);
 const events=(await runnerEvents(paths)).slice(-5);
 const report={name:vm.name,state:pid?'running':'stopped',pid:pid??null,ip:ip??null,cpus:vm.cpus,memoryMiB:vm.memoryMiB,mac:vm.mac,
  disk:{path:paths.disk,sizeBytes:disk?.size??null,allocatedBytes:disk?disk.blocks*512:null},share:vm.share,image:vm.image,dir:paths.dir,lastEvents:events};
 if(command.json){io.out(JSON.stringify(report,null,2));return 0;}
 io.out([vm.name+': '+report.state+(pid?' (pid '+pid+')':'')+(ip?' '+ip:''),
  '  CPU '+vm.cpus+', 메모리 '+vm.memoryMiB+' MiB, MAC '+vm.mac,
  '  디스크 '+(disk?Math.round(disk.size/GiB)+' GiB (실사용 '+(disk.blocks*512/GiB).toFixed(1)+' GiB)':'없음'),
  '  이미지 '+vm.image.file+(vm.image.sha256?' sha256 '+vm.image.sha256.slice(0,16)+'…':''),
  '  공유 '+(vm.share?shareTag+' = '+vm.share+' → '+guestShareMount:'없음'),'  폴더 '+paths.dir].join('\n'));
 return 0;
}

export async function destroyVm(command:Extract<Command,{kind:'destroy'}>,paths:VmPaths,io:Io):Promise<number>{
 const vm=await readVm(paths);
 if(await runnerPid(paths))throw new UsageError('실행 중인 VM은 지울 수 없습니다. 먼저 stop.');
 if(!command.yes){
  if(!io.tty||!io.ask)throw new UsageError('VM 디스크까지 모두 지웁니다. 확인하려면 --yes를 붙이세요: destroy --name '+vm.name+' --yes');
  const answer=(await io.ask(paths.dir+' 와 디스크를 지웁니다. VM 이름('+vm.name+')을 입력하세요: ')).trim();
  if(answer!==vm.name){io.err('취소했습니다.');return 1;}
 }
 const entries=await readdir(paths.dir);
 const unknown=entries.filter(name=>!vmFiles.has(name));
 const sshEntries=existsSync(paths.ssh)?await readdir(paths.ssh):[];
 unknown.push(...sshEntries.filter(name=>!sshFiles.has(name)).map(name=>'ssh/'+name));
 if(unknown.length)throw new UsageError('VM이 만들지 않은 파일이 있어 지우지 않습니다: '+unknown.join(', '));
 for(const name of sshEntries)await rm(join(paths.ssh,name),{force:true});
 for(const name of entries)await rm(join(paths.dir,name),{recursive:name==='cloud-init'||name==='ssh',force:true});
 await rmdir(paths.dir);
 io.out('지웠습니다: '+paths.dir+' (이미지 캐시 '+paths.images+' 는 남김)');
 return 0;
}

async function provision(paths:VmPaths,io:Io):Promise<number>{
 const vm=await readVm(paths);
 if(!await runnerPid(paths))throw new UsageError('VM이 실행 중이 아닙니다 (start).');
 const target=await sshTarget(paths,vm);
 const log=createWriteStream(paths.provisionLog,{flags:'w',mode:0o600});
 const result=await runSsh(target.args,['bash','-s'],{input:provisionScript(packageManagerVersion()),inherit:true,tee:text=>log.write(text)});
 await new Promise(done=>log.end(done));
 io.err('기록: '+paths.provisionLog);
 return result.code;
}

/** file:vendor/… tarballs pinned in pnpm-lock.yaml, with their sha512 integrity. */
export function lockfileVendorTarballs(lockfile:string):Map<string,string>{
 const found=new Map<string,string>();
 for(const match of lockfile.matchAll(/resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+), tarball: file:(vendor\/[A-Za-z0-9._@+-]+)\}/g))found.set(match[2]!,match[1]!);
 return found;
}
export function sriSha512(data:Buffer):string{return 'sha512-'+createHash('sha512').update(data).digest('base64');}
/** Where a vendor tarball comes from: the synced tree, else the installed AgentOS (AGENTOS_VENDOR_DIR or ~/code/agent-os/vendor). */
export function vendorCandidates(source:string,relative:string,env:NodeJS.ProcessEnv=process.env):string[]{
 const name=basename(relative);
 return [join(source,relative),join(env.AGENTOS_VENDOR_DIR??join(homedir(),'code/agent-os/vendor'),name)];
}
/** Copies every lockfile-pinned vendor tarball into ~/agent-os/vendor in the VM after checking its integrity. The working copy
 *  (agentos-next) has no vendor/ (upgrades do not carry it), so pnpm install --frozen-lockfile would fail without this. */
async function syncVendorTarballs(source:string,sshArgs:string[],io:Io):Promise<void>{
 let lockfile;
 try{lockfile=await readFile(join(source,'pnpm-lock.yaml'),'utf8');}catch{return;}
 for(const [relative,integrity] of lockfileVendorTarballs(lockfile)){
  let placed=false;
  for(const candidate of vendorCandidates(source,relative)){
   const data=await readFile(candidate).catch(()=>undefined);
   if(!data)continue;
   if(sriSha512(data)!==integrity){io.err('무결성 불일치, 건너뜀: '+candidate);continue;}
   const result=await runSsh(sshArgs,['mkdir -p ~/'+guestRepo+'/vendor && cat > ~/'+guestRepo+'/'+relative],{input:data});
   if(result.code!==0)throw new Error(relative+' 복사 실패');
   io.err(relative+' ← '+candidate+' (sha512 확인)');placed=true;break;
  }
  if(!placed)io.err('경고: '+relative+' 를 찾지 못했습니다 (pnpm install --frozen-lockfile이 실패합니다). AGENTOS_VENDOR_DIR로 위치를 알려 주세요.');
 }
}

async function sync(paths:VmPaths,io:Io):Promise<number>{
 const vm=await readVm(paths);
 if(!await runnerPid(paths))throw new UsageError('VM이 실행 중이 아닙니다 (start).');
 const target=await sshTarget(paths,vm);
 const source=vm.share??repoRoot;
 let synced:string|undefined;
 if(vm.share&&process.env.AGENTOS_VM_SYNC!=='ssh'){ // AGENTOS_VM_SYNC=ssh forces the rsync-over-ssh path
  const result=await runSsh(target.args,['bash','-s'],{input:guestSyncScript()});
  if(result.code===0&&!result.stdout.includes('NO-VIRTIOFS'))synced=result.stdout.trim();
  else io.err('virtiofs 공유를 쓰지 못해 ssh로 rsync합니다.');
 }
 if(!synced){
  // rsync -e takes one command string; the private directory path contains a space, so a copy of the ssh config goes to a space-free temp dir.
  const temp=await mkdtemp(join(tmpdir(),'agentos-vm-'));
  try{
   const config=join(temp,'ssh_config');
   await writePrivate(config,await readFile(paths.sshConfig,'utf8'));
   if(/\s/.test(config))throw new Error('임시 경로에 공백이 있습니다: '+config);
   await runSsh(target.args,['command -v rsync >/dev/null || sudo dnf install -y rsync >/dev/null; mkdir -p ~/'+guestRepo]);
   const args=['-a','--delete',...syncExcludes.map(item=>'--exclude='+item),'-e','/usr/bin/ssh -F '+config,source.replace(/\/?$/,'/'),vm.hostKeyAlias+':'+guestRepo+'/'];
   const result=spawnSync('/usr/bin/rsync',args,{stdio:'inherit'});
   if(result.status!==0)throw new Error('rsync 실패 (종료 코드 '+result.status+')');
   synced='rsync로 동기화했습니다: '+source+' → '+vm.hostKeyAlias+':~/'+guestRepo;
  }finally{await rm(temp,{recursive:true,force:true});}
 }
 await syncVendorTarballs(source,target.args,io);
 io.out(synced);
 return 0;
}

async function agentos(command:Extract<Command,{kind:'agentos'}>,paths:VmPaths,io:Io):Promise<number>{
 const vm=await readVm(paths);
 if(!await runnerPid(paths))throw new UsageError('VM이 실행 중이 아닙니다 (start).');
 const target=await sshTarget(paths,vm);
 const log=createWriteStream(paths.attemptLog,{flags:'w',mode:0o600});
 log.write('# '+new Date().toISOString()+' agentos attempt in '+vm.name+'\n');
 const result=await runSsh(target.args,['bash','-s'],{input:agentosScript(command.timeoutSeconds,command.install,command.foreground),inherit:true,tee:text=>log.write(text)});
 await new Promise(done=>log.end(done));
 io.err('기록: '+paths.attemptLog);
 return result.code;
}

/** Runs one invocation (also the entry point for an `agentos vm …` CLI command). Resolves with the exit code. */
export async function main(argv:readonly string[]=process.argv.slice(2),io:Io=terminalIo()):Promise<number>{
 let command:Command;
 try{command=parseCommand(argv);}
 catch(error){if(error instanceof UsageError){io.err(error.message);return 2;}throw error;}
 if(command.kind==='help'){io.out(usage);return 0;}
 if(process.platform!=='darwin'||process.arch!=='arm64'){io.err('linux-vm은 Apple Silicon macOS에서만 동작합니다.');return 2;}
 const paths=vmPaths(vmHome(),command.name);
 try{
  switch(command.kind){
   case 'create':return await create(command,paths,io);
   case 'start':return await start(command,paths,io);
   case 'stop':return await stop(paths,io);
   case 'status':return await status(command,paths,io);
   case 'ip':{const vm=await readVm(paths);const ip=await runnerPid(paths)?await currentIp(vm):undefined;if(!ip){io.err('IP 없음 (멈춤 또는 DHCP 전)');return 1;}io.out(ip);return 0;}
   case 'ssh':{
    const vm=await readVm(paths);
    if(!await runnerPid(paths))throw new UsageError('VM이 실행 중이 아닙니다 (start).');
    const target=await sshTarget(paths,vm);
    const interactive=command.args.length===0;
    const result=spawnSync('/usr/bin/ssh',[...(interactive?['-t','-o','BatchMode=no']:[]),...target.args,...command.args],{stdio:'inherit'});
    return result.status??255;
   }
   case 'forward':{
    // Control listens on 127.0.0.1 inside the VM only; the tunnel keeps it that way (nothing is opened on the VM's network).
    const vm=await readVm(paths);
    if(!await runnerPid(paths))throw new UsageError('VM이 실행 중이 아닙니다 (start).');
    const target=await sshTarget(paths,vm);
    io.out('VM의 AgentOS: http://127.0.0.1:'+command.port+'/  (Ctrl+C로 닫기)');
    const result=spawnSync('/usr/bin/ssh',['-N','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=30','-L','127.0.0.1:'+command.port+':127.0.0.1:4310',...target.args],{stdio:'inherit'});
    return result.status??255;
   }
   case 'provision':return await provision(paths,io);
   case 'sync':return await sync(paths,io);
   case 'agentos':return await agentos(command,paths,io);
   case 'destroy':return await destroyVm(command,paths,io);
   case 'os-check':{
    const vm=await readVm(paths);
    if(!await runnerPid(paths))throw new UsageError('VM이 실행 중이 아닙니다 (start).');
    const target=await sshTarget(paths,vm);
    const result=await runSsh(target.args,vm.user==='root'?['bash','-s']:['sudo','bash','-s'],{input:osCheckScript(command.waitSeconds),inherit:true});
    return result.code;
   }
  }
 }catch(error){
  if(error instanceof UsageError){io.err(error.message);return 2;}
  io.err('실패: '+(error instanceof Error?error.message:String(error)));
  return 1;
 }
}
export function terminalIo():Io{
 const tty=Boolean(process.stdin.isTTY&&process.stdout.isTTY);
 return {out:text=>{process.stdout.write(text+'\n');},err:text=>{process.stderr.write(text+'\n');},tty,
  ask:tty?async question=>{const rl=createInterface({input:process.stdin,output:process.stdout});try{return await rl.question(question);}finally{rl.close();}}:undefined};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))process.exitCode=await main();
