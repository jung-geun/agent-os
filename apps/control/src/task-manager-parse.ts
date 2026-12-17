import {isIP} from 'node:net';
import type {TaskAddressScope,TaskConnection,TaskGpu,TaskVolume} from '@agent-os/contracts/task-manager';
import {redactSecretText} from './secret-patterns.ts';

/*
 * Pure parsers for the task manager (task-manager.ts). Every input is the bounded text of a fixed program or a /proc file; nothing here
 * runs a process or touches the filesystem, so each OS format is tested with fixtures (tests/integration/task-manager.test.ts).
 */

/** One process as read from `ps` (macOS) or /proc (Linux), before rates and protection are added. */
export interface RawProcess {pid:number;ppid:number;uid:number|null;user:string|null;name:string;state:string;startedAt:number|null;startIdentity:string;cpuTimeSeconds:number|null;cpuPercent:number|null;rssBytes:number|null;threads:number|null;command:string;kernel:boolean}

const MAX_LINES=20_000;
const lines=(text:string)=>text.split(/\r?\n/).slice(0,MAX_LINES);
const int=(value:string|undefined)=>{if(value===undefined||!/^\d{1,15}$/.test(value))return null;const number=Number(value);return Number.isSafeInteger(number)?number:null;};

/** `[DD-][HH:]MM:SS[.ss]` (ps TIME on macOS and Linux) → seconds. */
export function parseCpuTime(value:string):number|null{
 const match=/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value.trim());
 if(!match)return null;
 const seconds=Number(match[1]??0)*86400+Number(match[2]??0)*3600+Number(match[3])*60+Number(match[4]);
 return Number.isFinite(seconds)?seconds:null;
}
const months:Record<string,number>={Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11};
/** ps `lstart` in the C locale: "Mon Dec 15 23:57:01 2026" (local time). */
export function parseLstart(value:string):number|null{
 const match=/^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(value.trim());
 if(!match||months[match[1]!]===undefined)return null;
 const at=new Date(Number(match[6]),months[match[1]!]!,Number(match[2]),Number(match[3]),Number(match[4]),Number(match[5])).getTime();
 return Number.isFinite(at)?at:null;
}
const basename=(path:string)=>{const trimmed=path.replace(/\/+$/,'');const at=trimmed.lastIndexOf('/');return (at>=0?trimmed.slice(at+1):trimmed)||path;};

/**
 * macOS: `ps -axww -o pid=,ppid=,uid=,user=,state=,time=,rss=,pcpu=,lstart=,comm=` (comm is the executable path, may contain spaces)
 * joined with `ps -axww -o pid=,args=` (the full command line, last so spaces survive).
 */
