import {createHash,randomBytes} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {chmod,lstat,mkdir,open,readFile,readdir,rename,rm,unlink} from 'node:fs/promises';
import {connect} from 'node:net';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {CollectorKind} from '@agent-os/contracts/metrics-collector';

/*
 * The background metrics collector's files and processes (prometheus-service.ts drives them):
 *  - official release archives of Prometheus (the LTS line) and node_exporter, pinned by version and SHA-256 (the values of each
 *    release's sha256sums.txt), downloaded once into <home>/runtime/prometheus/bin/<kind>-<version>/<kind>;
 *  - prometheus.yml and the scrape token for AgentOS GET /metrics (both 0600, the token only in its credentials file);
 *  - detached processes bound to 127.0.0.1 only, each with a record (pid, binary, fingerprint of its flags) in state/<kind>.json, so
 *    the next leader generation adopts a running collector instead of restarting it (docs/zero-downtime-update.md), and `agentos down`
 *    stops them (scripts/services.ts → stopMetricsCollectors).
 * Nothing here runs a shell: execFile/spawn with argument arrays only.
 */
export type {CollectorKind};
export const collectorKinds:readonly CollectorKind[]=['prometheus','node_exporter'];
export interface CollectorRelease {version:string;repo:string;/** platform key (darwin-arm64 …) → SHA-256 of the .tar.gz */assets:Record<string,string>}
/** Prometheus 3.13 is the LTS line (supported until 2027-07-31, https://prometheus.io/docs/introduction/release-cycle/). */
export const collectorReleases:Record<CollectorKind,CollectorRelease>={
 prometheus:{version:'3.13.7',repo:'prometheus/prometheus',assets:{
  'darwin-arm64':'733f8142149191836043aad5b4c8a20f12f912b1d101cf9fe108c87b5843ef26','darwin-amd64':'0283b1f2dd714c576eedd07fb2aa00f78bfa9aa4978660a04612d6bddf5924b6',
  'linux-amd64':'69b8fa6c5edd912da5f5ad1d8a89520c325cd859a0838b30bf98621e593dac89','linux-arm64':'ae7a89897e666e98ccf7ebd92fad605a62d49123529d18ac1106fcdc326bbe92'}},
 node_exporter:{version:'1.13.1',repo:'prometheus/node_exporter',assets:{
  'darwin-arm64':'41e8a4bd89901f4da6d31780a126ee7e128c93de09346dcbd7baa4ae168b1f32','darwin-amd64':'1357fc8860ac45263678965876dd2827ab5d0a60d7ba41f086cdf102387810f1',
  'linux-amd64':'5c00c5234f1ee45900b25539a5a0ab82146a098c15c16a4ec3bc855b597a6477','linux-arm64':'96d82b3b261803f89815b325601cbbc58f49cd8265617bfde1527211934bdd48'}},
};
/** The largest archive accepted (Prometheus 3.13 is about 104 MB). */
export const maxArchiveBytes=300*1024*1024;

export class CollectorError extends Error {constructor(readonly code:'unsupported_platform'|'download_failed'|'checksum_mismatch'|'extract_failed'|'port_in_use'|'start_failed'|'not_ready',message:string){super(message);this.name='CollectorError';}}

export function platformKey(platform:NodeJS.Platform=process.platform,arch:string=process.arch):string|null{
 const os=platform==='darwin'?'darwin':platform==='linux'?'linux':null,cpu=arch==='arm64'?'arm64':arch==='x64'?'amd64':null;
 return os&&cpu?os+'-'+cpu:null;
}
export interface CollectorAsset {kind:CollectorKind;version:string;platform:string;url:string;sha256:string;file:string;member:string}
export function collectorAsset(kind:CollectorKind,platform:string):CollectorAsset|null{
 const release=collectorReleases[kind],sha256=release.assets[platform];
 if(!sha256)return null;
 const base=kind+'-'+release.version+'.'+platform;
 return {kind,version:release.version,platform,sha256,file:base+'.tar.gz',member:base+'/'+kind,url:'https://github.com/'+release.repo+'/releases/download/v'+release.version+'/'+base+'.tar.gz'};
}

