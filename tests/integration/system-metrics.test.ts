import Fastify from 'fastify';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {HostProcessMetrics,SystemMetrics} from '@agent-os/contracts/system-metrics';
import {SystemMetricsService,registerSystemMetricsRoutes,systemMetricsTtlMs,publicIpTtlMs} from '../../apps/control/src/system-metrics.ts';
import {collectHostSensors,networkRate,parseHostSensors,parseProcessNetwork,processRates} from '../../apps/control/src/host-sensors.ts';
import {randomUUID} from 'node:crypto';
import {hashPassword} from 'better-auth/crypto';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {integrationFixture} from './fixtures.ts';

// Controlled cumulative CPU/disk/compute probes test measurement boundaries, not Docker runtime readiness.
const disk={bsize:4096n,blocks:1000n,bavail:400n};
const computeStatus={metric:null,fresh:false,reservedBytes:4096};
const core=(user:number,idle:number,nice=0,sys=0,irq=0)=>({model:'boundary CPU',speed:1000,times:{user,idle,nice,sys,irq}});
const memoryBreakdown={usedBytes:1000,availableBytes:1000,cachedBytes:500,freeBytes:500,wiredBytes:200,compressedBytes:100};
const power={totalWatts:2,scope:'system' as const};
const sensorProbe=()=>{
 let sequence=0;
 return vi.fn(async()=>({gpu:{usagePercent:0},power,memoryBreakdown,volumeCapacity:{availableImportantBytes:2048000},network:{sampledAtNanoseconds:String(++sequence*5000000000),interfaces:[{index:4,receivedBytes:String(sequence*1000),sentBytes:String(sequence*500)}]}}));
};
afterEach(()=>{vi.useRealTimers();});

