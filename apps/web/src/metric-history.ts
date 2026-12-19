import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {memoryComposition} from './memory-usage-state.ts';
import {acceleratorPeakUsage,acceleratorTotalWatts} from './accelerator-state.ts';
import type {Point} from './task-manager-promql.ts';

/*
 * The graph history of the desktop's status surfaces (menu bar popovers, 시스템 리소스 widget, the task manager's GPU tab). With the
 * background collector it is a Prometheus range query (historyFromPrometheus): reloading the page or hiding the tab loses nothing.
 * Without it, the samples Control reports every 5 s are kept in browser memory only (appendHistory) for the task manager's live
 * fallback; nothing is stored (the former sessionStorage copy is removed once, clearStoredHistory).
 */
/** One real sample on the server clock. Missing sensors stay null (drawn as gaps), never 0. */
export interface MetricPoint {at:number;cpu:number|null;cpuUser:number|null;cpuSystem:number|null;gpu:number|null;memory:number|null;memoryParts:number[]|null;rx:number|null;tx:number|null;npuWatts:number|null;npuUsage:number|null}
export const historyWindowMs=6*60_000;
/** Samples further apart than this are not joined by a line: the stream was paused, hidden or failing. */
export const historyGapMs=16_000;
/** The gap for a series sampled every `stepSec` (a Prometheus range step): a missed scrape or two still joins, more breaks the line. */
export const historyGapFor=(stepSec:number)=>Math.max(historyGapMs,Math.ceil(stepSec*2.5)*1000);

export function metricPoint(snapshot:SystemMetrics):MetricPoint{
 const host=snapshot.host,b=host.memory.breakdown,parts=memoryComposition(host.memory);
 return {at:snapshot.sampledAt,cpu:host.cpu.usagePercent,cpuUser:host.cpu.userPercent,cpuSystem:host.cpu.systemPercent,gpu:host.gpu?.usagePercent??null,
  memory:b&&host.memory.totalBytes>0?b.usedBytes/host.memory.totalBytes*100:null,
  memoryParts:parts?.map(part=>part.bytes/host.memory.totalBytes*100)??null,
  rx:host.network?.receivedBytesPerSecond??null,tx:host.network?.sentBytesPerSecond??null,
  npuWatts:acceleratorTotalWatts(host.accelerators),npuUsage:acceleratorPeakUsage(host.accelerators)};
}
/** Appends a new sample once (cached repeats are ignored), drops samples outside the window, and resets on a clock regression. */
export function appendHistory(history:readonly MetricPoint[],point:MetricPoint):readonly MetricPoint[]{
 const last=history.at(-1);
 if(last&&point.at===last.at)return history;
 const base=last&&point.at<last.at?[]:history;
 const start=point.at-historyWindowMs;
 const kept=base.filter(item=>item.at>=start);
 return [...kept,point];
}

/** The key under which earlier versions kept the graph history in the tab (sessionStorage); removed once, never written again. */
export const legacyHistoryStorageKey='agent-os.system-metrics.history.v1';
let legacyCleared=false;
export function clearStoredHistory(){
 if(legacyCleared)return;legacyCleared=true;
 try{sessionStorage.removeItem(legacyHistoryStorageKey);}catch{/* storage disabled */}
}

/**
 * The memory composition in percent of the total (앱·익명, Wired, 압축, 캐시, 여유, 기타) from byte values that may come from
 * different scrapes: small disagreements are clamped and the parts renormalised to 100; a sample that does not fit at all is a gap.
 */
export function memoryPartsOf(total:number|undefined,used:number|undefined,wired:number|undefined,compressed:number|undefined,cached:number|undefined,free:number|undefined):number[]|null{
 if(total===undefined||used===undefined||wired===undefined||compressed===undefined||cached===undefined||free===undefined||!(total>0))return null;
 const values=[used-wired-compressed,wired,compressed,cached,free,total-used-cached-free];
 // Allow 1% of slack between series (rounding, a scrape apart); beyond that the breakdown is not a partition.
 if(values.some(value=>!Number.isFinite(value)||value<-total*0.01))return null;
 const clamped=values.map(value=>Math.max(0,value)),sum=clamped.reduce((a,b)=>a+b,0);
 return sum>0?clamped.map(value=>value/sum*100):null;
}

/** Prometheus series by key (statusbarExpressions, read with bySummaryKey) as graph points, one per range step. */
export function historyFromPrometheus(byKey:Record<string,readonly Point[]>):MetricPoint[]{
 const maps:Record<string,Map<number,number>>={},times=new Set<number>();
 for(const [key,points] of Object.entries(byKey)){const map=new Map<number,number>();for(const [at,value] of points)if(Number.isFinite(value)){map.set(at,value);times.add(at);}maps[key]=map;}
 const get=(key:string,at:number)=>maps[key]?.get(at);
 const nonNegative=(value:number|undefined)=>value===undefined?null:Math.max(0,value);
 const percent=(value:number|undefined)=>value===undefined?null:Math.min(100,Math.max(0,value));
 return [...times].sort((a,b)=>a-b).map(at=>{
  const total=get('memTotal',at),used=get('memUsed',at);
  return {at,cpu:percent(get('cpu',at)),cpuUser:percent(get('cpuUser',at)),cpuSystem:percent(get('cpuSystem',at)),gpu:percent(get('gpu',at)),
   memory:total!==undefined&&used!==undefined&&total>0?Math.min(100,Math.max(0,used/total*100)):null,
   memoryParts:memoryPartsOf(total,used,get('memWired',at),get('memCompressed',at),get('memCached',at),get('memFree',at)),
   rx:nonNegative(get('rx',at)),tx:nonNegative(get('tx',at)),npuWatts:nonNegative(get('npuPower',at)),npuUsage:percent(get('npuUsage',at))};
 });
}

export type SeriesKey='cpu'|'cpuUser'|'cpuSystem'|'gpu'|'memory'|'rx'|'tx'|'npuWatts'|'npuUsage';
/** Splits a series into continuous runs: a null value or a stream gap ends a run. */
export function seriesRuns(history:readonly MetricPoint[],key:SeriesKey,gapMs=historyGapMs):{at:number;value:number}[][]{
 const runs:{at:number;value:number}[][]=[];let current:{at:number;value:number}[]=[],previous:number|undefined;
 for(const point of history){
  const value=point[key];
  if(value===null||(previous!==undefined&&point.at-previous>gapMs)){if(current.length)runs.push(current);current=[];}
  if(value!==null)current.push({at:point.at,value});
  previous=point.at;
 }
 if(current.length)runs.push(current);
 return runs;
}
export function seriesPeak(history:readonly MetricPoint[],key:SeriesKey):number|null{
 let peak:number|null=null;for(const point of history){const value=point[key];if(value!==null&&(peak===null||value>peak))peak=value;}return peak;
}

export interface StackedPoint {at:number;values:readonly number[]}
/** Keep the entire partition aligned; a missing component invalidates that sample, not just one band. */
export function stackedRuns(history:readonly MetricPoint[],kind:'cpu'|'memory',gapMs=historyGapMs):StackedPoint[][] {
 const runs:StackedPoint[][]=[];let current:StackedPoint[]=[],previous:number|undefined;
 for(const point of history){
  const values=kind==='memory'?point.memoryParts:point.cpuUser!==null&&point.cpuSystem!==null?[point.cpuUser,point.cpuSystem]:null;
  if(values===null||(previous!==undefined&&point.at-previous>gapMs)){if(current.length)runs.push(current);current=[];}
  if(values!==null)current.push({at:point.at,values});
  previous=point.at;
 }
 if(current.length)runs.push(current);
 return runs;
}
