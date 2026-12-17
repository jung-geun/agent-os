import {statfs} from 'node:fs/promises';
import {cpus,totalmem,freemem,uptime,platform,arch,loadavg,type CpuInfo} from 'node:os';
import {performance} from 'node:perf_hooks';
import type {FastifyInstance} from 'fastify';
import {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {assertPublicEndpointAddresses} from '@agent-os/contracts/public-network';
import type {AppConfig} from './config.ts';
import type {AuthService} from './auth.ts';
import type {ComputeBudgetService} from './compute-budget.ts';
import {requestHeaders} from './settings.ts';
import {acceleratorRates,collectHostSensors,networkRate,parseHostSensors,processRates,type HostSensors} from './host-sensors.ts';
import {currentAgentAuthority} from './agent-principal.ts';

export const systemMetricsTtlMs=5000;
const probeTimeoutMs=2000;
export const publicIpTtlMs=5*60*1000;
const publicIpEndpoint='https://api64.ipify.org';
const publicIpMaxBytes=64;
interface CpuSample {at:number;cores:CpuInfo['times'][]}
interface DiskStat {bsize:bigint;blocks:bigint;bavail:bigint}
export interface SystemMetricsOptions {
 now?:()=>number;
 monotonicNow?:()=>number;
 cpus?:typeof cpus;
 statfs?:(path:string)=>Promise<DiskStat>;
 hostSensors?:(signal:AbortSignal)=>Promise<unknown>;
 publicIpFetch?:typeof fetch;
}

/** A deadline limits response latency; the caller retains its probe until it settles. */
async function bounded<T>(probe:Promise<T|null>,onTimeout?:()=>void):Promise<T|null>{
 const {promise,resolve}=Promise.withResolvers<null>();
 const timer=setTimeout(()=>{onTimeout?.();resolve(null);},probeTimeoutMs);
 try{return await Promise.race([probe,promise]);}
 finally{clearTimeout(timer);}
}

export class SystemMetricsService {
 private cached?:{at:number;value:SystemMetrics};
 private collecting?:Promise<SystemMetrics>;
 private previousCpu?:CpuSample;
 // A timed-out filesystem/DB read is not launched again while still pending.
 private diskProbe?:Promise<SystemMetrics['host']['disk']>;
 /** The latest per-process sample (null before the first one or when the sensor is unavailable); aggregate use only, no public address. */
 get processSnapshot(){return this.ownerProcesses;}
 private computeProbe?:Promise<SystemMetrics['compute']>;
 private sensorProbe?:{promise:Promise<HostSensors|null>;controller:AbortController};
 private publicIpProbe?:{promise:Promise<string|null>;controller:AbortController};
 private publicIpCached?:{at:number;value:string|null};
 private previousNetwork?:HostSensors['network'];
 private previousAccelerators?:HostSensors['accelerators'];
 private previousProcesses?:HostSensors['processes'];
 private ownerProcesses:SystemMetrics['host']['processes']=null;
 constructor(readonly config:Pick<AppConfig,'home'>,readonly compute:Pick<ComputeBudgetService,'status'>,readonly options:SystemMetricsOptions={}){}
 private monotonicNow(){return (this.options.monotonicNow??(()=>performance.now()))();}
 status():Promise<SystemMetrics>{
  if(this.collecting)return this.collecting;
  if(this.cached&&this.monotonicNow()-this.cached.at<systemMetricsTtlMs)return Promise.resolve(this.cached.value);
  this.collecting=this.collect().finally(()=>{this.collecting=undefined;});
  return this.collecting;
 }
 /** Explicit human-owner projection. status() stays aggregate-only for agent tools. */
 async ownerStatus():Promise<SystemMetrics>{
  // Agent tools and rendered agent screens never trigger discovery or receive an
  // owner's cached egress address, even with an owner cookie on the same request.
  if(currentAgentAuthority())return this.status();
  const [value,publicIp]=await Promise.all([this.status(),this.publicIp()]);
  return {...value,host:{...value.host,processes:this.ownerProcesses,publicIp}};
 }
 private cpuUsage(at:number){
  const cores=(this.options.cpus??cpus)();
  // Copy counters: injected probes may reuse their objects between samples.
  const previous=this.previousCpu,current={at,cores:cores.map(core=>({...core.times}))};this.previousCpu=current;
  const unavailable={logicalCores:cores.length,usagePercent:null,userPercent:null,systemPercent:null};
  // Never report boot-lifetime CPU time as current usage. Subsequent on-demand
  // samples average all logical cores over their actual monotonic interval (>=200ms).
  if(!previous||!Number.isFinite(at-previous.at)||at-previous.at<200||previous.cores.length!==current.cores.length)return unavailable;
  let userElapsed=0,niceElapsed=0,systemElapsed=0,irqElapsed=0,idleElapsed=0;
  for(let index=0;index<current.cores.length;index++){
   const now=current.cores[index]!,before=previous.cores[index]!;
   const user=now.user-before.user,nice=now.nice-before.nice,sys=now.sys-before.sys,irq=now.irq-before.irq,idle=now.idle-before.idle;
   // Validate each core first: another core's increase must never hide a reset.
   if(!Number.isFinite(user)||user<0||!Number.isFinite(nice)||nice<0||!Number.isFinite(sys)||sys<0||!Number.isFinite(irq)||irq<0||!Number.isFinite(idle)||idle<0)return unavailable;
   userElapsed+=user;niceElapsed+=nice;systemElapsed+=sys;irqElapsed+=irq;idleElapsed+=idle;
  }
  const elapsed=userElapsed+niceElapsed+systemElapsed+irqElapsed+idleElapsed;
  if(!Number.isFinite(elapsed)||elapsed<=0)return unavailable;
  // Keep a rounding-only overshoot from making a fully busy sample exceed 100%.
  const userPercent=100*((userElapsed+niceElapsed)/elapsed),systemPercent=Math.min(100-userPercent,100*((systemElapsed+irqElapsed)/elapsed));
  return {logicalCores:cores.length,usagePercent:userPercent+systemPercent,userPercent,systemPercent};
 }
 private disk(){
  if(!this.diskProbe)this.diskProbe=Promise.resolve().then(()=>this.options.statfs?this.options.statfs(this.config.home):statfs(this.config.home,{bigint:true})).then(stat=>SystemMetrics.shape.host.shape.disk.unwrap().parse({totalBytes:Number(stat.bsize*stat.blocks),availableBytes:Number(stat.bsize*stat.bavail)})).catch(()=>null).finally(()=>{this.diskProbe=undefined;});
  return bounded(this.diskProbe);
 }
 private computeStatus(){
  if(!this.computeProbe)this.computeProbe=Promise.resolve().then(()=>this.compute.status()).then(status=>SystemMetrics.shape.compute.unwrap().parse(status)).catch(()=>null).finally(()=>{this.computeProbe=undefined;});
  return bounded(this.computeProbe);
 }
 private sensors(){
  if(!this.sensorProbe){
   const controller=new AbortController();
   const promise=Promise.resolve().then(()=>this.options.hostSensors?this.options.hostSensors(controller.signal):collectHostSensors(controller.signal,this.config.home)).then(parseHostSensors).catch(()=>null).finally(()=>{this.sensorProbe=undefined;});
   this.sensorProbe={promise,controller};
  }
  const probe=this.sensorProbe;
  return bounded(probe.promise,()=>probe.controller.abort());
 }
 private async publicIp(){
  if(this.publicIpCached&&this.monotonicNow()-this.publicIpCached.at<publicIpTtlMs)return this.publicIpCached.value;
  if(!this.publicIpProbe){
   const controller=new AbortController();
   const promise=this.readPublicIp(controller.signal).catch(()=>null).finally(()=>{this.publicIpProbe=undefined;});
   this.publicIpProbe={promise,controller};
  }
  const probe=this.publicIpProbe;
  const value=await bounded(probe.promise,()=>probe.controller.abort());
  // Cache failures too; never retain an expired successful address after failure.
  this.publicIpCached={at:this.monotonicNow(),value};return value;
 }
 private async readPublicIp(signal:AbortSignal):Promise<string|null>{
  // No request-derived URL, headers, cookies, authorization or redirects.
  const response=await (this.options.publicIpFetch??fetch)(publicIpEndpoint,{signal,redirect:'error',credentials:'omit',cache:'no-store',headers:{accept:'text/plain'}});
  const reader=response.body?.getReader();
  if(!reader)return null;
  let body='';
  try{
   if(response.status!==200)return null;
   const length=response.headers.get('content-length');
   if(length!==null&&(!/^\d+$/.test(length)||Number(length)>publicIpMaxBytes))return null;
   let bytes=0;
   const decoder=new TextDecoder('utf-8',{fatal:true});
   for(;;){
    const {done,value}=await reader.read();
    if(done)break;
    bytes+=value.byteLength;if(bytes>publicIpMaxBytes)return null;
    body+=decoder.decode(value,{stream:true});
   }
   body+=decoder.decode();
   const address=body.trim();
   assertPublicEndpointAddresses([address]);
   return signal.aborted?null:address;
  }finally{void reader.cancel().catch(()=>{});}
 }
 private async collect():Promise<SystemMetrics>{
  const at=this.monotonicNow(),sampledAt=(this.options.now??Date.now)(),cpu=this.cpuUsage(at);
  const host={platform:platform(),architecture:arch(),uptimeSeconds:uptime(),cpu:{...cpu,loadAverage:loadavg()},memory:{totalBytes:totalmem(),freeBytes:freemem()}};
  const control={rssBytes:process.memoryUsage.rss(),uptimeSeconds:process.uptime()};
  const [immediateDisk,compute,sensors]=await Promise.all([this.disk(),this.computeStatus(),this.sensors()]);
  const capacity=sensors?.volumeCapacity?.availableImportantBytes??null;
  const disk=immediateDisk?{...immediateDisk,availableImportantBytes:capacity!==null&&capacity>=immediateDisk.availableBytes&&capacity<=immediateDisk.totalBytes?capacity:null}:null;
  const gpu=sensors?.gpu??null,power=sensors?.power??null,network=networkRate(this.previousNetwork,sensors?.network??null);
  this.previousNetwork=sensors?.network??null;
  const accelerators=acceleratorRates(this.previousAccelerators,sensors?.accelerators??null);
  this.previousAccelerators=sensors?.accelerators??null;
  const memoryBreakdown=sensors?.memoryBreakdown??null;
  const breakdown=memoryBreakdown&&memoryBreakdown.usedBytes+memoryBreakdown.availableBytes<=host.memory.totalBytes?memoryBreakdown:null;
  const memoryPressure=sensors?.memoryPressure??null,processes=processRates(this.previousProcesses,sensors?.processes??null);
  this.previousProcesses=sensors?.processes??null;
  const issues:SystemMetrics['issues']=[];
  if(!disk)issues.push('host_disk_unavailable');
  else if(disk.availableImportantBytes===null)issues.push('host_disk_capacity_unavailable');
  if(!compute)issues.push('compute_unavailable');
  if(!gpu)issues.push('host_gpu_unavailable');
  if(!network)issues.push('host_network_unavailable');
  if(!power)issues.push('host_power_unavailable');
  if(!breakdown)issues.push('host_memory_breakdown_unavailable');
  const value=SystemMetrics.parse({sampledAt,reportedAt:sampledAt,host:{...host,memory:{...host.memory,breakdown},memoryPressure,processes:null,disk,gpu,accelerators,network,power},control,compute,issues});
  this.ownerProcesses=processes;
  this.cached={at,value};return value;
 }
}

export function registerSystemMetricsRoutes(app:FastifyInstance,{metrics,auth}:{metrics:SystemMetricsService;auth:Pick<AuthService,'ownerPrincipal'>}){
 app.get('/api/system/metrics',async(request,reply)=>{
  reply.header('cache-control','no-store');
  await auth.ownerPrincipal(requestHeaders(request));
  return {...await metrics.ownerStatus(),reportedAt:Date.now()};
 });
}