export function parseMacPs(fields:string,args:string):RawProcess[]{
 const commands=new Map<number,string>();
 for(const line of lines(args)){const match=/^\s*(\d+)\s(.*)$/.exec(line);if(match)commands.set(Number(match[1]),match[2]!.trim());}
 const rows:RawProcess[]=[];
 for(const line of lines(fields)){
  const match=/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s+([\d.]+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(line);
  if(!match)continue;
  const pid=Number(match[1]),startedAt=parseLstart(match[9]!),comm=match[10]!.trim(),rss=int(match[7]);
  rows.push({pid,ppid:Number(match[2]),uid:Number(match[3]),user:match[4]!,name:basename(comm)||'?',state:match[5]!,startedAt,
   startIdentity:startedAt===null?'pid-'+pid:String(startedAt/1000),cpuTimeSeconds:parseCpuTime(match[6]!),cpuPercent:Number(match[8]),
   rssBytes:rss===null?null:rss*1024,threads:null,command:commands.get(pid)??comm,kernel:pid===0});
 }
 return rows;
}

/** Linux /proc/<pid>/stat: the comm is parenthesised and may itself contain ") ", so fields start after the last ')'. */
export function parseProcStat(text:string){
 const open=text.indexOf('('),close=text.lastIndexOf(')');
 if(open<0||close<open)return null;
 const pid=int(text.slice(0,open).trim()),name=text.slice(open+1,close),fields=text.slice(close+2).trim().split(/\s+/);
 if(pid===null||fields.length<22)return null;
 const ppid=int(fields[1]),utime=int(fields[11]),stime=int(fields[12]),threads=int(fields[17]),start=fields[19]!,rssPages=int(fields[21]);
 if(ppid===null||utime===null||stime===null||!/^\d+$/.test(start))return null;
 return {pid,name,state:fields[0]!,ppid,cpuTicks:utime+stime,threads,startTicks:start,rssPages};
}
/** Linux /proc/<pid>/status: effective UID and VmRSS (kB). */
export function parseProcStatus(text:string){
 const uid=/^Uid:\s+\d+\s+(\d+)/m.exec(text),rss=/^VmRSS:\s+(\d+) kB$/m.exec(text);
 return {uid:uid?Number(uid[1]):null,rssBytes:rss?Number(rss[1])*1024:null};
}
/** /proc/<pid>/cmdline: NUL-separated argv; empty for kernel threads. */
export function parseCmdline(text:string){return text.split('\0').filter((part,index,all)=>part!==''||index<all.length-1).join(' ').trim();}
/** /proc/stat btime (boot time, seconds since the epoch). */
export function parseBootTime(text:string):number|null{const match=/^btime\s+(\d+)$/m.exec(text);return match?Number(match[1]):null;}
/** /etc/passwd → uid → name (only name and uid are read). */
export function parsePasswd(text:string):Map<number,string>{
 const users=new Map<number,string>();
 for(const line of lines(text)){const parts=line.split(':');const uid=int(parts[2]);if(parts.length>=3&&parts[0]&&uid!==null&&!users.has(uid))users.set(uid,parts[0]);}
 return users;
}

/** Splits "host:port" / "[v6]:port" / "*:port" (lsof, ss). A zone ("%en0") is dropped from the address. */
export function splitEndpoint(value:string):{address:string;port:number|null}|null{
 let host:string,port:string;
 if(value.startsWith('[')){const at=value.lastIndexOf(']:');if(at<0)return null;host=value.slice(1,at);port=value.slice(at+2);}
 else{const at=value.lastIndexOf(':');if(at<0)return null;host=value.slice(0,at);port=value.slice(at+1);}
 host=host.replace(/%[^%]*$/,'');
 if(host==='')return null;
 return {address:host,port:port==='*'?null:int(port)};
}
const familyOf=(address:string,hint?:string):'ipv4'|'ipv6'=>hint?(/6/.test(hint)?'ipv6':'ipv4'):isIP(address)===6||address.includes(':')?'ipv6':'ipv4';
const normalState=(value:string|null)=>{
 if(!value)return null;
 const state=value.toUpperCase().replace(/-/g,'_');
 return state==='ESTAB'?'ESTABLISHED':state==='UNCONN'?null:state;
};
function connection(input:{pid:number|null;process:string|null;uid:number|null;protocol:string;family?:string;local:string;remote:string|null;state:string|null}):TaskConnection|null{
 const protocol=/^udp/i.test(input.protocol)?'udp':/^tcp/i.test(input.protocol)?'tcp':null;
 const local=splitEndpoint(input.local);
 if(!protocol||!local)return null;
 const remote=input.remote?splitEndpoint(input.remote):null;
 const remoteAddress=remote&&remote.address!=='*'&&!(remote.port===null&&/^(0\.0\.0\.0|::)$/.test(remote.address))?remote.address:null;
 const state=normalState(input.state);
 return {pid:input.pid,process:input.process,uid:input.uid,protocol,family:familyOf(local.address==='*'?(remoteAddress??''):local.address,input.family),
  localAddress:local.address,localPort:local.port,remoteAddress,remotePort:remoteAddress?remote!.port:null,state,
  listening:state==='LISTEN'||(protocol==='udp'&&remoteAddress===null)};
}

/**
 * macOS `lsof -nP -i -FpcuftPnT`: a 'p' line starts a process (c command, u uid), an 'f' line a file (t IPv4/IPv6, P TCP/UDP,
 * n "local->remote", T "ST=LISTEN").
 */
export function parseLsof(text:string):TaskConnection[]{
 const result:TaskConnection[]=[],seen=new Set<string>();
 let process:{pid:number;name:string|null;uid:number|null}|null=null;
 let file:{type?:string;protocol?:string;name?:string;state?:string}|null=null;
 const flush=()=>{
  if(process&&file?.name&&file.protocol){
   const [local,remote]=file.name.split('->');
   const row=connection({pid:process.pid,process:process.name,uid:process.uid,protocol:file.protocol,family:file.type,local:local!,remote:remote??null,state:file.state??null});
   // lsof prints one record per file descriptor; a socket a process holds twice (sshd's session, a forked child's inherited fd)
   // would show as the same connection twice.
   if(row){const key=[row.pid,row.protocol,file.name,row.state].join('|');if(!seen.has(key)){seen.add(key);result.push(row);}}
  }
  file=null;
 };
 for(const line of lines(text)){
  const kind=line[0],value=line.slice(1);
  if(kind==='p'){flush();const pid=int(value);process=pid===null?null:{pid,name:null,uid:null};}
  else if(kind==='c'&&process)process.name=value;
  else if(kind==='u'&&process)process.uid=int(value);
  else if(kind==='f'){flush();file={};}
  else if(file&&kind==='t')file.type=value;
  else if(file&&kind==='P')file.protocol=value;
  else if(file&&kind==='n')file.name=value;
  else if(file&&kind==='T'&&value.startsWith('ST='))file.state=value.slice(3);
 }
 flush();
 return result;
}

/** Linux `ss -tunapH` (a header line is skipped if present). Process: users:(("name",pid=1,fd=3),…) — the first owner is used. */
export function parseSs(text:string):TaskConnection[]{
 const result:TaskConnection[]=[];
 for(const line of lines(text)){
  const parts=line.trim().split(/\s+/);
  if(parts.length<6||parts[0]==='Netid')continue;
  const [netid,state,,,local,peer]=parts as [string,string,string,string,string,string];
  const owner=/users:\(\("((?:[^"\\]|\\.)*)",pid=(\d+)/.exec(line);
  const row=connection({pid:owner?Number(owner[2]):null,process:owner?owner[1]!:null,uid:null,protocol:netid,local,remote:peer,state:/^udp/i.test(netid)&&state==='UNCONN'?null:state});
  if(row)result.push(row);
 }
 return result;
}

