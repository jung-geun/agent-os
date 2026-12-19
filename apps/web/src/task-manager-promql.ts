import type {PromQueryResult} from '@agent-os/contracts/metrics-collector';

/*
 * PromQL of the 작업 관리자's live resource graphs (task-manager-live.tsx): node_exporter (OS) and AgentOS GET /metrics (GPU, Neural
 * Engine, power, memory pressure, processes), read through Control's owner-only proxy. Pure builders and parsers, so they are tested
 * without a browser (tests/integration/task-manager-promql.test.ts).
 *
 * Few requests: every single-valued number shares one range query (`label_replace(…, "k", "<name>", "", "")` joined with `or`), the
 * per-CPU, per-disk and per-interface numbers one query each, and the volumes one instant query. Each expression works on macOS
 * (node_exporter's darwin collectors: node_memory_total_bytes, …_internal_bytes, disk read/write time) and Linux (MemTotal,
 * MemAvailable, io_time) through `or`.
 */
export type Point=[number,number];
/** How a counter becomes a rate: live graphs take the last two samples (irate) so they move per scrape; history charts average (rate). */
export interface RateWindow {fn:'rate'|'irate';window:string}
/** The live window: irate over four scrapes (one missed scrape still has two samples). */
export const liveRate=(scrapeSec:number):RateWindow=>({fn:'irate',window:Math.max(20,4*scrapeSec)+'s'});
const rate=(win:RateWindow,selector:string)=>`${win.fn}(${selector}[${win.window}])`;

/** Filesystems worth showing: real volumes, not pseudo or system-internal mounts (macOS APFS helpers, Linux runtime mounts). */
export const fsFilter='fstype!~"tmpfs|devfs|autofs|nullfs|overlay|squashfs|ramfs|fuse.*",mountpoint!~"/System/Volumes/(Preboot|VM|Update|xarts|iSCPreboot|Hardware|Recovery).*|/Volumes/Recovery|/dev.*|/run.*|/boot.*|/snap/.*|/var/lib/docker/.*"';
/** Network interfaces worth showing: physical and Wi-Fi, not loopback, tunnels, bridges or virtual links. */
export const nicFilter='device!~"lo.*|utun.*|awdl.*|llw.*|bridge.*|veth.*|docker.*|br-.*|gif.*|stf.*|anpi.*|ap[0-9]+|nan[0-9]+|virbr.*|tailscale.*|wg.*|tun.*|tap.*"';
/** Block devices worth showing: whole disks (node_exporter already drops partitions), not loop, RAM or device-mapper devices. */
export const diskFilter='device!~"loop.*|ram.*|zram.*|dm-.*|sr[0-9]+|md[0-9]+"';

/** Memory in use: Linux MemTotal − MemAvailable; macOS app memory + wired + compressed (Activity Monitor's 사용된 메모리). */
export const memoryUsedExpr='max((node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes) or (node_memory_internal_bytes - node_memory_purgeable_bytes + node_memory_wired_bytes + node_memory_compressed_bytes))';
export const memoryTotalExpr='max(node_memory_MemTotal_bytes or node_memory_total_bytes)';

