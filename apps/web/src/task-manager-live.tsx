import {useEffect,useMemo,useState} from 'react';
import {useQueries} from '@tanstack/react-query';
import type {CollectorStatus,PromQueryResult} from '@agent-os/contracts/metrics-collector';
import type {TaskResources} from '@agent-os/contracts/task-manager';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {api} from './api.ts';
import type {MetricPoint} from './metric-history.ts';
import {
 bySummaryKey,coresQuery,disksQuery,filesystemsQuery,liveRate,liveWindow,networksQuery,parseCores,parseDisks,parseFilesystems,parseNetworks,summaryQuery,
 type CoreSeries,type DiskSeries,type NetworkSeries,type Point,type VolumeInfo,
} from './task-manager-promql.ts';

/*
 * The 작업 관리자's resource data (graph strip, 모니터): Prometheus range queries (task-manager-promql.ts) refreshed every scrape while the
 * window is visible. Without a queryable collector (off, installing, failed, Docker image) the same shape is built from what Control
 * already samples — the shared 5 s system sample (useSystemMetrics) and the task manager's own resources poll — kept in browser memory
 * only for the graph window: nothing is stored, and there is no history ("Prometheus 수집기를 켜면 기록이 보입니다").
 */
export type PerfSource='prometheus'|'live';
export interface PerfData {
 source:PerfSource;
 /** Why the live fallback is shown (collector off, not answering, query failed); null on Prometheus. */
 reason:string|null;
 scrapeSec:number;rangeSec:number;
 /** Graph window in ms. */
 from:number;to:number;
 summary:Record<string,Point[]>;
 cores:CoreSeries[];disks:DiskSeries[];networks:NetworkSeries[];volumes:VolumeInfo[];
 loading:boolean;
}
const statusPath='/api/system/task-manager/prometheus';
const rangeUrl=(query:string,start:number,end:number,step:number)=>statusPath+'/query_range?query='+encodeURIComponent(query)+'&start='+start+'&end='+end+'&step='+step;
const instantUrl=(query:string)=>statusPath+'/query?query='+encodeURIComponent(query);
/** Interfaces the fallback leaves out (the same families as the PromQL filter). */
const virtualNic=/^(lo|utun|awdl|llw|bridge|veth|docker|br-|gif|stf|anpi|ap\d|nan\d|virbr|tailscale|wg|tun|tap)/;

/** One resources sample reduced to what the fallback graphs need. */
interface RingSample {at:number;cores:(number|null)[];disks:{name:string;read:number|null;write:number|null}[];nics:{name:string;rx:number|null;tx:number|null}[]}
export function ringSample(resources:TaskResources):RingSample{
 return {at:resources.sampledAt,
  cores:resources.cpu.cores.map(core=>core.userPercent===null||core.systemPercent===null?null:Math.min(100,core.userPercent+core.systemPercent)),
  disks:(resources.diskIo?.devices.length?resources.diskIo.devices:resources.diskIo?[{name:'disk',readBytesPerSecond:resources.diskIo.readBytesPerSecond,writtenBytesPerSecond:resources.diskIo.writtenBytesPerSecond}]:[]).map(device=>({name:device.name,read:device.readBytesPerSecond,write:device.writtenBytesPerSecond})),
  nics:resources.interfaces.filter(item=>!virtualNic.test(item.name)&&((item.receivedBytes??0)>0||(item.sentBytes??0)>0)).map(item=>({name:item.name,rx:item.receivedBytesPerSecond,tx:item.sentBytesPerSecond}))};
}
export function appendRing(ring:readonly RingSample[],sample:RingSample,keepMs:number):RingSample[]{
 if(ring.at(-1)?.at===sample.at)return [...ring];
 const base=ring.length&&sample.at<ring.at(-1)!.at?[]:ring;
 return [...base.filter(item=>item.at>=sample.at-keepMs),sample];
}
const pts=<T,>(items:readonly T[],at:(item:T)=>number,value:(item:T)=>number|null|undefined):Point[]=>items.flatMap(item=>{const v=value(item);return v==null||!Number.isFinite(v)?[]:[[at(item),v] as Point];});
const pressureLevel={normal:0,warning:1,critical:2} as const;