const tcpStates:Record<string,string>={'01':'ESTABLISHED','02':'SYN_SENT','03':'SYN_RECV','04':'FIN_WAIT1','05':'FIN_WAIT2','06':'TIME_WAIT','07':'CLOSE','08':'CLOSE_WAIT','09':'LAST_ACK','0A':'LISTEN','0B':'CLOSING'};
/** A /proc/net hex address: IPv4 is one little-endian word, IPv6 four. */
export function procNetAddress(hex:string):string|null{
 if(hex.length===8){const value=Buffer.from(hex,'hex');if(value.length!==4)return null;return [...value.reverse()].join('.');}
 if(hex.length===32){
  const words:string[]=[];
  for(let i=0;i<4;i++){const word=Buffer.from(hex.slice(i*8,i*8+8),'hex').reverse().toString('hex');words.push(word.slice(0,4),word.slice(4));}
  const mapped=words.slice(0,5).every(part=>part==='0000')&&words[5]==='ffff';
  if(mapped){const v4=Buffer.from(words[6]!+words[7]!,'hex');return [...v4].join('.');}
  return compressIpv6(words.map(part=>part.replace(/^0{1,3}/,'')));
 }
 return null;
}
/** RFC 5952 text for eight groups: the longest run of two or more zero groups becomes "::". */
function compressIpv6(groups:string[]):string{
 let bestStart=-1,bestLength=0;
 for(let i=0;i<groups.length;){
  if(groups[i]!=='0'){i++;continue;}
  let j=i;while(j<groups.length&&groups[j]==='0')j++;
  if(j-i>bestLength&&j-i>=2){bestStart=i;bestLength=j-i;}
  i=j;
 }
 if(bestStart<0)return groups.join(':');
 return groups.slice(0,bestStart).join(':')+'::'+groups.slice(bestStart+bestLength).join(':');
}
/** /proc/net/{tcp,tcp6,udp,udp6} → connections with their socket inode (the PID comes from /proc/<pid>/fd links). */
export function parseProcNet(text:string,protocol:'tcp'|'udp',family:'ipv4'|'ipv6'):(TaskConnection&{inode:string})[]{
 const result:(TaskConnection&{inode:string})[]=[];
 for(const line of lines(text).slice(1)){
  const parts=line.trim().split(/\s+/);
  if(parts.length<10)continue;
  const [localHex,localPort]=parts[1]!.split(':'),[remoteHex,remotePort]=parts[2]!.split(':');
  const localAddress=procNetAddress(localHex??''),remoteAddress=procNetAddress(remoteHex??'');
  if(!localAddress||!remoteAddress||!localPort||!remotePort)continue;
  const remoteNumber=parseInt(remotePort,16),unspecified=/^(0\.0\.0\.0|::)$/.test(remoteAddress)&&remoteNumber===0;
  const state=protocol==='tcp'?tcpStates[parts[3]!.toUpperCase()]??null:null;
  result.push({pid:null,process:null,uid:int(parts[7]),protocol,family,localAddress,localPort:parseInt(localPort,16),remoteAddress:unspecified?null:remoteAddress,remotePort:unspecified?null:remoteNumber,
   state,listening:state==='LISTEN'||(protocol==='udp'&&unspecified),inode:parts[9]!});
 }
 return result;
}

