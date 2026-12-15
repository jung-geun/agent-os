import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {sandboxName,workVolumeName,libraryVolumeName} from '@agent-os/runtime';
import type {SandboxRuntime} from '@agent-os/contracts/runtime';
import {ComputeBudgetService,assertComputeBudget,computeCapacityBytes,MiB,reconcileComputeReservations,releaseComputeReservation,sandboxComputeRequest,type ComputeRequest} from '../../apps/control/src/compute-budget.ts';
import {claimNext,lockScheduler,reserveCapacity} from '../../apps/control/src/scheduler.ts';
import {agentServices} from './services.ts';
import {integrationFixture,seedAgent,seedRun,seedComputeCapacity,profile,type IntegrationFixture} from './fixtures.ts';

// Real fresh DB, explicit sampled metrics and controlled measurement boundaries; not runtime proof.
describe('shared compute admission and durable memory ownership',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await f?.close();},60000);
 const screen=():ComputeRequest=>({resourceKind:'shell-screen',resourceId:randomUUID(),generation:1,memoryBytes:2048*MiB});
 async function admit(request:ComputeRequest){return f.db.tx(sql=>assertComputeBudget(sql,request));}
 async function savedSandbox(memoryMiB=1024){
  const agent=await seedAgent(f);
  const spec={agentId:agent.id,generation:1,imageDigest:profile.imageDigest,workVolume:workVolumeName(agent.id),libraryVolume:libraryVolumeName(agent.id),policy:{},providers:[],cpu:1,memoryMiB};
  await f.db.sql`INSERT INTO settings(key,value) VALUES(${'sandbox-spec:'+agent.sandboxId},${f.db.sql.json(spec)})`;
  await f.db.sql`UPDATE sandboxes SET name=${sandboxName(agent.id,1)},desired_state='running',observed_state='reconciling',upstream_id=${randomUUID()} WHERE id=${agent.sandboxId}`;
  return agent;
 }
 it('uses unmanaged RSS plus headroom, never a configured Docker maximum guess',()=>{
  expect(computeCapacityBytes(5*1024*MiB,128*MiB)).toBe(4*1024*MiB);
  expect(computeCapacityBytes(5*1024*MiB,1024*MiB)).toBe(3584*MiB);
  expect(computeCapacityBytes(512*MiB,0)).toBe(0);
 });
 it('serializes competing screen reservations and keeps the winning reservation idempotent',async()=>{
  await seedComputeCapacity(f.db,{dockerMemTotal:4*1024*MiB,unmanagedRss:0});
  const a=screen(),b=screen(),results=await Promise.allSettled([admit(a),admit(b)]);
  expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
  expect(results.filter(result=>result.status==='rejected')).toMatchObject([{reason:{code:'capacity_exceeded'}}]);
  const winner=results[0]!.status==='fulfilled'?a:b;
  await admit(winner);await admit(winner);
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(1);
  await expect(admit({...winner,memoryBytes:1024*MiB})).rejects.toMatchObject({code:'service_unavailable'});
 });
 it.each(['missing','stale','future','pressure'] as const)('rejects %s metrics without inserting a reservation',async mode=>{
  if(mode==='missing')await f.db.sql`DELETE FROM settings WHERE key='compute-capacity'`;
  else await seedComputeCapacity(f.db,{sampledAt:Date.now()+(mode==='stale'?-16000:mode==='future'?60000:0),hostPressure:mode==='pressure'});
  await expect(admit(screen())).rejects.toMatchObject({code:'service_unavailable'});
  expect(await f.db.sql`SELECT 1 FROM compute_reservations`).toHaveLength(0);
 });
 it('admits warning only at requested bytes plus fixed host reserve and still hard-blocks critical',async()=>{
  const request={...screen(),memoryBytes:768*MiB};
  await seedComputeCapacity(f.db,{hostPressure:true,hostMemory:{level:2,availableBytes:1280*MiB-1}});
  await expect(admit(request)).rejects.toMatchObject({code:'service_unavailable'});
  expect(await f.db.sql`SELECT 1 FROM compute_reservations`).toHaveLength(0);
  await seedComputeCapacity(f.db,{hostPressure:true,hostMemory:{level:2,availableBytes:1280*MiB}});
  await admit(request);expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(1);
  await seedComputeCapacity(f.db,{hostPressure:true,hostMemory:{level:4,availableBytes:16*1024*MiB}});
  await expect(admit({...request,resourceId:randomUUID()})).rejects.toMatchObject({code:'service_unavailable'});
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(1);
 });
 it('keeps VM capacity and unmeasurable host headroom fences under warning',async()=>{
  const request={...screen(),memoryBytes:768*MiB};
  await seedComputeCapacity(f.db,{hostPressure:true,hostMemory:{level:2,availableBytes:null}});
  await expect(admit(request)).rejects.toMatchObject({code:'service_unavailable'});
  await seedComputeCapacity(f.db,{dockerMemTotal:1024*MiB,hostPressure:true,hostMemory:{level:2,availableBytes:16*1024*MiB}});
  await expect(admit(request)).rejects.toMatchObject({code:'capacity_exceeded'});
  expect(await f.db.sql`SELECT 1 FROM compute_reservations`).toHaveLength(0);
 });
 it('does not let an existing held reservation bypass stale metrics on a new start attempt',async()=>{
  const request=screen();await admit(request);
  await seedComputeCapacity(f.db,{sampledAt:Date.now()-16000});
  await expect(admit(request)).rejects.toMatchObject({code:'service_unavailable'});
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(1);
 });
 it('reuses a proven held running sandbox without starting memory, but fences a physical restart',async()=>{
  const agent=await savedSandbox();await f.db.tx(reconcileComputeReservations);
  await f.db.sql`UPDATE sandboxes SET observed_state='running' WHERE id=${agent.sandboxId}`;
  const request=await f.db.tx(sql=>sandboxComputeRequest(sql,agent.id));
  await f.db.sql`DELETE FROM settings WHERE key='compute-capacity'`;
  await expect(f.db.tx(sql=>assertComputeBudget(sql,request,{allowRunning:true}))).resolves.toEqual(request);
  await expect(f.db.tx(sql=>assertComputeBudget(sql,request))).rejects.toMatchObject({code:'service_unavailable'});
 });
 it('backfills actual saved allocation and blocks unknown active sandbox memory',async()=>{
  const existing=await savedSandbox(1536);
  await f.db.tx(reconcileComputeReservations);
  const [held]=await f.db.sql`SELECT memory_bytes FROM compute_reservations WHERE resource_id=${existing.sandboxId} AND state='held'`;
  expect(Number(held!.memory_bytes)).toBe(1536*MiB);
  await f.db.sql`UPDATE scheduler_limits SET agent_memory_bytes=${512*MiB} WHERE singleton`;
  expect((await f.db.tx(sql=>sandboxComputeRequest(sql,existing.id))).memoryBytes).toBe(1536*MiB);
  const unknown=await seedAgent(f);
  await f.db.sql`UPDATE sandboxes SET observed_state='reconciling',upstream_id=${randomUUID()} WHERE id=${unknown.sandboxId}`;
  await expect(admit(screen())).rejects.toMatchObject({code:'service_unavailable'});
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_kind='shell-screen'`).toHaveLength(0);
 });
 it('counts an existing sandbox once across run and progress reservations',async()=>{
  const agent=await seedAgent(f),first=await seedRun(f,agent),second=await seedRun(f,agent);
  await f.db.tx(async sql=>{await lockScheduler(sql);await reserveCapacity(sql,{id:first,agent_id:agent.id});await reserveCapacity(sql,{id:second,agent_id:agent.id},'progress',first);});
  const rows=await f.db.sql`SELECT memory_bytes FROM compute_reservations WHERE resource_id=${agent.sandboxId} AND state='held'`;
  expect(rows).toHaveLength(1);expect(Number(rows[0]!.memory_bytes)).toBe(2048*MiB);
  await f.db.sql`UPDATE scheduler_limits SET agent_memory_bytes=${512*MiB} WHERE singleton`;
  expect((await f.db.tx(sql=>sandboxComputeRequest(sql,agent.id))).memoryBytes).toBe(2048*MiB);
 });
 it('leaves another queued worker unclaimed when screen plus one worker exhaust memory',async()=>{
  await seedComputeCapacity(f.db,{dockerMemTotal:4*1024*MiB,unmanagedRss:0});
  await f.db.sql`UPDATE scheduler_limits SET agent_memory_bytes=${1024*MiB} WHERE singleton`;
  await admit(screen());
  const first=await seedAgent(f),second=await seedAgent(f),run=await seedRun(f,first),queued=await seedRun(f,second);
  expect((await claimNext(f.db))?.id).toBe(run);expect(await claimNext(f.db)).toBeNull();
  expect((await f.db.sql`SELECT state FROM runs WHERE id=${queued}`)[0]!.state).toBe('queued');
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(2);
 });
 it('uses the same budget gate for explicit agent start before runtime provisioning',async()=>{
  await seedComputeCapacity(f.db,{dockerMemTotal:3*1024*MiB,unmanagedRss:0});
  await admit(screen());
  const agent=await seedAgent(f),agents=await agentServices(f),create=vi.spyOn(agents.dependencies.runtime,'create');
  await expect(agents.action(f.owner,agent.id,{action:'start'})).rejects.toMatchObject({code:'capacity_exceeded'});
  expect(create).not.toHaveBeenCalled();
  expect((await f.db.sql`SELECT observed_state FROM sandboxes WHERE id=${agent.sandboxId}`)[0]!.observed_state).toBe('pending');
  create.mockRestore();
 });
 it('keeps an uncertain reservation held and releases a confirmed generation only',async()=>{
  const request=screen();await admit(request);
  await expect(f.db.tx(sql=>releaseComputeReservation(sql,request,'running' as 'stopped'))).rejects.toMatchObject({code:'service_unavailable'});
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(1);
  await f.db.tx(sql=>releaseComputeReservation(sql,{...request,generation:2},'stopped'));
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(1);
  await f.db.tx(sql=>releaseComputeReservation(sql,request,'stopped'));
  await f.db.tx(sql=>releaseComputeReservation(sql,request,'stopped'));
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE state='held'`).toHaveLength(0);
 });
 it('releases a stopped allocation only after an independent runtime observation',async()=>{
  const agent=await savedSandbox();await f.db.tx(reconcileComputeReservations);
  await f.db.sql`UPDATE sandboxes SET desired_state='stopped' WHERE id=${agent.sandboxId}`;
  const agents=await agentServices(f),inspect=vi.spyOn(agents.dependencies.runtime,'inspect').mockRejectedValueOnce(new Error('Controlled runtime uncertainty'));
  const budget=new ComputeBudgetService(f.db,{runtime:agents.dependencies.runtime,});
  await expect(budget.reconcile()).rejects.toThrow('Controlled runtime uncertainty');
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_id=${agent.sandboxId} AND state='held'`).toHaveLength(1);
  inspect.mockImplementation(async ref=>({ref,state:'stopped'}));await budget.reconcile();
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_id=${agent.sandboxId} AND state='held'`).toHaveLength(0);
  expect((await f.db.sql`SELECT observed_state FROM sandboxes WHERE id=${agent.sandboxId}`)[0]!.observed_state).toBe('reconciling');
  inspect.mockRestore();await budget.close();
 });
 it('releases a never-provisioned reservation from durable absence of create intent without gateway I/O',async()=>{
  const agent=await seedAgent(f),request=await f.db.tx(sql=>sandboxComputeRequest(sql,agent.id));await admit(request);
  const agents=await agentServices(f),inspect=vi.spyOn(agents.dependencies.runtime,'inspect');
  await expect(agents.action(f.owner,agent.id,{action:'stop'})).resolves.toEqual({state:'stopped'});
  expect(inspect).not.toHaveBeenCalled();
  expect(await f.db.sql`SELECT 1 FROM compute_reservations WHERE resource_id=${agent.sandboxId} AND state='held'`).toHaveLength(0);
  inspect.mockRestore();
 });
 it('requires driver-authored upstream identity, memory and owned mounts before excluding managed RSS',async()=>{
  const agent=await savedSandbox(),agents=await agentServices(f),id='b'.repeat(64);
  const [row]=await f.db.sql`SELECT s.upstream_id,v.value FROM sandboxes s JOIN settings v ON v.key='sandbox-spec:'||s.id::text WHERE s.id=${agent.sandboxId}`;
  const labels:Record<string,string>={'openshell.ai/managed-by':'openshell','openshell.ai/sandbox-id':row!.upstream_id,'openshell.ai/sandbox-name':sandboxName(agent.id,1),'openshell.ai/isolation-role':'sandbox'};
  const inspect=vi.spyOn(agents.dependencies.runtime,'inspect').mockImplementation(async ref=>({ref,state:'running'}));
  const docker=vi.fn(async(args:string[])=>{
   if(args[0]==='info')return JSON.stringify({MemTotal:5*1024*MiB});
   if(args[0]==='ps')return id+'\n';
   if(args[0]==='image')return JSON.stringify([{Id:profile.imageDigest}]);
   if(args[0]==='inspect')return JSON.stringify([{Id:id,Image:profile.imageDigest,State:{Running:true},Config:{Image:profile.imageDigest,Labels:labels},HostConfig:{Memory:1024*MiB},Mounts:[{Type:'volume',Name:workVolumeName(agent.id),Destination:'/sandbox/work'},{Type:'volume',Name:libraryVolumeName(agent.id),Destination:'/sandbox/library'}]}]);
   throw new Error('No container execution is allowed in a compute sample');
  });
  const rss=vi.fn(async()=>1024*MiB),budget=new ComputeBudgetService(f.db,{runtime:agents.dependencies.runtime,docker,rss,pressure:async()=>false});
  labels['openshell.ai/sandbox-id']=randomUUID();await expect(budget.sample()).rejects.toMatchObject({code:'service_unavailable'});
  labels['openshell.ai/sandbox-id']=row!.upstream_id;expect((await budget.sample()).unmanagedRss).toBe(0);expect(rss).not.toHaveBeenCalled();
  expect(docker.mock.calls.some(([args])=>args[0]==='exec')).toBe(false);
  inspect.mockRestore();await budget.close();
 });
 it('samples foreign labelled containers as unmanaged RSS and invalidates failed measurements',async()=>{
  const id='a'.repeat(64),rss=vi.fn(async()=>768*MiB);
  const docker=vi.fn(async(args:string[])=>{
   if(args[0]==='info')return JSON.stringify({MemTotal:5*1024*MiB});
   if(args[0]==='ps')return id+'\n';
   if(args[0]==='inspect')return JSON.stringify([{Id:id,Image:profile.imageDigest,State:{Running:true},Config:{Image:profile.imageDigest,Env:[],Labels:{'agent-os.agent-id':randomUUID()}},HostConfig:{Memory:0},Mounts:[]}]);
   throw new Error('Unexpected Docker call');
  });
  const budget=new ComputeBudgetService(f.db,{runtime:{} as SandboxRuntime,docker,rss,pressure:async()=>false});
  const metric=await budget.sample();expect(metric.unmanagedRss).toBe(768*MiB);expect(metric.capacityBytes).toBe(3840*MiB);expect(rss).toHaveBeenCalledWith(id);
  rss.mockRejectedValueOnce(new Error('Controlled measurement failure'));
  await expect(budget.sample()).rejects.toThrow('Controlled measurement failure');
  expect((await budget.status()).fresh).toBe(false);await budget.close();
 });
 it('counts only ledger-verified Docker workloads as managed and releases only observed stopped allocations',async()=>{
  const resourceId=randomUUID(),containerId='c'.repeat(64),tenant='agent:'+randomUUID();let running=true;
  await f.db.sql`INSERT INTO docker_tenants(tenant,generation,kind,tenant_id) VALUES(${tenant},'1','agent',${tenant.slice(6)})`;
  await f.db.sql`INSERT INTO docker_compute(resource_id,container_id,tenant,generation,memory_bytes,operation) VALUES(${resourceId},${containerId},${tenant},'1',${1024*MiB},'container')`;
  await f.db.tx(sql=>assertComputeBudget(sql,{resourceKind:'docker',resourceId,generation:0,memoryBytes:1024*MiB}));
  const labels={'ai.agent-os.docker.tenant':tenant,'ai.agent-os.docker.generation':'1'},rss=vi.fn(async()=>128*MiB);
  const docker=vi.fn(async(args:string[])=>{if(args[0]==='info')return JSON.stringify({MemTotal:5*1024*MiB});if(args[0]==='ps')return args.includes('-a')||running?containerId:'';if(args[0]==='inspect')return JSON.stringify([{Id:containerId,Image:profile.imageDigest,State:{Running:running},Config:{Image:profile.imageDigest,Labels:labels},HostConfig:{Memory:1024*MiB},Mounts:[]}]);throw new Error('Unexpected Docker command');});
  const budget=new ComputeBudgetService(f.db,{runtime:{} as SandboxRuntime,docker,rss,pressure:async()=>false});
  expect((await budget.sample()).unmanagedRss).toBe(0);expect(rss).not.toHaveBeenCalled();expect((await budget.status()).reservedBytes).toBe(1024*MiB);
  labels['ai.agent-os.docker.tenant']='agent:forged';await expect(budget.sample()).rejects.toMatchObject({code:'service_unavailable'});expect((await budget.status()).reservedBytes).toBe(1024*MiB);
  labels['ai.agent-os.docker.tenant']=tenant;running=false;await budget.sample();expect((await budget.status()).reservedBytes).toBe(0);await budget.close();
 });
});