/** The fallback: Control's 5 s samples (browser memory) and the resources ring, in the Prometheus shape. */
export function fallbackPerf(input:{history:readonly MetricPoint[];snapshot:SystemMetrics|undefined;ring:readonly RingSample[];resources:TaskResources|undefined;from:number}):Pick<PerfData,'summary'|'cores'|'disks'|'networks'|'volumes'>{
 const history=input.history.filter(point=>point.at>=input.from),ring=input.ring.filter(sample=>sample.at>=input.from),host=input.snapshot?.host,at=input.snapshot?.sampledAt??Date.now();
 const total=host?.memory.totalBytes??input.resources?.memory.totalBytes??null,b=host?.memory.breakdown,swap=input.resources?.memory.swap;
 const one=(value:number|null|undefined):Point[]=>value==null||!Number.isFinite(value)?[]:[[at,value]];
 const summary:Record<string,Point[]>={
  cpu:pts(history,p=>p.at,p=>p.cpu),cpuUser:pts(history,p=>p.at,p=>p.cpuUser),cpuSystem:pts(history,p=>p.at,p=>p.cpuSystem),
  memUsed:total?pts(history,p=>p.at,p=>p.memory===null?null:p.memory/100*total):[],memTotal:one(total),
  gpu:pts(history,p=>p.at,p=>p.gpu),npuPower:pts(history,p=>p.at,p=>p.npuWatts),
  cpuCount:one(host?.cpu.logicalCores??input.resources?.cpu.cores.length),uptime:one(host?.uptimeSeconds),
  load1:one(host?.cpu.loadAverage[0]),load5:one(host?.cpu.loadAverage[1]),load15:one(host?.cpu.loadAverage[2]),
  memCompressed:one(b?.compressedBytes),memWired:one(b?.wiredBytes),memCached:one(b?.cachedBytes),
  memAvailable:one(b?.availableBytes),swapUsed:one(swap?.usedBytes),swapTotal:one(swap?.totalBytes),
  memPressure:one(host?.memoryPressure?pressureLevel[host.memoryPressure as keyof typeof pressureLevel]:null),
  power:one(host?.power?.totalWatts),
  npuActive:one(host?.accelerators?.some(item=>item.state==='active')?1:host?.accelerators?.length?0:null),
 };
 const coreCount=Math.max(0,...ring.map(sample=>sample.cores.length));
 const cores=Array.from({length:coreCount},(_,index)=>({cpu:String(index),points:pts(ring,s=>s.at,s=>s.cores[index])}));
 const diskNames=[...new Set(ring.flatMap(sample=>sample.disks.map(disk=>disk.name)))];
 const disks=diskNames.map(device=>({device,read:pts(ring,s=>s.at,s=>s.disks.find(d=>d.name===device)?.read),write:pts(ring,s=>s.at,s=>s.disks.find(d=>d.name===device)?.write),active:[],latency:[]}));
 const nicNames=[...new Set(ring.flatMap(sample=>sample.nics.map(nic=>nic.name)))];
 const networks=nicNames.map(device=>({device,rx:pts(ring,s=>s.at,s=>s.nics.find(n=>n.name===device)?.rx),tx:pts(ring,s=>s.at,s=>s.nics.find(n=>n.name===device)?.tx)}))
  .sort((a,b)=>[...b.rx,...b.tx].reduce((s,[,v])=>s+v,0)-[...a.rx,...a.tx].reduce((s,[,v])=>s+v,0));
 const volumes=(input.resources?.volumes??[]).map(volume=>({device:volume.device,mount:volume.mount,fstype:'',sizeBytes:volume.totalBytes,availBytes:volume.availableBytes}));
 return {summary,cores,disks,networks,volumes};
}

