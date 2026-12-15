import {request as httpRequest} from 'node:http';
import {readFile} from 'node:fs/promises';
import {platform} from 'node:os';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {SandboxRuntime,SandboxRef} from '@agent-os/contracts/runtime';
import type {Database,Sql} from '@agent-os/db';
import {sandboxName,workVolumeName,libraryVolumeName} from '@agent-os/runtime';
import {dockerCommand} from '../../../packages/runtime/src/volumes.ts';
import {HostMemoryPressure} from '@agent-os/contracts/system-metrics';
import {readDarwinHostMemory} from './host-memory-admission.ts';

export const MiB=1048576;
export const computeMetricTtlMs=15000;
export const hostMemoryReserveBytes=512*MiB;
const integer=z.number().int().nonnegative().safe();
export const ComputeCapacity=z.object({sampledAt:integer,dockerMemTotal:integer.positive(),unmanagedRss:integer,capacityBytes:integer,hostPressure:z.boolean(),hostMemory:HostMemoryPressure.nullable()}).strict().refine(value=>!value.hostMemory||value.hostPressure===(value.hostMemory.level!==1));
export type ComputeCapacity=z.infer<typeof ComputeCapacity>;
export interface ComputeRequest {resourceKind:'sandbox'|'main'|'shell-screen'|'docker';resourceId:string;generation:number;memoryBytes:number}
const Request=z.object({resourceKind:z.enum(['sandbox','main','shell-screen','docker']),resourceId:z.uuid(),generation:integer,memoryBytes:integer.positive()}).strict();
const SandboxRefRecord=z.object({agentId:z.uuid(),generation:z.number().int().positive(),name:z.string(),id:z.string().min(1),workspace:z.literal('default')}).strict();
/** Durable sandboxed Main allocation record, written before any create so response loss is never an uncounted container. */
export const MainSandboxRecord=z.object({mainId:z.uuid(),generation:z.number().int().positive(),imageDigest:z.string().regex(/^sha256:[a-f0-9]{64}$/),cpu:z.number().positive().max(64),memoryMiB:z.number().int().min(512).max(131072),desired:z.enum(['running','stopped']),ref:SandboxRefRecord.optional()}).strict();
export type MainSandboxRecord=z.infer<typeof MainSandboxRecord>;
export async function mainSandboxRecord(sql:Sql):Promise<MainSandboxRecord|undefined>{
 const [row]=await sql`SELECT value FROM settings WHERE key='main-sandbox'`;
 if(!row)return;
 const parsed=MainSandboxRecord.safeParse(row.value);
 return parsed.success?parsed.data:unavailable('Sandboxed Main allocation record is invalid; admission is closed');
}
const unavailable=(message:string):never=>{throw new AppError('service_unavailable',message,503,true);};
const lock=async(sql:Sql)=>{await sql`SELECT pg_advisory_xact_lock(43100040)`;};
export const computeCapacityBytes=(total:number,unmanaged:number)=>Math.max(0,total-Math.max(1024*MiB,unmanaged+512*MiB));

function savedMemory(row:Record<string,unknown>,value:unknown):number|undefined {
 const spec=z.object({agentId:z.uuid(),generation:integer,imageDigest:z.string(),memoryMiB:integer.positive(),workVolume:z.string(),libraryVolume:z.string()}).passthrough().safeParse(value);
 if(!spec.success)return;
 const s=spec.data;
 if(s.agentId!==row.agent_id||s.generation!==Number(row.generation)||s.imageDigest!==row.image_digest||s.workVolume!==workVolumeName(s.agentId)||s.libraryVolume!==libraryVolumeName(s.agentId))return;
 const bytes=s.memoryMiB*MiB;return Number.isSafeInteger(bytes)?bytes:undefined;
}

