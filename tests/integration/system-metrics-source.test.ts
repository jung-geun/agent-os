import {describe,expect,it} from 'vitest';
import {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {collectorState,historyOffNote,mergePrometheus,promStaleSec,sourceLabel} from '../../apps/web/src/system-metrics-source.ts';
import {collectorStatus} from './task-manager-prometheus-fixtures.ts';

/*
 * Where the desktop's status surfaces (menu bar, popovers, 시스템 리소스 widget) take each value from: Prometheus's newest point where the
 * collector has a series, Control's snapshot for the rest, and the collector's state in the owner's words when there is no history.
 */
const GiB=1024**3,at=1_765_000_000_000;
const snapshot=SystemMetrics.parse({
 sampledAt:at-20_000,reportedAt:at-20_000,
 host:{platform:'darwin',architecture:'arm64',uptimeSeconds:100,publicIp:'203.0.113.24',
  cpu:{logicalCores:8,usagePercent:50,userPercent:30,systemPercent:20,loadAverage:[1,1,1]},
  memory:{totalBytes:32*GiB,freeBytes:GiB,breakdown:{usedBytes:16*GiB,availableBytes:12*GiB,cachedBytes:11*GiB,freeBytes:GiB,wiredBytes:2*GiB,compressedBytes:GiB}},
  memoryPressure:'warning',processes:null,disk:{totalBytes:1000*GiB,availableBytes:100*GiB,availableImportantBytes:150*GiB},gpu:{usagePercent:1},
  accelerators:[{kind:'ane',name:'Apple Neural Engine',model:'h13g',driver:null,cores:16,powerWatts:0.1,usagePercent:null,state:'active',source:'ioreport-pmp',unavailable:null}],
  network:{receivedBytesPerSecond:1,sentBytesPerSecond:1,interfaceCount:2},power:{totalWatts:9,scope:'system'}},
 control:{rssBytes:1,uptimeSeconds:1},compute:null,issues:[],
});
const prom={cpu:18.4,cpuUser:12,cpuSystem:6.4,cpuCount:10,load1:2.1,load5:1.8,load15:1.6,uptime:259_200,
 memTotal:32*GiB,memUsed:20*GiB,memWired:4*GiB,memCompressed:2*GiB,memCached:5*GiB,memFree:3*GiB,memPressure:0,
 rx:120_000,tx:40_000,diskTotal:1000*GiB,diskFree:120*GiB,diskImportant:180*GiB,gpu:7,npuPower:0.96,power:12.5,age:2};

describe('status values from the collector',()=>{
 it('takes every number Prometheus returned and only the rest from Control\'s snapshot',()=>{
  const merged=SystemMetrics.parse(mergePrometheus(snapshot,prom,at)),host=merged.host;
  expect(merged.sampledAt).toBe(at);
  expect(host.cpu).toEqual({logicalCores:10,usagePercent:18.4,userPercent:12,systemPercent:6.4,loadAverage:[2.1,1.8,1.6]});
  expect(host.memory.breakdown).toEqual({usedBytes:20*GiB,availableBytes:8*GiB,cachedBytes:5*GiB,freeBytes:3*GiB,wiredBytes:4*GiB,compressedBytes:2*GiB});
  expect(host.memoryPressure).toBe('normal');expect(host.uptimeSeconds).toBe(259_200);
  expect(host.disk).toEqual({totalBytes:1000*GiB,availableBytes:120*GiB,availableImportantBytes:180*GiB});
  expect(host.network).toEqual({receivedBytesPerSecond:120_000,sentBytesPerSecond:40_000,interfaceCount:2});
  expect(host.gpu).toEqual({usagePercent:7});expect(host.power).toEqual({totalWatts:12.5,scope:'system'});
  // Not time series: the public IP and the Neural Engine's description and state stay Control's; its power is the collector's.
  expect(host.publicIp).toBe('203.0.113.24');
  expect(host.accelerators![0]).toMatchObject({powerWatts:0.96,state:'active',cores:16});
 });
 it('keeps the snapshot value where the collector has none, and never invents a breakdown that does not add up',()=>{
  const merged=mergePrometheus(snapshot,{cpu:40,memTotal:32*GiB,memUsed:20*GiB,memWired:30*GiB,memCompressed:0,memCached:0,memFree:0},at).host;
  expect(merged.cpu.usagePercent).toBe(40);expect(merged.cpu.userPercent).toBe(30);expect(merged.gpu).toEqual({usagePercent:1});
  expect(merged.memory.breakdown).toEqual(snapshot.host.memory.breakdown);
  expect(merged.disk).toEqual(snapshot.host.disk);expect(merged.memoryPressure).toBe('warning');
  expect(mergePrometheus(snapshot,{diskTotal:GiB,diskFree:2*GiB},at).host.disk).toEqual(snapshot.host.disk);
  // A Control that does not export the "회수 포함" series yet: its snapshot value, when it fits the collector's disk numbers.
  expect(mergePrometheus(snapshot,{diskTotal:1000*GiB,diskFree:120*GiB},at).host.disk).toEqual({totalBytes:1000*GiB,availableBytes:120*GiB,availableImportantBytes:150*GiB});
  expect(mergePrometheus(snapshot,{diskTotal:1000*GiB,diskFree:200*GiB},at).host.disk).toEqual({totalBytes:1000*GiB,availableBytes:200*GiB,availableImportantBytes:null});
 });
 it('draws from the collector before Control\'s first snapshot, with unknown fields unavailable rather than 0',()=>{
  const merged=SystemMetrics.parse(mergePrometheus(undefined,{cpu:12,gpu:3},at));
  expect(merged.host.cpu.usagePercent).toBe(12);expect(merged.host.gpu).toEqual({usagePercent:3});
  expect(merged.host.network).toBeNull();expect(merged.host.disk).toBeNull();expect(merged.host.memory.breakdown).toBeNull();expect(merged.host.publicIp).toBeNull();
 });
 it('reads a collector that stopped scraping as stale',()=>{expect(promStaleSec(5)).toBe(15);expect(promStaleSec(30)).toBe(90);});
});

describe('without the collector',()=>{
 it('names the collector\'s state like the 작업 관리자 and says how to get history',()=>{
  expect(collectorState(collectorStatus('disabled'),null,null)).toBe('off');
  expect(collectorState(collectorStatus('installing'),null,null)).toBe('installing');
  expect(collectorState(undefined,Error('403'),null)).toBe('unavailable');
  expect(collectorState(undefined,null,null)).toBe('checking');
  expect(collectorState(collectorStatus('running'),null,Error('503'))).toBe('query-failed');
  expect(collectorState({...collectorStatus('running'),phase:'error',queryable:false,lastError:'x'},null,null)).toBe('error');
  expect(sourceLabel({kind:'snapshot',collector:'off'})).toBe('수집기 꺼짐 · 현재 값만');
  expect(sourceLabel({kind:'prometheus',scrapeSec:5})).toBe('Prometheus · 5초 수집');
  expect(historyOffNote('off')).toBe('수집기를 켜면 기록이 보입니다.');
  for(const state of ['off','installing','starting','error','unsupported','checking','unavailable','query-failed'] as const)expect(historyOffNote(state).length).toBeGreaterThan(5);
 });
});
