import {describe,expect,it} from 'vitest';
import type {PromQueryResult} from '@agent-os/contracts/metrics-collector';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {
 adapterLabel,bySummaryKey,coresQuery,disksQuery,filesystemsQuery,liveRate,liveWindow,memoryUsedExpr,networksQuery,parseCores,parseDisks,parseFilesystems,parseNetworks,percentOf,
 summaryExpressions,summaryQuery,sumSeries,statusbarExpressions,statusbarQuery,latestByKey,nicFilter,
} from '../../apps/web/src/task-manager-promql.ts';
import {appendRing,fallbackPerf,fallbackReason,ringSample,type PerfData} from '../../apps/web/src/task-manager-live.tsx';
import {formatBits,graphMax,itemForMetricTab,niceMax,resourceItems,stripItems} from '../../apps/web/src/task-manager-perf-model.ts';
import {maskIp,runs} from '../../apps/web/src/task-manager-perf.tsx';
import {collectorStatus} from './task-manager-prometheus-fixtures.ts';
import {taskResources} from './task-manager-ui-fixtures.ts';

/*
 * The 작업 관리자's Prometheus side (task-manager-promql.ts, task-manager-live.tsx, task-manager-perf-model.ts): the PromQL it sends,
 * how answers become graphs, the browser-memory fallback without a collector, and the Windows-style resource list.
 */
const matrix=(series:PromQueryResult['series']):PromQueryResult=>({resultType:'matrix',series,truncated:false,warnings:[]});

