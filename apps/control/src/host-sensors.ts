import {execFile} from 'node:child_process';
import {readFile,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {linuxPressureLevel,parseLinuxMeminfo,parseLinuxPressure} from './host-memory-admission.ts';

const counter=z.string().regex(/^\d{1,20}$/).refine(value=>BigInt(value)<=18446744073709551615n);
const NetworkCounters=z.object({
 sampledAtNanoseconds:counter,
 interfaces:z.array(z.object({index:z.number().int().positive().max(65535),receivedBytes:counter,sentBytes:counter}).strict()).min(1).max(64),
}).strict().refine(value=>new Set(value.interfaces.map(row=>row.index)).size===value.interfaces.length).transform(value=>({...value,interfaces:value.interfaces.sort((a,b)=>a.index-b.index)}));
const VolumeCapacity=z.object({availableImportantBytes:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict();
const ProcessCounters=z.object({
 sampledAtNanoseconds:counter,
 rows:z.array(z.object({
  pid:z.number().int().positive(),name:z.string().min(1).max(256),startIdentity:counter,
  cpuNanoseconds:counter,rssBytes:z.number().int().nonnegative().safe(),diskReadBytes:counter,diskWrittenBytes:counter,
  threadCount:z.number().int().nonnegative().safe().nullable().default(null),user:z.string().min(1).max(256).nullable().default(null),
  network:z.object({sampledAtNanoseconds:counter,receivedBytes:counter,sentBytes:counter,receivedPackets:counter.nullable().default(null),sentPackets:counter.nullable().default(null)}).strict().nullable().optional(),
 }).strict()).max(4096),
 omittedCount:z.number().int().nonnegative(),
}).strict().refine(value=>new Set(value.rows.map(row=>row.pid)).size===value.rows.length);
/** One neural accelerator as a sensor reports it: identity plus raw cumulative counters (Control derives rates). */
const RawAccelerator=z.object({
 kind:z.enum(['ane','intel-npu','amd-xdna','npu']),name:z.string().min(1).max(64),
 model:z.string().min(1).max(64).nullable().default(null),driver:z.string().min(1).max(64).nullable().default(null),
 cores:z.number().int().positive().max(1024).nullable().default(null),powered:z.boolean().nullable().default(null),
 sampledAtNanoseconds:counter.nullable().default(null),
 energyNanojoules:counter.nullable().default(null),energySource:z.enum(['pmp','energy-model']).nullable().default(null),
 busyMicroseconds:counter.nullable().default(null),
}).strict();
const RawAccelerators=z.array(RawAccelerator).max(16);
export type RawAccelerators=z.infer<typeof RawAccelerators>;
export interface HostSensors {
 gpu:SystemMetrics['host']['gpu'];
 /** null: the sensor did not report accelerators (an older helper, or none probed); []: none present. */
 accelerators:RawAccelerators|null;
 network:z.infer<typeof NetworkCounters>|null;
 power:SystemMetrics['host']['power'];
 memoryBreakdown:SystemMetrics['host']['memory']['breakdown'];
 volumeCapacity:z.infer<typeof VolumeCapacity>|null;
 memoryPressure:SystemMetrics['host']['memoryPressure'];
 processes:z.infer<typeof ProcessCounters>|null;
}

/** Invalid individual sensors do not hide otherwise valid independent readings. */
export function parseHostSensors(value:unknown):HostSensors|null {
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const raw=value as Record<string,unknown>;
 const gpu=SystemMetrics.shape.host.shape.gpu.safeParse(raw.gpu),network=NetworkCounters.nullable().safeParse(raw.network),power=SystemMetrics.shape.host.shape.power.safeParse(raw.power),memory=SystemMetrics.shape.host.shape.memory.shape.breakdown.safeParse(raw.memoryBreakdown),volumeCapacity=VolumeCapacity.nullable().safeParse(raw.volumeCapacity);
 const pressure=SystemMetrics.shape.host.shape.memoryPressure.safeParse(raw.memoryPressure),processes=ProcessCounters.nullable().safeParse(raw.processes);
 const accelerators=raw.accelerators===undefined?null:RawAccelerators.safeParse(raw.accelerators);
 return {gpu:gpu.success?gpu.data:null,accelerators:accelerators?.success?accelerators.data:null,network:network.success?network.data:null,power:power.success?power.data:null,memoryBreakdown:memory.success?memory.data:null,volumeCapacity:volumeCapacity.success?volumeCapacity.data:null,memoryPressure:pressure.success?pressure.data:null,processes:processes.success?processes.data:null};
}

const executable=fileURLToPath(new URL('../../../.build/metrics/host-sensors',import.meta.url));
/** Fixed repo-owned executable, no shell or inherited environment/commands. */
function runSensor(executablePath:string,args:string[],signal:AbortSignal):Promise<string|null> {
 const {promise,resolve}=Promise.withResolvers<string|null>();
 execFile(executablePath,args,{encoding:'utf8',timeout:1800,maxBuffer:2*1024*1024,killSignal:'SIGKILL',signal,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',LC_ALL:'C'}},(error,stdout)=>resolve(error?null:stdout));
 return promise;
}
function jsonSensor(stdout:string|null):Record<string,unknown>|null {
 if(stdout===null)return null;
 try{const value:unknown=JSON.parse(stdout);return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;}catch{return null;}
}
type ProcessNetworkCounters={receivedBytes:string;sentBytes:string;receivedPackets:string|null;sentPackets:string|null};
/** Parse requested header positions, never retain nettop's process labels or endpoints. */
export function parseProcessNetwork(stdout:string):Map<number,ProcessNetworkCounters>|null {
 if(stdout.length>2*1024*1024)return null;
 const lines=stdout.trim().split(/\r?\n/);
 if(lines.length>4097)return null;
 const header=lines.shift()?.split(',');
 if(!header||header.shift()!==''||header.pop()!=='')return null;
 const fields={bytes_in:'receivedBytes',bytes_out:'sentBytes',packets_in:'receivedPackets',packets_out:'sentPackets'} as const;
 if(header.length<2||header.length>4||new Set(header).size!==header.length||!header.includes('bytes_in')||!header.includes('bytes_out')||header.some(field=>!Object.hasOwn(fields,field)))return null;
 const result=new Map<number,ProcessNetworkCounters>();
 for(const line of lines){
  const match=/^.*\.(\d+),((?:\d{1,20},){2,4})$/.exec(line);
  if(!match)return null;
  const cells=match[2]!.slice(0,-1).split(',');
  if(cells.length!==header.length)return null;
  const pid=Number(match[1]);
  if(!Number.isSafeInteger(pid)||pid<=0||result.has(pid)||cells.some(value=>!counter.safeParse(value).success))return null;
  const values:ProcessNetworkCounters={receivedBytes:'0',sentBytes:'0',receivedPackets:null,sentPackets:null};
  for(let i=0;i<header.length;i++)values[fields[header[i] as keyof typeof fields]]=cells[i]!;
  result.set(pid,values);
 }
 return result;
}
/** Fixed binaries and arguments only; bracket nettop with native PID/start identities. Linux reads /proc and /sys in-process. */
export async function collectHostSensors(signal:AbortSignal,volumePath:string,run:typeof runSensor=runSensor,platform:NodeJS.Platform=process.platform):Promise<unknown> {
 if(platform==='linux')return collectLinuxHostSensors(signal);
 if(platform!=='darwin'||process.arch!=='arm64')return null;
 const started=performance.now(),initial=jsonSensor(await run(executable,[volumePath],signal));
 if(!initial||signal.aborted)return initial;
 const before=ProcessCounters.safeParse(initial.processes);
 if(!before.success)return initial;
 // Optional attribution must finish inside the original probe budget. In
 // particular, a slow nettop must not discard already completed host sensors.
 // Keep 200ms clear of the service's 2s outer deadline and kill optional children.
 const remaining=1800-(performance.now()-started);
 if(remaining<=0)return initial;
 const optional=new AbortController(),optionalSignal=AbortSignal.any([signal,optional.signal]);
 const fallback=Promise.withResolvers<unknown>();
 const timer=setTimeout(()=>{optional.abort();fallback.resolve(initial);},remaining);
 const enriched=(async()=>{
  const networkText=await run('/usr/bin/nettop',['-P','-L','1','-n','-x','-J','bytes_in,bytes_out,packets_in,packets_out'],optionalSignal);
  const networkAt=process.hrtime.bigint().toString(),network=networkText===null?null:parseProcessNetwork(networkText);
  if(!network||optionalSignal.aborted)return initial;
  const after=ProcessCounters.safeParse(jsonSensor(await run(executable,['--processes-only'],optionalSignal))?.processes);
  if(!after.success||optionalSignal.aborted)return initial;
  const identities=new Map(before.data.rows.map(row=>[row.pid,row.startIdentity]));
  return {...initial,processes:{...after.data,rows:after.data.rows.map(row=>({...row,network:identities.get(row.pid)===row.startIdentity&&network.has(row.pid)?{...network.get(row.pid)!,sampledAtNanoseconds:networkAt}:null}))}};
 })().catch(()=>initial);
 try{return await Promise.race([enriched,fallback.promise]);}
 finally{clearTimeout(timer);}
}

export function networkRate(previous:HostSensors['network']|undefined,current:HostSensors['network']):SystemMetrics['host']['network'] {
 if(!previous||!current||previous.interfaces.length!==current.interfaces.length)return null;
 const elapsed=BigInt(current.sampledAtNanoseconds)-BigInt(previous.sampledAtNanoseconds);
 if(elapsed<=0n)return null;
 let received=0n,sent=0n;
 for(let i=0;i<current.interfaces.length;i++){
  const before=previous.interfaces[i],after=current.interfaces[i];
  if(before.index!==after.index)return null;
  const receivedDelta=BigInt(after.receivedBytes)-BigInt(before.receivedBytes),sentDelta=BigInt(after.sentBytes)-BigInt(before.sentBytes);
  // Validate every interface separately: another busy interface cannot mask a reset.
  if(receivedDelta<0n||sentDelta<0n)return null;
  received+=receivedDelta;sent+=sentDelta;
 }
 const seconds=Number(elapsed)/1e9,receivedBytesPerSecond=Number(received)/seconds,sentBytesPerSecond=Number(sent)/seconds;
 if(!Number.isFinite(receivedBytesPerSecond)||!Number.isFinite(sentBytesPerSecond))return null;
 return {receivedBytesPerSecond,sentBytesPerSecond,interfaceCount:current.interfaces.length};
}

/** Above this draw (or busy share) an accelerator counts as working rather than idle; counters resolve ~0.2 mW over 5 s. */
const activeWatts=0.01,activePercent=1;
/**
 * Watts from two energy counters (nJ per ns = W) and busy % from two busy-time counters, matched by position, kind and
 * name. A first sample, a different counter source or a counter that went backwards gives null, never a guess; a block
 * the driver reports power-gated draws 0 W.
 */
export function acceleratorRates(previous:RawAccelerators|null|undefined,current:RawAccelerators|null):SystemMetrics['host']['accelerators'] {
 if(!current)return null;
 return current.map((row,index)=>{
  const before=previous?.[index],same=before?.kind===row.kind&&before.name===row.name?before:undefined;
  let powerWatts:number|null=null,usagePercent:number|null=null,reset=false;
  const elapsed=row.sampledAtNanoseconds!==null&&same?.sampledAtNanoseconds!=null?BigInt(row.sampledAtNanoseconds)-BigInt(same.sampledAtNanoseconds):0n;
  if(row.energyNanojoules!==null&&same?.energyNanojoules!=null&&same.energySource===row.energySource&&elapsed>0n){
   const delta=BigInt(row.energyNanojoules)-BigInt(same.energyNanojoules);
   if(delta<0n)reset=true;else{const watts=Number(delta)/Number(elapsed);if(Number.isFinite(watts))powerWatts=watts;}
  }
  if(row.busyMicroseconds!==null&&same?.busyMicroseconds!=null&&elapsed>0n){
   const delta=BigInt(row.busyMicroseconds)-BigInt(same.busyMicroseconds);
   if(delta<0n)reset=true;else{const share=Number(delta)*1000/Number(elapsed)*100;if(Number.isFinite(share))usagePercent=Math.min(100,share);}
  }
  if(powerWatts===null&&row.powered===false)powerWatts=0;
  const counted=row.energyNanojoules!==null||row.busyMicroseconds!==null;
  const unavailable=powerWatts!==null||usagePercent!==null?null:reset?'counter_reset':counted?'warming_up':'no_counter';
  const state=powerWatts!==null&&powerWatts>=activeWatts||usagePercent!==null&&usagePercent>=activePercent?'active':row.powered===false?'off':powerWatts!==null||usagePercent!==null||row.powered===true?'idle':null;
  const source=row.energySource==='pmp'?'ioreport-pmp':row.energySource==='energy-model'?'ioreport-energy-model':row.busyMicroseconds!==null?'sysfs-busy-time':row.powered!==null?'power-state':'presence';
  return {kind:row.kind,name:row.name,model:row.model,driver:row.driver,cores:row.cores,powerWatts,usagePercent,state,source,unavailable};
 });
}

/** Preserve integer precision before converting nanoseconds into fractional seconds. */
function secondsFromNanoseconds(value:bigint):number {
 return Number(value/1000000000n)+Number(value%1000000000n)/1e9;
}
function safeCounter(value:string|null):number|null {
 if(value===null)return null;
 const integer=BigInt(value);
 return integer<=BigInt(Number.MAX_SAFE_INTEGER)?Number(integer):null;
}
/** Percent uses one logical core = 100%, like Activity Monitor; never PID-only baselines. */
export function processRates(previous:HostSensors['processes']|undefined,current:HostSensors['processes']):SystemMetrics['host']['processes'] {
 if(!current)return null;
 const prior=new Map(previous?.rows.map(row=>[row.pid,row])??[]);
 const seconds=previous?secondsFromNanoseconds(BigInt(current.sampledAtNanoseconds)-BigInt(previous.sampledAtNanoseconds)):0;
 return {omittedCount:current.omittedCount,rows:current.rows.map(row=>{
  const before=prior.get(row.pid),same=before?.startIdentity===row.startIdentity;
  const rate=(now:string,old:string|undefined,elapsed=seconds)=>{
   if(!same||old===undefined||elapsed<=0)return null;
   const delta=BigInt(now)-BigInt(old);
   if(delta<0n||delta>BigInt(Number.MAX_SAFE_INTEGER))return null;
   const value=Number(delta)/elapsed;
   return Number.isFinite(value)?value:null;
  };
  const cpu=rate(row.cpuNanoseconds,before?.cpuNanoseconds),read=rate(row.diskReadBytes,before?.diskReadBytes),written=rate(row.diskWrittenBytes,before?.diskWrittenBytes);
  const networkSeconds=row.network&&before?.network?secondsFromNanoseconds(BigInt(row.network.sampledAtNanoseconds)-BigInt(before.network.sampledAtNanoseconds)):0;
  const rx=row.network?rate(row.network.receivedBytes,before?.network?.receivedBytes,networkSeconds):null,tx=row.network?rate(row.network.sentBytes,before?.network?.sentBytes,networkSeconds):null;
  const packetsReset=row.network&&before?.network&&(
   row.network.receivedPackets!==null&&before.network.receivedPackets!==null&&BigInt(row.network.receivedPackets)<BigInt(before.network.receivedPackets)||
   row.network.sentPackets!==null&&before.network.sentPackets!==null&&BigInt(row.network.sentPackets)<BigInt(before.network.sentPackets)
  );
  return {
   pid:row.pid,name:row.name,rssBytes:row.rssBytes,cpuPercent:cpu===null?null:cpu/1e7,
   cpuTimeSeconds:secondsFromNanoseconds(BigInt(row.cpuNanoseconds)),threadCount:row.threadCount,user:row.user,
   diskTotals:{readBytes:safeCounter(row.diskReadBytes),writtenBytes:safeCounter(row.diskWrittenBytes)},
   networkTotals:row.network?{receivedBytes:safeCounter(row.network.receivedBytes),sentBytes:safeCounter(row.network.sentBytes),receivedPackets:safeCounter(row.network.receivedPackets),sentPackets:safeCounter(row.network.sentPackets)}:null,
   disk:read===null||written===null?null:{readBytesPerSecond:read,writtenBytesPerSecond:written},
   network:packetsReset||rx===null||tx===null?null:{receivedBytesPerSecond:rx,sentBytesPerSecond:tx},
  };
 })};
}

/*
 * Linux host sensors (roadmap 3a): the same JSON the macOS helper prints, read from /proc and /sys without another process.
 * - network: physical links only, like the helper's enN filter — an entry of /sys/class/net with a `device` link, type 1
 *   (Ethernet/Wi-Fi), operstate up; loopback, bridges, veth, tun and VPN links have no device and are left out.
 * - memoryBreakdown: free = MemFree, cached = Buffers + Cached + SReclaimable − Shmem (file-backed, reclaimable), available =
 *   free + cached, used = total − available; wired = Unevictable, compressed = Zswap (both clamped into used).
 * - memoryPressure: host-memory-admission's MemAvailable/PSI levels as normal/warning/critical.
 * - processes: /proc/<pid>/stat (CPU in USER_HZ = 100 ticks/s, the fixed Linux user ABI value, thread count, start time as
 *   identity), status (VmRSS, effective UID) and io (read/write bytes). A process whose io is not readable (another user's,
 *   without CAP_SYS_PTRACE) or that changed identity while being read is counted in omittedCount, as on macOS.
 * - accelerators: compute accelerators of the DRM accel subsystem (/sys/class/accel/accelN), named by the bound driver from
 *   device/uevent (intel_vpu = Intel NPU, amdxdna = AMD XDNA, others by name). Intel NPU's cumulative busy time
 *   (device/npu_busy_time_us, Linux 6.11+) gives usage; others report presence only. Without accel devices, a devfreq
 *   node named *npu* (vendor Rockchip kernels) is reported as present. [] when none.
 * - gpu, power and volumeCapacity are not measured on Linux (null).
 */
export interface LinuxSensorReader {read(path:string):Promise<string>;list(path:string):Promise<string[]>;now():bigint}
const procReader:LinuxSensorReader={read:path=>readFile(path,'utf8'),list:path=>readdir(path),now:()=>process.hrtime.bigint()};
const USER_HZ=100n,MAX_PROCESSES=4096;
const safe=(value:bigint)=>value>=0n&&value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):null;
async function linuxNetwork(reader:LinuxSensorReader){
 const names=(await reader.list('/sys/class/net').catch(()=>[] as string[])).filter(name=>/^[A-Za-z0-9_.:-]{1,15}$/.test(name)).sort();
 const interfaces:{index:number;receivedBytes:string;sentBytes:string}[]=[];
 for(const name of names){
  const base='/sys/class/net/'+name+'/';
  try{
   await reader.list(base+'device');
   const [type,state,index,rx,tx]=await Promise.all(['type','operstate','ifindex','statistics/rx_bytes','statistics/tx_bytes'].map(file=>reader.read(base+file).then(text=>text.trim())));
   if(type!=='1'||state!=='up'||!/^\d{1,5}$/.test(index!)||!counter.safeParse(rx).success||!counter.safeParse(tx).success)continue;
   interfaces.push({index:Number(index),receivedBytes:rx!,sentBytes:tx!});
  }catch{continue;}
 }
 return interfaces.length?{sampledAtNanoseconds:reader.now().toString(),interfaces:interfaces.slice(0,64)}:null;
}
function linuxBreakdown(meminfo:string){
 const memory=parseLinuxMeminfo(meminfo);if(!memory)return null;
 const cached=Math.max(0,Math.min(memory.totalBytes-memory.freeBytes,memory.buffersBytes+memory.cachedBytes+memory.reclaimableBytes-memory.sharedBytes));
 const available=memory.freeBytes+cached,used=Math.max(0,memory.totalBytes-available),wired=Math.min(memory.unevictableBytes,used),compressed=Math.min(memory.zswapBytes,used-wired);
 return {usedBytes:used,availableBytes:available,cachedBytes:cached,freeBytes:memory.freeBytes,wiredBytes:wired,compressedBytes:compressed};
}
/** `pid (comm) state …`: comm may hold spaces and parentheses, so the fields start after the last ')'. */
export function parseLinuxProcStat(text:string):{name:string;cpuTicks:bigint;threads:number;start:string}|null{
 const open=text.indexOf('('),close=text.lastIndexOf(')');
 if(open<0||close<open)return null;
 const name=text.slice(open+1,close),fields=text.slice(close+2).trim().split(/\s+/);
 const utime=fields[11],stime=fields[12],threads=fields[17],start=fields[19];
 if(!name||name.length>256||![utime,stime,threads,start].every(value=>value!==undefined&&/^\d{1,20}$/.test(value)))return null;
 return {name,cpuTicks:BigInt(utime!)+BigInt(stime!),threads:Number(threads),start:start!};
}
async function linuxProcess(reader:LinuxSensorReader,pid:number){
 const base='/proc/'+pid+'/';
 try{
  const stat=parseLinuxProcStat(await reader.read(base+'stat'));if(!stat)return null;
  const [status,io]=await Promise.all([reader.read(base+'status'),reader.read(base+'io')]);
  const rss=/^VmRSS:\s+(\d+) kB$/m.exec(status),uid=/^Uid:\s+\d+\s+(\d+)\s/m.exec(status),read=/^read_bytes:\s+(\d+)$/m.exec(io),written=/^write_bytes:\s+(\d+)$/m.exec(io);
  if(!uid||!read||!written)return null;
  // Bracket the reads with the start time so a recycled PID cannot mix two processes.
  const after=parseLinuxProcStat(await reader.read(base+'stat'));if(after?.start!==stat.start)return null;
  const rssBytes=safe(BigInt(rss?.[1]??'0')*1024n);if(rssBytes===null)return null;
  return {pid,name:stat.name,startIdentity:stat.start,cpuNanoseconds:(stat.cpuTicks*(1_000_000_000n/USER_HZ)).toString(),rssBytes,diskReadBytes:read[1]!,diskWrittenBytes:written[1]!,threadCount:stat.threads,user:'UID '+uid[1]};
 }catch{return null;}
}
async function linuxProcesses(reader:LinuxSensorReader,signal:AbortSignal){
 const pids=(await reader.list('/proc').catch(()=>null))?.filter(name=>/^[1-9]\d{0,9}$/.test(name)).map(Number).sort((a,b)=>a-b);
 if(!pids)return null;
 const sampledAtNanoseconds=reader.now().toString(),rows:NonNullable<Awaited<ReturnType<typeof linuxProcess>>>[]=[];let omitted=Math.max(0,pids.length-MAX_PROCESSES);
 const wanted=pids.slice(0,MAX_PROCESSES);
 for(let at=0;at<wanted.length;at+=64){
  if(signal.aborted)return null;
  for(const row of await Promise.all(wanted.slice(at,at+64).map(pid=>linuxProcess(reader,pid))))if(row)rows.push(row);else omitted++;
 }
 return {sampledAtNanoseconds,rows,omittedCount:omitted};
}
const acceleratorDrivers:Record<string,{kind:RawAccelerators[number]['kind'];name:string}>={
 intel_vpu:{kind:'intel-npu',name:'Intel NPU'},amdxdna:{kind:'amd-xdna',name:'AMD XDNA NPU'},
 rocket:{kind:'npu',name:'Rockchip NPU'},ethosu:{kind:'npu',name:'Arm Ethos-U NPU'},qaic:{kind:'npu',name:'Qualcomm Cloud AI'},habanalabs:{kind:'npu',name:'Intel Gaudi'},
};
const sysfsName=(value:string|undefined)=>value!==undefined&&/^[A-Za-z0-9_.:-]{1,64}$/.test(value)?value:null;
export async function linuxAccelerators(reader:LinuxSensorReader):Promise<RawAccelerators>{
 const names=(await reader.list('/sys/class/accel').catch(()=>[] as string[])).filter(name=>/^accel\d{1,4}$/.test(name)).sort((a,b)=>Number(a.slice(5))-Number(b.slice(5))).slice(0,16);
 const rows:RawAccelerators=[];
 for(const name of names){
  const base='/sys/class/accel/'+name+'/device/';
  const uevent=await reader.read(base+'uevent').catch(()=>null);
  const driver=sysfsName(uevent===null?undefined:/^DRIVER=(.+)$/m.exec(uevent)?.[1]);
  const known=driver?acceleratorDrivers[driver]:undefined;
  let busyMicroseconds:string|null=null,sampledAtNanoseconds:string|null=null;
  if(known?.kind==='intel-npu'){
   const busy=(await reader.read(base+'npu_busy_time_us').catch(()=>null))?.trim();
   if(busy!==undefined&&counter.safeParse(busy).success){busyMicroseconds=busy;sampledAtNanoseconds=reader.now().toString();}
  }
  rows.push({kind:known?.kind??'npu',name:known?.name??'NPU',model:null,driver,cores:null,powered:null,sampledAtNanoseconds,energyNanojoules:null,energySource:null,busyMicroseconds});
 }
 if(rows.length)return rows;
 const devfreq=(await reader.list('/sys/class/devfreq').catch(()=>[] as string[])).filter(entry=>/npu/i.test(entry)&&sysfsName(entry)).sort().slice(0,4);
 return devfreq.map(entry=>({kind:'npu' as const,name:'NPU',model:entry,driver:null,cores:null,powered:null,sampledAtNanoseconds:null,energyNanojoules:null,energySource:null,busyMicroseconds:null}));
}
export async function collectLinuxHostSensors(signal:AbortSignal,reader:LinuxSensorReader=procReader):Promise<unknown>{
 const [meminfo,pressure]=await Promise.all([reader.read('/proc/meminfo').catch(()=>null),reader.read('/proc/pressure/memory').catch(()=>null)]);
 const memory=meminfo===null?null:parseLinuxMeminfo(meminfo),stall=pressure===null?null:parseLinuxPressure(pressure);
 const level=memory?linuxPressureLevel(memory,stall):null;
 const [network,processes,accelerators]=await Promise.all([linuxNetwork(reader),linuxProcesses(reader,signal),linuxAccelerators(reader)]);
 return {gpu:null,accelerators,network,power:null,memoryBreakdown:meminfo===null?null:linuxBreakdown(meminfo),volumeCapacity:null,
  memoryPressure:level===null?null:level===4?'critical':level===2?'warning':'normal',processes};
}
