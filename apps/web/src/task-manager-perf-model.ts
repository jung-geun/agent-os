import type {TaskResources} from '@agent-os/contracts/task-manager';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import type {PerfData} from './task-manager-live.tsx';
import {adapterLabel,lastValue,percentOf,sumSeries,type Point} from './task-manager-promql.ts';
import {decimal1} from './format.ts';

/*
 * The resources of the 작업 관리자 as Windows 작업 관리자 > 성능 lists them (CPU, 메모리, 디스크 N, 이더넷/Wi-Fi per adapter, GPU, Neural
 * Engine, Docker VM): title, one-line readout and the graph lines, from PerfData (Prometheus or the live fallback). Pure, so the list
 * and the graph strip are tested without a browser.
 */
export type ResourceKind='cpu'|'memory'|'disk'|'network'|'gpu'|'npu'|'docker';
export type GraphUnit='percent'|'bytes'|'bytesPerSecond'|'bitsPerSecond'|'watts';
export interface GraphLine {key:string;label:string;points:Point[];/** CSS tone: cpu, memory, disk, network, gpu, npu, docker; `alt` is the second line (send / write). */tone:string;alt?:boolean}
export interface ResourceItem {
 id:string;kind:ResourceKind;title:string;
 /** The readout under the title, e.g. "12%" or "6.5/8 GB (81%)". */
 readout:string;
 lines:GraphLine[];
 /** Fixed top of the graph (100 for percentages), null for an automatic scale. */
 max:number|null;unit:GraphUnit;
 /** Device detail for the 모니터 (disk device, adapter name). */
 device?:string;
}
const whole=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:0});
export function formatPercentValue(value:number|null){return value===null?'—':(value<10?decimal1:whole).format(value)+'%';}
export function formatGiB(value:number|null,digits=1){return value===null?'—':new Intl.NumberFormat('ko-KR',{maximumFractionDigits:digits}).format(value/1024**3)+' GB';}
/** Windows-style bit rate: 59 Kbps, 1.2 Mbps. */
export function formatBits(bytesPerSecond:number|null){
 if(bytesPerSecond===null)return '—';
 const bits=bytesPerSecond*8;
 if(bits<1000)return whole.format(bits)+' bps';
 if(bits<1e6)return decimal1.format(bits/1e3)+' Kbps';
 if(bits<1e9)return decimal1.format(bits/1e6)+' Mbps';
 return decimal1.format(bits/1e9)+' Gbps';
}
export function formatRateValue(bytesPerSecond:number|null){
 if(bytesPerSecond===null)return '—';
 if(bytesPerSecond<1024)return whole.format(bytesPerSecond)+' B/s';
 const units=['KB/s','MB/s','GB/s'];let size=bytesPerSecond/1024,index=0;while(size>=1024&&index<units.length-1){size/=1024;index++;}
 return decimal1.format(size)+' '+units[index];
}
export function formatWatts(value:number|null){return value===null?'—':(value<10?new Intl.NumberFormat('ko-KR',{maximumFractionDigits:2}):decimal1).format(value)+' W';}
/** A graph value in its unit (axis labels, readouts). */
export function formatUnit(unit:GraphUnit,value:number|null):string{
 switch(unit){
  case 'percent':return formatPercentValue(value);
  case 'bytes':return formatGiB(value);
  case 'bytesPerSecond':return formatRateValue(value);
  case 'bitsPerSecond':return formatBits(value);
  case 'watts':return formatWatts(value);
 }
}
/** A round top for an automatic scale (1, 2, 5 × 10ⁿ), never below `floor`. */
export function niceMax(peak:number,floor=1):number{
 const value=Math.max(peak,floor);const power=10**Math.floor(Math.log10(value));
 for(const step of [1,2,5,10])if(value<=step*power)return step*power;
 return 10*power;
}
export interface ItemContext {resources?:TaskResources|undefined;snapshot?:SystemMetrics|undefined}