/** macOS `netstat -ibn`: the <Link#N> row of each interface carries its counters (Ibytes, Obytes); a trailing * marks it down. */
export function parseNetstatInterfaces(text:string){
 const result=new Map<string,{up:boolean;receivedBytes:number|null;sentBytes:number|null}>();
 for(const line of lines(text).slice(1)){
  const parts=line.trim().split(/\s+/);
  if(parts.length<10||!parts[2]?.startsWith('<Link#'))continue;
  const raw=parts[0]!,name=raw.replace(/\*$/,'');
  if(result.has(name))continue;
  result.set(name,{up:!raw.endsWith('*'),receivedBytes:int(parts[parts.length-5]),sentBytes:int(parts[parts.length-2])});
 }
 return result;
}
/** Linux /proc/net/dev: "  eth0: rxbytes rxpackets … (8 fields) txbytes …". */
export function parseProcNetDev(text:string){
 const result=new Map<string,{up:boolean;receivedBytes:number|null;sentBytes:number|null}>();
 for(const line of lines(text)){
  const match=/^\s*([^:\s]+):\s*(.*)$/.exec(line);
  if(!match)continue;
  const fields=match[2]!.trim().split(/\s+/);
  if(fields.length<16)continue;
  result.set(match[1]!,{up:true,receivedBytes:int(fields[0]),sentBytes:int(fields[8])});
 }
 return result;
}
/** `df -kP`: block devices only (/dev/…, not loop devices); the mount point may contain spaces. */
export function parseDf(text:string):TaskVolume[]{
 const result:TaskVolume[]=[];
 for(const line of lines(text).slice(1)){
  const match=/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(line.trim());
  if(!match||!match[1]!.startsWith('/dev/')||/^\/dev\/loop/.test(match[1]!))continue;
  const total=int(match[2]),used=int(match[3]),available=int(match[4]);
  if(total===null||used===null||available===null||total===0)continue;
  result.push({device:match[1]!,mount:match[5]!,totalBytes:total*1024,usedBytes:used*1024,availableBytes:available*1024});
 }
 return result;
}
/** macOS `ioreg -r -c IOBlockStorageDriver -w 0 -d 1`: each driver's cumulative "Statistics". */
export function parseIoregStorage(text:string){
 const result:{name:string;readBytes:number;writtenBytes:number;readOps:number;writeOps:number}[]=[];
 for(const match of text.matchAll(/"Statistics" = \{([^}]*)\}/g)){
  const field=(name:string)=>{const found=new RegExp('"'+name.replace(/[()]/g,'\\$&')+'"=(\\d+)').exec(match[1]!);return found?Number(found[1]):null;};
  const readBytes=field('Bytes (Read)'),writtenBytes=field('Bytes (Write)'),readOps=field('Operations (Read)'),writeOps=field('Operations (Write)');
  if(readBytes===null||writtenBytes===null)continue;
  result.push({name:'disk driver '+(result.length+1),readBytes,writtenBytes,readOps:readOps??0,writeOps:writeOps??0});
 }
 return result;
}
/** Linux /proc/diskstats: sectors (512 bytes) read and written per whole device; partitions and loop/ram devices are filtered by the caller. */
export function parseDiskstats(text:string){
 const result:{name:string;readBytes:number;writtenBytes:number;readOps:number;writeOps:number}[]=[];
 for(const line of lines(text)){
  const parts=line.trim().split(/\s+/);
  if(parts.length<14)continue;
  const name=parts[2]!,reads=int(parts[3]),sectorsRead=int(parts[5]),writes=int(parts[7]),sectorsWritten=int(parts[9]);
  if(reads===null||sectorsRead===null||writes===null||sectorsWritten===null||/^(loop|ram|fd|sr)\d/.test(name))continue;
  result.push({name,readBytes:sectorsRead*512,writtenBytes:sectorsWritten*512,readOps:reads,writeOps:writes});
 }
 return result;
}
/** macOS `sysctl -n vm.swapusage`: "total = 4096.00M  used = 3110.69M  free = 985.31M  (encrypted)". */
export function parseSwapUsage(text:string):{totalBytes:number;usedBytes:number}|null{
 const unit=(value:string,suffix:string)=>Number(value)*({K:1024,M:1024**2,G:1024**3,T:1024**4}[suffix]??1);
 const match=/total = ([\d.]+)([KMGT])\s+used = ([\d.]+)([KMGT])/.exec(text);
 if(!match)return null;
 const totalBytes=Math.round(unit(match[1]!,match[2]!)),usedBytes=Math.round(unit(match[3]!,match[4]!));
 return Number.isFinite(totalBytes)&&Number.isFinite(usedBytes)?{totalBytes,usedBytes}:null;
}
/** macOS `vm_stat`: page counts × the page size in its first line, as labelled byte values. */
export function parseVmStat(text:string):{label:string;bytes:number}[]{
 const pageSize=Number(/page size of (\d+) bytes/.exec(text)?.[1]??NaN);
 if(!Number.isSafeInteger(pageSize)||pageSize<=0)return [];
 const wanted:[string,string][]=[['Anonymous pages','앱 메모리(익명)'],['Pages wired down','와이어드'],['Pages occupied by compressor','압축(물리 사용)'],['Pages stored in compressor','압축 전 원래 크기'],['File-backed pages','파일 캐시'],['Pages purgeable','제거 가능'],['Pages active','활성'],['Pages inactive','비활성'],['Pages speculative','예측 읽기'],['Pages free','여유']];
 const result:{label:string;bytes:number}[]=[];
 for(const [name,label] of wanted){
  const match=new RegExp('^"?'+name+'"?:\\s+(\\d+)\\.?$','m').exec(text);
  if(match)result.push({label,bytes:Number(match[1])*pageSize});
 }
 return result;
}
/** /proc/meminfo → field → bytes. */
export function parseMeminfo(text:string):Map<string,number>{
 const result=new Map<string,number>();
 for(const line of lines(text)){const match=/^(\w[\w()]*):\s+(\d+)(?: kB)?$/.exec(line.trim());if(match)result.set(match[1]!,Number(match[2])*(line.includes('kB')?1024:1));}
 return result;
}
/** macOS `ioreg -r -d 1 -w 0 -c IOAccelerator`: the GPU's PerformanceStatistics (device utilisation, memory in use). */
export function parseIoregGpu(text:string):TaskGpu[]{
 const result:TaskGpu[]=[];
 const blocks=text.split(/\n(?=\+-o )/);
 for(const block of blocks){
  const stats=/"PerformanceStatistics" = \{([^}]*)\}/.exec(block);
  if(!stats)continue;
  const field=(name:string)=>{const found=new RegExp('"'+name.replace(/[%()]/g,'\\$&')+'"=(\\d+)').exec(stats[1]!);return found?Number(found[1]):null;};
  const model=/"model" = "([^"]{1,128})"/.exec(block)?.[1]??/<class (\w+)/.exec(block)?.[1]??'GPU';
  const usage=field('Device Utilization %');
  result.push({name:model,usagePercent:usage===null?null:Math.min(100,usage),memoryUsedBytes:field('In use system memory'),memoryTotalBytes:null,source:'IOAccelerator'});
 }
 return result;
}
/** `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits` (MiB). */
export function parseNvidiaSmi(text:string):TaskGpu[]{
 const result:TaskGpu[]=[];
 for(const line of lines(text)){
  const parts=line.split(',').map(part=>part.trim());
  if(parts.length<4||!parts[0])continue;
  const number=(value:string)=>/^\d+(\.\d+)?$/.test(value)?Number(value):null;
  const usage=number(parts[1]!),used=number(parts[2]!),total=number(parts[3]!);
  result.push({name:parts[0].slice(0,128),usagePercent:usage,memoryUsedBytes:used===null?null:used*1024**2,memoryTotalBytes:total===null?null:total*1024**2,source:'nvidia-smi'});
 }
 return result;
}