describe('PromQL builders',()=>{
 const live=liveRate(5),history={fn:'rate' as const,window:'1m'};
 it('uses irate over four scrapes for live graphs (at least 20 s) and the caller window for history',()=>{
  expect(liveRate(5)).toEqual({fn:'irate',window:'20s'});expect(liveRate(15)).toEqual({fn:'irate',window:'60s'});
  expect(summaryExpressions(history).cpu).toBe('100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[1m])))');
 });
 it('CPU usage is 100 − idle averaged over every logical processor, user/system per core count',()=>{
  const e=summaryExpressions(live);
  expect(e.cpu).toBe('100 * (1 - avg(irate(node_cpu_seconds_total{mode="idle"}[20s])))');
  expect(e.cpuUser).toContain('mode=~"user|nice"');expect(e.cpuUser).toContain('/ count(count by (cpu) (node_cpu_seconds_total))');
  expect(e.cpuSystem).toContain('mode=~"system|irq|softirq"');
 });
 it('per logical processor groups idle by cpu',()=>{
  expect(coresQuery(live)).toBe('100 * (1 - avg by (cpu) (irate(node_cpu_seconds_total{mode="idle"}[20s])))');
 });
 it('memory follows Activity Monitor on macOS (app + wired + compressed) and MemAvailable on Linux',()=>{
  expect(memoryUsedExpr).toContain('node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes');
  expect(memoryUsedExpr).toContain('node_memory_internal_bytes - node_memory_purgeable_bytes + node_memory_wired_bytes + node_memory_compressed_bytes');
  const e=summaryExpressions(live);
  expect(e.memTotal).toBe('max(node_memory_MemTotal_bytes or node_memory_total_bytes)');
  expect(e.swapUsed).toContain('node_memory_swap_used_bytes');expect(e.swapUsed).toContain('node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes');
 });
 it('GPU, Neural Engine and power come from AgentOS /metrics (node_exporter has none on macOS)',()=>{
  const e=summaryExpressions(live);
  expect(e.gpu).toBe('100 * max(agentos_gpu_usage_ratio)');expect(e.npuPower).toBe('sum(agentos_npu_power_watts)');expect(e.npuActive).toBe('max(agentos_npu_active)');
  expect(e.power).toBe('max(agentos_power_watts)');expect(e.memPressure).toBe('max(agentos_memory_pressure_level)');
 });
 it('the menu bar, its popovers and the widget share one query that reuses the task manager\'s expressions',()=>{
  const e=statusbarExpressions(live),s=summaryExpressions(live);
  for(const key of ['cpu','cpuUser','cpuSystem','cpuCount','load1','load5','load15','uptime','memPressure','gpu','npuPower','power'])expect(e[key],key).toBe(s[key]);
  expect(e.memUsed).toBe('max(agentos_memory_used_bytes) or '+memoryUsedExpr);
  expect(e.memWired).toBe('max(agentos_memory_breakdown_bytes{kind="wired"})');expect(e.memFree).toBe('max(agentos_memory_breakdown_bytes{kind="free"})');
  expect(e.rx).toBe('sum(irate(node_network_receive_bytes_total{'+nicFilter+'}[20s])) or max(agentos_network_receive_bytes_per_second)');
  expect(e.diskImportant).toBe('max(agentos_disk_available_important_bytes)');
  const query=statusbarQuery(live);
  expect(query.split(' or label_replace(').length).toBe(Object.keys(e).length);
  // Control's proxy takes PromQL of at most 4000 characters (prometheus-service.ts).
  expect(query.length).toBeLessThan(4000);expect(statusbarQuery(liveRate(60)).length).toBeLessThan(4000);
  expect(latestByKey({cpu:[[1000,5],[6000,7]],gpu:[[1000,2]],empty:[]})).toEqual({values:{cpu:7,gpu:2},at:6000});
 });
 it('the summary is one query: every number labelled k="<key>" and joined with or',()=>{
  const query=summaryQuery(live);
  for(const key of Object.keys(summaryExpressions(live)))expect(query).toContain(`"k", "${key}", "", ""`);
  expect(query.split(' or label_replace(').length).toBe(Object.keys(summaryExpressions(live)).length);
  expect(summaryQuery(live,['cpu'])).toBe('label_replace(100 * (1 - avg(irate(node_cpu_seconds_total{mode="idle"}[20s]))), "k", "cpu", "", "")');
  expect(query.length).toBeLessThan(4000); // Control's proxy limit
 });
 it('disks: read/write bytes, busy time (Linux io_time, macOS read+write time capped at 100%) and latency per device',()=>{
  const query=disksQuery(live);
  for(const key of ['read','write','active','latency'])expect(query).toContain(`"k", "${key}"`);
  expect(query).toContain('node_disk_io_time_seconds_total');expect(query).toContain('clamp_max(');
  expect(query).toContain('node_disk_read_time_seconds_total');expect(query).toContain('node_disk_reads_completed_total');
  expect(query).toContain('device!~"loop.*');expect(query.length).toBeLessThan(4000);
 });
 it('network: per interface, loopback/tunnels/bridges left out, only interfaces that ever carried traffic',()=>{
  const query=networksQuery(live);
  expect(query).toContain('lo.*|utun.*|awdl.*');expect(query).toContain('> 0');expect(query).toContain('"k", "rx"');expect(query).toContain('"k", "tx"');
 });
 it('volumes leave out pseudo and macOS system-internal mounts',()=>{
  expect(filesystemsQuery).toContain('fstype!~"tmpfs|devfs|autofs');expect(filesystemsQuery).toContain('/System/Volumes/(Preboot|VM|Update');
 });
 it('the live window sits on the scrape grid',()=>{
  expect(liveWindow(1_765_000_003_000,60,5)).toEqual({start:1_764_999_940,end:1_765_000_000,step:5});
  expect(liveWindow(1_765_000_004_999,300,5)).toEqual({start:1_764_999_700,end:1_765_000_000,step:5});
 });
});

