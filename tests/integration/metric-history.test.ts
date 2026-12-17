import {describe,expect,it} from 'vitest';
import {appendHistory,historyWindowMs,metricPoint,parseHistory,seriesPeak,seriesRuns,stackedRuns,type MetricPoint} from '../../apps/web/src/metric-history.ts';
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
 it('restores stored history only when every point is well formed and ordered',()=>{
  const good=[point(1000,5,10),point(6000,null,null)];
  expect(parseHistory(JSON.stringify(good))).toEqual(good);
  expect(parseHistory(null)).toEqual([]);
  expect(parseHistory(JSON.stringify([point(6000,1),point(1000,2)]))).toEqual([]);
  expect(parseHistory(JSON.stringify([{...point(1000,1),cpu:-1}]))).toEqual([]);
  expect(parseHistory(JSON.stringify({at:1}))).toEqual([]);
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
  expect(parseHistory(JSON.stringify([{...sample,memoryParts:[50,50,50,0,0,0]}]))).toEqual([]);
 });
});