/** Why there is no Prometheus data, in the owner's words. */
export function fallbackReason(status:CollectorStatus|undefined,statusError:Error|null,queryError:Error|null):string{
 if(statusError)return '수집기 상태를 읽지 못해 실시간 표본만 보여 줍니다.';
 if(!status)return '수집기 상태를 확인하는 중입니다. 그동안 실시간 표본을 보여 줍니다.';
 if(!status.enabled)return 'Prometheus 수집기가 꺼져 있어 실시간 표본만 보여 줍니다(저장 안 함). 수집기를 켜면 기록이 보입니다.';
 if(status.phase==='installing')return 'Prometheus 수집기를 내려받는 중입니다. 끝나면 그래프가 Prometheus로 바뀌고 기록이 쌓입니다.';
 if(status.phase==='unsupported')return '이 플랫폼은 Prometheus 수집기를 지원하지 않아 실시간 표본만 보여 줍니다.';
 if(status.phase==='error')return 'Prometheus 수집기에 문제가 있어 실시간 표본만 보여 줍니다'+(status.lastError?': '+status.lastError:'.');
 if(queryError)return 'Prometheus 질의가 실패해 실시간 표본을 보여 줍니다: '+queryError.message;
 return 'Prometheus가 아직 응답하지 않아 실시간 표본을 보여 줍니다.';
}

export function usePerfData({rangeSec,live,status,statusError,resources,history,snapshot}:{rangeSec:number;live:boolean;status:CollectorStatus|undefined;statusError:Error|null;resources:TaskResources|undefined;history:readonly MetricPoint[];snapshot:SystemMetrics|undefined}):PerfData{
 const scrapeSec=Math.max(1,status?.settings.scrapeIntervalSec??5),queryable=!!status?.queryable,win=liveRate(scrapeSec);
 const refetch=live&&queryable?Math.max(5,scrapeSec)*1000:false as const;
 const ranged=(name:string,query:string)=>({
  queryKey:['task-manager','perf',name,rangeSec,scrapeSec],
  queryFn:()=>{const {start,end,step}=liveWindow(Date.now(),rangeSec,scrapeSec);return api<PromQueryResult>(rangeUrl(query,start,end,step));},
  enabled:live&&queryable,refetchInterval:refetch,refetchIntervalInBackground:false,refetchOnWindowFocus:false,retry:false,
  placeholderData:(previous:PromQueryResult|undefined)=>previous,
 });
 const results=useQueries({queries:[
  ranged('summary',summaryQuery(win)),ranged('cores',coresQuery(win)),ranged('disks',disksQuery(win)),ranged('networks',networksQuery(win)),
  {queryKey:['task-manager','perf','volumes'],queryFn:()=>api<PromQueryResult>(instantUrl(filesystemsQuery)),enabled:live&&queryable,refetchInterval:live&&queryable?30_000:false as const,refetchOnWindowFocus:false,retry:false,placeholderData:(previous:PromQueryResult|undefined)=>previous},
 ]});
 const [summary,cores,disks,networks,volumes]=results;
 // The fallback ring follows the resources poll (its 2 s samples), whatever the source, so a collector failure keeps a few minutes.
 const [ring,setRing]=useState<RingSample[]>([]);
 useEffect(()=>{if(resources)setRing(current=>appendRing(current,ringSample(resources),15*60_000));},[resources]);
 const failure=(summary?.error??null) as Error|null;
 const usePrometheus=queryable&&!failure&&!!summary?.data;
 const stamp=results.map(result=>result.dataUpdatedAt).join(',');
 const to=usePrometheus?Math.max(summary!.dataUpdatedAt,...(summary!.data!.series.flatMap(series=>series.points.slice(-1).map(point=>point[0])))):Math.max(snapshot?.sampledAt??0,resources?.sampledAt??0,history.at(-1)?.at??0)||Date.now();
 const from=to-rangeSec*1000;
 return useMemo<PerfData>(()=>{
  if(usePrometheus)return {source:'prometheus',reason:null,scrapeSec,rangeSec,from,to,summary:bySummaryKey(summary!.data),cores:parseCores(cores?.data),disks:parseDisks(disks?.data),networks:parseNetworks(networks?.data),volumes:parseFilesystems(volumes?.data),loading:false};
  return {source:'live',reason:queryable&&!failure&&summary?.isPending?null:fallbackReason(status,statusError,failure),scrapeSec,rangeSec,from,to,...fallbackPerf({history,snapshot,ring,resources,from}),loading:queryable&&!!summary?.isPending};
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[usePrometheus,stamp,ring,history,snapshot,resources,status,statusError,rangeSec,scrapeSec,from,to]);
}