/** The single-valued numbers of the summary query: key → PromQL (each reduced to one series without labels). */
export function summaryExpressions(win:RateWindow):Record<string,string>{
 return {
  cpu:`100 * (1 - avg(${rate(win,'node_cpu_seconds_total{mode="idle"}')}))`,
  cpuUser:`100 * sum(${rate(win,'node_cpu_seconds_total{mode=~"user|nice"}')}) / count(count by (cpu) (node_cpu_seconds_total))`,
  cpuSystem:`100 * sum(${rate(win,'node_cpu_seconds_total{mode=~"system|irq|softirq"}')}) / count(count by (cpu) (node_cpu_seconds_total))`,
  cpuCount:'count(count by (cpu) (node_cpu_seconds_total))',
  cpuHz:'avg(node_cpu_scaling_frequency_hertz) or avg(node_cpu_frequency_hertz)',
  load1:'max(node_load1)',load5:'max(node_load5)',load15:'max(node_load15)',
  uptime:'max(node_time_seconds - node_boot_time_seconds)',
  memUsed:memoryUsedExpr,memTotal:memoryTotalExpr,
  memAvailable:'max(node_memory_MemAvailable_bytes or (node_memory_free_bytes + node_memory_inactive_bytes + node_memory_purgeable_bytes))',
  memCompressed:'max(node_memory_compressed_bytes)',
  memWired:'max(node_memory_wired_bytes)',
  memCached:'max(agentos_memory_breakdown_bytes{kind="cached"} or (node_memory_Cached_bytes + node_memory_Buffers_bytes))',
  swapUsed:'max(node_memory_swap_used_bytes or (node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes))',
  swapTotal:'max(node_memory_swap_total_bytes or node_memory_SwapTotal_bytes)',
  memPressure:'max(agentos_memory_pressure_level)',
  gpu:'100 * max(agentos_gpu_usage_ratio)',
  npuPower:'sum(agentos_npu_power_watts)',
  npuActive:'max(agentos_npu_active)',
  power:'max(agentos_power_watts)',
  temperature:'max(node_hwmon_temp_celsius) or max(node_thermal_zone_temp) or max(node_thermal_temperature_celsius)',
  processes:'max(agentos_host_processes)',
 };
}
/** Single-valued expressions joined into one query; each series comes back labelled k="<key>". */
export function keyedQuery(expressions:Record<string,string>,keys?:readonly string[]):string{
 return (keys??Object.keys(expressions)).map(key=>`label_replace(${expressions[key]!}, "k", "${key}", "", "")`).join(' or ');
}
/** One range query for every summary number; the series come back labelled k="<key>". */
export function summaryQuery(win:RateWindow,keys?:readonly string[]):string{return keyedQuery(summaryExpressions(win),keys);}

/**
 * The desktop's status surfaces (menu bar items and popovers, the 시스템 리소스 widget; system-metrics-query.tsx) read every number
 * they show from this one query: an instant query while only the menu bar items are shown, a range query over the graph window while
 * a popover or the widget draws graphs. The task manager's summary expressions where they mean the same (CPU, load, uptime, GPU, Neural
 * Engine, power, memory pressure); AgentOS's own series (GET /metrics) for the memory composition and the home disk, so the bar and its
 * segments add up exactly as /api/system/metrics reports them (node_exporter as the fallback for the memory total and use); the
 * physical interfaces of node_exporter for the network rates (AgentOS's own rate as the fallback). `age`: seconds since the newest
 * scrape, so a collector that stopped scraping reads as stale instead of current.
 */
export function statusbarExpressions(win:RateWindow):Record<string,string>{
 const s=summaryExpressions(win),kind=(name:string)=>`max(agentos_memory_breakdown_bytes{kind="${name}"})`;
 const nic=(metric:string,own:string)=>`sum(${rate(win,metric+'{'+nicFilter+'}')}) or max(${own})`;
 return {
  cpu:s.cpu!,cpuUser:s.cpuUser!,cpuSystem:s.cpuSystem!,cpuCount:s.cpuCount!,load1:s.load1!,load5:s.load5!,load15:s.load15!,uptime:s.uptime!,
  memUsed:`max(agentos_memory_used_bytes) or ${memoryUsedExpr}`,memTotal:`max(agentos_memory_total_bytes) or ${memoryTotalExpr}`,
  memWired:kind('wired'),memCompressed:kind('compressed'),memCached:kind('cached'),memFree:kind('free'),memPressure:s.memPressure!,
  rx:nic('node_network_receive_bytes_total','agentos_network_receive_bytes_per_second'),tx:nic('node_network_transmit_bytes_total','agentos_network_transmit_bytes_per_second'),
  diskTotal:'max(agentos_disk_total_bytes)',diskFree:'max(agentos_disk_free_bytes)',diskImportant:'max(agentos_disk_available_important_bytes)',
  gpu:s.gpu!,npuPower:s.npuPower!,npuUsage:'100 * max(agentos_npu_usage_ratio)',power:s.power!,
  age:'time() - max(timestamp(node_load1) or timestamp(agentos_cpu_usage_ratio))',
 };
}
export const statusbarQuery=(win:RateWindow)=>keyedQuery(statusbarExpressions(win));
/** Usage of each logical processor (label cpu), 0–100. */
export const coresQuery=(win:RateWindow)=>`100 * (1 - avg by (cpu) (${rate(win,'node_cpu_seconds_total{mode="idle"}')}))`;
/**
 * Per physical disk (label device): k="read"/"write" bytes per second, k="active" percent of time busy, k="latency" seconds per I/O.
 * Busy time: Linux io_time; macOS only reports time spent in reads and writes, so their sum (capped at 100%) stands in.
 */