/** Address scope of a remote IP (no lookups). IPv4-mapped IPv6 is classified as its IPv4 address. */
export function addressScope(address:string):TaskAddressScope{
 const mapped=/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
 const value=mapped?mapped[1]!:address,family=isIP(value);
 if(family===4){
  const [a,b]=value.split('.').map(Number) as [number,number];
  if(a===127)return 'loopback';
  if(a===0)return 'unspecified';
  if(a===10||(a===172&&b>=16&&b<=31)||(a===192&&b===168))return 'private';
  if(a===169&&b===254)return 'link-local';
  if(a===100&&b>=64&&b<=127)return 'shared';
  if(a>=224&&a<=239)return 'multicast';
  if(a>=240)return 'unspecified';
  return 'public';
 }
 if(family===6){
  const lower=value.toLowerCase();
  if(lower==='::1')return 'loopback';
  if(lower==='::')return 'unspecified';
  if(/^fe[89ab]/.test(lower))return 'link-local';
  if(/^f[cd]/.test(lower))return 'private';
  if(/^ff/.test(lower))return 'multicast';
  return 'public';
 }
 return 'public';
}

/** Values of option names that look like credentials: `--password=x`, `--token x`, `API_KEY=x`. */
const SECRET_WORD='[\\w.-]*(?:pass(?:word|wd)?|secret|token|api[-_]?key|apikey|auth|credential|private[-_]?key|cookie)[\\w.-]*';
/** NAME=value and --name=value. */
const SECRET_ASSIGNMENT=new RegExp('((?:^|\\s)-{0,2}'+SECRET_WORD+'=)("[^"]*"|\'[^\']*\'|\\S+)','gi');
/** --name value (only options with dashes, so plain words such as a "tokenizer" program are left alone). */
const SECRET_OPTION=new RegExp('((?:^|\\s)--?'+SECRET_WORD+'\\s+)(?!-)("[^"]*"|\'[^\']*\'|\\S+)','gi');
/** Credential-looking option values only (`--token x`, `API_KEY=x` become `[가림]`), line breaks and everything else kept. */
export function maskCredentialOptions(text:string):string{
 return text.replace(SECRET_ASSIGNMENT,(_match,name:string)=>name+'[가림]').replace(SECRET_OPTION,(_match,name:string)=>name+'[가림]');
}
/** Masks a command line before it leaves Control: secret-patterns plus credential-looking option values. */
export function maskCommand(command:string,limit=512):string{
 const masked=redactSecretText(command.replace(SECRET_ASSIGNMENT,(_match,name:string)=>name+'[가림]').replace(SECRET_OPTION,(_match,name:string)=>name+'[가림]'));
 return masked.length>limit?masked.slice(0,limit-1)+'…':masked;
}
