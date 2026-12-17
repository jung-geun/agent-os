import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {memoryComposition} from './memory-usage-state.ts';
import {acceleratorPeakUsage,acceleratorTotalWatts} from './accelerator-state.ts';

/** One real sample on the server clock. Missing sensors stay null (drawn as gaps), never 0. */
export interface MetricPoint {at:number;cpu:number|null;cpuUser:number|null;cpuSystem:number|null;gpu:number|null;memory:number|null;memoryParts:number[]|null;rx:number|null;tx:number|null;npuWatts:number|null;npuUsage:number|null}
export const historyWindowMs=6*60_000;
/** Samples further apart than this are not joined by a line: the stream was paused, hidden or failing. */
export const historyGapMs=16_000;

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
export type SeriesKey='cpu'|'cpuUser'|'cpuSystem'|'gpu'|'memory'|'rx'|'tx'|'npuWatts'|'npuUsage';
const nullableNumber=(value:unknown):value is number|null=>value===null||typeof value==='number'&&Number.isFinite(value)&&value>=0;
/** Restores a stored history; anything malformed is discarded rather than drawn. Window trimming happens on the next real sample. */
export function parseHistory(text:string|null):readonly MetricPoint[]{
 if(!text)return [];
 const value:unknown=JSON.parse(text);
 if(!Array.isArray(value))return [];
 const points:MetricPoint[]=[];
 for(const item of value){
  if(!item||typeof item!=='object')return [];
  const p=item as Record<string,unknown>;
  if(typeof p.at!=='number'||!Number.isFinite(p.at)||!nullableNumber(p.cpu)||!nullableNumber(p.gpu)||!nullableNumber(p.memory)||!nullableNumber(p.rx)||!nullableNumber(p.tx))return [];
  if(!nullableNumber(p.cpuUser)||!nullableNumber(p.cpuSystem)||!validMemoryParts(p.memoryParts))return [];
  // Histories stored before the accelerator series simply lack them.
  const npuWatts=p.npuWatts===undefined?null:p.npuWatts,npuUsage=p.npuUsage===undefined?null:p.npuUsage;
  if(!nullableNumber(npuWatts)||!nullableNumber(npuUsage))return [];
  if(points.length&&p.at<=points.at(-1)!.at)return [];
  points.push({at:p.at,cpu:p.cpu,cpuUser:p.cpuUser,cpuSystem:p.cpuSystem,gpu:p.gpu,memory:p.memory,memoryParts:p.memoryParts,rx:p.rx,tx:p.tx,npuWatts,npuUsage});
 }
 return points.slice(-Math.ceil(historyWindowMs/1000));
}
/** Splits a series into continuous runs: a null value or a stream gap ends a run. */
export function seriesRuns(history:readonly MetricPoint[],key:SeriesKey):{at:number;value:number}[][]{
 const runs:{at:number;value:number}[][]=[];let current:{at:number;value:number}[]=[],previous:number|undefined;
 for(const point of history){
  const value=point[key];
  if(value===null||(previous!==undefined&&point.at-previous>historyGapMs)){if(current.length)runs.push(current);current=[];}
  if(value!==null)current.push({at:point.at,value});
  previous=point.at;
 }
 if(current.length)runs.push(current);
 return runs;
}
export function seriesPeak(history:readonly MetricPoint[],key:SeriesKey):number|null{
 let peak:number|null=null;for(const point of history){const value=point[key];if(value!==null&&(peak===null||value>peak))peak=value;}return peak;
}

function validMemoryParts(value:unknown):value is number[]|null {
 return value===null||Array.isArray(value)&&value.length===6&&value.every(part=>typeof part==='number'&&Number.isFinite(part)&&part>=0&&part<=100)&&Math.abs(value.reduce((sum,part)=>sum+part,0)-100)<0.000001;
}
export interface StackedPoint {at:number;values:readonly number[]}
/** Keep the entire partition aligned; a missing component invalidates that sample, not just one band. */
export function stackedRuns(history:readonly MetricPoint[],kind:'cpu'|'memory'):StackedPoint[][] {
 const runs:StackedPoint[][]=[];let current:StackedPoint[]=[],previous:number|undefined;
 for(const point of history){
  const values=kind==='memory'?point.memoryParts:point.cpuUser!==null&&point.cpuSystem!==null?[point.cpuUser,point.cpuSystem]:null;
  if(values===null||(previous!==undefined&&point.at-previous>historyGapMs)){if(current.length)runs.push(current);current=[];}
  if(values!==null)current.push({at:point.at,values});
  previous=point.at;
 }
 if(current.length)runs.push(current);
 return runs;
}