export function disksQuery(win:RateWindow):string{
 const d=diskFilter,sum=(metric:string)=>`sum by (device) (${rate(win,metric+'{'+d+'}')})`;
 const active=`(100 * clamp_max(${sum('node_disk_io_time_seconds_total')}, 1)) or (100 * clamp_max(${sum('node_disk_read_time_seconds_total')} + ${sum('node_disk_write_time_seconds_total')}, 1))`;
 const latency=`(${sum('node_disk_read_time_seconds_total')} + ${sum('node_disk_write_time_seconds_total')}) / (${sum('node_disk_reads_completed_total')} + ${sum('node_disk_writes_completed_total')})`;
 return [`label_replace(${sum('node_disk_read_bytes_total')}, "k", "read", "", "")`,`label_replace(${sum('node_disk_written_bytes_total')}, "k", "write", "", "")`,
  `label_replace(${active}, "k", "active", "", "")`,`label_replace(${latency}, "k", "latency", "", "")`].join(' or ');
}
/** Per network interface (label device): k="rx"/"tx" bytes per second; interfaces that never carried traffic are left out. */
export function networksQuery(win:RateWindow):string{
 const used=`and on(device) (max by (device) (node_network_receive_bytes_total{${nicFilter}}) > 0)`;
 return `label_replace(sum by (device) (${rate(win,'node_network_receive_bytes_total{'+nicFilter+'}')}) ${used}, "k", "rx", "", "") or label_replace(sum by (device) (${rate(win,'node_network_transmit_bytes_total{'+nicFilter+'}')}) ${used}, "k", "tx", "", "")`;
}
/** Volumes (instant): k="size"/"avail" by device, mountpoint and fstype. */
export const filesystemsQuery=`label_replace(max by (device, mountpoint, fstype) (node_filesystem_size_bytes{${fsFilter}} > 0), "k", "size", "", "") or label_replace(max by (device, mountpoint, fstype) (node_filesystem_avail_bytes{${fsFilter}}), "k", "avail", "", "")`;