describe('read-only system metrics',()=>{
 it('defaults legacy public IP fields to null and accepts only literal IP values',()=>{
  const schema=SystemMetrics.shape.host.shape.publicIp;
  expect(schema.parse(undefined)).toBeNull();expect(schema.parse(null)).toBeNull();
  expect(schema.parse('8.8.8.8')).toBe('8.8.8.8');expect(schema.parse('2606:4700:4700::1111')).toBe('2606:4700:4700::1111');
  for(const value of ['https://8.8.8.8','owner@example.invalid','8.8.8.8\nsecret','not-an-ip'])expect(schema.safeParse(value).success).toBe(false);
 });
 it('discovers a fixed public egress IP only for the owner, singleflighting and caching successes and failures for five minutes',async()=>{
  let at=0;
  const gate=Promise.withResolvers<Response>();
  const publicIpFetch=vi.fn<typeof fetch>().mockImplementationOnce(()=>gate.promise).mockRejectedValueOnce(new Error('private secret must not leak')).mockResolvedValue(new Response('2606:4700:4700::1111\n'));
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,statfs:async()=>disk,hostSensors:sensorProbe(),publicIpFetch});
  expect((await metrics.status()).host.publicIp).toBeNull();expect(publicIpFetch).not.toHaveBeenCalled();
  const first=metrics.ownerStatus(),concurrent=metrics.ownerStatus();
  gate.resolve(new Response('8.8.8.8\n'));
  expect((await first).host.publicIp).toBe('8.8.8.8');expect((await concurrent).host.publicIp).toBe('8.8.8.8');
  expect(publicIpFetch).toHaveBeenCalledExactlyOnceWith('https://api64.ipify.org',{signal:expect.any(AbortSignal),redirect:'error',credentials:'omit',cache:'no-store',headers:{accept:'text/plain'}});
  at=systemMetricsTtlMs;expect((await metrics.ownerStatus()).host.publicIp).toBe('8.8.8.8');expect(publicIpFetch).toHaveBeenCalledTimes(1);
  expect((await metrics.status()).host.publicIp).toBeNull();expect(JSON.stringify(await metrics.status())).not.toContain('8.8.8.8');
  at=publicIpTtlMs;const failed=await metrics.ownerStatus();expect(failed.host.publicIp).toBeNull();expect(JSON.stringify(failed)).not.toContain('private secret');
  at+=systemMetricsTtlMs;expect((await metrics.ownerStatus()).host.publicIp).toBeNull();expect(publicIpFetch).toHaveBeenCalledTimes(2);
  at=2*publicIpTtlMs;expect((await metrics.ownerStatus()).host.publicIp).toBe('2606:4700:4700::1111');expect(publicIpFetch).toHaveBeenCalledTimes(3);
 });
 it.each(['127.0.0.1','10.1.2.3','172.16.0.1','192.168.0.1','169.254.169.254','100.64.0.1','0.0.0.0','224.0.0.1','203.0.113.1','::1','fe80::1','fd00::1','::ffff:8.8.8.8','2001:db8::1','8.8.8.8\n1.1.1.1','<html>secret</html>'])('rejects nonpublic or malformed discovery results: %s',async body=>{
  const publicIpFetch=vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{statfs:async()=>disk,hostSensors:sensorProbe(),publicIpFetch});
  expect((await metrics.ownerStatus()).host.publicIp).toBeNull();expect(publicIpFetch).toHaveBeenCalledTimes(1);
 });
 it.each(['status','declared-size','stream-size'])('bounds discovery responses and cancels rejected bodies: %s',async failure=>{
  const cancel=vi.fn(),body=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new TextEncoder().encode(failure==='stream-size'?'8.8.8.8'+' '.repeat(65):'8.8.8.8'));},cancel});
  const response=new Response(body,{status:failure==='status'?302:200,headers:failure==='declared-size'?{'content-length':'65'}:{}});
  const publicIpFetch=vi.fn<typeof fetch>().mockResolvedValue(response);
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{statfs:async()=>disk,hostSensors:sensorProbe(),publicIpFetch});
  expect((await metrics.ownerStatus()).host.publicIp).toBeNull();expect(cancel).toHaveBeenCalledTimes(1);
 });
 it.each(['headers','body'])('aborts the entire discovery deadline and caches null when %s stalls',async stalled=>{
  vi.useFakeTimers();let at=0,signal:AbortSignal|undefined,bodyController:ReadableStreamDefaultController<Uint8Array>|undefined;
  const gate=Promise.withResolvers<Response>();
  const publicIpFetch=vi.fn<typeof fetch>().mockImplementation(async(_url,options)=>{signal=options?.signal??undefined;return stalled==='headers'?gate.promise:new Response(new ReadableStream<Uint8Array>({start(controller){bodyController=controller;}}));});
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,statfs:async()=>disk,hostSensors:sensorProbe(),publicIpFetch});
  const first=metrics.ownerStatus();await vi.advanceTimersByTimeAsync(2000);
  expect((await first).host.publicIp).toBeNull();expect(signal?.aborted).toBe(true);
  at=systemMetricsTtlMs;expect((await metrics.ownerStatus()).host.publicIp).toBeNull();expect(publicIpFetch).toHaveBeenCalledTimes(1);expect(vi.getTimerCount()).toBe(0);
  // Complete the deliberately non-abort-aware transport; a late success is discarded.
  if(stalled==='headers')gate.resolve(new Response('8.8.8.8'));
  else bodyController!.close();
  await vi.advanceTimersByTimeAsync(0);
 });
 it('singleflights reads, caches for five monotonic seconds and normalizes CPU deltas across all cores',async()=>{
  let at=0,wall=100000,rows=[core(1000,1000),core(1000,1000)];
  const gate=Promise.withResolvers<typeof disk>();
  const statfs=vi.fn().mockImplementationOnce(()=>gate.promise).mockResolvedValue(disk),status=vi.fn(async()=>computeStatus),cpus=vi.fn(()=>rows);
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status},{now:()=>wall,monotonicNow:()=>at,cpus,statfs,hostSensors:sensorProbe()});
  const first=metrics.status(),concurrent=metrics.status();
  expect(concurrent).toBe(first);
  gate.resolve(disk);const initial=await first;
  expect(statfs).toHaveBeenCalledExactlyOnceWith('/fixed-installation');expect(status).toHaveBeenCalledTimes(1);
  expect(initial.host.cpu).toMatchObject({usagePercent:null,userPercent:null,systemPercent:null});
  at=systemMetricsTtlMs-1;wall-=10000;
  expect(await metrics.status()).toBe(initial);expect(cpus).toHaveBeenCalledTimes(1);
  at=systemMetricsTtlMs;rows=[core(1100,1000),core(1000,1100)];
  const next=await metrics.status();
  expect(next.host.cpu).toMatchObject({usagePercent:50,userPercent:50,systemPercent:0});expect(next.sampledAt).toBe(wall);
  expect(next.host.disk).toEqual({totalBytes:4096000,availableBytes:1638400,availableImportantBytes:2048000});
  expect(cpus).toHaveBeenCalledTimes(2);expect(status).toHaveBeenCalledTimes(2);
 });
 it('partitions all-core CPU usage into real user plus nice and system plus IRQ deltas',async()=>{
  let at=0,rows=[core(1000,1000,100,200,50),core(1000,1000,100,200,50)];
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,cpus:()=>rows,statfs:async()=>disk,hostSensors:sensorProbe()});
  await metrics.status();at+=systemMetricsTtlMs;
  rows=[core(1040,1100,120,230,60),core(1020,1120,120,220,70)];
  const {cpu}=(await metrics.status()).host;
  expect(cpu).toMatchObject({logicalCores:2,userPercent:25,systemPercent:20,usagePercent:45});
  expect(cpu.usagePercent).toBe(cpu.userPercent!+cpu.systemPercent!);
 });
 it.each(['user','nice','sys','idle','irq'] as const)('invalidates every CPU percentage when the %s counter resets even if total time increases',async(counter)=>{
  let at=0,rows=[core(1000,1000,1000,1000,1000)];
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,cpus:()=>rows,statfs:async()=>disk,hostSensors:sensorProbe()});
  await metrics.status();at+=systemMetricsTtlMs;
  const reset=core(1100,1100,1100,1100,1100);reset.times[counter]=900;rows=[reset];
  expect((await metrics.status()).host.cpu).toMatchObject({usagePercent:null,userPercent:null,systemPercent:null});
  at+=systemMetricsTtlMs;
  const recovered=core(1200,1200,1200,1200,1200);recovered.times[counter]=1000;rows=[recovered];
  expect((await metrics.status()).host.cpu).toMatchObject({usagePercent:80,userPercent:40,systemPercent:40});
 });
 it.each(['user','nice','sys','idle','irq'] as const)('rejects a per-core %s reset masked by another core and copies mutable probe baselines',async(counter)=>{
  let at=0;
  const rows=[core(1000,1000,1000,1000,1000),core(1000,1000,1000,1000,1000)];
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,cpus:()=>rows,statfs:async()=>disk,hostSensors:sensorProbe()});
  await metrics.status();at+=systemMetricsTtlMs;
  for(const row of rows){for(const category of ['user','nice','sys','idle','irq'] as const)row.times[category]=1100;}
  rows[0]!.times[counter]=900;rows[1]!.times[counter]=1300;
  expect((await metrics.status()).host.cpu).toMatchObject({usagePercent:null,userPercent:null,systemPercent:null});
  at+=systemMetricsTtlMs;
  for(const row of rows){for(const category of ['user','nice','sys','idle','irq'] as const)row.times[category]+=100;}
  expect((await metrics.status()).host.cpu).toMatchObject({usagePercent:80,userPercent:40,systemPercent:40});
 });
 it.each([NaN,Infinity,-Infinity])('keeps all CPU percentages unavailable across nonfinite counters (%s) until a fresh valid interval',async(invalid)=>{
  let at=0,rows=[core(1000,1000,1000,1000,1000)];
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,cpus:()=>rows,statfs:async()=>disk,hostSensors:sensorProbe()});
  await metrics.status();at+=systemMetricsTtlMs;rows=[core(invalid,1100,1100,1100,1100)];
  expect((await metrics.status()).host.cpu).toMatchObject({usagePercent:null,userPercent:null,systemPercent:null});
  at+=systemMetricsTtlMs;rows=[core(1200,1200,1200,1200,1200)];
  expect((await metrics.status()).host.cpu).toMatchObject({usagePercent:null,userPercent:null,systemPercent:null});
  at+=systemMetricsTtlMs;rows=[core(1300,1300,1300,1300,1300)];
  expect((await metrics.status()).host.cpu).toMatchObject({usagePercent:80,userPercent:40,systemPercent:40});
 });
 it('clears every CPU percentage for unchanged counters and core-count changes, then samples the new baseline',async()=>{
  let at=0,rows=[core(1000,1000)];
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,cpus:()=>rows,statfs:async()=>disk,hostSensors:sensorProbe()});
  await metrics.status();at+=systemMetricsTtlMs;
  expect((await metrics.status()).host.cpu).toMatchObject({usagePercent:null,userPercent:null,systemPercent:null});
  at+=systemMetricsTtlMs;rows=[core(1100,1100),core(1100,1100)];
  expect((await metrics.status()).host.cpu).toMatchObject({logicalCores:2,usagePercent:null,userPercent:null,systemPercent:null});
  at+=systemMetricsTtlMs;rows=[core(1200,1200),core(1200,1200)];
  expect((await metrics.status()).host.cpu).toMatchObject({logicalCores:2,usagePercent:50,userPercent:50,systemPercent:0});
 });
 it('requires both nullable CPU partitions instead of silently defaulting missing fields',()=>{
  const schema=SystemMetrics.shape.host.shape.cpu,base={logicalCores:2,usagePercent:null,loadAverage:[0,0,0]};
  expect(schema.safeParse(base).success).toBe(false);
  expect(schema.safeParse({...base,userPercent:null}).success).toBe(false);
  expect(schema.safeParse({...base,systemPercent:null}).success).toBe(false);
  expect(schema.parse({...base,userPercent:null,systemPercent:null})).toEqual({...base,userPercent:null,systemPercent:null});
 });
 it('separates nearly full immediate APFS space from reclaim-aware ImportantUsage capacity',async()=>{
  const totalBytes=245107195904,availableBytes=12420722688,availableImportantBytes=124242567168;
  const statfs=vi.fn(async()=>({bsize:1n,blocks:BigInt(totalBytes),bavail:BigInt(availableBytes)}));
  const hostSensors=vi.fn(async(_signal:AbortSignal)=>({...await sensorProbe()(),volumeCapacity:{availableImportantBytes}}));
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{statfs,hostSensors});
  const result=await metrics.status();
  expect(result.host.disk).toEqual({totalBytes,availableBytes,availableImportantBytes});
  expect(result.issues).not.toContain('host_disk_capacity_unavailable');
  expect(statfs).toHaveBeenCalledExactlyOnceWith('/fixed-installation');
  expect(hostSensors).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
 });
 it.each([
  {name:'missing capability',volumeCapacity:undefined},
  {name:'unsupported capability',volumeCapacity:null},
  {name:'missing value',volumeCapacity:{}},
  {name:'negative value',volumeCapacity:{availableImportantBytes:-1}},
  {name:'fractional value',volumeCapacity:{availableImportantBytes:2048000.5}},
  {name:'unsafe integer',volumeCapacity:{availableImportantBytes:Number.MAX_SAFE_INTEGER+1}},
  {name:'nonfinite value',volumeCapacity:{availableImportantBytes:Infinity}},
  {name:'NaN value',volumeCapacity:{availableImportantBytes:NaN}},
  {name:'numeric string',volumeCapacity:{availableImportantBytes:'2048000'}},
  {name:'below immediate capacity',volumeCapacity:{availableImportantBytes:1638399}},
  {name:'above total capacity',volumeCapacity:{availableImportantBytes:4096001}},
 ])('keeps $name nullable without clamping or discarding independent sensors',async({volumeCapacity})=>{
  let at=0;const probe=sensorProbe();
  const hostSensors=vi.fn(async()=>({...await probe(),volumeCapacity}));
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,statfs:async()=>disk,hostSensors});
  await metrics.status();at+=systemMetricsTtlMs;
  const result=await metrics.status();
  expect(result.host.disk).toEqual({totalBytes:4096000,availableBytes:1638400,availableImportantBytes:null});
  expect(result.host.gpu).toEqual({usagePercent:0});expect(result.host.power).toEqual(power);expect(result.host.memory.breakdown).toEqual(memoryBreakdown);
  expect(result.host.network).toEqual({receivedBytesPerSecond:200,sentBytesPerSecond:100,interfaceCount:1});
  expect(result.issues).toEqual(['host_disk_capacity_unavailable']);
 });
 it.each([{immediate:0,important:0},{immediate:50,important:50},{immediate:50,important:1000}])('accepts inclusive capacity boundaries: $immediate immediate, $important important',async({immediate,important})=>{
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{statfs:async()=>({bsize:1n,blocks:1000n,bavail:BigInt(immediate)}),hostSensors:async()=>({volumeCapacity:{availableImportantBytes:important}})});
  const result=await metrics.status();
  expect(result.host.disk).toEqual({totalBytes:1000,availableBytes:immediate,availableImportantBytes:important});
  expect(result.issues).not.toContain('host_disk_capacity_unavailable');
 });
 it('normalizes older public disk fixtures to null while retaining a strict byte contract',()=>{
  const schema=SystemMetrics.shape.host.shape.disk.unwrap();
  expect(schema.parse({totalBytes:1000,availableBytes:50})).toEqual({totalBytes:1000,availableBytes:50,availableImportantBytes:null});
  expect(schema.safeParse({totalBytes:1000,availableBytes:50,availableImportantBytes:-1}).success).toBe(false);
  expect(schema.safeParse({totalBytes:1000,availableBytes:50,availableImportantBytes:null,unknown:true}).success).toBe(false);
 });
 it('marks failed disk and compute probes explicitly, then retries after cache expiry without exposing errors',async()=>{
  let at=0;
  const statfs=vi.fn().mockRejectedValueOnce(new Error('/private/path must not leak')).mockResolvedValue(disk);
  const status=vi.fn().mockRejectedValueOnce(new Error('database credentials must not leak')).mockResolvedValue(computeStatus);
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status},{monotonicNow:()=>at,statfs,hostSensors:sensorProbe()});
  const failed=await metrics.status();
  expect(failed.host.disk).toBeNull();expect(failed.compute).toBeNull();
  expect(failed.issues).toEqual(['host_disk_unavailable','compute_unavailable','host_network_unavailable']);
  expect(JSON.stringify(failed)).not.toMatch(/private\/path|credentials/);
  at=systemMetricsTtlMs;const recovered=await metrics.status();
  expect(recovered.host.disk).not.toBeNull();expect(recovered.compute).toEqual(computeStatus);expect(recovered.issues).toEqual([]);
 });
 it('bounds slow reads without launching duplicate pending probes or leaving deadline timers behind',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  let at=0;
  const diskGate=Promise.withResolvers<typeof disk>(),computeGate=Promise.withResolvers<typeof computeStatus>();
  const statfs=vi.fn(()=>diskGate.promise),status=vi.fn(()=>computeGate.promise);
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status},{monotonicNow:()=>at,statfs,hostSensors:sensorProbe()});
  const first=metrics.status();await vi.advanceTimersByTimeAsync(2000);
  expect((await first).issues).toEqual(['host_disk_unavailable','compute_unavailable','host_network_unavailable']);
  expect(vi.getTimerCount()).toBe(0);
  at=systemMetricsTtlMs;const second=metrics.status();await vi.advanceTimersByTimeAsync(2000);await second;
  expect(statfs).toHaveBeenCalledTimes(1);expect(status).toHaveBeenCalledTimes(1);expect(vi.getTimerCount()).toBe(0);
  diskGate.resolve(disk);computeGate.resolve(computeStatus);await vi.advanceTimersByTimeAsync(0);
  at+=systemMetricsTtlMs;expect((await metrics.status()).issues).toEqual([]);
  expect(statfs).toHaveBeenCalledTimes(2);expect(status).toHaveBeenCalledTimes(2);expect(vi.getTimerCount()).toBe(0);
 });
 it('authenticates before any probe, ignores query paths and exposes only a no-store read route',async()=>{
  const app=Fastify(),statfs=vi.fn(async()=>disk),status=vi.fn(async()=>computeStatus);
  const auth={ownerPrincipal:vi.fn(async(headers:Headers)=>{
   if(headers.get('cookie')!=='owner=boundary-test')throw new AppError('unauthorized','Owner sign-in required',401);
   return {id:'owner:boundary-test',kind:'owner' as const,permissions:['*'],prefixes:[]};
  })};
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:'request_failed'}));
  const publicIpFetch=vi.fn<typeof fetch>().mockResolvedValue(new Response('8.8.8.8'));
  registerSystemMetricsRoutes(app,{metrics:new SystemMetricsService({home:'/fixed-installation'},{status},{statfs,hostSensors:sensorProbe(),publicIpFetch}),auth});
  try{
   const denied=await app.inject({method:'GET',url:'/api/system/metrics?path=/untrusted'});
   expect(denied.statusCode).toBe(401);expect(denied.headers['cache-control']).toBe('no-store');
   expect(statfs).not.toHaveBeenCalled();expect(status).not.toHaveBeenCalled();expect(publicIpFetch).not.toHaveBeenCalled();
   const accepted=await app.inject({method:'GET',url:'/api/system/metrics?home=/untrusted&publicIp=https://attacker.invalid',headers:{cookie:'owner=boundary-test',authorization:'Bearer never-forward-this', 'x-forwarded-for':'1.1.1.1'}});
   expect(accepted.statusCode).toBe(200);expect(accepted.headers['cache-control']).toBe('no-store');
   expect(SystemMetrics.parse(accepted.json()).compute).toEqual(computeStatus);
   expect(accepted.json().host.publicIp).toBe('8.8.8.8');
   expect(publicIpFetch).toHaveBeenCalledExactlyOnceWith('https://api64.ipify.org',{signal:expect.any(AbortSignal),redirect:'error',credentials:'omit',cache:'no-store',headers:{accept:'text/plain'}});
   expect(statfs).toHaveBeenCalledExactlyOnceWith('/fixed-installation');
   expect((await app.inject({method:'POST',url:'/api/system/metrics',headers:{cookie:'owner=boundary-test'}})).statusCode).toBe(404);
   expect(status).toHaveBeenCalledTimes(1);
  }finally{await app.close();}
 });
 it('reports actual sensor deltas only after a baseline, rebasing on per-interface resets or interface changes',async()=>{
  let at=0;
  const native=(time:number,rows:{index:number;receivedBytes:string;sentBytes:string}[])=>({gpu:{usagePercent:0},power,memoryBreakdown,volumeCapacity:{availableImportantBytes:2048000},network:{sampledAtNanoseconds:String(time*1e9),interfaces:rows}});
  const row=(index:number,received:number,sent:number)=>({index,receivedBytes:String(received),sentBytes:String(sent)});
  const samples=[native(1,[row(4,1000,1000),row(5,1000,1000)]),native(6,[row(4,1500,1250),row(5,1500,1250)]),native(11,[row(4,100,100),row(5,10000,10000)]),native(16,[row(4,200,200),row(5,10500,10500)]),native(21,[row(4,300,300),row(6,11000,11000)]),native(26,[row(4,400,400),row(6,11500,11500)])];
  const hostSensors=vi.fn(async()=>samples.shift());
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,statfs:async()=>disk,hostSensors});
  const first=await metrics.status();expect(first.host.network).toBeNull();expect(first.issues).toEqual(['host_network_unavailable']);
  expect(first.host.gpu).toEqual({usagePercent:0});expect(first.host.power).toEqual(power);expect(first.host.memory.breakdown).toEqual(memoryBreakdown);
  at+=systemMetricsTtlMs;expect((await metrics.status()).host.network).toEqual({receivedBytesPerSecond:200,sentBytesPerSecond:100,interfaceCount:2});
  at+=systemMetricsTtlMs;expect((await metrics.status()).host.network).toBeNull();
  at+=systemMetricsTtlMs;expect((await metrics.status()).host.network).toEqual({receivedBytesPerSecond:120,sentBytesPerSecond:120,interfaceCount:2});
  at+=systemMetricsTtlMs;expect((await metrics.status()).host.network).toBeNull();
  at+=systemMetricsTtlMs;const restored=await metrics.status();expect(restored.host.network).toEqual({receivedBytesPerSecond:120,sentBytesPerSecond:120,interfaceCount:2});
  expect(JSON.stringify(restored)).not.toMatch(/interfaces|receivedBytes\"|sentBytes\"|sampledAtNanoseconds|index/);
 });
 it('keeps helper failures nullable, private and retryable without discarding existing host metrics',async()=>{
  let at=0;
  const hostSensors=vi.fn().mockRejectedValueOnce(new Error('ENOENT /private/installation or inherited secret')).mockImplementation(sensorProbe());
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,statfs:async()=>disk,hostSensors});
  const failed=await metrics.status();
  expect(failed.host.gpu).toBeNull();expect(failed.host.network).toBeNull();expect(failed.host.power).toBeNull();expect(failed.host.memory.breakdown).toBeNull();
  expect(failed.issues).toEqual(['host_disk_capacity_unavailable','host_gpu_unavailable','host_network_unavailable','host_power_unavailable','host_memory_breakdown_unavailable']);
  expect(failed.host.disk).toEqual({totalBytes:4096000,availableBytes:1638400,availableImportantBytes:null});expect(failed.host.memory.totalBytes).toBeGreaterThan(0);expect(failed.host.cpu.logicalCores).toBeGreaterThan(0);
  expect(JSON.stringify(failed)).not.toMatch(/private|secret|ENOENT/);
  at+=systemMetricsTtlMs;const recovered=await metrics.status();expect(recovered.host.gpu).not.toBeNull();expect(recovered.host.memory.breakdown).toEqual(memoryBreakdown);expect(recovered.host.network).toBeNull();
 });
 it('aborts hung native calls and retains their singleflight until settled, without leaking deadline timers',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  let at=0;const gate=Promise.withResolvers<unknown>();let signal:AbortSignal|undefined;
  const hostSensors=vi.fn((value:AbortSignal)=>{signal=value;return gate.promise;});
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>at,statfs:async()=>disk,hostSensors});
  const first=metrics.status();await vi.advanceTimersByTimeAsync(2000);
  expect((await first).host.gpu).toBeNull();expect(signal?.aborted).toBe(true);expect(vi.getTimerCount()).toBe(0);
  at+=systemMetricsTtlMs;const second=metrics.status();await vi.advanceTimersByTimeAsync(2000);expect((await second).host.power).toBeNull();expect(hostSensors).toHaveBeenCalledTimes(1);expect(vi.getTimerCount()).toBe(0);
  gate.resolve(null);await vi.advanceTimersByTimeAsync(0);
  hostSensors.mockImplementation(sensorProbe());at+=systemMetricsTtlMs;expect((await metrics.status()).host.power).toEqual(power);expect(hostSensors).toHaveBeenCalledTimes(2);expect(vi.getTimerCount()).toBe(0);
 });
 it('rejects malformed sensor values independently, including incoherent RAM and network clocks',async()=>{
  const valid={gpu:{usagePercent:3},power,memoryBreakdown,network:{sampledAtNanoseconds:'1000000000',interfaces:[{index:4,receivedBytes:'18446744073709551000',sentBytes:'0'}]}};
  const parsed=parseHostSensors(valid)!;
  expect(parseHostSensors({...valid,gpu:{usagePercent:101}})?.gpu).toBeNull();expect(parseHostSensors({...valid,gpu:{usagePercent:NaN}})?.gpu).toBeNull();
  expect(parseHostSensors({...valid,power:{...power,totalWatts:-1}})?.power).toBeNull();expect(parseHostSensors({...valid,power:{...power,totalWatts:Infinity}})?.power).toBeNull();
  expect(parseHostSensors({...valid,power:{totalWatts:12.5,scope:'system'}})?.power).toEqual({totalWatts:12.5,scope:'system'});
  expect(parseHostSensors({...valid,memoryBreakdown:{...memoryBreakdown,availableBytes:1}})?.memoryBreakdown).toBeNull();
  expect(parseHostSensors({...valid,memoryBreakdown:{...memoryBreakdown,usedBytes:Number.MAX_SAFE_INTEGER+1}})?.memoryBreakdown).toBeNull();
  expect(parseHostSensors({...valid,network:{...valid.network,interfaces:[...valid.network.interfaces,...valid.network.interfaces]}})?.network).toBeNull();
  expect(networkRate(parsed.network,parsed.network)).toBeNull();
  const next=parseHostSensors({...valid,network:{sampledAtNanoseconds:'2000000000',interfaces:[{index:4,receivedBytes:'18446744073709551100',sentBytes:'25'}]}})!;
  expect(networkRate(parsed.network,next.network)).toEqual({receivedBytesPerSecond:100,sentBytesPerSecond:25,interfaceCount:1});
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{statfs:async()=>disk,hostSensors:async()=>({...valid,memoryBreakdown:{...memoryBreakdown,usedBytes:Number.MAX_SAFE_INTEGER}})});
  expect((await metrics.status()).host.memory.breakdown).toBeNull();
});
 it('reads kernel pressure independently of absent Docker compute and rejects guessed pressure levels',async()=>{
  let at=0,level:unknown='warning';
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>{throw Error('offline');}},{monotonicNow:()=>at,statfs:async()=>disk,hostSensors:async()=>({memoryPressure:level})});
  expect((await metrics.status()).host.memoryPressure).toBe('warning');
  for(const value of ['normal','critical']){
   level=value;at+=systemMetricsTtlMs;expect((await metrics.status()).host.memoryPressure).toBe(value);
  }
  for(const value of [0,1,'yellow','green',{},null,undefined]){
   level=value;at+=systemMetricsTtlMs;expect((await metrics.status()).host.memoryPressure).toBeNull();
  }
 });
 it('parses nettop header positions and trailing PIDs without retaining labels or inventing absent counters',()=>{
  const result=parseProcessNetwork(',packets_in,bytes_in,packets_out,bytes_out,\npython3.12.52835,0,0,0,0,\nprocess name.124,7,18446744073709551615,8,600,\n');
  expect(result?.get(52835)).toEqual({receivedBytes:'0',sentBytes:'0',receivedPackets:'0',sentPackets:'0'});
  expect(result?.get(124)).toEqual({receivedBytes:'18446744073709551615',sentBytes:'600',receivedPackets:'7',sentPackets:'8'});
  expect(result?.has(125)).toBe(false);expect(JSON.stringify([...result!])).not.toMatch(/python|process name/);
  expect(parseProcessNetwork(',bytes_out,packets_out,bytes_in,packets_in,\na.1,20,2,10,1,\r\n')?.get(1)).toEqual({receivedBytes:'10',sentBytes:'20',receivedPackets:'1',sentPackets:'2'});
  expect(parseProcessNetwork(',bytes_in,bytes_out,\na.1,0,0,\n')?.get(1)).toEqual({receivedBytes:'0',sentBytes:'0',receivedPackets:null,sentPackets:null});
  expect(parseProcessNetwork(',bytes_in,bytes_out,\ncomma, process.1,0,1,\n')?.get(1)).toEqual({receivedBytes:'0',sentBytes:'1',receivedPackets:null,sentPackets:null});
  expect(parseProcessNetwork(',bytes_in,bytes_out,\n')?.size).toBe(0);
  for(const raw of [
   ',bytes_in,bytes_out,\nmissing,0,0,',',bytes_in,bytes_out,\na.1,0,0,\na.1,1,2,',
   ',bytes_in,bytes_out,\na.1,18446744073709551616,0,',',packets_in,bytes_in,packets_out,bytes_out,\na.1,18446744073709551616,0,0,0,',
   ',bytes_in,bytes_out,\na.0,0,0,',',bytes_in,bytes_out,\na.9007199254740992,0,0,',
   ',bytes_in,bytes_out,\na.1,-1,0,',',bytes_in,bytes_out,\na.1,1.5,0,',',bytes_in,bytes_out,\na.1,,0,',
   ',bytes_in,bytes_in,\na.1,0,0,',',bytes_in,remote_address,\na.1,0,127.0.0.1,','wrong header',
   ',bytes_in,bytes_out,\n'+Array.from({length:4097},(_,index)=>'a.'+(index+1)+',0,0,').join('\n'),
   ',bytes_in,bytes_out,\n'+'x'.repeat(2*1024*1024),
  ])expect(parseProcessNetwork(raw)).toBeNull();
 });
 it('derives real per-process rates, keeps missing network unavailable, and never reuses a recycled PID baseline',()=>{
  const snapshot=(seconds:number,identity='100',cpu='1000000000',read='1000',written='500',network=true)=>parseHostSensors({processes:{sampledAtNanoseconds:String(seconds*1e9),omittedCount:2,rows:[{pid:123,name:'worker',startIdentity:identity,cpuNanoseconds:cpu,rssBytes:4096,diskReadBytes:read,diskWrittenBytes:written,network:network?{sampledAtNanoseconds:String(seconds*1e9),receivedBytes:read,sentBytes:written}:null}]}})!.processes!;
  const first=snapshot(1),second=snapshot(6,'100','11000000000','2000','1000');
  expect(processRates(undefined,first)?.rows[0]).toMatchObject({cpuPercent:null,cpuTimeSeconds:1,threadCount:null,user:null,rssBytes:4096,disk:null,network:null,diskTotals:{readBytes:1000,writtenBytes:500},networkTotals:{receivedBytes:1000,sentBytes:500,receivedPackets:null,sentPackets:null}});
  expect(processRates(first,second)).toEqual({omittedCount:2,rows:[{pid:123,name:'worker',cpuPercent:200,cpuTimeSeconds:11,threadCount:null,user:null,rssBytes:4096,disk:{readBytesPerSecond:200,writtenBytesPerSecond:100},network:{receivedBytesPerSecond:200,sentBytesPerSecond:100},diskTotals:{readBytes:2000,writtenBytes:1000},networkTotals:{receivedBytes:2000,sentBytes:1000,receivedPackets:null,sentPackets:null}}]});
  const recycled=snapshot(11,'101','12000000000','2500','1500');
  expect(processRates(second,recycled)?.rows[0]).toMatchObject({cpuPercent:null,disk:null,network:null,cpuTimeSeconds:12,diskTotals:{readBytes:2500,writtenBytes:1500},networkTotals:{receivedBytes:2500,sentBytes:1500}});
  expect(processRates(second,snapshot(11,'100','12000000000','2500','1500',false))?.rows[0]).toMatchObject({cpuPercent:20,disk:{readBytesPerSecond:100,writtenBytesPerSecond:100},network:null,networkTotals:null});
  expect(processRates(second,snapshot(11,'100','0','0','0'))?.rows[0]).toMatchObject({cpuPercent:null,disk:null,network:null,cpuTimeSeconds:0,diskTotals:{readBytes:0,writtenBytes:0},networkTotals:{receivedBytes:0,sentBytes:0}});
  expect(processRates(second,second)?.rows[0]).toMatchObject({cpuPercent:null,disk:null,network:null});
  expect(processRates(first,null)).toBeNull();
  const publicRows=JSON.stringify(processRates(first,second));
  expect(publicRows).not.toMatch(/startIdentity|Nanoseconds|diskReadBytes|diskWrittenBytes/);
 });
 it('preserves exact safe totals and zero enrichment without rounding uint64 counters or requiring a rate baseline',()=>{
  const row={pid:1,name:'worker',startIdentity:'1',cpuNanoseconds:'18446744073709551615',rssBytes:0,diskReadBytes:'9007199254740991',diskWrittenBytes:'9007199254740992',threadCount:0,user:'UID 0',network:{sampledAtNanoseconds:'1',receivedBytes:'18446744073709551615',sentBytes:'0',receivedPackets:'9007199254740992',sentPackets:'9007199254740991'}};
  const sample=parseHostSensors({processes:{sampledAtNanoseconds:'1',omittedCount:0,rows:[row]}})!.processes!;
  expect(processRates(undefined,sample)?.rows[0]).toEqual({
   pid:1,name:'worker',rssBytes:0,cpuPercent:null,cpuTimeSeconds:18446744073+709551615/1e9,threadCount:0,user:'UID 0',disk:null,network:null,
   diskTotals:{readBytes:Number.MAX_SAFE_INTEGER,writtenBytes:null},networkTotals:{receivedBytes:null,sentBytes:0,receivedPackets:null,sentPackets:Number.MAX_SAFE_INTEGER},
  });
  const next=parseHostSensors({processes:{sampledAtNanoseconds:'1000000001',omittedCount:0,rows:[{...row,cpuNanoseconds:row.cpuNanoseconds,network:{...row.network,sampledAtNanoseconds:'1000000001'}}]}})!.processes!;
  expect(processRates(sample,next)?.rows[0]).toMatchObject({cpuPercent:0,disk:{readBytesPerSecond:0,writtenBytesPerSecond:0},network:{receivedBytesPerSecond:0,sentBytesPerSecond:0}});
 });
 it('rebases vanished and reset nettop attribution while preserving the current independent packet totals',()=>{
  const row={pid:1,name:'worker',startIdentity:'1',cpuNanoseconds:'0',rssBytes:0,diskReadBytes:'0',diskWrittenBytes:'0'};
  const sample=(seconds:number,network:unknown)=>parseHostSensors({processes:{sampledAtNanoseconds:String(seconds*1e9),omittedCount:0,rows:[{...row,network}]}})!.processes!;
  const network=(seconds:number,bytes:string,packets:string)=>({sampledAtNanoseconds:String(seconds*1e9),receivedBytes:bytes,sentBytes:bytes,receivedPackets:packets,sentPackets:packets});
  const first=sample(1,network(1,'10','10')),reset=sample(6,network(6,'20','0')),missing=sample(11,null),returned=sample(16,network(16,'30','5'));
  expect(processRates(first,reset)?.rows[0]).toMatchObject({network:null,networkTotals:{receivedBytes:20,sentBytes:20,receivedPackets:0,sentPackets:0}});
  expect(processRates(reset,missing)?.rows[0]).toMatchObject({network:null,networkTotals:null});
  expect(processRates(missing,returned)?.rows[0]).toMatchObject({network:null,networkTotals:{receivedBytes:30,sentBytes:30,receivedPackets:5,sentPackets:5}});
  expect(processRates(returned,sample(21,network(21,'35','6')))?.rows[0].network).toEqual({receivedBytesPerSecond:1,sentBytesPerSecond:1});
  expect(processRates(first,sample(6,network(1,'20','20')))?.rows[0].network).toBeNull();
  expect(processRates(first,sample(6,network(6,'9007199254741002','20')))?.rows[0].network).toBeNull();
 });
 it('defaults legacy process enrichment to null and enforces strict safe public totals',()=>{
  const schema=HostProcessMetrics;
  const row={pid:1,name:'worker',cpuPercent:null,rssBytes:0,disk:null,network:null};
  expect(schema.parse(row)).toEqual({...row,cpuTimeSeconds:null,threadCount:null,user:null,diskTotals:null,networkTotals:null});
  for(const value of [
   {...row,cpuTimeSeconds:-1},{...row,cpuTimeSeconds:Infinity},{...row,threadCount:-1},{...row,threadCount:Number.MAX_SAFE_INTEGER+1},
   {...row,user:''},{...row,user:'x'.repeat(257)},{...row,diskTotals:{readBytes:Number.MAX_SAFE_INTEGER+1,writtenBytes:0}},
   {...row,networkTotals:{receivedBytes:0,sentBytes:0,receivedPackets:-1,sentPackets:0}},
   {...row,networkTotals:{receivedBytes:0,sentBytes:0,receivedPackets:0,sentPackets:0,address:'127.0.0.1'}},
   {...row,argv:'secret'},{...row,path:'/private/secret'},
  ])expect(schema.safeParse(value).success).toBe(false);
 });
 it('rejects duplicate PID and private process fields while preserving independent pressure sensors',()=>{
  const row={pid:1,name:'worker',startIdentity:'2',cpuNanoseconds:'10',rssBytes:0,diskReadBytes:'0',diskWrittenBytes:'0'};
  const sample={sampledAtNanoseconds:'10',omittedCount:0,rows:[row]};
  expect(parseHostSensors({memoryPressure:'normal',processes:{...sample,rows:[row,row]}})).toMatchObject({memoryPressure:'normal',processes:null});
  for(const field of ['argv','path','environment','addresses','credentials'])expect(parseHostSensors({processes:{...sample,rows:[{...row,[field]:'private'}]}})?.processes).toBeNull();
 });
 it.skipIf(process.platform!=='darwin'||process.arch!=='arm64')('brackets nettop counters with native start identities and preserves only supported per-PID totals',async()=>{
  const row={name:'native-name',cpuNanoseconds:'1000',rssBytes:4096,diskReadBytes:'0',diskWrittenBytes:'0'};
  const before={sampledAtNanoseconds:'1',omittedCount:0,rows:[{...row,pid:1,startIdentity:'100'},{...row,pid:2,startIdentity:'200'}]};
  const after={sampledAtNanoseconds:'2',omittedCount:0,rows:[{...row,pid:1,startIdentity:'100',threadCount:3,user:'UID 501'},{...row,pid:2,startIdentity:'201'},{...row,pid:3,startIdentity:'300'}]};
  const run=vi.fn(async(file:string,args:string[],_signal:AbortSignal)=>{
   if(file==='/usr/bin/nettop')return ',packets_in,bytes_in,packets_out,bytes_out,\nnot-retained.1,0,0,2,20,\nrecycled.2,3,30,4,40,\nnew.3,5,50,6,60,\nvanished.4,7,70,8,80,\n';
   return JSON.stringify({processes:args[0]==='--processes-only'?after:before});
  });
  const sensors=parseHostSensors(await collectHostSensors(new AbortController().signal,'/fixed-installation',run))!;
  const rows=processRates(undefined,sensors.processes)!.rows;
  expect(rows[0]).toMatchObject({pid:1,name:'native-name',cpuTimeSeconds:0.000001,threadCount:3,user:'UID 501',network:null,networkTotals:{receivedBytes:0,sentBytes:20,receivedPackets:0,sentPackets:2}});
  expect(rows.slice(1).map(value=>value.networkTotals)).toEqual([null,null]);expect(rows.map(value=>value.pid)).toEqual([1,2,3]);
  expect(JSON.stringify(sensors)).not.toMatch(/not-retained|recycled|new\.3|vanished/);
  expect(run.mock.calls[1]).toEqual(['/usr/bin/nettop',['-P','-L','1','-n','-x','-J','bytes_in,bytes_out,packets_in,packets_out'],expect.any(AbortSignal)]);
 });
 for(const delayed of ['nettop','identity'] as const)it.skipIf(process.platform!=='darwin'||process.arch!=='arm64')('preserves completed host sensors when optional '+delayed+' exceeds the shared probe deadline',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
  const base={...await sensorProbe()(),memoryPressure:'warning',processes:{sampledAtNanoseconds:'1000000000',omittedCount:0,rows:[{pid:123,name:'worker',startIdentity:'100',cpuNanoseconds:'1000',rssBytes:4096,diskReadBytes:'0',diskWrittenBytes:'0'}]}};
  let optionalSignal:AbortSignal|undefined;
  const pending=Promise.withResolvers<string|null>();
  const run=vi.fn((file:string,args:string[],signal:AbortSignal):Promise<string|null>=>{
   if(file==='/usr/bin/nettop'){
    optionalSignal=signal;
    return delayed==='nettop'?pending.promise:Promise.resolve(',bytes_in,bytes_out,\nworker.123,100,200,\n');
   }
   if(args[0]==='--processes-only'){optionalSignal=signal;return pending.promise;}
   const baseProbe=Promise.withResolvers<string|null>();
   setTimeout(()=>baseProbe.resolve(JSON.stringify(base)),1200);
   return baseProbe.promise;
  });
  const metrics=new SystemMetricsService({home:'/fixed-installation'},{status:async()=>computeStatus},{monotonicNow:()=>0,statfs:async()=>disk,hostSensors:signal=>collectHostSensors(signal,'/fixed-installation',run),publicIpFetch:async()=>new Response('8.8.8.8')});
  let settled=false;
  const collecting=metrics.ownerStatus().then(value=>{settled=true;return value;});
  await vi.advanceTimersByTimeAsync(1799);expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const result=await collecting;
  expect(result.host.gpu).toEqual(base.gpu);expect(result.host.power).toEqual(power);expect(result.host.memory.breakdown).toEqual(memoryBreakdown);
  expect(result.host.memoryPressure).toBe('warning');expect(result.host.disk?.availableImportantBytes).toBe(2048000);
  expect(result.host.processes?.rows[0]).toMatchObject({pid:123,rssBytes:4096,cpuPercent:null,disk:null,network:null});
  expect(optionalSignal?.aborted).toBe(true);expect(vi.getTimerCount()).toBe(0);
  pending.resolve(null);await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(delayed==='nettop'?2:3);
 });
 });