/** Every resource the 모니터 lists, in Windows order; items without data at all are left out (no GPU sensor, no NPU, no Docker). */
export function resourceItems(perf:PerfData,context:ItemContext={}):ResourceItem[]{
 const s=perf.summary,items:ResourceItem[]=[],host=context.snapshot?.host;
 // CPU
 const cpu=s.cpu??[],hz=lastValue(s.cpuHz);
 items.push({id:'cpu',kind:'cpu',title:'CPU',readout:formatPercentValue(lastValue(cpu))+(hz?' '+decimal1.format(hz/1e9)+'GHz':''),lines:[{key:'cpu',label:'사용률',points:cpu,tone:'cpu'}],max:100,unit:'percent'});
 // Memory: percent of total for the graph, GB in the readout
 const used=s.memUsed??[],total=lastValue(s.memTotal),usedNow=lastValue(used);
 const memPct=s.memTotal?.length&&s.memTotal.length>1?percentOf(used,s.memTotal):total?used.map(([at,value])=>[at,Math.min(100,value/total*100)] as Point):[];
 items.push({id:'memory',kind:'memory',title:'메모리',readout:usedNow!==null&&total?formatGiB(usedNow).replace(' GB','')+'/'+formatGiB(total)+' ('+formatPercentValue(usedNow/total*100)+')':'—',lines:[{key:'memory',label:'사용 중',points:memPct,tone:'memory'}],max:100,unit:'percent'});
 // Disks
 perf.disks.forEach((disk,index)=>{
  const hasActive=disk.active.length>0,mount=diskMounts(disk.device,perf).at(0);
  const title='디스크 '+index+(mount?' ('+mount+')':'');
  items.push(hasActive
   ?{id:'disk:'+disk.device,kind:'disk',device:disk.device,title,readout:formatPercentValue(lastValue(disk.active)),lines:[{key:'active',label:'활성 시간',points:disk.active,tone:'disk'}],max:100,unit:'percent'}
   :{id:'disk:'+disk.device,kind:'disk',device:disk.device,title,readout:'읽기 '+formatRateValue(lastValue(disk.read))+' · 쓰기 '+formatRateValue(lastValue(disk.write)),lines:[{key:'read',label:'읽기',points:disk.read,tone:'disk'},{key:'write',label:'쓰기',points:disk.write,tone:'disk',alt:true}],max:null,unit:'bytesPerSecond'});
 });
 // Network adapters
 for(const nic of perf.networks)items.push({id:'net:'+nic.device,kind:'network',device:nic.device,title:adapterLabel(nic.device)+' '+nic.device,
  readout:'S: '+formatBits(lastValue(nic.tx))+' R: '+formatBits(lastValue(nic.rx)),
  lines:[{key:'tx',label:'보내기',points:nic.tx,tone:'network',alt:true},{key:'rx',label:'받기',points:nic.rx,tone:'network'}],max:null,unit:'bitsPerSecond'});
 // GPU (AgentOS sensor; node_exporter has none on macOS)
 const gpu=s.gpu??[];
 if(gpu.length||host?.gpu||context.resources?.gpus.length){
  const name=context.resources?.gpus[0]?.name;
  items.push({id:'gpu',kind:'gpu',title:'GPU'+(name?' 0':''),readout:formatPercentValue(lastValue(gpu)),lines:[{key:'gpu',label:'사용률',points:gpu,tone:'gpu'}],max:100,unit:'percent',...name?{device:name}:{}});
 }
 // Neural Engine / NPU: power (Apple publishes no utilisation)
 const npu=s.npuPower??[],accelerators=host?.accelerators;
 if(npu.length||accelerators?.length){
  const ane=accelerators?.some(item=>item.kind==='ane')??true,active=lastValue(s.npuActive);
  items.push({id:'npu',kind:'npu',title:ane?'Neural Engine':'NPU',readout:formatWatts(lastValue(npu))+(active===null?'':active>0?' · 작동 중':' · 유휴'),lines:[{key:'npu',label:'전력',points:npu,tone:'npu'}],max:null,unit:'watts'});
 }
 // Docker VM (execution budget, Control's sample)
 const compute=context.snapshot?.compute,metric=compute?.metric;
 if(metric)items.push({id:'docker',kind:'docker',title:'Docker VM',readout:'예약 '+formatGiB(compute!.reservedBytes)+' / '+formatGiB(metric.capacityBytes),lines:[],max:100,unit:'percent'});
 return items;
}
/** Volumes that live on a disk: Linux by device name (/dev/sda1 on sda); with one disk (macOS APFS containers) all of them. */
export function diskMounts(device:string,perf:Pick<PerfData,'volumes'|'disks'>):string[]{
 const own=perf.volumes.filter(volume=>volume.device.replace('/dev/','').startsWith(device));
 return (own.length?own:perf.disks.length===1?perf.volumes:[]).map(volume=>volume.mount);
}