/** Caller holds the scheduler transaction; never infer a live allocation from current defaults. */
export async function sandboxComputeRequest(sql:Sql,agentId:string):Promise<ComputeRequest>{
 await lock(sql);
 const [row]=await sql`SELECT s.*,v.value AS saved_spec FROM agents a JOIN sandboxes s ON s.id=a.sandbox_id LEFT JOIN settings v ON v.key='sandbox-spec:'||s.id::text WHERE a.id=${agentId}`;
 if(!row)return unavailable('Sandbox identity is missing');
 const [held]=await sql`SELECT memory_bytes FROM compute_reservations WHERE resource_kind='sandbox' AND resource_id=${row.id} AND generation=${row.generation} AND state='held'`;
 let memoryBytes=held?Number(held.memory_bytes):savedMemory(row,row.saved_spec);
 if(memoryBytes===undefined){
  if(row.upstream_id||row.saved_spec)return unavailable('Existing sandbox memory is unknown; reconcile its saved specification');
  const [limits]=await sql`SELECT agent_memory_bytes FROM scheduler_limits WHERE singleton`;
  memoryBytes=Number(limits?.agent_memory_bytes);
 }
 return Request.parse({resourceKind:'sandbox',resourceId:row.id,generation:Number(row.generation),memoryBytes});
}

/** Backfill durable live specifications, including provisioning/reconciling generations. No releases here. */
export async function reconcileComputeReservations(sql:Sql){
 await lock(sql);
 const rows=await sql`SELECT s.*,v.value AS saved_spec FROM sandboxes s LEFT JOIN settings v ON v.key='sandbox-spec:'||s.id::text WHERE s.observed_state NOT IN ('stopped','deleted','pending') OR s.desired_state='running' OR (s.upstream_id IS NOT NULL AND s.observed_state NOT IN ('stopped','deleted'))`;
 for(const row of rows){
  const [held]=await sql`SELECT memory_bytes FROM compute_reservations WHERE resource_kind='sandbox' AND resource_id=${row.id} AND generation=${row.generation} AND state='held'`;
  const memory=savedMemory(row,row.saved_spec);
  if(held){if(memory!==undefined&&memory!==Number(held.memory_bytes))return unavailable('Sandbox reservation differs from its immutable specification');continue;}
  if(memory===undefined)return unavailable('An active sandbox has unknown memory; admission is closed');
  await sql`INSERT INTO compute_reservations(resource_kind,resource_id,generation,memory_bytes) VALUES('sandbox',${row.id},${row.generation},${memory})`;
 }
 const main=await mainSandboxRecord(sql);
 if(main&&(main.desired==='running'||main.ref)){
  const [held]=await sql`SELECT memory_bytes FROM compute_reservations WHERE resource_kind='main' AND resource_id=${main.mainId} AND generation=${main.generation} AND state='held'`;
  if(held&&Number(held.memory_bytes)!==main.memoryMiB*MiB)return unavailable('Main reservation differs from its immutable specification');
  // A stopped record with a ref keeps its reservation until reconcile() independently confirms termination.
  if(!held&&main.desired==='running')await sql`INSERT INTO compute_reservations(resource_kind,resource_id,generation,memory_bytes) VALUES('main',${main.mainId},${main.generation},${main.memoryMiB*MiB})`;
 }
}