describe('parsing answers',()=>{
 it('groups summary series by key and per-device series by device',()=>{
  const summary=bySummaryKey(matrix([{labels:{k:'cpu'},points:[[1000,12]]},{labels:{k:'memUsed'},points:[[1000,5e9]]},{labels:{},points:[[1000,1]]}]));
  expect(summary).toEqual({cpu:[[1000,12]],memUsed:[[1000,5e9]]});
  expect(parseCores(matrix([{labels:{cpu:'10'},points:[]},{labels:{cpu:'2'},points:[]},{labels:{cpu:'0'},points:[]}])).map(core=>core.cpu)).toEqual(['0','2','10']);
  const disks=parseDisks(matrix([{labels:{device:'disk0',k:'read'},points:[[1,5]]},{labels:{device:'disk0',k:'active'},points:[[1,7]]},{labels:{device:'disk1',k:'write'},points:[[1,2]]},{labels:{device:'disk1',k:'bogus'},points:[[1,2]]}]));
  expect(disks).toEqual([{device:'disk0',read:[[1,5]],write:[],active:[[1,7]],latency:[]},{device:'disk1',read:[],write:[[1,2]],active:[],latency:[]}]);
  const nets=parseNetworks(matrix([{labels:{device:'en1',k:'rx'},points:[[1,10]]},{labels:{device:'en0',k:'rx'},points:[[1,900]]},{labels:{device:'en0',k:'tx'},points:[[1,100]]}]));
  expect(nets.map(nic=>nic.device)).toEqual(['en0','en1']); // busiest first
 });
 it('shows the volumes of one APFS container once',()=>{
  const at=1000,vol=(device:string,mountpoint:string,k:string,value:number)=>({labels:{device,mountpoint,fstype:'apfs',k},points:[[at,value]] as [number,number][]});
  const volumes=parseFilesystems(matrix([vol('/dev/disk3s1s1','/','size',245e9),vol('/dev/disk3s1s1','/','avail',42e9),vol('/dev/disk3s5','/System/Volumes/Data','size',245e9),vol('/dev/disk3s5','/System/Volumes/Data','avail',42e9),vol('/dev/disk5s1','/Volumes/Backup','size',4e12),vol('/dev/disk5s1','/Volumes/Backup','avail',1e12)]));
  expect(volumes.map(volume=>volume.mount)).toEqual(['/','/Volumes/Backup']);
  expect(volumes[0]).toMatchObject({sizeBytes:245e9,availBytes:42e9});
 });
 it('percentages and sums only use timestamps both series have',()=>{
  expect(percentOf([[1,4],[2,6],[3,1]],[[1,8],[2,0]])).toEqual([[1,50]]);
  expect(sumSeries([[1,1],[2,2]],[[1,10],[3,30]])).toEqual([[1,11]]);
  expect(sumSeries()).toEqual([]);
 });
 it('breaks a line at a missed scrape instead of drawing across it',()=>{
  expect(runs([[0,1],[5000,2],[30000,3],[35000,4]],0,12500)).toEqual([[[0,1],[5000,2]],[[30000,3],[35000,4]]]);
 });
});

describe('the Windows-style resource list',()=>{
 const t0=1_765_000_000_000;
 const perf=(over:Partial<PerfData>={}):PerfData=>({source:'prometheus',reason:null,scrapeSec:5,rangeSec:60,from:t0-60_000,to:t0,summary:{
  cpu:[[t0-5000,10],[t0,12]],cpuHz:[[t0,3.2e9]],memUsed:[[t0-5000,6e9],[t0,6.5*1024**3]],memTotal:[[t0-5000,8*1024**3],[t0,8*1024**3]],gpu:[[t0,18]],npuPower:[[t0,0.6]],npuActive:[[t0,1]]},
  cores:[{cpu:'0',points:[[t0,30]]}],disks:[{device:'disk0',read:[[t0,1e6]],write:[[t0,2e5]],active:[[t0,3]],latency:[[t0,0.0003]]}],
  networks:[{device:'en0',rx:[[t0,7625]],tx:[[t0,7375]]}],volumes:[{device:'/dev/disk3s1s1',mount:'/',fstype:'apfs',sizeBytes:245e9,availBytes:42e9}],loading:false,...over});
 it('lists CPU, 메모리, 디스크 N, adapters, GPU and Neural Engine with Windows readouts',()=>{
  const items=resourceItems(perf());
  expect(items.map(item=>item.title)).toEqual(['CPU','메모리','디스크 0 (/)','네트워크 en0','GPU','Neural Engine']);
  expect(items[0]!.readout).toBe('12% 3.2GHz');
  expect(items[1]!.readout).toBe('6.5/8 GB (81%)');
  expect(items[2]!.readout).toBe('3%');
  expect(items[3]!.readout).toBe('S: 59 Kbps R: 61 Kbps');
  expect(items[5]!.readout).toBe('0.6 W · 작동 중');
  expect(items[1]!.lines[0]!.points.at(-1)![1]).toBeCloseTo(81.25,1);
 });
 it('names adapters like Windows where the name tells',()=>{
  expect(adapterLabel('wlan0')).toBe('Wi-Fi');expect(adapterLabel('enp3s0')).toBe('이더넷');expect(adapterLabel('en0')).toBe('네트워크');
 });
 it('leaves out GPU and NPU without data, adds Docker VM when Control samples it',()=>{
  const bare=perf({summary:{cpu:[[t0,1]]},networks:[],disks:[]});
  expect(resourceItems(bare).map(item=>item.kind)).toEqual(['cpu','memory']);
  const snapshot={host:{accelerators:null,gpu:null},compute:{reservedBytes:2*1024**3,fresh:true,metric:{sampledAt:t0,dockerMemTotal:8*1024**3,unmanagedRss:0,capacityBytes:6*1024**3,hostPressure:false}}} as unknown as SystemMetrics;
  expect(resourceItems(bare,{snapshot}).map(item=>item.kind)).toEqual(['cpu','memory','docker']);
 });
 it('the strip has CPU, 메모리, 디스크 (busiest active time), 네트워크 (all adapters) and GPU',()=>{
  const strip=stripItems(perf({networks:[{device:'en0',rx:[[t0,100]],tx:[[t0,50]]},{device:'en1',rx:[[t0,10]],tx:[[t0,5]]}]}));
  expect(strip.map(item=>item.strip)).toEqual(['cpu','memory','disk','network','gpu']);
  expect(strip[3]!.lines.find(line=>line.key==='rx')!.points).toEqual([[t0,110]]);
  // the live fallback has no busy time: read + write
  const fallback=stripItems(perf({source:'live',disks:[{device:'disk',read:[[t0,1000]],write:[[t0,24]],active:[],latency:[]}]}));
  expect(fallback[2]).toMatchObject({unit:'bytesPerSecond',readout:'1 KB/s'});
 });
 it('scales automatically to round numbers, percentages to 100',()=>{
  expect(niceMax(0.3)).toBe(1);expect(niceMax(130)).toBe(200);expect(niceMax(4100)).toBe(5000);
  const items=resourceItems(perf());
  expect(graphMax(items[0]!,t0-60_000)).toBe(100);
  expect(graphMax(items[3]!,t0-60_000)*8).toBe(100_000); // 61 Kbps → a 100 Kbps scale
  expect(formatBits(125_000)).toBe('1 Mbps');
 });
 it('maps the menu bar deep links of the former resource monitor to items',()=>{
  const items=resourceItems(perf());
  expect(itemForMetricTab('memory',items)).toBe('memory');expect(itemForMetricTab('network',items)).toBe('net:en0');
  expect(itemForMetricTab('sensors',items)).toBe('gpu');expect(itemForMetricTab('overview',items)).toBe('cpu');expect(itemForMetricTab('compute',items)).toBe('cpu');
 });
 it('masks the public IP until asked',()=>{expect(maskIp('203.0.113.42')).toBe('203.0.•••.•••');expect(maskIp('2001:db8::1')).toBe('2001:db8:••••');});
});