/** The four (five) tiles of the graph strip above the process table. */
export type StripKey='cpu'|'memory'|'disk'|'network'|'gpu';
export function stripItems(perf:PerfData,context:ItemContext={}):(ResourceItem&{strip:StripKey})[]{
 const items=resourceItems(perf,context),find=(id:string)=>items.find(item=>item.id===id);
 const out:(ResourceItem&{strip:StripKey})[]=[];
 out.push({...find('cpu')!,strip:'cpu'},{...find('memory')!,strip:'memory'});
 // Disk: the busiest disk's active time (Prometheus) or all disks' read + write (live fallback)
 const disks=items.filter(item=>item.kind==='disk');
 if(disks.length){
  const anyActive=perf.disks.some(disk=>disk.active.length);
  if(anyActive){const busiest=[...disks].sort((a,b)=>(lastValue(b.lines[0]?.points)??0)-(lastValue(a.lines[0]?.points)??0))[0]!;out.push({...busiest,title:'디스크',strip:'disk'});}
  else{
   const read=sumSeries(...perf.disks.map(disk=>disk.read)),write=sumSeries(...perf.disks.map(disk=>disk.write));
   out.push({id:'disk',kind:'disk',title:'디스크',readout:formatRateValue((lastValue(read)??0)+(lastValue(write)??0)),lines:[{key:'read',label:'읽기',points:read,tone:'disk'},{key:'write',label:'쓰기',points:write,tone:'disk',alt:true}],max:null,unit:'bytesPerSecond',strip:'disk'});
  }
 }else out.push({id:'disk',kind:'disk',title:'디스크',readout:'—',lines:[],max:100,unit:'percent',strip:'disk'});
 // Network: every adapter together
 const rx=sumSeries(...perf.networks.map(nic=>nic.rx)),tx=sumSeries(...perf.networks.map(nic=>nic.tx));
 out.push({id:'network',kind:'network',title:'네트워크',readout:'S: '+formatBits(lastValue(tx))+' R: '+formatBits(lastValue(rx)),lines:[{key:'tx',label:'보내기',points:tx,tone:'network',alt:true},{key:'rx',label:'받기',points:rx,tone:'network'}],max:null,unit:'bitsPerSecond',strip:'network'});
 const gpu=find('gpu');if(gpu)out.push({...gpu,title:'GPU',strip:'gpu'});
 return out;
}
/** The top of an item's graph within the window. */
export function graphMax(item:Pick<ResourceItem,'max'|'unit'|'lines'>,from:number):number{
 if(item.max!==null)return item.max;
 const peak=Math.max(0,...item.lines.flatMap(line=>line.points.filter(([at])=>at>=from).map(([,value])=>value)));
 return item.unit==='watts'?niceMax(peak,1):item.unit==='bitsPerSecond'?niceMax(peak*8,100_000)/8:niceMax(peak,100*1024);
}
/** Maps a menu bar deep link (requestMetricTab keys of the former resource monitor) to a 모니터 item. */
export function itemForMetricTab(key:string,items:readonly Pick<ResourceItem,'id'|'kind'>[]):string{
 const kind=key==='overview'?'cpu':key==='sensors'?'gpu':key==='compute'?'docker':key;
 return items.find(item=>item.kind===kind)?.id??(key==='sensors'?items.find(item=>item.kind==='npu')?.id:undefined)??'cpu';
}