/** Atomic admission + idempotent reservation. All callers share the scheduler lock. */
export async function assertComputeBudget(sql:Sql,input:ComputeRequest,options:{allowRunning?:boolean}={}){
 const request=Request.parse(input);await lock(sql);
 const [existing]=await sql`SELECT memory_bytes FROM compute_reservations WHERE resource_kind=${request.resourceKind} AND resource_id=${request.resourceId} AND generation=${request.generation} AND state='held'`;
 if(existing&&Number(existing.memory_bytes)!==request.memoryBytes)return unavailable('Compute reservation memory changed within one generation');
 await reconcileComputeReservations(sql);
 // Reconciliation may have backfilled this identity; do not count it twice.
 const [held]=await sql`SELECT memory_bytes FROM compute_reservations WHERE resource_kind=${request.resourceKind} AND resource_id=${request.resourceId} AND generation=${request.generation} AND state='held'`;
 if(held&&Number(held.memory_bytes)!==request.memoryBytes)return unavailable('Compute reservation differs from the saved runtime specification');
 if(held&&options.allowRunning&&request.resourceKind==='sandbox'){
  const [live]=await sql`SELECT 1 FROM sandboxes WHERE id=${request.resourceId} AND generation=${request.generation} AND upstream_id IS NOT NULL AND desired_state='running' AND observed_state='running'`;
  if(live)return request;
 }
 const [setting]=await sql`SELECT value FROM settings WHERE key='compute-capacity'`;
 const parsed=ComputeCapacity.safeParse(setting?.value),now=Date.now();
 if(!parsed.success||now-parsed.data.sampledAt>computeMetricTtlMs||parsed.data.sampledAt>now)return unavailable('Fresh compute capacity metrics are required before starting a resource');
 const metric=parsed.data;
 if(metric.hostPressure){
  const host=metric.hostMemory;
  if(host?.level!==2||host.availableBytes===null)return unavailable('Host memory pressure blocks new resource admission');
  if(host.availableBytes<request.memoryBytes+hostMemoryReserveBytes)return unavailable(`Host warning headroom ${host.availableBytes} bytes is below requested ${request.memoryBytes} bytes plus ${hostMemoryReserveBytes} bytes reserve`);
 }
 const [sum]=await sql`SELECT coalesce(sum(memory_bytes),0) AS bytes FROM compute_reservations WHERE state='held'`;
 const capacity=Math.min(metric.capacityBytes,computeCapacityBytes(metric.dockerMemTotal,metric.unmanagedRss));
 if(Number(sum!.bytes)+(held?0:request.memoryBytes)>capacity)throw new AppError('capacity_exceeded','Insufficient managed container memory budget',409,true);
 if(held)return request;
 await sql`INSERT INTO compute_reservations(resource_kind,resource_id,generation,memory_bytes) VALUES(${request.resourceKind},${request.resourceId},${request.generation},${request.memoryBytes})`;
 return request;
}

/** Only call after an independent exact runtime inspection confirms physical termination. */
export async function releaseComputeReservation(sql:Sql,resource:Omit<ComputeRequest,'memoryBytes'>,confirmedState:'stopped'|'deleted'){
 if(!['stopped','deleted'].includes(confirmedState))return unavailable('Physical runtime termination is unconfirmed');
 await lock(sql);
 await sql`UPDATE compute_reservations SET state='released',released_at=now(),updated_at=now() WHERE resource_kind=${resource.resourceKind} AND resource_id=${resource.resourceId} AND generation=${resource.generation} AND state='held'`;
}

/** A durable pre-create spec distinguishes never-created rows from a response-lost allocation attempt. */
export async function confirmUnallocatedSandboxAbsent(sql:Sql,runtime:SandboxRuntime,row:{id:string;agent_id:string;generation:number}){
 const [stored]=await sql`SELECT 1 FROM settings WHERE key=${'sandbox-spec:'+row.id}`;
 if(!stored)return;
 // Deliberately nonmatching ID prevents adoption: only exact deterministic-name absence is admissible.
 const ref:SandboxRef={agentId:row.agent_id,generation:Number(row.generation),name:sandboxName(row.agent_id,Number(row.generation)),id:'unallocated:'+row.id,workspace:'default'};
 if((await runtime.inspect(ref)).state!=='deleted')throw new AppError('operation_uncertain','Unallocated sandbox absence is not independently confirmed',503);
}

