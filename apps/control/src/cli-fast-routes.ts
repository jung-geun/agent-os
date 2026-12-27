import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {SystemMetricsService} from './system-metrics.ts';
import type {DiskExplorer} from './disk-explorer.ts';
import {DiskScan,type DiskScanOptions} from './disk-scan.ts';

// Projections, not aliases for the browser's session-authenticated APIs. No file contents,
// process command lines, question text, model credentials or update/error messages on the wire.
export interface FastViews {
 status:()=>Promise<{version:string; model:string|null; memory:string; edition:string; latest:string|null; lastUpdate:string|null; questions:number; confirmCards:number; running:number; agent:boolean; discord:string}>;
 metrics:()=>ReturnType<SystemMetricsService['status']>;
 explorer:DiskExplorer;
 protectedRoots:string[];
 diskScan?:Pick<DiskScanOptions,'onFallback'|'onNativeSuccess'>&{implementation:()=>Promise<'ts'|'rust'>};
}
const diskQuery=z.object({path:z.string().max(4096).optional(),top:z.coerce.number().int().min(1).max(50).default(10)}).strict();
export function registerCliFastRoutes(app:FastifyInstance,local:(request:FastifyRequest)=>void,views:FastViews){
 app.get('/api/cli/status',async request=>{local(request);return views.status();});
 app.get('/api/cli/metrics',async request=>{
  local(request);
  const {host:{cpu,memory,disk,network},sampledAt}=await views.metrics();
  return {sampledAt,cpuPercent:cpu.usagePercent,cores:cpu.logicalCores,memory:{used:memory.breakdown?.usedBytes??memory.totalBytes-memory.freeBytes,total:memory.totalBytes},
   disk:disk?{used:disk.totalBytes-disk.availableBytes,total:disk.totalBytes}:null,network};
 });
 // One bounded, request-scoped computation. Never start, cancel or evict a scan in the web explorer's registry.
 let busy=false;
 app.get('/api/cli/disk',async(request,reply)=>{
  local(request);
  const {path,top}=diskQuery.parse(request.query);
  if(busy)throw new AppError('conflict','디스크 요약을 계산 중입니다.',409);
  busy=true;
  try{
   const {real}=await views.explorer.readable(path);
   const scan=new DiskScan(real,{protectedRoots:views.protectedRoots,listDepth:1,threads:2,timeMs:5000,maxEntries:250_000,...views.diskScan,impl:await views.diskScan?.implementation()});
   const stop=()=>scan.stop('cancelled');
   reply.raw.once('close',stop);
   try{
    if(reply.raw.destroyed)stop();
    const [volumes]=await Promise.all([views.explorer.volumes(),scan.finished]);
    const s=scan.snapshot(real,0);
    if(s.state==='failed')throw new AppError('service_unavailable','디스크 크기를 계산하지 못했습니다.',503);
    return {path:real,volumes,total:s.folder.bytes,partial:s.state!=='done'||s.totals.denied>0,
     folders:s.items.filter(i=>i.kind==='dir'&&!i.mount).slice(0,top).map(({name,bytes})=>({name,bytes}))};
   }finally{reply.raw.off('close',stop);stop();}
  }finally{busy=false;}
 });
}