it('keeps all process enrichment and public IP owner-only with real owner sessions and minted tool/screen credentials, including mixed cookies',async()=>{
 const fixture=await integrationFixture(),app=Fastify();
 try{
  const principals=new AgentPrincipalService(fixture.db,fixture.config.origin),auth=principals.wrapAuth(await createAuth(fixture.config,fixture.db));
  principals.install(app);
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  const sensitiveName='owner-private-process-'+randomUUID(),sensitiveUser='owner-private-user-'+randomUUID(),hostSensors=vi.fn(async()=>({memoryPressure:'normal',processes:{sampledAtNanoseconds:'1000000000',omittedCount:0,rows:[{pid:123,name:sensitiveName,startIdentity:'100',cpuNanoseconds:'1000',rssBytes:4096,diskReadBytes:'10',diskWrittenBytes:'20',threadCount:3,user:sensitiveUser,network:{sampledAtNanoseconds:'1000000000',receivedBytes:'30',sentBytes:'40',receivedPackets:'5',sentPackets:'6'}}]}}));
  const publicIpFetch=vi.fn<typeof fetch>().mockImplementation(async()=>new Response('8.8.8.8'));
  const metrics=new SystemMetricsService({home:fixture.config.home},{status:async()=>computeStatus},{statfs:async()=>disk,hostSensors,monotonicNow:()=>0,publicIpFetch});
  registerSystemMetricsRoutes(app,{metrics,auth});
  expect((await app.inject({url:'/api/system/metrics'})).statusCode).toBe(401);expect(hostSensors).not.toHaveBeenCalled();
  expect(publicIpFetch).not.toHaveBeenCalled();
  const agentFirst=await principals.mint({actor:{kind:'subagent',id:randomUUID()},purpose:'tools'});
  const agentFirstResponse=await app.inject({url:'/api/system/metrics',headers:{authorization:'Bearer '+agentFirst.token}});
  expect(agentFirstResponse.statusCode).toBe(200);expect(agentFirstResponse.json().host.publicIp).toBeNull();expect(publicIpFetch).not.toHaveBeenCalled();
  await principals.revoke(agentFirst.token);
  const password='Synthetic-metrics-owner-'+randomUUID();
  await fixture.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${fixture.ownerId},${fixture.ownerId},'credential',${await hashPassword(password)})`;
  const origin=fixture.config.origin,host=new URL(origin).host,login=await auth.handler(new Request(origin+'/api/auth/sign-in/email',{method:'POST',headers:{host,origin,'content-type':'application/json'},body:JSON.stringify({email:fixture.ownerId+'@example.invalid',password})}));
  expect(login.status).toBe(200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),ownerHeaders={host,origin,cookie};
  const owner=await app.inject({url:'/api/system/metrics',headers:ownerHeaders});
  expect(owner.statusCode).toBe(200);expect(owner.headers['cache-control']).toBe('no-store');
  expect(owner.json().host.processes.rows).toEqual([{pid:123,name:sensitiveName,cpuPercent:null,cpuTimeSeconds:0.000001,threadCount:3,user:sensitiveUser,rssBytes:4096,disk:null,network:null,diskTotals:{readBytes:10,writtenBytes:20},networkTotals:{receivedBytes:30,sentBytes:40,receivedPackets:5,sentPackets:6}}]);
  expect(owner.json().host.publicIp).toBe('8.8.8.8');
  // Direct tool consumers use status(), not the explicit owner projection.
  expect((await metrics.status()).host.processes).toBeNull();expect(JSON.stringify(await metrics.status())).not.toContain(sensitiveName);expect((await metrics.status()).host.publicIp).toBeNull();expect(JSON.stringify(await metrics.status())).not.toContain('8.8.8.8');
  expect(JSON.stringify(await metrics.status())).not.toContain(sensitiveUser);
  for(const kind of ['main','subagent'] as const)for(const purpose of ['tools','screen'] as const){
   const credential=await principals.mint({actor:{kind,id:randomUUID()},purpose});
   for(const headers of [
    {host,origin,authorization:'Bearer '+credential.token},
    {host,origin,cookie:'agent-os-agent='+credential.token},
    {...ownerHeaders,authorization:'Bearer '+credential.token},
    {...ownerHeaders,cookie:cookie+'; agent-os-agent='+credential.token},
   ]){
    const response=await app.inject({url:'/api/system/metrics',headers});
    expect(response.statusCode).toBe(200);expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json().host.processes).toBeNull();expect(response.body).not.toContain(sensitiveName);
    expect(response.body).not.toContain(sensitiveUser);expect(response.body).not.toMatch(/cpuTimeSeconds|threadCount|diskTotals|networkTotals/);
    expect(response.json().host.publicIp).toBeNull();expect(response.body).not.toContain('8.8.8.8');
    expect(response.json().host.memoryPressure).toBe('normal');expect(response.json().compute).toEqual(computeStatus);
   }
   await principals.revoke(credential.token);
   expect((await app.inject({url:'/api/system/metrics',headers:{host,origin,authorization:'Bearer '+credential.token}})).statusCode).toBe(401);
  }
  expect((await app.inject({url:'/api/system/metrics',headers:ownerHeaders})).json().host.processes.rows[0].name).toBe(sensitiveName);
  expect(hostSensors).toHaveBeenCalledTimes(1);
  expect(publicIpFetch).toHaveBeenCalledTimes(1);
 }finally{await app.close();await fixture.close();}
},60000);
