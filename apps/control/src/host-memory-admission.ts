import{execFile}from'node:child_process';
import{readFile}from'node:fs/promises';
import{promisify}from'node:util';
import{AppError}from'@agent-os/contracts';
import{HostMemoryPressure}from'@agent-os/contracts/system-metrics';
const execute=promisify(execFile),maximum=BigInt(Number.MAX_SAFE_INTEGER);
const unavailable=():never=>{throw new AppError('service_unavailable','Fresh host memory headroom could not be measured',503,true);};
/** Same non-overlapping free + file-backed/purgeable cache estimate as the Rust host-sensors helper. */
export function parseDarwinHostMemory(pressure:string,statistics=''){
 const values=pressure.trim().split(/\s+/);if(values.length!==2||!values.every(value=>/^\d+$/.test(value)))return unavailable();
 const level=Number(values[0]),total=BigInt(values[1]!);if(![1,2,4].includes(level)||total<=0n||total>maximum)return unavailable();
 if(level!==2)return HostMemoryPressure.parse({level,availableBytes:null});
 const page=/page size of (\d+) bytes/.exec(statistics);if(!page)return unavailable();const size=BigInt(page[1]!);if(size<=0n||size>65536n||(size&(size-1n))!==0n)return unavailable();
 const count=(label:string)=>{const matches=[...statistics.matchAll(new RegExp('^'+label+':\\s+(\\d+)\\.\\s*$','gm'))];if(matches.length!==1)return unavailable();return BigInt(matches[0]![1]!);};
 const free=count('Pages free'),speculative=count('Pages speculative'),files=count('File-backed pages'),purgeable=count('Pages purgeable');
 if(free<speculative)return unavailable();const available=(free-speculative+files+purgeable)*size;if(available>total||available>maximum)return unavailable();
 return HostMemoryPressure.parse({level,availableBytes:Number(available)});
}
export async function readDarwinHostMemory(){
 const options={timeout:1800,maxBuffer:16384,encoding:'utf8' as const,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',LC_ALL:'C'}};
 try{
  const pressure=(await execute('/usr/sbin/sysctl',['-n','kern.memorystatus_vm_pressure_level','hw.memsize'],options)).stdout;
  // Normal/critical do not need another process or cache computation.
  if(pressure.trim().split(/\s+/)[0]!=='2')return parseDarwinHostMemory(pressure);
  return parseDarwinHostMemory(pressure,(await execute('/usr/bin/vm_stat',[],options)).stdout);
 }catch{return unavailable();}
}

/*
 * Linux: /proc/meminfo (MemTotal, MemAvailable: the kernel's own reclaimable estimate) and, when the kernel has PSI
 * (CONFIG_PSI, Linux 4.20+), /proc/pressure/memory. The levels follow the macOS memorystatus meaning:
 *   4 critical — tasks were fully stalled on memory for ≥10% of the last 10 s, or less than 5% of memory is available;
 *   2 warning  — any full stall, some stall ≥10%, or less than 10% available;
 *   1 normal   — otherwise.
 * availableBytes is always MemAvailable (macOS reports it only at the warning level).
 */
export interface LinuxMemoryInfo {totalBytes:number;availableBytes:number;freeBytes:number;buffersBytes:number;cachedBytes:number;reclaimableBytes:number;sharedBytes:number;unevictableBytes:number;zswapBytes:number}
export interface LinuxMemoryPressureStall {someAvg10:number;fullAvg10:number}
export function parseLinuxMeminfo(text:string):LinuxMemoryInfo|null{
 const field=(name:string,required:boolean)=>{const matches=[...text.matchAll(new RegExp('^'+name+':\\s+(\\d+) kB\\s*$','gm'))];if(matches.length>1)return null;if(!matches.length)return required?null:0;const bytes=BigInt(matches[0]![1]!)*1024n;return bytes>maximum?null:Number(bytes);};
 const values={totalBytes:field('MemTotal',true),availableBytes:field('MemAvailable',true),freeBytes:field('MemFree',true),buffersBytes:field('Buffers',false),cachedBytes:field('Cached',false),reclaimableBytes:field('SReclaimable',false),sharedBytes:field('Shmem',false),unevictableBytes:field('Unevictable',false),zswapBytes:field('Zswap',false)};
 if(Object.values(values).some(value=>value===null))return null;
 const info=values as LinuxMemoryInfo;
 if(info.totalBytes<=0||info.availableBytes>info.totalBytes||info.freeBytes>info.totalBytes)return null;
 return info;
}
export function parseLinuxPressure(text:string):LinuxMemoryPressureStall|null{
 const avg=(kind:'some'|'full')=>{const match=new RegExp('^'+kind+' avg10=(\\d+(?:\\.\\d+)?) avg60=\\d+(?:\\.\\d+)? avg300=\\d+(?:\\.\\d+)? total=\\d+\\s*$','m').exec(text);const value=match?Number(match[1]):NaN;return Number.isFinite(value)&&value>=0&&value<=100?value:null;};
 const someAvg10=avg('some'),fullAvg10=avg('full');
 return someAvg10===null||fullAvg10===null?null:{someAvg10,fullAvg10};
}
export function linuxPressureLevel(memory:Pick<LinuxMemoryInfo,'totalBytes'|'availableBytes'>,stall:LinuxMemoryPressureStall|null):1|2|4{
 const ratio=memory.availableBytes/memory.totalBytes;
 if(ratio<0.05||(stall&&stall.fullAvg10>=10))return 4;
 if(ratio<0.10||(stall&&(stall.fullAvg10>0||stall.someAvg10>=10)))return 2;
 return 1;
}
/** Same contract as parseDarwinHostMemory; an unreadable or malformed meminfo is service_unavailable, a missing PSI file is not. */
export function parseLinuxHostMemory(meminfo:string,pressure:string|null){
 const memory=parseLinuxMeminfo(meminfo);if(!memory)return unavailable();
 const stall=pressure===null?null:parseLinuxPressure(pressure);if(pressure!==null&&!stall)return unavailable();
 return HostMemoryPressure.parse({level:linuxPressureLevel(memory,stall),availableBytes:memory.availableBytes});
}
export async function readLinuxHostMemory(read:(path:string)=>Promise<string>=path=>readFile(path,'utf8')){
 let meminfo:string;
 try{meminfo=await read('/proc/meminfo');}catch{return unavailable();}
 // PSI may be compiled out or disabled (psi=0); MemAvailable alone then decides.
 const pressure=await read('/proc/pressure/memory').catch(()=>null);
 return parseLinuxHostMemory(meminfo,pressure);
}
/** The host memory reading for admission on this platform (macOS memorystatus or Linux /proc); unsupported hosts are unavailable. */
export async function readHostMemory(platform:NodeJS.Platform=process.platform){
 if(platform==='darwin')return readDarwinHostMemory();
 if(platform==='linux')return readLinuxHostMemory();
 return unavailable();
}