const Container=z.object({Id:z.string().regex(/^[a-f0-9]{64}$/),Image:z.string(),State:z.object({Running:z.boolean()}),Config:z.object({Image:z.string(),Labels:z.record(z.string(),z.string()).nullable()}),HostConfig:z.object({Memory:integer}),Mounts:z.array(z.object({Type:z.string(),Name:z.string().optional(),Destination:z.string()}))}).passthrough();
async function hostPressure(){
 if(platform()==='darwin'){const hostMemory=await readDarwinHostMemory();return {hostPressure:hostMemory.level!==1,hostMemory};}
 if(platform()==='linux'){
  const [memory,pressure]=await Promise.all([readFile('/proc/meminfo','utf8'),readFile('/proc/pressure/memory','utf8')]);
  const available=/^MemAvailable:\s+(\d+) kB/m.exec(memory),full=/^full avg10=([\d.]+)/m.exec(pressure);
  if(!available||!full)return unavailable('Host memory pressure could not be measured');
  return {hostPressure:Number(available[1])*1024<512*MiB||Number(full[1])>0,hostMemory:null};
 }
 return unavailable('Host memory pressure measurement is unsupported');
}
async function dockerSocket(){
 const host=process.env.DOCKER_CONTEXT?undefined:process.env.DOCKER_HOST;
 if(host){if(!host.startsWith('unix://'))return unavailable('Compute sampler requires the local Docker Unix socket');return host.slice(7);}
 const contexts=JSON.parse(await dockerCommand(['context','inspect']));const endpoint=contexts[0]?.Endpoints?.docker?.Host;
 if(typeof endpoint!=='string'||!endpoint.startsWith('unix://'))return unavailable('Compute sampler requires the local Docker Unix socket');
 return endpoint.slice(7);
}
async function dockerStats(socketPath:string,id:string):Promise<number>{
 const {promise,resolve,reject}=Promise.withResolvers<number>();
  const request=httpRequest({socketPath,path:`/containers/${id}/stats?stream=false&one-shot=true`,method:'GET'},response=>{
   const chunks:Buffer[]=[];let size=0;
   response.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>1024*1024)request.destroy(new Error('Docker statistics exceeded bound'));else chunks.push(chunk);});
   response.on('error',reject);response.on('end',()=>{try{if(response.statusCode!==200)throw new Error('Docker statistics unavailable');const data=JSON.parse(Buffer.concat(chunks).toString());resolve(integer.parse(data.memory_stats?.stats?.total_rss??data.memory_stats?.stats?.rss??data.memory_stats?.stats?.anon));}catch(error){reject(error);}});
  });
  request.setTimeout(3000,()=>request.destroy(new Error('Docker statistics timed out')));request.on('error',reject);request.end();
 return promise;
}
export interface ComputeBudgetOptions {runtime:SandboxRuntime;shellScreen?:{allocation():Promise<string|undefined>};docker?:(args:string[])=>Promise<string>;pressure?:()=>Promise<boolean>;rss?:(id:string)=>Promise<number>}
export class ComputeBudgetService {
 private timer?:NodeJS.Timeout;private sampling?:Promise<ComputeCapacity>;private stopped=false;
 constructor(readonly db:Database,readonly options:ComputeBudgetOptions){}
 async start(){this.stopped=false;if(!this.timer)this.timer=setInterval(()=>{void this.sample().catch(()=>{});},5000);await this.sample();}
 async close(){this.stopped=true;clearInterval(this.timer);this.timer=undefined;await this.sampling?.catch(()=>{});}
 async reconcile(){
  await this.db.tx(sql=>reconcileComputeReservations(sql));
  await this.reconcileDocker();
  const sandboxes=await this.db.sql`SELECT s.* FROM sandboxes s JOIN compute_reservations c ON c.resource_kind='sandbox' AND c.resource_id=s.id AND c.generation=s.generation AND c.state='held' WHERE s.desired_state<>'running' AND s.upstream_id IS NOT NULL`;
  for(const row of sandboxes){
   const state=(await this.options.runtime.inspect({agentId:row.agent_id,generation:Number(row.generation),id:row.upstream_id,name:row.name,workspace:'default'})).state;
   if(state!=='stopped'&&state!=='deleted')continue;
   await this.db.tx(async sql=>{
    await lock(sql);
    const [current]=await sql`SELECT 1 FROM sandboxes WHERE id=${row.id} AND generation=${row.generation} AND upstream_id=${row.upstream_id} AND desired_state<>'running' FOR UPDATE`;
    if(current)await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:row.id,generation:Number(row.generation)},state);
   });
  }
  const main=await this.db.tx(sql=>mainSandboxRecord(sql));
  if(main?.desired==='stopped'&&main.ref){
   const state=(await this.options.runtime.inspect(main.ref)).state;
   if(state==='stopped'||state==='deleted')await this.db.tx(async sql=>{
    await lock(sql);
    const current=await mainSandboxRecord(sql);
    if(current?.desired==='stopped'&&current.ref?.id===main.ref!.id&&current.generation===main.generation)await releaseComputeReservation(sql,{resourceKind:'main',resourceId:main.mainId,generation:main.generation},state);
   });
  }
 }
 private async reconcileDocker(){await this.db.tx(async sql=>{
  await lock(sql);const rows=await sql`SELECT d.* FROM docker_compute d JOIN compute_reservations c ON c.resource_kind='docker' AND c.resource_id=d.resource_id AND c.generation=0 AND c.state='held' WHERE d.container_id IS NOT NULL`;if(!rows.length)return;
  const docker=this.options.docker??dockerCommand,ids=(await docker(['ps','-a','--no-trunc','-q'])).trim().split('\n').filter(Boolean);
  for(const row of rows){let stopped=!ids.includes(row.container_id);if(!stopped){const container=z.array(Container).length(1).parse(JSON.parse(await docker(['inspect',row.container_id])))[0]!;if(container.Config.Labels?.['ai.agent-os.docker.tenant']!==row.tenant||container.Config.Labels?.['ai.agent-os.docker.generation']!==row.generation||container.HostConfig.Memory!==Number(row.memory_bytes))return unavailable('Docker tenant compute identity cannot be reconciled');stopped=!container.State.Running;}if(stopped)await releaseComputeReservation(sql,{resourceKind:'docker',resourceId:row.resource_id,generation:0},'stopped');}
 });}
 async status(){const [row]=await this.db.sql`SELECT value FROM settings WHERE key='compute-capacity'`;const parsed=ComputeCapacity.safeParse(row?.value);const [sum]=await this.db.sql`SELECT coalesce(sum(memory_bytes),0) AS bytes FROM compute_reservations WHERE state='held'`;return {metric:parsed.success?parsed.data:null,fresh:parsed.success&&Date.now()-parsed.data.sampledAt<=computeMetricTtlMs&&parsed.data.sampledAt<=Date.now(),reservedBytes:Number(sum!.bytes)};}
 sample(){if(this.sampling)return this.sampling;this.sampling=this.reconcileDocker().then(()=>this.sampleOnce()).catch(async error=>{await this.db.sql`DELETE FROM settings WHERE key='compute-capacity'`;throw error;}).finally(()=>{this.sampling=undefined;});return this.sampling;}
 private async sampleOnce():Promise<ComputeCapacity>{
  const docker=this.options.docker??dockerCommand,started=Date.now();
  const info=JSON.parse(await docker(['info','--format','{{json .}}']));const total=integer.positive().parse(info.MemTotal);
  const ids=(await docker(['ps','--no-trunc','--quiet'])).trim().split('\n').filter(Boolean);
  const containers=ids.length?z.array(Container).parse(JSON.parse(await docker(['inspect',...ids]))):[];
  const managed=new Set<string>();
  const screen=await this.options.shellScreen?.allocation();if(screen)managed.add(screen);
  // Docker workloads are managed only after durable max-memory admission and exact engine identity checks.
  const dockerAllocations=await this.db.sql`SELECT d.* FROM docker_compute d JOIN compute_reservations c ON c.resource_kind='docker' AND c.resource_id=d.resource_id AND c.generation=0 AND c.state='held' WHERE d.container_id IS NOT NULL`;
  for(const row of dockerAllocations){const container=containers.find(c=>c.Id===row.container_id);if(!container)continue;if(container.HostConfig.Memory!==Number(row.memory_bytes)||container.Config.Labels?.['ai.agent-os.docker.tenant']!==row.tenant||container.Config.Labels?.['ai.agent-os.docker.generation']!==row.generation)return unavailable('Docker tenant compute identity cannot be verified');managed.add(container.Id);}
  const sandboxes=await this.db.sql`SELECT s.*,v.value AS saved_spec FROM sandboxes s LEFT JOIN settings v ON v.key='sandbox-spec:'||s.id::text WHERE s.upstream_id IS NOT NULL AND s.observed_state NOT IN ('stopped','deleted')`;
  const live:Array<{ref:SandboxRef;imageDigest:string;memory:number}>=[];
  for(const row of sandboxes){
   const memory=savedMemory(row,row.saved_spec);if(memory===undefined)return unavailable('Live sandbox memory cannot be verified');
   live.push({ref:{agentId:row.agent_id,generation:Number(row.generation),id:row.upstream_id,name:row.name,workspace:'default'},imageDigest:row.image_digest,memory});
  }
  const main=await this.db.tx(sql=>mainSandboxRecord(sql));
  if(main?.ref)live.push({ref:main.ref,imageDigest:main.imageDigest,memory:main.memoryMiB*MiB});
  for(const {ref,imageDigest,memory}of live){
   if(ref.name!==sandboxName(ref.agentId,ref.generation))return unavailable('Live sandbox identity cannot be verified');
   const status=await this.options.runtime.inspect(ref);if(status.state!=='running')continue;
   const image=z.array(z.object({Id:z.string()})).length(1).parse(JSON.parse(await docker(['image','inspect',imageDigest])))[0]!.Id;
   // Only driver-authored identity labels are required; custom template-label propagation is not assumed.
   const labels={'openshell.ai/managed-by':'openshell','openshell.ai/sandbox-id':ref.id,'openshell.ai/sandbox-name':ref.name,'openshell.ai/isolation-role':'sandbox'};
   const matches=containers.filter(c=>c.State.Running&&c.Image===image&&c.HostConfig.Memory===memory&&Object.entries(labels).every(([key,value])=>c.Config.Labels?.[key]===value)&&c.Mounts.some(m=>m.Type==='volume'&&m.Name===workVolumeName(ref.agentId)&&m.Destination==='/sandbox/work')&&c.Mounts.some(m=>m.Type==='volume'&&m.Name===libraryVolumeName(ref.agentId)&&m.Destination==='/sandbox/library'));
   if(matches.length!==1)return unavailable('Live sandbox Docker allocation cannot be uniquely verified');
   managed.add(matches[0]!.Id);
  }
  const socket=this.options.rss?undefined:await dockerSocket();
  // Docker cgroup-v2 reports anonymous resident bytes as stats.anon rather than stats.rss.
  const unmanaged=(await Promise.all(containers.filter(c=>c.State.Running&&!managed.has(c.Id)).map(async c=>integer.parse(await(this.options.rss?.(c.Id)??dockerStats(socket!,c.Id)))))).reduce((sum,rss)=>sum+rss,0);
  const pressure=this.options.pressure?{hostPressure:await this.options.pressure(),hostMemory:null}:await hostPressure();
  const metric=ComputeCapacity.parse({sampledAt:started,dockerMemTotal:total,unmanagedRss:unmanaged,capacityBytes:computeCapacityBytes(total,unmanaged),...pressure});
  if(this.stopped)return metric;
  await this.db.sql`INSERT INTO settings(key,value) VALUES('compute-capacity',${this.db.sql.json(metric)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
  return metric;
 }
}