export interface CollectorPaths {root:string;bin:string;data:string;logs:string;state:string;downloads:string;config:string;token:string}
export function collectorPaths(home:string):CollectorPaths{
 const root=join(home,'runtime','prometheus');
 return {root,bin:join(root,'bin'),data:join(root,'data'),logs:join(root,'logs'),state:join(root,'state'),downloads:join(root,'downloads'),config:join(root,'prometheus.yml'),token:join(root,'agentos-scrape-token')};
}
export const binaryPath=(paths:CollectorPaths,kind:CollectorKind)=>join(paths.bin,kind+'-'+collectorReleases[kind].version,kind);

/** An owner-only directory (created 0700; an existing symlink or someone else's directory is refused). */
async function ownDir(path:string){
 await mkdir(path,{recursive:true,mode:0o700});
 const info=await lstat(path);
 if(info.isSymbolicLink()||!info.isDirectory()||info.uid!==process.getuid?.())throw new Error('Collector directory must be an owner-owned real directory: '+path);
}
export async function prepareCollectorDirs(paths:CollectorPaths){for(const dir of [paths.root,paths.bin,paths.data,paths.logs,paths.state,paths.downloads])await ownDir(dir);}

/** The installed binary is a regular executable file owned by this user (not group/world writable). */
export async function installedBinary(paths:CollectorPaths,kind:CollectorKind):Promise<string|null>{
 const path=binaryPath(paths,kind);
 const info=await lstat(path).catch(()=>null);
 return info&&info.isFile()&&!info.isSymbolicLink()&&info.uid===process.getuid?.()&&(info.mode&0o022)===0&&(info.mode&0o100)!==0?path:null;
}

