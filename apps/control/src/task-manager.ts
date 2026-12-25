import {localCommands} from './exec-observation.ts';
import {execFile,spawn as nodeSpawn,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {Resolver} from 'node:dns/promises';
import {access,readFile,readdir,readlink,stat} from 'node:fs/promises';
import {constants as fsConstants} from 'node:fs';
import {constants as osConstants,cpus as nodeCpus,homedir,networkInterfaces,totalmem,userInfo} from 'node:os';
import {isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AppError} from '@agent-os/contracts';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {TaskLaunchRequest,TaskReverseDnsRequest,TaskSignalRequest,type TaskConnection,type TaskEvent,type TaskGpu,type TaskLaunch,type TaskNetwork,type TaskProcess,type TaskProcessDetail,type TaskProcessList,type TaskProtection,type TaskRemoteHost,type TaskResources} from '@agent-os/contracts/task-manager';
import {redactSecretText} from './secret-patterns.ts';
import {addressScope,maskCommand,parseBootTime,parseCmdline,parseDf,parseDiskstats,parseIoregGpu,parseIoregStorage,parseLsof,parseMacPs,parseMeminfo,parseNetstatInterfaces,parseNvidiaSmi,parsePasswd,parseProcNet,parseProcNetDev,parseProcStat,parseProcStatus,parseSs,parseSwapUsage,parseVmStat,type RawProcess} from './task-manager-parse.ts';

/*
 * 작업 관리자 (task manager): owner-only host process, resource and network views, signals and process launch.
 * Data sources (fixed absolute paths, argument arrays, no shell, C locale, a time limit and an output cap on every run):
 *  - macOS: /bin/ps (processes), /usr/sbin/lsof (connections, open files), /usr/sbin/netstat -ibn (interface counters), /bin/df,
 *    /usr/sbin/ioreg (disk I/O counters, GPU statistics), /usr/sbin/sysctl vm.swapusage, /usr/bin/vm_stat; threads and per-process
 *    disk/network rates come from the existing host-sensors sample (SystemMetricsService.processSnapshot).
 *  - Linux: /proc (stat, status, cmdline, fd, net/*, net/dev, diskstats, meminfo), ss -tunapH when installed, df, nvidia-smi or
 *    /sys/class/drm when present.
 * Environments are never read. Command lines are masked (secret-patterns plus credential-looking options) before leaving Control,
 * and audit events carry names, PIDs and counts only, never a command line.
 */

export type TaskRun=(file:string,args:string[],options?:{timeoutMs?:number;maxBytes?:number})=>Promise<string|null>;
export interface TaskFs {read(path:string):Promise<string>;list(path:string):Promise<string[]>;link(path:string):Promise<string>;executable(path:string):Promise<boolean>}
export interface TaskManagerOptions {
 /** AgentOS home (config.home): AgentOS services carry it on their command lines. */
 home:string;
 platform?:NodeJS.Platform;
 run?:TaskRun;
 fs?:TaskFs;
 now?:()=>number;
 kill?:(pid:number,signal:number)=>void;
 spawn?:typeof nodeSpawn;
 selfPid?:number;
 selfUid?:number|null;
 /** The latest host-sensors process sample (threads, disk and network rates). */
 processSnapshot?:()=>SystemMetrics['host']['processes'];
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 cpus?:typeof nodeCpus;
 reverse?:(address:string)=>Promise<string[]>;
}

const PATH_ENV={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',LC_ALL:'C'};
const repoRoot=fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,'');
const MAX_PROCESSES=4096,MAX_CONNECTIONS=5000,REMOTE_RETENTION_MS=24*3600_000,MAX_REMOTES=2000,OUTPUT_LIMIT=64*1024,MAX_LAUNCHES=20,MAX_EVENTS=200;

/** Exit status ≠ 0 still returns its output (lsof exits 1 when one selection is empty); a timeout, an oversized output or a missing program does not. */
export const runFixed:TaskRun=(file,args,options={})=>{
 const {promise,resolve}=Promise.withResolvers<string|null>();
 // spawn itself can throw synchronously (EPERM under a sandbox): that is "unavailable", not a crash.
 try{
  execFile(file,args,{encoding:'utf8',timeout:options.timeoutMs??3000,maxBuffer:options.maxBytes??4*1024*1024,killSignal:'SIGKILL',env:PATH_ENV,windowsHide:true},(error,stdout)=>{
   if(!error)return resolve(stdout);
   resolve(typeof (error as NodeJS.ErrnoException&{code?:unknown}).code==='number'&&!(error as {killed?:boolean}).killed?stdout:null);
  });
 }catch{resolve(null);}
 return promise;
};
const realFs:TaskFs={read:path=>readFile(path,'utf8'),list:path=>readdir(path),link:path=>readlink(path),executable:path=>access(path,fsConstants.X_OK).then(()=>true,()=>false)};

/** Session or system processes an owner rarely means to stop; signalling them needs an explicit acknowledgement. */
const SESSION_CRITICAL=new Set(['launchd','WindowServer','loginwindow','Finder','Dock','SystemUIServer','kernel_task','systemd','gnome-shell','Xorg','Xwayland','kwin_wayland','plasmashell','sshd','dbus-daemon','dbus-broker','gdm','sddm','login','agetty']);
const signalLabels=new Map<number,string>(Object.entries(osConstants.signals).map(([name,number])=>[number,name]));

class RemoteTracker {
 private readonly entries=new Map<string,TaskRemoteHost>();
 record(connections:readonly TaskConnection[],at:number){
  const now=new Map<string,{count:number;ports:Set<number>;processes:Set<string>}>();
  for(const row of connections){
   if(!row.remoteAddress||row.listening)continue;
   const scope=addressScope(row.remoteAddress);if(scope==='unspecified')continue;
   const item=now.get(row.remoteAddress)??{count:0,ports:new Set(),processes:new Set()};
   item.count++;if(row.remotePort!==null)item.ports.add(row.remotePort);if(row.process)item.processes.add(row.process);
   now.set(row.remoteAddress,item);
  }
  for(const entry of this.entries.values())entry.connections=0;
  for(const [address,item] of now){
   const entry=this.entries.get(address)??{address,scope:addressScope(address),firstSeen:at,lastSeen:at,connections:0,peakConnections:0,samples:0,ports:[],processes:[],hostname:null};
   entry.lastSeen=at;entry.connections=item.count;entry.peakConnections=Math.max(entry.peakConnections,item.count);entry.samples++;
   entry.ports=[...new Set([...entry.ports,...item.ports])].slice(0,12);entry.processes=[...new Set([...entry.processes,...item.processes])].slice(0,12);
   this.entries.set(address,entry);
  }
  this.prune(at);
 }
 prune(at:number){
  for(const [address,entry] of this.entries)if(at-entry.lastSeen>REMOTE_RETENTION_MS)this.entries.delete(address);
  if(this.entries.size>MAX_REMOTES){const oldest=[...this.entries.values()].sort((a,b)=>a.lastSeen-b.lastSeen).slice(0,this.entries.size-MAX_REMOTES);for(const entry of oldest)this.entries.delete(entry.address);}
 }
 list(at:number){this.prune(at);return [...this.entries.values()].sort((a,b)=>b.lastSeen-a.lastSeen||b.connections-a.connections).map(entry=>({...entry,ports:[...entry.ports],processes:[...entry.processes]}));}
 setHostname(address:string,hostname:string|null){const entry=this.entries.get(address);if(entry)entry.hostname=hostname;}
}

interface LaunchRecord {view:TaskLaunch;output:string;child:ChildProcess|null}
interface Context {rows:RawProcess[];byPid:Map<number,RawProcess>;agentos:Set<number>;core:Set<number>;ancestors:Set<number>;descendants:Set<number>}

export class TaskManagerService {
 readonly platform:NodeJS.Platform;
 private readonly run:TaskRun;
 private readonly fs:TaskFs;
 private readonly now:()=>number;
 private readonly selfPid:number;
 private readonly selfUid:number|null;
 private previousCpu=new Map<number,{identity:string;seconds:number;at:number}>();
 private processCache?:{at:number;value:Promise<TaskProcessList>};
 private resourceCache?:{at:number;value:Promise<TaskResources>};
 private networkCache?:{at:number;value:Promise<TaskNetwork>};
 private previousCores?:{user:number;nice:number;sys:number;irq:number;idle:number}[];
 private previousDisk?:{at:number;devices:Map<string,{readBytes:number;writtenBytes:number;readOps:number;writeOps:number}>};
 private previousInterfaces?:{at:number;counters:Map<string,{receivedBytes:number|null;sentBytes:number|null}>};
 private passwd?:{at:number;users:Map<number,string>};
 private readonly tracker=new RemoteTracker();
 private readonly hostnames=new Map<string,{at:number;names:string[]}>();
 private readonly launchRecords:LaunchRecord[]=[];
 private readonly eventLog:TaskEvent[]=[];
 constructor(readonly options:TaskManagerOptions){
  this.platform=options.platform??process.platform;this.run=options.run??runFixed;this.fs=options.fs??realFs;this.now=options.now??Date.now;
  this.selfPid=options.selfPid??process.pid;
  this.selfUid=options.selfUid!==undefined?options.selfUid:typeof process.getuid==='function'?process.getuid():null;
 }

 // ---- processes ----
 private async readMac(pid?:number):Promise<RawProcess[]|null>{
  const select=pid===undefined?['-axww']:['-ww','-p',String(pid)];
  const [fields,args]=await Promise.all([
   this.run('/bin/ps',[...select,'-o','pid=,ppid=,uid=,user=,state=,time=,rss=,pcpu=,lstart=,comm='],{timeoutMs:4000,maxBytes:8*1024*1024}),
   this.run('/bin/ps',[...select,'-o','pid=,args='],{timeoutMs:4000,maxBytes:16*1024*1024}),
  ]);
  if(fields===null)return null;
  return parseMacPs(fields,args??'');
 }
 private async users(){
  if(this.passwd&&this.now()-this.passwd.at<60_000)return this.passwd.users;
  const users=await this.fs.read('/etc/passwd').then(parsePasswd,()=>new Map<number,string>());
  this.passwd={at:this.now(),users};return users;
 }
 private async readLinuxOne(pid:number,boot:number|null,users:Map<number,string>):Promise<RawProcess|null>{
  const base='/proc/'+pid+'/';
  try{
   const [statText,statusText,cmdline]=await Promise.all([this.fs.read(base+'stat'),this.fs.read(base+'status'),this.fs.read(base+'cmdline').catch(()=>'')]);
   const stat=parseProcStat(statText);if(!stat)return null;
   const status=parseProcStatus(statusText),startedAt=boot===null?null:Math.round((boot+Number(stat.startTicks)/100)*1000),command=parseCmdline(cmdline);
   const kernel=pid===2||stat.ppid===2;
   return {pid,ppid:stat.ppid,uid:status.uid,user:status.uid===null?null:users.get(status.uid)??String(status.uid),name:stat.name,state:stat.state,startedAt,startIdentity:stat.startTicks,
    cpuTimeSeconds:stat.cpuTicks/100,cpuPercent:null,rssBytes:status.rssBytes,threads:stat.threads,command:command||'['+stat.name+']',kernel};
  }catch{return null;}
 }
 private async readLinux(pid?:number):Promise<RawProcess[]|null>{
  const [bootText,users]=await Promise.all([this.fs.read('/proc/stat').catch(()=>''),this.users()]);
  const boot=parseBootTime(bootText);
  if(pid!==undefined){const row=await this.readLinuxOne(pid,boot,users);return row?[row]:[];}
  const pids=(await this.fs.list('/proc').catch(()=>null))?.filter(name=>/^[1-9]\d{0,9}$/.test(name)).map(Number).sort((a,b)=>a-b);
  if(!pids)return null;
  const rows:RawProcess[]=[];
  for(let at=0;at<Math.min(pids.length,MAX_PROCESSES);at+=64)for(const row of await Promise.all(pids.slice(at,at+64).map(item=>this.readLinuxOne(item,boot,users))))if(row)rows.push(row);
  return rows;
 }
 private async readProcesses(pid?:number):Promise<{rows:RawProcess[];source:string}|null>{
  if(this.platform==='darwin'){
   const rows=await this.readMac(pid);
   if(rows)return {rows,source:'ps'};
   // ps unavailable (sandboxed): the host-sensors sample still names processes, without parents, states or command lines.
   const snapshot=this.options.processSnapshot?.();
   if(!snapshot)return null;
   return {source:'host-sensors',rows:snapshot.rows.filter(row=>pid===undefined||row.pid===pid).map(row=>({pid:row.pid,ppid:0,uid:/^UID (\d+)$/.exec(row.user??'')?Number(/^UID (\d+)$/.exec(row.user!)![1]):null,user:row.user,name:row.name,state:'?',startedAt:null,startIdentity:'pid-'+row.pid,cpuTimeSeconds:row.cpuTimeSeconds,cpuPercent:row.cpuPercent,rssBytes:row.rssBytes,threads:row.threadCount,command:row.name,kernel:row.pid===0}))};
  }
  if(this.platform==='linux'){const rows=await this.readLinux(pid);return rows?{rows,source:'/proc'}:null;}
  return null;
 }
 private context(rows:RawProcess[]):Context{
  const byPid=new Map(rows.map(row=>[row.pid,row])),children=new Map<number,number[]>();
  for(const row of rows){const list=children.get(row.ppid)??[];list.push(row.pid);children.set(row.ppid,list);}
  const home=this.options.home,marked=(row:RawProcess)=>(!!home&&row.command.includes(home))||row.command.includes(repoRoot);
  const core=new Set<number>(),agentos=new Set<number>(),ancestors=new Set<number>(),descendants=new Set<number>();
  for(const row of rows)if(marked(row)&&(/--agent-os-home\b/.test(row.command)||/\bup --foreground\b/.test(row.command)||/host-bridge/.test(row.name+' '+row.command)))core.add(row.pid);
  for(let pid=byPid.get(this.selfPid)?.ppid;pid!==undefined&&pid>1&&!ancestors.has(pid);pid=byPid.get(pid)?.ppid)ancestors.add(pid);
  const queue=[this.selfPid];
  while(queue.length){const pid=queue.pop()!;for(const child of children.get(pid)??[])if(!descendants.has(child)){descendants.add(child);queue.push(child);}}
  for(const row of rows)if(row.pid===this.selfPid||core.has(row.pid)||descendants.has(row.pid)||marked(row)||(ancestors.has(row.pid)&&marked(row)))agentos.add(row.pid);
  return {rows,byPid,agentos,core,ancestors,descendants};
 }
 private launchedPid(pid:number){return this.launchRecords.some(record=>record.view.running&&record.view.pid===pid);}
 /** Protection verdict: deny (refused) or warn (needs acknowledgeRisk) with the reasons shown in the confirmation dialog. */
 protection(row:RawProcess,context:Context):TaskProtection{
  const deny:string[]=[],warn:string[]=[];
  if(row.pid<=1)deny.push(row.pid===0?'PID 0 (커널)':'PID 1 (init·launchd) — 시스템 전체가 멈출 수 있습니다');
  if(row.kernel&&row.pid>1)deny.push('커널 스레드');
  if(row.pid===this.selfPid)deny.push('AgentOS Control 자신 — 이 화면과 모든 에이전트가 멈춥니다');
  else if(context.core.has(row.pid))deny.push('AgentOS 핵심 서비스(supervisor·host-bridge)');
  else if(context.ancestors.has(row.pid)&&context.agentos.has(row.pid))deny.push('AgentOS Control을 감독하는 상위 프로세스');
  if(this.selfUid!==null&&row.uid!==null&&row.uid!==this.selfUid)deny.push('다른 사용자(UID '+row.uid+')의 프로세스 — 권한이 없습니다');
  if(row.uid===null&&this.selfUid!==null)deny.push('소유 사용자를 확인할 수 없는 프로세스');
  if(!deny.length&&!this.launchedPid(row.pid)){
   if(context.ancestors.has(row.pid))warn.push('AgentOS Control의 상위 프로세스 — 종료하면 AgentOS도 함께 종료될 수 있습니다');
   else if(context.descendants.has(row.pid))warn.push('AgentOS가 실행한 하위 프로세스(에이전트 작업·터미널·도구일 수 있음)');
   else if(context.agentos.has(row.pid))warn.push('AgentOS 설치 경로의 프로세스');
   if(SESSION_CRITICAL.has(row.name))warn.push('로그인 세션·시스템 핵심 프로세스');
  }
  return deny.length?{level:'deny',reasons:[...deny,...warn]}:warn.length?{level:'warn',reasons:warn}:{level:'ok',reasons:[]};
 }
 private view(row:RawProcess,context:Context,at:number,limit=512):TaskProcess{
  const snapshot=this.snapshotRows().get(row.pid);
  const previous=this.previousCpu.get(row.pid);
  let cpuPercent=row.cpuPercent;
  if(previous&&previous.identity===row.startIdentity&&row.cpuTimeSeconds!==null&&at>previous.at){
   const delta=row.cpuTimeSeconds-previous.seconds;
   if(delta>=0)cpuPercent=delta/((at-previous.at)/1000)*100;
  }
  return {pid:row.pid,ppid:row.ppid,uid:row.uid,user:row.user,name:maskCommand(row.name,128),state:row.state,startedAt:row.startedAt,startIdentity:row.startIdentity,
   cpuPercent:cpuPercent===null||!Number.isFinite(cpuPercent)?null:Math.max(0,cpuPercent),cpuTimeSeconds:row.cpuTimeSeconds,rssBytes:row.rssBytes,threads:row.threads??snapshot?.threadCount??null,
   command:maskCommand(row.command,limit),kernel:row.kernel,agentos:context.agentos.has(row.pid),mine:this.selfUid!==null&&row.uid===this.selfUid,protection:this.protection(row,context),
   disk:snapshot?.disk??null,network:snapshot?.network??null};
 }
 private snapshotRows(){return new Map((this.options.processSnapshot?.()?.rows??[]).map(row=>[row.pid,row]));}
 processes():Promise<TaskProcessList>{
  const at=this.now();
  if(this.processCache&&at-this.processCache.at<900)return this.processCache.value;
  const value=this.collectProcesses(at);this.processCache={at,value};
  value.catch(()=>{if(this.processCache?.value===value)this.processCache=undefined;});
  return value;
 }
 private async collectProcesses(at:number):Promise<TaskProcessList>{
  const read=await this.readProcesses();
  const base={localCommands:await localCommands(),sampledAt:at,platform:this.platform,selfUid:this.selfUid,controlPid:this.selfPid};
  if(!read)return {...base,rows:[],omitted:0,source:'none',error:this.platform==='darwin'||this.platform==='linux'?'프로세스 목록을 읽지 못했습니다.':'이 운영체제는 지원하지 않습니다.'};
  const context=this.context(read.rows),rows=read.rows.slice(0,MAX_PROCESSES).map(row=>this.view(row,context,at));
  this.previousCpu=new Map(read.rows.filter(row=>row.cpuTimeSeconds!==null).map(row=>[row.pid,{identity:row.startIdentity,seconds:row.cpuTimeSeconds!,at}]));
  return {...base,rows,omitted:Math.max(0,read.rows.length-MAX_PROCESSES),source:read.source,error:null};
 }
 private async fullContext(){const read=await this.readProcesses();return read?this.context(read.rows):this.context([]);}
 private async current(pid:number){
  const [one,context]=await Promise.all([this.readProcesses(pid),this.fullContext()]);
  const row=one?.rows.find(item=>item.pid===pid)??null;
  if(!row)throw new AppError('not_found','프로세스가 이미 종료되었거나 찾을 수 없습니다.',404);
  if(!context.byPid.has(pid)){context.rows.push(row);context.byPid.set(pid,row);}
  return {row,context};
 }
 async process(pid:number):Promise<TaskProcessDetail>{
  const {row,context}=await this.current(pid),at=this.now();
  const [openFiles,sockets]=await Promise.all([this.openFiles(pid),this.sockets(pid)]);
  return {...this.view(row,context,at),commandFull:maskCommand(row.command,16_384),openFiles,sockets,parentName:context.byPid.get(row.ppid)?.name??null,children:context.rows.filter(item=>item.ppid===pid).length};
 }
 private async openFiles(pid:number):Promise<number|null>{
  if(this.platform==='linux')return (await this.fs.list('/proc/'+pid+'/fd').catch(()=>null))?.length??null;
  if(this.platform!=='darwin')return null;
  const text=await this.run('/usr/sbin/lsof',['-nP','-p',String(pid),'-F','f'],{timeoutMs:4000,maxBytes:8*1024*1024});
  return text===null?null:text.split('\n').filter(line=>/^f\d+$/.test(line)).length;
 }
 private async sockets(pid:number):Promise<TaskConnection[]>{
  if(this.platform==='darwin'){
   const text=await this.run('/usr/sbin/lsof',['-nP','-a','-p',String(pid),'-i','-FpcuftPnT'],{timeoutMs:4000,maxBytes:4*1024*1024});
   return text===null?[]:parseLsof(text).slice(0,500);
  }
  return (await this.network()).connections.filter(row=>row.pid===pid).slice(0,500);
 }

 // ---- signals ----
 private signalNumber(value:TaskSignalRequest['signal']):{number:number;label:string}{
  if(typeof value==='string'){const number=osConstants.signals[value as keyof typeof osConstants.signals];if(!number)throw new AppError('invalid_input','지원하지 않는 신호입니다.',422);return {number,label:value};}
  const max=this.platform==='linux'?64:31;
  if(value<1||value>max)throw new AppError('invalid_input','신호 번호는 1–'+max+' 사이여야 합니다.',422);
  return {number:value,label:signalLabels.get(value)??'신호 '+value};
 }
 async signal(pid:number,body:unknown){
  const input=TaskSignalRequest.safeParse(body);
  if(!input.success)throw new AppError('invalid_input','신호 요청 형식이 올바르지 않습니다.',422);
  const signal=this.signalNumber(input.data.signal);
  const {row,context}=await this.current(pid);
  const name=maskCommand(row.name,64);
  const record=async(outcome:TaskEvent['outcome'],detail:string)=>{
   this.event({at:this.now(),kind:'signal',summary:signal.label+' → '+name+' (PID '+pid+')'+(detail?' · '+detail:''),outcome});
   await this.options.audit?.('task_manager.signal',{pid,name,signal:signal.label,outcome}).catch(()=>{});
  };
  if(row.startIdentity!==input.data.startIdentity){await record('denied','다른 프로세스로 바뀜');throw new AppError('process_changed','같은 PID의 다른 프로세스입니다. 목록을 새로 고친 뒤 다시 선택하세요.',409);}
  const verdict=this.protection(row,context);
  if(verdict.level==='deny'){await record('denied',verdict.reasons[0]??'보호됨');throw new AppError('forbidden','보호된 프로세스에는 신호를 보낼 수 없습니다: '+verdict.reasons.join(', '),403);}
  if(verdict.level==='warn'&&input.data.acknowledgeRisk!==true)throw new AppError('risk_acknowledgement_required','위험을 확인해야 합니다: '+verdict.reasons.join(', '),409);
  try{(this.options.kill??process.kill)(pid,signal.number);}
  catch(error){
   const code=(error as NodeJS.ErrnoException).code;
   await record('error',code??'실패');
   if(code==='EPERM')throw new AppError('forbidden','이 프로세스에 신호를 보낼 권한이 없습니다.',403);
   if(code==='ESRCH')throw new AppError('not_found','프로세스가 이미 종료되었습니다.',404);
   throw new AppError('signal_failed','신호를 보내지 못했습니다.',500);
  }
  await record('ok','');
  this.processCache=undefined;
  return {pid,signal:signal.label,signalNumber:signal.number,outcome:'sent' as const};
 }

 // ---- launch ----
 async launch(body:unknown):Promise<TaskLaunch>{
  const input=TaskLaunchRequest.safeParse(body);
  if(!input.success)throw new AppError('invalid_input','실행 요청 형식이 올바르지 않습니다.',422);
  const {command,args,shell}=input.data,cwd=input.data.cwd?.trim()||homedir();
  if(!isAbsolute(cwd))throw new AppError('invalid_input','작업 폴더는 절대 경로여야 합니다.',422);
  if(!(await stat(cwd).then(info=>info.isDirectory(),()=>false)))throw new AppError('invalid_input','작업 폴더가 없거나 폴더가 아닙니다.',422);
  const file=shell?'/bin/sh':command,argv=shell?['-c',command,'sh',...args]:args;
  const label=maskCommand(shell?command+(args.length?' '+args.join(' '):''):[command,...args].join(' '),300);
  const env=Object.fromEntries(Object.entries({PATH:process.env.PATH??'/usr/bin:/bin:/usr/sbin:/sbin',HOME:homedir(),USER:safeUser(),LOGNAME:safeUser(),SHELL:process.env.SHELL,LANG:process.env.LANG??'C.UTF-8',TMPDIR:process.env.TMPDIR,TERM:'dumb'}).filter((entry):entry is [string,string]=>typeof entry[1]==='string'));
  const view:TaskLaunch={id:randomUUID(),pid:null,label,shell,cwd,startedAt:this.now(),exitedAt:null,exitCode:null,signal:null,running:false,output:'',truncated:false,error:null};
  const record:LaunchRecord={view,output:'',child:null};
  const executable=maskCommand(shell?'sh':command.split('/').pop()??command,64);
  let child:ChildProcess;
  try{child=(this.options.spawn??nodeSpawn)(file,argv,{cwd,env,stdio:['ignore','pipe','pipe'],detached:true,shell:false,windowsHide:true});}
  catch(error){
   const code=(error as NodeJS.ErrnoException).code;
   this.event({at:view.startedAt,kind:'launch',summary:executable+' · '+(code??'실패'),outcome:'error'});
   await this.options.audit?.('task_manager.launch',{executable,argCount:args.length,shell,pid:null,outcome:'error'}).catch(()=>{});
   throw new AppError('launch_failed',code==='EPERM'||code==='EACCES'?'실행 권한이 없습니다.':'실행하지 못했습니다.',422);
  }
  record.child=child;
  const append=(chunk:Buffer)=>{record.output+=chunk.toString('utf8');if(record.output.length>OUTPUT_LIMIT){record.output=record.output.slice(-OUTPUT_LIMIT);view.truncated=true;}};
  child.stdout?.on('data',append);child.stderr?.on('data',append);
  child.on('exit',(code,signal)=>{view.running=false;view.exitedAt=this.now();view.exitCode=code;view.signal=signal;record.child=null;});
  const started=await new Promise<boolean>(resolve=>{child.once('spawn',()=>resolve(true));child.once('error',error=>{view.error=(error as NodeJS.ErrnoException).code==='ENOENT'?'실행 파일을 찾을 수 없습니다.':(error as NodeJS.ErrnoException).code==='EACCES'?'실행 권한이 없습니다.':'실행하지 못했습니다.';resolve(false);});});
  if(started){view.pid=child.pid??null;view.running=view.exitedAt===null;child.unref();}
  this.launchRecords.unshift(record);
  for(const old of this.launchRecords.splice(MAX_LAUNCHES))old.child?.stdout?.destroy();
  this.event({at:view.startedAt,kind:'launch',summary:executable+(shell?' (셸)':'')+' · 인자 '+args.length+'개'+(view.pid?' · PID '+view.pid:'')+(view.error?' · '+view.error:''),outcome:started?'ok':'error'});
  await this.options.audit?.('task_manager.launch',{executable,argCount:args.length,shell,pid:view.pid,outcome:started?'ok':'error'}).catch(()=>{});
  this.processCache=undefined;
  if(!started)throw new AppError('launch_failed',view.error??'실행하지 못했습니다.',422);
  return this.launchView(record);
 }
 private launchView(record:LaunchRecord):TaskLaunch{return {...record.view,output:redactSecretText(record.output)};}
 launches():TaskLaunch[]{return this.launchRecords.map(record=>this.launchView(record));}

 // ---- events ----
 private event(event:TaskEvent){this.eventLog.unshift(event);this.eventLog.splice(MAX_EVENTS);}
 events():TaskEvent[]{return this.eventLog.map(event=>({...event}));}

 // ---- network ----
 network():Promise<TaskNetwork>{
  const at=this.now();
  if(this.networkCache&&at-this.networkCache.at<2500)return this.networkCache.value;
  const value=this.collectNetwork(at);this.networkCache={at,value};
  value.catch(()=>{if(this.networkCache?.value===value)this.networkCache=undefined;});
  return value;
 }
 private async connections():Promise<{rows:TaskConnection[];source:string}|null>{
  if(this.platform==='darwin'){
   const text=await this.run('/usr/sbin/lsof',['-nP','-i','-FpcuftPnT'],{timeoutMs:8000,maxBytes:16*1024*1024});
   return text===null?null:{rows:parseLsof(text),source:'lsof -nP -i'};
  }
  if(this.platform!=='linux')return null;
  for(const path of ['/usr/sbin/ss','/usr/bin/ss','/sbin/ss','/bin/ss']){
   if(!await this.fs.executable(path))continue;
   const text=await this.run(path,['-tunapH'],{timeoutMs:6000,maxBytes:16*1024*1024});
   if(text!==null)return {rows:parseSs(text),source:'ss -tunap'};
   break;
  }
  return this.procNet();
 }
 /** Linux without ss: /proc/net/* plus socket inodes of the processes this user may inspect. */
 private async procNet():Promise<{rows:TaskConnection[];source:string}|null>{
  const tables=await Promise.all(([['tcp','ipv4'],['tcp6','ipv6'],['udp','ipv4'],['udp6','ipv6']] as const).map(([file,family])=>this.fs.read('/proc/net/'+file).then(text=>parseProcNet(text,file.startsWith('tcp')?'tcp':'udp',family),()=>[])));
  const rows=tables.flat();
  if(!rows.length)return null;
  const owners=new Map<string,{pid:number;name:string}>();
  const pids=(await this.fs.list('/proc').catch(()=>[])).filter(name=>/^[1-9]\d{0,9}$/.test(name)).slice(0,MAX_PROCESSES);
  for(const pid of pids){
   const fds=await this.fs.list('/proc/'+pid+'/fd').catch(()=>null);if(!fds)continue;
   let name:string|null=null;
   for(const fd of fds.slice(0,4096)){
    const link=await this.fs.link('/proc/'+pid+'/fd/'+fd).catch(()=>'');const inode=/^socket:\[(\d+)\]$/.exec(link)?.[1];
    if(!inode)continue;
    name??=await this.fs.read('/proc/'+pid+'/comm').then(text=>text.trim(),()=>'?');
    if(!owners.has(inode))owners.set(inode,{pid:Number(pid),name});
   }
  }
  return {source:'/proc/net',rows:rows.map(({inode,...row})=>{const owner=owners.get(inode);return owner?{...row,pid:owner.pid,process:owner.name}:row;})};
 }
 private async collectNetwork(at:number):Promise<TaskNetwork>{
  const read=await this.connections();
  const rows=(read?.rows??[]).map(row=>({...row,process:row.process===null?null:maskCommand(row.process,128)}));
  if(read)this.tracker.record(rows,at);
  return {sampledAt:at,source:read?.source??'none',connections:rows.slice(0,MAX_CONNECTIONS),truncated:rows.length>MAX_CONNECTIONS,error:read?null:'연결 목록을 읽지 못했습니다.',remotes:this.withHostnames(this.tracker.list(at)),retentionHours:REMOTE_RETENTION_MS/3600_000};
 }
 private withHostnames(remotes:TaskRemoteHost[]){return remotes.map(entry=>({...entry,hostname:this.hostnames.get(entry.address)?.names[0]??entry.hostname}));}
 /** Optional reverse DNS for one address the owner asked about: one query, 2 s, cached for an hour. No geolocation service is called. */
 async reverseDns(body:unknown){
  const input=TaskReverseDnsRequest.safeParse(body);
  if(!input.success)throw new AppError('invalid_input','IP 주소가 올바르지 않습니다.',422);
  const address=input.data.address,cached=this.hostnames.get(address);
  if(cached&&this.now()-cached.at<3600_000)return {address,hostnames:cached.names,error:null};
  const lookup=this.options.reverse??((value:string)=>{const resolver=new Resolver({timeout:2000,tries:1});return resolver.reverse(value);});
  const timeout=new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('timeout')),3000).unref());
  try{
   const names=(await Promise.race([lookup(address),timeout])).filter(name=>/^[A-Za-z0-9.-]{1,253}$/.test(name)).slice(0,5);
   this.hostnames.set(address,{at:this.now(),names});this.tracker.setHostname(address,names[0]??null);
   return {address,hostnames:names,error:null};
  }catch(error){
   const code=(error as NodeJS.ErrnoException).code;
   return {address,hostnames:[],error:code==='ENOTFOUND'?'역방향 DNS 기록이 없습니다.':(error as Error).message==='timeout'||code==='ETIMEOUT'?'시간 초과':'조회하지 못했습니다.'};
  }
 }

 // ---- resources ----
 resources():Promise<TaskResources>{
  const at=this.now();
  if(this.resourceCache&&at-this.resourceCache.at<900)return this.resourceCache.value;
  const value=this.collectResources(at);this.resourceCache={at,value};
  value.catch(()=>{if(this.resourceCache?.value===value)this.resourceCache=undefined;});
  return value;
 }
 private coreUsage(){
  const list=(this.options.cpus??nodeCpus)(),current=list.map(core=>({...core.times})),previous=this.previousCores;this.previousCores=current;
  return {model:list[0]?.model?.trim()||null,cores:current.map((now,index)=>{
   const before=previous?.[index];
   if(!before||previous!.length!==current.length)return {userPercent:null,systemPercent:null};
   const user=now.user+now.nice-before.user-before.nice,sys=now.sys+now.irq-before.sys-before.irq,idle=now.idle-before.idle,total=user+sys+idle;
   return total>0&&user>=0&&sys>=0&&idle>=0?{userPercent:user/total*100,systemPercent:sys/total*100}:{userPercent:null,systemPercent:null};
  })};
 }
 private async memory():Promise<TaskResources['memory']>{
  const totalBytes=totalmem();
  if(this.platform==='darwin'){
   const [swap,vm]=await Promise.all([this.run('/usr/sbin/sysctl',['-n','vm.swapusage'],{timeoutMs:2000,maxBytes:4096}),this.run('/usr/bin/vm_stat',[],{timeoutMs:2000,maxBytes:65536})]);
   return {totalBytes,swap:swap===null?null:parseSwapUsage(swap),details:vm===null?[]:parseVmStat(vm)};
  }
  if(this.platform==='linux'){
   const info=await this.fs.read('/proc/meminfo').then(parseMeminfo,()=>new Map<string,number>());
   const swapTotal=info.get('SwapTotal'),swapFree=info.get('SwapFree');
   const labels:[string,string][]=[['MemAvailable','사용 가능(추정)'],['MemFree','여유'],['Cached','파일 캐시'],['Buffers','버퍼'],['SReclaimable','회수 가능 슬랩'],['Shmem','공유 메모리'],['AnonPages','앱 메모리(익명)'],['Unevictable','회수 불가'],['Dirty','기록 대기(dirty)'],['Zswap','압축(zswap)']];
   return {totalBytes,swap:swapTotal===undefined||swapFree===undefined?null:{totalBytes:swapTotal,usedBytes:Math.max(0,swapTotal-swapFree)},details:labels.flatMap(([key,label])=>info.has(key)?[{label,bytes:info.get(key)!}]:[])};
  }
  return {totalBytes,swap:null,details:[]};
 }
 private async gpus():Promise<{gpus:TaskGpu[];note:string|null}>{
  if(this.platform==='darwin'){
   const text=await this.run('/usr/sbin/ioreg',['-r','-d','1','-w','0','-c','IOAccelerator'],{timeoutMs:3000,maxBytes:2*1024*1024});
   const gpus=text===null?[]:parseIoregGpu(text);
   return {gpus,note:gpus.length?'Apple GPU는 통합 메모리를 쓰므로 GPU 전용 메모리 총량은 없습니다. 메모리 값은 드라이버가 사용 중인 시스템 메모리입니다.':'GPU 통계를 읽지 못했습니다(알 수 없음).'};
  }
  if(this.platform==='linux'){
   for(const path of ['/usr/bin/nvidia-smi','/bin/nvidia-smi']){
    if(!await this.fs.executable(path))continue;
    const text=await this.run(path,['--query-gpu=name,utilization.gpu,memory.used,memory.total','--format=csv,noheader,nounits'],{timeoutMs:4000,maxBytes:65536});
    const gpus=text===null?[]:parseNvidiaSmi(text);if(gpus.length)return {gpus,note:null};
   }
   const cards=(await this.fs.list('/sys/class/drm').catch(()=>[] as string[])).filter(name=>/^card\d+$/.test(name)).slice(0,8),gpus:TaskGpu[]=[];
   for(const card of cards){
    const base='/sys/class/drm/'+card+'/device/',read=(file:string)=>this.fs.read(base+file).then(text=>text.trim(),()=>null);
    const [busy,used,total]=await Promise.all([read('gpu_busy_percent'),read('mem_info_vram_used'),read('mem_info_vram_total')]);
    if(busy===null&&used===null)continue;
    gpus.push({name:card,usagePercent:busy!==null&&/^\d+$/.test(busy)?Math.min(100,Number(busy)):null,memoryUsedBytes:used!==null&&/^\d+$/.test(used)?Number(used):null,memoryTotalBytes:total!==null&&/^\d+$/.test(total)?Number(total):null,source:'sysfs'});
   }
   return {gpus,note:gpus.length?null:'이 시스템의 GPU 사용률을 읽을 드라이버 인터페이스가 없습니다(알 수 없음). NVIDIA는 nvidia-smi, AMD는 amdgpu sysfs가 필요합니다.'};
  }
  return {gpus:[],note:'알 수 없음'};
 }
 private async volumes(){
  const path=this.platform==='darwin'?'/bin/df':await this.fs.executable('/usr/bin/df')?'/usr/bin/df':'/bin/df';
  const text=await this.run(path,['-kP'],{timeoutMs:3000,maxBytes:1024*1024});
  return text===null?[]:parseDf(text).slice(0,64);
 }
 private async diskIo(at:number):Promise<TaskResources['diskIo']>{
  let devices:{name:string;readBytes:number;writtenBytes:number;readOps:number;writeOps:number}[];
  if(this.platform==='darwin'){const text=await this.run('/usr/sbin/ioreg',['-r','-c','IOBlockStorageDriver','-w','0','-d','1'],{timeoutMs:3000,maxBytes:2*1024*1024});devices=text===null?[]:parseIoregStorage(text);}
  else if(this.platform==='linux'){
   const [text,blocks]=await Promise.all([this.fs.read('/proc/diskstats').catch(()=>''),this.fs.list('/sys/block').catch(()=>null)]);
   const whole=blocks?new Set(blocks):null;
   devices=parseDiskstats(text).filter(device=>!whole||whole.has(device.name));
  }else devices=[];
  if(!devices.length)return null;
  const previous=this.previousDisk;this.previousDisk={at,devices:new Map(devices.map(device=>[device.name,device]))};
  const seconds=previous?(at-previous.at)/1000:0;
  const rate=(now:number,before:number|undefined)=>before===undefined||seconds<=0||now<before?null:(now-before)/seconds;
  let read:number|null=0,written:number|null=0,readOps:number|null=0,writeOps:number|null=0;
  const rows=devices.map(device=>{
   const before=previous?.devices.get(device.name);
   const r=rate(device.readBytes,before?.readBytes),w=rate(device.writtenBytes,before?.writtenBytes),ro=rate(device.readOps,before?.readOps),wo=rate(device.writeOps,before?.writeOps);
   read=read===null||r===null?null:read+r;written=written===null||w===null?null:written+w;readOps=readOps===null||ro===null?null:readOps+ro;writeOps=writeOps===null||wo===null?null:writeOps+wo;
   return {name:device.name,readBytesPerSecond:r,writtenBytesPerSecond:w};
  });
  return {readBytesPerSecond:read,writtenBytesPerSecond:written,readOpsPerSecond:readOps,writeOpsPerSecond:writeOps,devices:rows.slice(0,32)};
 }
 private async interfaces(at:number):Promise<TaskResources['interfaces']>{
  let counters=new Map<string,{up:boolean;receivedBytes:number|null;sentBytes:number|null}>();
  if(this.platform==='darwin'){const text=await this.run('/usr/sbin/netstat',['-ibn'],{timeoutMs:3000,maxBytes:2*1024*1024});if(text)counters=parseNetstatInterfaces(text);}
  else if(this.platform==='linux'){const text=await this.fs.read('/proc/net/dev').catch(()=>null);if(text)counters=parseProcNetDev(text);}
  const addresses=networkInterfaces(),previous=this.previousInterfaces;
  this.previousInterfaces={at,counters:new Map([...counters].map(([name,value])=>[name,{receivedBytes:value.receivedBytes,sentBytes:value.sentBytes}]))};
  const seconds=previous?(at-previous.at)/1000:0;
  const rate=(now:number|null,before:number|null|undefined)=>now===null||before===null||before===undefined||seconds<=0||now<before?null:(now-before)/seconds;
  const names=[...new Set([...counters.keys(),...Object.keys(addresses)])].slice(0,64);
  return names.map(name=>{
   const counter=counters.get(name),before=previous?.counters.get(name);
   return {name,up:counter?.up??true,addresses:(addresses[name]??[]).map(entry=>entry.address).slice(0,16),receivedBytes:counter?.receivedBytes??null,sentBytes:counter?.sentBytes??null,
    receivedBytesPerSecond:rate(counter?.receivedBytes??null,before?.receivedBytes),sentBytesPerSecond:rate(counter?.sentBytes??null,before?.sentBytes)};
  });
 }
 private async collectResources(at:number):Promise<TaskResources>{
  const cpu=this.coreUsage();
  const [memory,gpu,volumes,diskIo,interfaces]=await Promise.all([this.memory(),this.gpus(),this.volumes(),this.diskIo(at),this.interfaces(at)]);
  return {sampledAt:at,platform:this.platform,cpu,memory,gpus:gpu.gpus,gpuNote:gpu.note,volumes,diskIo,interfaces};
 }
}
function safeUser(){try{return userInfo().username;}catch{return undefined;}}