describe('without Prometheus: Control samples in browser memory only',()=>{
 it('says why and how to get history',()=>{
  expect(fallbackReason(collectorStatus('disabled'),null,null)).toContain('수집기를 켜면 기록이 보입니다');
  expect(fallbackReason(collectorStatus('installing'),null,null)).toContain('내려받는 중');
  expect(fallbackReason(undefined,new Error('x'),null)).toContain('실시간 표본만');
  expect(fallbackReason(collectorStatus('running'),null,new Error('boom'))).toContain('boom');
 });
 it('builds the same shape from the shared 5 s sample and the resources ring (no storage)',()=>{
  const resources=taskResources(),at=resources.sampledAt;
  let ring=appendRing([],ringSample({...resources,sampledAt:at-2000}),60_000);
  ring=appendRing(ring,ringSample(resources),60_000);
  expect(appendRing(ring,ringSample(resources),60_000)).toHaveLength(2); // the same sample twice is kept once
  expect(appendRing(ring,ringSample({...resources,sampledAt:at+120_000}),60_000)).toHaveLength(1); // older than the window drops
  const history=[{at:at-5000,cpu:20,cpuUser:15,cpuSystem:5,gpu:null,memory:50,memoryParts:null,rx:100,tx:50,npuWatts:null,npuUsage:null},{at,cpu:30,cpuUser:20,cpuSystem:10,gpu:12,memory:60,memoryParts:null,rx:200,tx:80,npuWatts:0.5,npuUsage:null}];
  const shape=fallbackPerf({history,snapshot:undefined,ring,resources,from:at-60_000});
  expect(shape.summary.cpu).toEqual([[at-5000,20],[at,30]]);
  expect(shape.summary.gpu).toEqual([[at,12]]); // a missing sensor is a gap, never 0
  expect(shape.summary.memUsed!.at(-1)![1]).toBeCloseTo(0.6*32*1024**3);
  expect(shape.cores).toHaveLength(10);expect(shape.cores[1]!.points.at(-1)![1]).toBe(13+7);
  expect(shape.networks.map(nic=>nic.device)).toEqual(['en0']); // lo0, utun4 and the idle gif0 are left out
  expect(shape.disks[0]).toMatchObject({device:'disk driver 1',active:[]});
  expect(shape.volumes.map(volume=>volume.mount)).toContain('/');
 });
});