// ---- Parsing -------------------------------------------------------------------------------------------------------------------
/** Summary series by key (k label). */
export function bySummaryKey(result:PromQueryResult|undefined):Record<string,Point[]>{
 const out:Record<string,Point[]>={};
 for(const series of result?.series??[]){const key=series.labels.k;if(key&&!out[key])out[key]=series.points;}
 return out;
}
export interface CoreSeries {cpu:string;points:Point[]}
export function parseCores(result:PromQueryResult|undefined):CoreSeries[]{
 return (result?.series??[]).filter(series=>series.labels.cpu!==undefined).map(series=>({cpu:series.labels.cpu!,points:series.points}))
  .sort((a,b)=>Number(a.cpu)-Number(b.cpu)||a.cpu.localeCompare(b.cpu));
}
export interface DiskSeries {device:string;read:Point[];write:Point[];active:Point[];latency:Point[]}
export function parseDisks(result:PromQueryResult|undefined):DiskSeries[]{
 const map=new Map<string,DiskSeries>();
 for(const series of result?.series??[]){
  const device=series.labels.device,key=series.labels.k as keyof Omit<DiskSeries,'device'>|undefined;
  if(!device||!key||!['read','write','active','latency'].includes(key))continue;
  const entry=map.get(device)??{device,read:[],write:[],active:[],latency:[]};entry[key]=series.points;map.set(device,entry);
 }
 return [...map.values()].sort((a,b)=>a.device.localeCompare(b.device,'en',{numeric:true}));
}
export interface NetworkSeries {device:string;rx:Point[];tx:Point[]}
export function parseNetworks(result:PromQueryResult|undefined):NetworkSeries[]{
 const map=new Map<string,NetworkSeries>();
 for(const series of result?.series??[]){
  const device=series.labels.device,key=series.labels.k;
  if(!device||(key!=='rx'&&key!=='tx'))continue;
  const entry=map.get(device)??{device,rx:[],tx:[]};entry[key]=series.points;map.set(device,entry);
 }
 // The busiest interface first (Windows lists the adapter in use at the top).
 const total=(item:NetworkSeries)=>[...item.rx,...item.tx].reduce((sum,[,value])=>sum+value,0);
 return [...map.values()].sort((a,b)=>total(b)-total(a)||a.device.localeCompare(b.device,'en',{numeric:true}));
}
export interface VolumeInfo {device:string;mount:string;fstype:string;sizeBytes:number;availBytes:number|null}
/** Volumes from the instant query; APFS volumes of one container (disk3s1s1, disk3s5 … of the same size) are shown once (the shortest mount). */
export function parseFilesystems(result:PromQueryResult|undefined):VolumeInfo[]{
 const map=new Map<string,VolumeInfo>();
 for(const series of result?.series??[]){
  const {device,mountpoint,fstype,k}=series.labels,value=series.points.at(-1)?.[1];
  if(!device||!mountpoint||value===undefined)continue;
  const key=device+'\n'+mountpoint,entry=map.get(key)??{device,mount:mountpoint,fstype:fstype??'',sizeBytes:0,availBytes:null};
  if(k==='size')entry.sizeBytes=value;else if(k==='avail')entry.availBytes=value;
  map.set(key,entry);
 }
 const seen=new Set<string>(),out:VolumeInfo[]=[];
 for(const volume of [...map.values()].filter(item=>item.sizeBytes>0).sort((a,b)=>a.mount.length-b.mount.length||a.mount.localeCompare(b.mount))){
  const container=/disk\d+/.exec(volume.device)?.[0];
  const share=volume.fstype==='apfs'&&container?container+':'+volume.sizeBytes:'';
  if(share&&seen.has(share))continue;
  if(share)seen.add(share);out.push(volume);
 }
 return out;
}

// ---- Helpers shared by the views -------------------------------------------------------------------------------------------------
export const lastValue=(points:readonly Point[]|undefined):number|null=>points?.length?points.at(-1)![1]:null;
/** The newest value of every key (k label) and the newest timestamp among them (ms), from an instant or a range result. */
export function latestByKey(byKey:Record<string,Point[]>):{values:Record<string,number>;at:number|null}{
 const values:Record<string,number>={};let at:number|null=null;
 for(const [key,points] of Object.entries(byKey)){const last=points.at(-1);if(!last||!Number.isFinite(last[1]))continue;values[key]=last[1];if(at===null||last[0]>at)at=last[0];}
 return {values,at};
}
/** a/b at the same timestamps (the same range query gives the same steps), as a percentage. */
export function percentOf(part:readonly Point[]|undefined,whole:readonly Point[]|undefined):Point[]{
 const total=new Map(whole??[]);const out:Point[]=[];
 for(const [at,value] of part??[]){const of=total.get(at);if(of!==undefined&&of>0)out.push([at,Math.min(100,value/of*100)]);}
 return out;
}
/** Sums series point by point (timestamps present in every input). */
export function sumSeries(...series:readonly (readonly Point[])[]):Point[]{
 if(!series.length)return [];
 const maps=series.map(item=>new Map(item));
 return series[0]!.filter(([at])=>maps.every(map=>map.has(at))).map(([at])=>[at,maps.reduce((sum,map)=>sum+map.get(at)!,0)]);
}
/** The range window of a live query: `seconds` back from now, on the scrape grid (so a refetch reuses Prometheus's cached steps). */
export function liveWindow(nowMs:number,seconds:number,scrapeSec:number){
 const step=Math.max(1,scrapeSec),end=Math.floor(nowMs/1000/step)*step;
 return {start:end-seconds,end,step};
}
/** A friendly adapter name: Windows-like (이더넷, Wi-Fi) where the name tells, else the interface name. */
export function adapterLabel(device:string):string{
 if(/^(wl|wlan|wlp|wifi)/i.test(device))return 'Wi-Fi';
 if(/^(eth|enp|eno|ens|enx)/i.test(device))return '이더넷';
 return '네트워크';
}
