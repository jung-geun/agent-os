import {describe,expect,it} from 'vitest';
import {appendHistory,clearStoredHistory,historyFromPrometheus,historyGapFor,historyWindowMs,legacyHistoryStorageKey,memoryPartsOf,metricPoint,seriesPeak,seriesRuns,stackedRuns,type MetricPoint} from '../../apps/web/src/metric-history.ts';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';

const point=(at:number,cpu:number|null,rx:number|null=null):MetricPoint=>({at,cpu,cpuUser:null,cpuSystem:null,gpu:null,memory:null,memoryParts:null,rx,tx:null,npuWatts:null,npuUsage:null});

describe('resource graph history',()=>{
 it('ignores a cached repeat of the same server sample',()=>{
  const once=appendHistory([],point(1000,10));
  expect(appendHistory(once,point(1000,99))).toBe(once);
 });
 it('drops samples older than the window and resets when the server clock goes backwards',()=>{
  let history=appendHistory([],point(0,1));
  history=appendHistory(history,point(historyWindowMs+1,2));
  expect(history.map(item=>item.at)).toEqual([historyWindowMs+1]);
  expect(appendHistory(history,point(5,3)).map(item=>item.at)).toEqual([5]);
 });
 it('breaks lines at missing sensors and stream gaps instead of drawing zero',()=>{
  const history=[point(0,10),point(5000,20),point(10000,null),point(15000,30),point(60000,40)];
  expect(seriesRuns(history,'cpu').map(run=>run.map(item=>item.value))).toEqual([[10,20],[30],[40]]);
  expect(seriesRuns(history,'rx')).toEqual([]);
  expect(seriesPeak(history,'cpu')).toBe(40);
  expect(seriesPeak(history,'rx')).toBeNull();
 });
 it('stores nothing: the former sessionStorage history is removed once and never written',()=>{
  const store=new Map<string,string>([[legacyHistoryStorageKey,'[]'],['other','x']]),writes:string[]=[];
  const storage={getItem:(key:string)=>store.get(key)??null,setItem:(key:string,value:string)=>{writes.push(key);store.set(key,value);},removeItem:(key:string)=>{store.delete(key);}};
  const original=Reflect.get(globalThis,'sessionStorage');Reflect.set(globalThis,'sessionStorage',storage);
  try{
   clearStoredHistory();clearStoredHistory();
   expect(store.has(legacyHistoryStorageKey)).toBe(false);expect(store.get('other')).toBe('x');expect(writes).toEqual([]);
  }finally{if(original===undefined)Reflect.deleteProperty(globalThis,'sessionStorage');else Reflect.set(globalThis,'sessionStorage',original);}
 });
 it('turns the collector range (series by key) into graph points, one per step, with gaps where a series has none',()=>{
  const GiB=1024**3,t=1_700_000_000_000;
  const history=historyFromPrometheus({
   cpu:[[t,20],[t+5000,130]],cpuUser:[[t,15],[t+5000,20]],cpuSystem:[[t,5]],gpu:[[t+5000,4]],
   memTotal:[[t,32*GiB],[t+5000,32*GiB]],memUsed:[[t,20*GiB],[t+5000,20*GiB]],memWired:[[t,4*GiB]],memCompressed:[[t,2*GiB]],memCached:[[t,5*GiB]],memFree:[[t,3*GiB]],
   rx:[[t,1000],[t+15_000,2000]],tx:[[t,500]],
  });
  expect(history.map(item=>item.at)).toEqual([t,t+5000,t+15_000]);
  expect(history[0]).toMatchObject({cpu:20,cpuUser:15,cpuSystem:5,gpu:null,memory:62.5,rx:1000,tx:500});
  expect(history[0]!.memoryParts!.map(value=>Math.round(value*100)/100)).toEqual([43.75,12.5,6.25,15.63,9.38,12.5]);
  expect(history[1]).toMatchObject({cpu:100,cpuSystem:null,memoryParts:null,gpu:4});
  expect(stackedRuns(history,'cpu').map(run=>run.length)).toEqual([1]);
  expect(seriesRuns(history,'rx',historyGapFor(5)).map(run=>run.length)).toEqual([1,1]);
  expect(historyGapFor(5)).toBe(16_000);expect(historyGapFor(15)).toBe(38_000);
 });
 it('keeps a memory partition from series a scrape apart, and drops one that does not add up',()=>{
  const parts=memoryPartsOf(100,60,20,10,20,10)!;expect(parts.map(Math.round)).toEqual([30,20,10,20,10,10]);
  expect(memoryPartsOf(100,60,20,10,25,15.5)!.reduce((a,b)=>a+b,0)).toBeCloseTo(100);
  expect(memoryPartsOf(100,60,50,20,20,10)).toBeNull();
  expect(memoryPartsOf(100,60,20,10,20,undefined)).toBeNull();expect(memoryPartsOf(0,0,0,0,0,0)).toBeNull();
 });
 it('keeps disjoint memory components without counting used or available twice',()=>{
  const snapshot={sampledAt:1000,host:{cpu:{usagePercent:40,userPercent:30,systemPercent:10},memory:{totalBytes:1000,breakdown:{usedBytes:600,wiredBytes:200,compressedBytes:100,cachedBytes:200,freeBytes:100,availableBytes:300}}}} as SystemMetrics;
  const sample=metricPoint(snapshot);
  expect(sample.memoryParts).toEqual([30,20,10,20,10,10]);
  expect(sample.memoryParts!.reduce((sum,value)=>sum+value,0)).toBe(100);
  expect(stackedRuns([sample],'cpu')[0]![0]!.values).toEqual([30,10]);
  expect(stackedRuns([sample],'memory')[0]![0]!.values).toEqual(sample.memoryParts);
  snapshot.host.memory.breakdown!.availableBytes=250;
  expect(metricPoint(snapshot).memoryParts).toBeNull();
 });
 it('breaks the whole stack when a component is unknown or sampling stops',()=>{
  const sample={...point(0,40),cpuUser:30,cpuSystem:10,memoryParts:[30,20,10,20,10,10]};
  const history=[sample,{...sample,at:5000,cpuSystem:null,memoryParts:null},{...sample,at:10000},{...sample,at:60000}];
  for(const kind of ['cpu','memory'] as const)expect(stackedRuns(history,kind).map(run=>run.map(p=>p.at))).toEqual([[0],[10000],[60000]]);
 });
});