export interface InstallOptions {
 fetch?:typeof fetch;
 platform?:string|null;
 /** Tests point the download elsewhere (the checksum still has to match). */
 url?:(asset:CollectorAsset)=>string;
 /** Tests pin other checksums. */
 sha256?:(asset:CollectorAsset)=>string;
 onProgress?:(received:number,total:number|null)=>void;
 signal?:AbortSignal;
}
const execFileText=(file:string,args:string[],timeout:number)=>new Promise<string>((resolve,reject)=>{
 try{execFile(file,args,{timeout,maxBuffer:4*1024*1024,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',LC_ALL:'C'}},(error,stdout)=>error?reject(error):resolve(String(stdout)));}
 catch(error){reject(error instanceof Error?error:new Error(String(error)));}
});

/**
 * Downloads the official archive, checks its SHA-256 against the pinned value, extracts only the one binary (tar, no shell) and moves it
 * into place. Returns the binary path; an installed one is kept as it is.
 */
export async function installCollector(paths:CollectorPaths,kind:CollectorKind,options:InstallOptions={}):Promise<string>{
 const existing=await installedBinary(paths,kind);if(existing)return existing;
 const platform=options.platform===undefined?platformKey():options.platform;
 const asset=platform?collectorAsset(kind,platform):null;
 if(!asset)throw new CollectorError('unsupported_platform',kind+' 공식 바이너리가 없는 플랫폼입니다 ('+(platform??process.platform+'/'+process.arch)+').');
 await prepareCollectorDirs(paths);
 const nonce=randomBytes(6).toString('hex'),archive=join(paths.downloads,asset.file+'.'+nonce),stage=join(paths.downloads,'extract-'+nonce);
 try{
  let response:Response;
  try{response=await (options.fetch??fetch)(options.url?.(asset)??asset.url,{redirect:'follow',signal:options.signal??AbortSignal.timeout(15*60_000)});}
  catch(error){throw new CollectorError('download_failed',kind+' 내려받기 실패: '+(error instanceof Error?error.name+' '+error.message:'network error').slice(0,200));}
  if(!response.ok||!response.body)throw new CollectorError('download_failed',kind+' 내려받기 실패: HTTP '+response.status);
  const total=Number(response.headers.get('content-length'))||null;
  if(total!==null&&total>maxArchiveBytes)throw new CollectorError('download_failed',kind+' 보관 파일이 너무 큽니다 ('+total+' bytes).');
  const hash=createHash('sha256'),file=await open(archive,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
  let received=0;
  try{
   for await(const chunk of response.body as unknown as AsyncIterable<Uint8Array>){
    received+=chunk.byteLength;
    if(received>maxArchiveBytes)throw new CollectorError('download_failed',kind+' 보관 파일이 상한('+maxArchiveBytes+' bytes)을 넘었습니다.');
    hash.update(chunk);await file.write(chunk);options.onProgress?.(received,total);
   }
  }finally{await file.close();}
  const digest=hash.digest('hex'),expected=options.sha256?.(asset)??asset.sha256;
  if(digest!==expected)throw new CollectorError('checksum_mismatch',kind+' '+asset.version+' 체크섬이 공식 값과 다릅니다 (받은 값 '+digest.slice(0,16)+'…). 설치하지 않았습니다.');
  await ownDir(stage);
  try{await execFileText('tar',['-xzf',archive,'-C',stage,asset.member],120_000);}
  catch(error){throw new CollectorError('extract_failed',kind+' 압축 풀기 실패: '+(error instanceof Error?error.message:'tar').slice(0,200));}
  const extracted=join(stage,asset.member),info=await lstat(extracted).catch(()=>null);
  if(!info?.isFile()||info.isSymbolicLink())throw new CollectorError('extract_failed',kind+' 보관 파일에 실행 파일이 없습니다.');
  await chmod(extracted,0o755);
  const target=binaryPath(paths,kind);await ownDir(dirname(target));await rename(extracted,target);
  return target;
 }finally{await rm(archive,{force:true}).catch(()=>undefined);await rm(stage,{recursive:true,force:true}).catch(()=>undefined);}
}

// ---- Settings and config -----------------------------------------------------------------------------------------------------
export interface CollectorSettings {enabled:boolean;scrapeIntervalSec:number;retentionDays:number;maxMB:number;memoryLimitMB:number;prometheusPort:number;exporterPort:number}
/**
 * Defaults (docs/metrics-collector.md §2): **on** since 0.1.28 — the 작업 관리자 draws every resource graph and its history from
 * Prometheus (the built-in SQLite history was retired). Measured on an 8 GB M1 (0.1.19): Prometheus ~44 MB and node_exporter ~20 MB
 * resident, the TSDB grows ~2 MB/hour. node_exporter is scraped every 5 s so the live graphs move like a task manager's (AgentOS and
 * Prometheus itself at most every 15 s); 15 days or 2 GB of TSDB (whichever is reached first); a 256 MiB soft memory limit.
 * Off by default where it cannot see the real host or must not download: the Docker image (AGENTOS_EDITION=container: node_exporter
 * would see the container) and AGENTOS_METRICS_COLLECTOR=off (the test suite, managed installs). The owner can still switch it on.
 */
export function collectorDefaultEnabled(env:NodeJS.ProcessEnv=process.env):boolean{
 if(env.AGENTOS_EDITION?.trim().toLowerCase()==='container')return false;
 return !/^(off|0|false|no)$/i.test(env.AGENTOS_METRICS_COLLECTOR?.trim()??'');
}
export function collectorDefaultsFor(env:NodeJS.ProcessEnv=process.env):CollectorSettings{
 return {enabled:collectorDefaultEnabled(env),scrapeIntervalSec:5,retentionDays:15,maxMB:2048,memoryLimitMB:256,prometheusPort:39090,exporterPort:39100};
}
/** The defaults for this process's environment (read at import; readCollectorSettings re-reads the environment on every call). */
export const collectorDefaults:CollectorSettings=collectorDefaultsFor();
/** The scrape interval of AgentOS and Prometheus itself: AgentOS caches its snapshot for 15 s, Prometheus's own series need no more. */
export const slowJobInterval=(interval:number)=>Math.max(15,interval);

/** prometheus.yml (JSON is YAML): node_exporter, AgentOS /metrics with the scrape token from its credentials file, Prometheus itself. */
export function renderPrometheusConfig(input:{settings:CollectorSettings;controlPort:number;tokenFile:string}):string{
 const interval=input.settings.scrapeIntervalSec,timeout=Math.min(10,interval);
 const target=(port:number)=>[{targets:['127.0.0.1:'+port]}];
 const config={
  global:{scrape_interval:interval+'s',scrape_timeout:timeout+'s',evaluation_interval:'1m',external_labels:{agentos:'local'}},
  scrape_configs:[
   {job_name:'node',static_configs:target(input.settings.exporterPort)},
   // AgentOS caches its snapshot for 15 s; a shorter interval only repeats values.
   {job_name:'agentos',metrics_path:'/metrics',scrape_interval:slowJobInterval(interval)+'s',scrape_timeout:Math.min(10,slowJobInterval(interval))+'s',authorization:{type:'Bearer',credentials_file:input.tokenFile},static_configs:target(input.controlPort)},
   // Prometheus's own ~800 series change slowly; scraping them as often as the host would triple their storage for nothing.
   {job_name:'prometheus',scrape_interval:slowJobInterval(interval)+'s',scrape_timeout:Math.min(10,slowJobInterval(interval))+'s',static_configs:target(input.settings.prometheusPort)},
  ],
 };
 return '# Written by AgentOS (prometheus-service.ts); changes are overwritten. Bound to 127.0.0.1 only.\n'+JSON.stringify(config,null,2)+'\n';
}
export function prometheusArgs(paths:CollectorPaths,settings:CollectorSettings):string[]{
 return ['--config.file='+paths.config,'--storage.tsdb.path='+paths.data,'--storage.tsdb.retention.time='+settings.retentionDays+'d','--storage.tsdb.retention.size='+settings.maxMB+'MB',
  '--web.listen-address=127.0.0.1:'+settings.prometheusPort,'--web.max-connections=64','--query.max-concurrency=4','--query.max-samples=5000000','--query.timeout=30s','--no-auto-gomemlimit','--log.level=warn'];
}
export function exporterArgs(settings:CollectorSettings):string[]{return ['--web.listen-address=127.0.0.1:'+settings.exporterPort,'--log.level=warn'];}
/** A small environment: no AgentOS secrets, a Go soft memory limit (GOMEMLIMIT). */
export function collectorEnv(kind:CollectorKind,settings:CollectorSettings):NodeJS.ProcessEnv{
 return {PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME??'',LANG:'C',TZ:'UTC',GOMEMLIMIT:(kind==='prometheus'?settings.memoryLimitMB:64)+'MiB'};
}
export const fingerprint=(binary:string,args:string[],env:NodeJS.ProcessEnv)=>createHash('sha256').update(JSON.stringify([binary,args,env.GOMEMLIMIT??''])).digest('hex').slice(0,16);

// ---- Processes ------------------------------------------------------------------------------------------------------------------
export interface CollectorRecord {kind:CollectorKind;pid:number;binary:string;fingerprint:string;port:number;startedAt:number}
const recordPath=(paths:CollectorPaths,kind:CollectorKind)=>join(paths.state,kind+'.json');
async function readRecord(paths:CollectorPaths,kind:CollectorKind):Promise<CollectorRecord|null>{
 try{
  const file=await open(recordPath(paths,kind),constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const info=await file.stat();if(!info.isFile()||info.uid!==process.getuid?.())return null;const value=JSON.parse(await file.readFile('utf8')) as CollectorRecord;return Number.isInteger(value.pid)&&value.pid>1&&typeof value.binary==='string'?value:null;}
  finally{await file.close();}
 }catch{return null;}
}
async function writeRecord(paths:CollectorPaths,record:CollectorRecord){
 const path=recordPath(paths,record.kind),temp=path+'.'+randomBytes(4).toString('hex');
 const file=await open(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
 try{await file.writeFile(JSON.stringify(record));}finally{await file.close();}
 await rename(temp,path);
}
/**
 * The command line of a process (procfs on Linux; ps elsewhere, pgrep when ps may not run, as in an agent sandbox); null when it is gone
 * or unreadable.
 */
export async function processCommand(pid:number):Promise<string|null>{
 if(process.platform==='linux'){try{return (await readFile('/proc/'+pid+'/cmdline','utf8')).split('\0').filter(Boolean).join(' ')||null;}catch{return null;}}
 try{return (await execFileText('/bin/ps',['-ww','-o','command=','-p',String(pid)],5000)).trim()||null;}
 catch{
  try{const line=(await execFileText('/usr/bin/pgrep',['-lf','.'],5000)).split('\n').find(item=>item.startsWith(pid+' '));return line?line.slice(String(pid).length+1).trim()||null:null;}
  catch{return null;}
 }
}
export async function processRss(pid:number):Promise<number|null>{
 if(process.platform==='linux'){try{const match=/^VmRSS:\s+(\d+)\s+kB/m.exec(await readFile('/proc/'+pid+'/status','utf8'));return match?Number(match[1])*1024:null;}catch{return null;}}
 try{const kb=Number((await execFileText('/bin/ps',['-o','rss=','-p',String(pid)],5000)).trim());return Number.isFinite(kb)&&kb>0?kb*1024:null;}catch{return null;}
}
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
/** The recorded process when it still runs our binary (a reused pid running something else does not count). */
export async function liveCollector(paths:CollectorPaths,kind:CollectorKind):Promise<CollectorRecord|null>{
 const record=await readRecord(paths,kind);
 if(!record||!alive(record.pid))return null;
 const command=await processCommand(record.pid);
 return command&&(command===record.binary||command.startsWith(record.binary+' '))?record:null;
}
/** Whether something accepts connections on 127.0.0.1:port. */
export function portInUse(port:number,timeoutMs=1000):Promise<boolean>{
 return new Promise(resolve=>{
  const socket=connect({port,host:'127.0.0.1'});
  const done=(value:boolean)=>{socket.destroy();resolve(value);};
  socket.setTimeout(timeoutMs,()=>done(true));socket.once('connect',()=>done(true));socket.once('error',error=>done((error as NodeJS.ErrnoException).code!=='ECONNREFUSED'));
 });
}
const logLimit=5*1024*1024;
/** Starts a detached collector (its own process group, so it outlives this Control generation) and records it. */
export async function startCollector(paths:CollectorPaths,input:{kind:CollectorKind;binary:string;args:string[];env:NodeJS.ProcessEnv;fingerprint:string;port:number}):Promise<CollectorRecord>{
 await prepareCollectorDirs(paths);
 const log=join(paths.logs,input.kind+'.log');
 const info=await lstat(log).catch(()=>null);
 if(info&&info.isFile()&&info.size>logLimit)await rename(log,log+'.1').catch(()=>undefined);
 const handle=await open(log,constants.O_WRONLY|constants.O_CREAT|constants.O_APPEND|constants.O_NOFOLLOW,0o600);
 try{
  const child=spawn(input.binary,input.args,{detached:true,stdio:['ignore',handle.fd,handle.fd],env:input.env,cwd:paths.root});
  const started=Promise.withResolvers<void>();child.once('spawn',()=>started.resolve());child.once('error',started.reject);
  try{await started.promise;}catch(error){throw new CollectorError('start_failed',input.kind+'을(를) 시작하지 못했습니다: '+(error instanceof Error?error.message:'spawn').slice(0,200));}
  if(!child.pid)throw new CollectorError('start_failed',input.kind+' 프로세스 번호가 없습니다.');
  child.unref();
  const record:CollectorRecord={kind:input.kind,pid:child.pid,binary:input.binary,fingerprint:input.fingerprint,port:input.port,startedAt:Date.now()};
  await writeRecord(paths,record);
  return record;
 }finally{await handle.close();}
}
/** SIGTERM (Prometheus writes its head block), then SIGKILL after `timeoutMs`; removes the record. */
export async function stopCollector(paths:CollectorPaths,kind:CollectorKind,timeoutMs=20_000):Promise<boolean>{
 const record=await liveCollector(paths,kind);
 if(!record){await unlink(recordPath(paths,kind)).catch(()=>undefined);return false;}
 try{process.kill(record.pid,'SIGTERM');}catch{/* gone */}
 const until=Date.now()+timeoutMs;
 while(alive(record.pid)&&Date.now()<until)await delay(200);
 if(alive(record.pid))try{process.kill(record.pid,'SIGKILL');}catch{/* gone */}
 await unlink(recordPath(paths,kind)).catch(()=>undefined);
 return true;
}
/** SIGHUP: Prometheus re-reads prometheus.yml (no restart, no gap). */
export async function reloadCollector(paths:CollectorPaths,kind:CollectorKind):Promise<boolean>{
 const record=await liveCollector(paths,kind);if(!record)return false;
 try{process.kill(record.pid,'SIGHUP');return true;}catch{return false;}
}
/** `agentos down`: stops the collectors this home started (scripts/services.ts). */
export async function stopMetricsCollectors(home:string):Promise<CollectorKind[]>{
 const paths=collectorPaths(home),stopped:CollectorKind[]=[];
 for(const kind of collectorKinds)if(await stopCollector(paths,kind).catch(()=>false))stopped.push(kind);
 return stopped;
}

/** Bytes under a directory (the TSDB), walking at most `limit` entries. */
export async function directoryBytes(path:string,limit=20_000):Promise<number|null>{
 let total=0,seen=0;
 const walk=async(dir:string):Promise<boolean>=>{
  let entries;try{entries=await readdir(dir,{withFileTypes:true});}catch{return false;}
  for(const entry of entries){
   if(++seen>limit)return true;
   const full=join(dir,entry.name);
   if(entry.isDirectory())await walk(full);
   else if(entry.isFile()){const info=await lstat(full).catch(()=>null);if(info)total+=info.size;}
  }
  return true;
 };
 return await walk(path)?total:null;
}

/** The last lines of a collector log, with anything that looks like a credential masked. */
export async function logTail(paths:CollectorPaths,kind:CollectorKind,maxChars=600):Promise<string|null>{
 try{
  const file=await open(join(paths.logs,kind+'.log'),constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const info=await file.stat();const length=Math.min(info.size,8192),buffer=Buffer.alloc(length);await file.read(buffer,0,length,Math.max(0,info.size-length));
   return buffer.toString('utf8').replace(/(aos_metrics_|Bearer\s+)[A-Za-z0-9_\-.]+/g,'$1***').trim().slice(-maxChars)||null;}
  finally{await file.close();}
 }catch{return null;}
}
/** Writes a file 0600 atomically when its content changed; returns whether it changed. */
export async function writePrivateFile(path:string,content:string):Promise<boolean>{
 const current=await readFile(path,'utf8').catch(()=>null);
 if(current===content){await chmod(path,0o600).catch(()=>undefined);return false;}
 const temp=path+'.'+randomBytes(4).toString('hex');
 const file=await open(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
 try{await file.writeFile(content);await file.sync();}finally{await file.close();}
 await rename(temp,path);
 return true;
}
