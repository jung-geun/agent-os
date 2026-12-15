import Fastify,{type FastifyInstance} from 'fastify';
import {Readable} from 'node:stream';
import {randomUUID} from 'node:crypto';
import {hashPassword} from 'better-auth/crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {DockerHostOverview,DockerHostInspect} from '@agent-os/contracts/docker-host';
import type {DockerEngine,DockerResponse} from '../../apps/control/src/docker-engine.ts';
import {DockerProxyService} from '../../apps/control/src/docker-proxy.ts';
import {DockerHostService,type DockerHostOptions} from '../../apps/control/src/docker-host.ts';
import {registerDockerHostRoutes} from '../../apps/control/src/docker-host-routes.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth,type AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,seedAgent,type IntegrationFixture} from './fixtures.ts';

const target='b'.repeat(64),startedAt='2026-11-04T01:00:00.000000000Z';
function response(value:unknown,statusCode=200):DockerResponse{return {statusCode,headers:{},body:Readable.from([Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value))])};}
function fixture(options:DockerHostOptions={}){
 const container={Id:target,Name:'/foreign-worker',Created:'2026-11-03T00:00:00Z',Config:{Image:'foreign/image:tag',Tty:false,Labels:{'com.docker.compose.project':'foreign','com.docker.compose.service':'worker'} as Record<string,string>,Env:['SECRET=do-not-project'],Cmd:['secret-command'],Entrypoint:['secret-entrypoint']},State:{Status:'running',Running:true,StartedAt:startedAt,Health:{Status:'healthy'}},HostConfig:{RestartPolicy:{Name:'unless-stopped'}},Mounts:[{Type:'volume',Source:'/var/lib/docker/volumes/data/_data',Destination:'/data',RW:false}],NetworkSettings:{Ports:{'8080/tcp':[{HostIp:'127.0.0.1',HostPort:'18080'}],'9000/udp':null},Networks:{foreign:{IPAddress:'172.18.0.2'}}}};
 const imageId='sha256:'+'a'.repeat(64),networkId='d'.repeat(64);
 Object.assign(container,{Image:imageId});Object.assign(container.Mounts[0]!,{Name:'foreign-data'});Object.assign(container.NetworkSettings.Networks.foreign,{NetworkID:networkId});
 const sample={cpu_stats:{cpu_usage:{total_usage:200},system_cpu_usage:1000,online_cpus:2},precpu_stats:{cpu_usage:{total_usage:100},system_cpu_usage:800},memory_stats:{usage:1024,limit:4096,stats:{inactive_file:256}},pids_stats:{current:3}};
 const overrides=new Map<string,()=>Promise<DockerResponse>>();
 const request=vi.fn(async(method:string,path:string,_body?:unknown,_headers?:unknown,_signal?:AbortSignal):Promise<DockerResponse>=>{
  const custom=overrides.get(method+' '+path);if(custom)return custom();
  if(path==='/version')return response({Version:'27.5.1',Os:'linux',Arch:'arm64'});
  if(path==='/info')return response({NCPU:8,MemTotal:16*1024**3});
  if(path==='/containers/json?all=1')return response([{Id:target}]);
  if(path==='/images/json?all=1')return response([{Id:imageId,RepoTags:['foreign/image:tag'],RepoDigests:['foreign/image@'+imageId],Created:1762128000,Size:2048,Labels:{SECRET:'do-not-project'}}]);
  if(path==='/networks')return response([{Id:networkId,Name:'foreign',Driver:'bridge',Scope:'local',Internal:false,EnableIPv6:false,IPAM:{Config:[{Subnet:'172.18.0.0/16'}]},Options:{SECRET:'do-not-project'}}]);
  if(path==='/volumes')return response({Volumes:[{Name:'foreign-data',Driver:'local',Scope:'local',CreatedAt:'2026-11-03T00:00:00Z',Options:{password:'do-not-project'}}],Warnings:[]});
  if(path===`/containers/${target}/json`)return response(container);
  if(path===`/containers/${target}/stats?stream=false&one-shot=true`)return response(sample);
  if(path.startsWith(`/containers/${target}/logs?`)){const body=Buffer.from('<script>untrusted log</script>\n'),header=Buffer.alloc(8);header[0]=1;header.writeUInt32BE(body.length,4);return response(Buffer.concat([header,body]));}
  if(method==='POST'){
   const action=path.split('/').pop()!.split('?')[0];container.State.Status=action==='stop'?'exited':'running';container.State.Running=action!=='stop';if(action!=='stop')container.State.StartedAt='2026-11-04T02:00:00.000000000Z';return response(Buffer.alloc(0),204);
  }
  return response({message:'fixture missing'},404);
 });
 const engine:DockerEngine={request,upgrade:async()=>{throw Error('No upgrades in host API');},disk:vi.fn(async()=>({freeBytes:64*1024**3,vmBytes:64*1024**3,hostBytes:128*1024**3}))};
 const proxy=new DockerProxyService({db:{} as never,engine,context:'selected-fixture',diskTtlMs:0});
 return {container,sample,request,engine,proxy,host:new DockerHostService(proxy,{protectedImages:async()=>[],...options}),overrides};
}
const mutations=(c:{request:{mock:{calls:readonly (readonly unknown[])[]}}})=>c.request.mock.calls.filter(([method])=>method==='POST');
afterEach(()=>vi.useRealTimers());

describe('bounded selected host Docker service',()=>{
 it('lists foreign projects, reports real resources and shared disk, and only projects safe inspect fields',async()=>{
  const c=fixture(),overview=await c.host.overview();expect(DockerHostOverview.parse(overview)).toEqual(overview);
  expect(overview).toMatchObject({endpoint:{id:'local',kind:'local',isDefault:true},context:'selected-fixture',version:'27.5.1',cpus:8,memoryBytes:16*1024**3,disk:{ready:true,hostBytes:128*1024**3,availability:'measured'}});
  expect(overview.containers[0]).toMatchObject({id:target,name:'foreign-worker',project:'foreign',service:'worker',stats:{cpuPercent:100,memoryBytes:768,memoryLimitBytes:4096,pids:3},protectedReason:null,startedAt});
  expect(overview.containers[0]!.ports).toEqual([{containerPort:8080,protocol:'tcp',hostIp:'127.0.0.1',hostPort:18080},{containerPort:9000,protocol:'udp',hostIp:null,hostPort:null}]);
  const details=await c.host.inspect(target);expect(DockerHostInspect.parse(details)).toEqual(details);expect(details.mounts).toEqual([{type:'volume',source:'/var/lib/docker/volumes/data/_data',destination:'/data',readOnly:true}]);expect(details.networkNames).toEqual(['foreign']);expect(details.restartPolicy).toBe('unless-stopped');
  for(const secret of ['do-not-project','secret-command','secret-entrypoint','Env','Cmd','Entrypoint','IPAddress'])expect(JSON.stringify([overview,details])).not.toContain(secret);
 });
 it('projects all host images, networks and volumes read-only with observed container references and no secrets',async()=>{
  const c=fixture(),overview=await c.host.overview();
  expect(overview.resources).toEqual({
   images:[{id:'sha256:'+'a'.repeat(64),tags:['foreign/image:tag'],digests:['foreign/image@sha256:'+'a'.repeat(64)],createdAt:1762128000000,sizeBytes:2048,containerNames:['foreign-worker'],protectedReason:null}],
   networks:[{id:'d'.repeat(64),name:'foreign',driver:'bridge',scope:'local',internal:false,ipv6:false,subnets:['172.18.0.0/16'],containerNames:['foreign-worker'],protectedReason:null}],
   volumes:[{name:'foreign-data',driver:'local',scope:'local',createdAt:'2026-11-03T00:00:00Z',sizeBytes:null,containerNames:['foreign-worker'],protectedReason:null}],
  });
  expect(JSON.stringify(overview.resources)).not.toContain('do-not-project');
  expect(c.request.mock.calls.every(([method])=>method==='GET')).toBe(true);expect(mutations(c)).toHaveLength(0);
 });
 it('retains both local bridge and Swarm overlay networks with their native full IDs',async()=>{
  const c=fixture(),bridge='d'.repeat(64),overlay='m4n8k2q6s0v3x7z1b5d9f2h6j';
  c.overrides.set('GET /networks',async()=>response([
   {Id:bridge,Name:'foreign',Driver:'bridge',Scope:'local',Internal:false,EnableIPv6:false,IPAM:{Config:[{Subnet:'172.18.0.0/16'}]}},
   {Id:overlay,Name:'swarm-overlay',Driver:'overlay',Scope:'swarm',Internal:false,EnableIPv6:false,IPAM:{Config:[{Subnet:'10.0.0.0/24'}]}},
  ]));
  const overview=await c.host.overview();expect(DockerHostOverview.parse(overview)).toEqual(overview);
  expect(overview.resources.networks).toEqual([
   {id:bridge,name:'foreign',driver:'bridge',scope:'local',internal:false,ipv6:false,subnets:['172.18.0.0/16'],containerNames:['foreign-worker'],protectedReason:null},
   {id:overlay,name:'swarm-overlay',driver:'overlay',scope:'swarm',internal:false,ipv6:false,subnets:['10.0.0.0/24'],containerNames:[],protectedReason:null},
  ]);expect(mutations(c)).toHaveLength(0);
 });
 it('distinguishes failed, malformed and oversized resource inventories from successful empty lists',async()=>{
  const c=fixture();c.overrides.set('GET /images/json?all=1',async()=>response({message:'private failure'},500));c.overrides.set('GET /networks',async()=>response([{Id:'bad'}]));
  expect((await c.host.overview()).resources).toMatchObject({images:null,networks:null,volumes:[{name:'foreign-data',sizeBytes:null}]});
  const empty=fixture();for(const path of ['/images/json?all=1','/networks'])empty.overrides.set('GET '+path,async()=>response([]));empty.overrides.set('GET /volumes',async()=>response({Volumes:[],Warnings:[]}));
  expect((await empty.host.overview()).resources).toEqual({images:[],networks:[],volumes:[]});
  const bounded=fixture();bounded.overrides.set('GET /images/json?all=1',async()=>response(new Array(4097).fill({Id:'sha256:'+'a'.repeat(64)})));bounded.overrides.set('GET /volumes',async()=>response({Volumes:[],Warnings:['private plugin failure']}));
  expect((await bounded.host.overview()).resources).toMatchObject({images:null,volumes:null});expect(mutations(bounded)).toHaveLength(0);
 });
 it('keeps container inspection available when an independent resource inventory times out',async()=>{
  vi.useFakeTimers();const c=fixture({timeoutMs:20}),entered=Promise.withResolvers<void>();
  c.overrides.set('GET /networks',()=>{entered.resolve();return new Promise(()=>{});});
  const sample=c.host.overview();await entered.promise;await vi.advanceTimersByTimeAsync(21);const overview=await sample;
  expect(overview.containers).toHaveLength(1);expect(overview.resources.networks).toBeNull();expect(overview.resources.images).toHaveLength(1);expect(overview.resources.volumes).toHaveLength(1);
 });
 it('shares simultaneous inventory/stats sampling and expires the short cache',async()=>{
  vi.useFakeTimers();const c=fixture();await Promise.all([c.host.overview(),c.host.overview(),c.host.overview()]);
  expect(c.request.mock.calls.filter(([,path])=>path==='/containers/json?all=1')).toHaveLength(1);
  await c.host.inspect(target);expect(c.request.mock.calls.filter(([,path])=>path.includes('/stats?'))).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2001);await c.host.overview();expect(c.request.mock.calls.filter(([,path])=>path==='/containers/json?all=1')).toHaveLength(2);
 });
 it('reports unsupported/failed stats and disk as unknown rather than zero or fabricated readiness',async()=>{
  const c=fixture();c.overrides.set(`GET /containers/${target}/stats?stream=false&one-shot=true`,async()=>response({message:'unavailable'},500));c.engine.disk=async()=>{throw Error('capacity unavailable');};
  const overview=await c.host.overview();expect(overview.containers[0]!.stats).toBeNull();expect(overview.disk).toMatchObject({freeBytes:null,vmBytes:null,hostBytes:null,ready:false,availability:'unavailable'});
  const unknown=fixture();Object.assign(unknown.sample,{cpu_stats:{},precpu_stats:{},memory_stats:{},pids_stats:{}});expect((await unknown.host.inspect(target)).stats).toEqual({cpuPercent:null,memoryBytes:null,memoryLimitBytes:null,pids:null});
  const stopped=fixture();stopped.container.State.Running=false;stopped.container.State.Status='exited';expect((await stopped.host.inspect(target)).stats).toBeNull();expect(stopped.request.mock.calls.some(([,path])=>path.includes('/stats?'))).toBe(false);
 });
 it('fails inventory errors without silently returning a partial successful list or caching failure',async()=>{
  const c=fixture();c.overrides.set('GET /containers/json?all=1',async()=>response({message:'secret engine error'},500));await expect(c.host.overview()).rejects.toMatchObject({code:'docker_engine_error',status:503});c.overrides.delete('GET /containers/json?all=1');expect((await c.host.overview()).containers).toHaveLength(1);
  c.overrides.set(`GET /containers/${target}/json`,async()=>response({...c.container,Id:'c'.repeat(64)}));await expect(c.host.inspect(target)).rejects.toMatchObject({code:'docker_target_changed'});
 });
 it('omits containers removed after listing, including ephemeral disk probes, without losing surviving inventory',async()=>{
  const c=fixture(),gone='c'.repeat(64);c.overrides.set('GET /containers/json?all=1',async()=>response([{Id:target},{Id:gone}]));
  c.overrides.set(`GET /containers/${gone}/json`,async()=>response({message:'No such container'},404));
  const overview=await c.host.overview();expect(overview.containers.map(container=>container.id)).toEqual([target]);expect(overview.containers[0]!.stats?.cpuPercent).toBe(100);
 });
 it('returns inspected metadata with unknown stats when an independent stats budget expires',async()=>{
  vi.useFakeTimers();const c=fixture({statsTimeoutMs:20,sampleTimeoutMs:100,timeoutMs:500}),other='c'.repeat(64),entered=Promise.withResolvers<void>();
  c.overrides.set('GET /containers/json?all=1',async()=>response([{Id:target},{Id:other}]));
  c.overrides.set(`GET /containers/${other}/json`,async()=>response({...c.container,Id:other,Name:'/second-worker'}));
  c.overrides.set(`GET /containers/${other}/stats?stream=false&one-shot=true`,async()=>response(c.sample));
  c.overrides.set(`GET /containers/${target}/stats?stream=false&one-shot=true`,()=>{entered.resolve();return new Promise(()=>{});});
  const sampling=c.host.overview();await entered.promise;await vi.advanceTimersByTimeAsync(21);const overview=await sampling;
  expect(overview.containers.map(container=>container.id)).toEqual([target,other]);expect(overview.containers[0]).toMatchObject({name:'foreign-worker',stats:null});expect(overview.containers[1]!.stats?.cpuPercent).toBe(100);
  expect(c.request.mock.calls.find(([,path])=>path===`/containers/${target}/stats?stream=false&one-shot=true`)![4]!.aborted).toBe(true);
 });
 it('does not let a shared detail stats request extend the overview stats deadline',async()=>{
  vi.useFakeTimers();const c=fixture({statsTimeoutMs:20,timeoutMs:500}),entered=Promise.withResolvers<void>(),statsReply=Promise.withResolvers<DockerResponse>();
  c.overrides.set(`GET /containers/${target}/stats?stream=false&one-shot=true`,()=>{entered.resolve();return statsReply.promise;});
  const details=c.host.inspect(target);await entered.promise;const sampling=c.host.overview();await vi.advanceTimersByTimeAsync(21);
  expect((await sampling).containers[0]!.stats).toBeNull();expect(c.request.mock.calls.filter(([,path])=>path.includes('/stats?'))).toHaveLength(1);
  statsReply.resolve(response(c.sample));expect((await details).stats?.cpuPercent).toBe(100);
 });
 it('uses fast one-shot samples and prior CPU counters only for the same full ID and start identity',async()=>{
  const c=fixture({cacheMs:0}),statsPath=`/containers/${target}/stats?stream=false&one-shot=true`;
  c.overrides.set('GET '+statsPath,async()=>response({...c.sample,precpu_stats:{}}));
  const first=await c.host.inspect(target);expect(first.stats).toMatchObject({cpuPercent:null,memoryBytes:768,memoryLimitBytes:4096,pids:3});
  c.sample.cpu_stats.cpu_usage.total_usage=300;c.sample.cpu_stats.system_cpu_usage=1200;c.sample.memory_stats.usage=2048;
  const second=await c.host.inspect(target);expect(second.stats).toMatchObject({cpuPercent:100,memoryBytes:1792});
  c.container.State.StartedAt='2026-11-04T03:00:00Z';c.sample.cpu_stats.cpu_usage.total_usage=400;c.sample.cpu_stats.system_cpu_usage=1400;
  expect((await c.host.inspect(target)).stats?.cpuPercent).toBeNull();
  c.sample.cpu_stats.cpu_usage.total_usage=450;c.sample.cpu_stats.system_cpu_usage=1600;expect((await c.host.inspect(target)).stats?.cpuPercent).toBe(50);
  const other='d'.repeat(64);c.overrides.set(`GET /containers/${other}/json`,async()=>response({...c.container,Id:other,Name:'/other-worker'}));
  c.overrides.set(`GET /containers/${other}/stats?stream=false&one-shot=true`,async()=>response({...c.sample,precpu_stats:{}}));
  expect((await c.host.inspect(other)).stats?.cpuPercent).toBeNull();
  expect(c.request.mock.calls.filter(([,path])=>path.includes('/stats?')).every(([,path])=>path.endsWith('stream=false&one-shot=true'))).toBe(true);
 });
 it('treats zero precpu placeholders and counter resets as unknown until a valid next one-shot delta',async()=>{
  const c=fixture({cacheMs:0});c.overrides.set(`GET /containers/${target}/stats?stream=false&one-shot=true`,async()=>response({...c.sample,precpu_stats:{cpu_usage:{total_usage:0},system_cpu_usage:0}}));
  expect((await c.host.inspect(target)).stats?.cpuPercent).toBeNull();
  c.sample.cpu_stats.cpu_usage.total_usage=300;c.sample.cpu_stats.system_cpu_usage=1200;expect((await c.host.inspect(target)).stats?.cpuPercent).toBe(100);
  c.sample.cpu_stats.cpu_usage.total_usage=10;c.sample.cpu_stats.system_cpu_usage=100;expect((await c.host.inspect(target)).stats?.cpuPercent).toBeNull();
  c.sample.cpu_stats.cpu_usage.total_usage=60;c.sample.cpu_stats.system_cpu_usage=300;expect((await c.host.inspect(target)).stats?.cpuPercent).toBe(50);
 });
 it('computes native and remembered CPU deltas above the safe-integer nanosecond range',async()=>{
  const c=fixture({cacheMs:0}),base=2**54;
  c.sample.precpu_stats.cpu_usage.total_usage=base;c.sample.precpu_stats.system_cpu_usage=base*4;
  c.sample.cpu_stats.cpu_usage.total_usage=base+1_000_000_000;c.sample.cpu_stats.system_cpu_usage=base*4+2_000_000_000;
  expect((await c.host.inspect(target)).stats?.cpuPercent).toBe(100);
  c.overrides.set(`GET /containers/${target}/stats?stream=false&one-shot=true`,async()=>response({...c.sample,precpu_stats:{}}));
  c.sample.cpu_stats.cpu_usage.total_usage+=500_000_000;c.sample.cpu_stats.system_cpu_usage+=2_000_000_000;
  expect((await c.host.inspect(target)).stats?.cpuPercent).toBe(50);
 });
 it('rejects malformed IDs before any engine lookup or mutation',async()=>{
  const c=fixture();for(const invalid of ['foreign-worker',target.slice(0,12),target.toUpperCase(),'../'+target,target+'/json','%2f'+target]){await expect(c.host.inspect(invalid)).rejects.toMatchObject({code:'invalid_input'});await expect(c.host.logs(invalid)).rejects.toMatchObject({code:'invalid_input'});await expect(c.host.action(invalid,{endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt})).rejects.toMatchObject({code:'invalid_input'});}expect(c.request).not.toHaveBeenCalled();
 });
 it('protects the control project, every AgentOS runtime label and OpenShell/nested resources',async()=>{
  const protectedLabels:Record<string,string>[]=[{'com.docker.compose.project':'agent-os'},{'ai.agent-os.role':'shell-screen'},{'ai.agent-os.desktop-id':'retained'},{'ai.agent-os.docker.probe':'true'},{'openshell.ai/managed-by':'openshell'},{'io.kubernetes.pod.namespace':'openshell-system'}];
  for(const labels of protectedLabels){
   const c=fixture();c.container.Config.Labels=labels;expect((await c.host.inspect(target)).protectedReason).toBeTruthy();await expect(c.host.action(target,{endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt})).rejects.toMatchObject({code:'docker_protected',status:403});expect(mutations(c)).toHaveLength(0);
  }
  const nested=fixture();nested.container.Name='/k8s_gateway_openshell-system';await expect(nested.host.action(target,{endpointId:'local',action:'stop',confirmName:'k8s_gateway_openshell-system',expectedStartedAt:startedAt})).rejects.toMatchObject({code:'docker_protected'});
 });
 it('checks exact fresh name/start identity and valid state before effects',async()=>{
  const c=fixture();for(const body of [{endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:null},{endpointId:'local',action:'stop',confirmName:'/foreign-worker',expectedStartedAt:startedAt},{endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:'older'}])await expect(c.host.action(target,body)).rejects.toMatchObject({code:'docker_target_changed',status:409});
  await c.host.inspect(target);c.container.Name='/renamed';await expect(c.host.action(target,{endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt})).rejects.toMatchObject({code:'docker_target_changed'});
  await expect(c.host.action(target,{endpointId:'local',action:'start',confirmName:'renamed',expectedStartedAt:startedAt})).rejects.toMatchObject({code:'docker_state_conflict'});
  // Removal and prune are never container lifecycle actions; prune exists only as the separate identity-bound flow.
  for(const action of ['remove','exec','prune'])await expect(c.host.action(target,{endpointId:'local',action,confirmName:'renamed',expectedStartedAt:startedAt})).rejects.toMatchObject({code:'invalid_input'});
  await expect(c.host.action(target,{action:'stop',confirmName:'renamed',expectedStartedAt:startedAt})).rejects.toMatchObject({code:'invalid_input'});
  await expect(c.host.action(target,{endpointId:'6c1b8e1e-6f55-4d6f-9f43-1c7f3e1f2a10',action:'stop',confirmName:'renamed',expectedStartedAt:startedAt})).rejects.toMatchObject({code:'docker_endpoint_changed',status:409});expect(mutations(c)).toHaveLength(0);
 });
 it('starts, stops and restarts only the exact confirmed full ID with fresh results',async()=>{
  const c=fixture();await c.host.overview();const stopped=await c.host.action(target,{endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt});expect(stopped).toMatchObject({outcome:'applied',state:'exited',id:target,action:'stop'});
  expect((await c.host.overview()).containers[0]!.state).toBe('exited');const started=await c.host.action(target,{endpointId:'local',action:'start',confirmName:'foreign-worker',expectedStartedAt:startedAt});expect(started.outcome).toBe('applied');
  c.overrides.set(`POST /containers/${target}/restart?t=10`,async()=>{c.container.State.StartedAt='2026-11-04T03:00:00Z';return response(Buffer.alloc(0),204);});expect((await c.host.action(target,{endpointId:'local',action:'restart',confirmName:'foreign-worker',expectedStartedAt:started.startedAt})).outcome).toBe('applied');
  expect(mutations(c).map(([,path])=>path)).toEqual([`/containers/${target}/stop?t=10`,`/containers/${target}/start`,`/containers/${target}/restart?t=10`]);
 });
 it('returns actual daemon failures as errors and transport/verification loss as uncertain without retries',async()=>{
  const c=fixture(),body={endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt};c.overrides.set(`POST /containers/${target}/stop?t=10`,async()=>response({message:'private engine detail'},500));await expect(c.host.action(target,body)).rejects.toMatchObject({code:'docker_engine_error',status:503});expect(mutations(c)).toHaveLength(1);
  c.overrides.set(`POST /containers/${target}/stop?t=10`,async()=>{throw Error('connection reset after possible effect');});expect((await c.host.action(target,body)).outcome).toBe('uncertain');expect(mutations(c)).toHaveLength(2);
  c.overrides.set(`POST /containers/${target}/stop?t=10`,async()=>{c.overrides.set(`GET /containers/${target}/json`,async()=>response({},500));return response(Buffer.alloc(0),204);});expect(await c.host.action(target,body)).toMatchObject({outcome:'uncertain',state:'unknown',startedAt:null});expect(mutations(c)).toHaveLength(3);
 });
 it('serializes each target by rejecting overlap before a second dispatch',async()=>{
  const c=fixture(),gate=Promise.withResolvers<DockerResponse>(),entered=Promise.withResolvers<void>(),body={endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt};c.overrides.set(`POST /containers/${target}/stop?t=10`,()=>{entered.resolve();return gate.promise;});
  const first=c.host.action(target,body);await entered.promise;await expect(c.host.action(target,body)).rejects.toMatchObject({code:'docker_action_busy',status:409});expect(mutations(c)).toHaveLength(1);c.container.State.Status='exited';c.container.State.Running=false;gate.resolve(response(Buffer.alloc(0),204));expect((await first).outcome).toBe('applied');
 });
 it('bounds pending headers and stalled response bodies, aborting streams and classifying mutation uncertainty',async()=>{
  vi.useFakeTimers();const c=fixture({timeoutMs:20});c.overrides.set('GET /version',()=>new Promise(()=>{}));const read=expect(c.host.overview()).rejects.toMatchObject({code:'docker_timeout',status:504});await vi.advanceTimersByTimeAsync(21);await read;
  const stream=new Readable({read(){}}),stalled=fixture({timeoutMs:20});stalled.overrides.set(`GET /containers/${target}/json`,async()=>({statusCode:200,headers:{},body:stream}));const inspect=expect(stalled.host.inspect(target)).rejects.toMatchObject({code:'docker_timeout'});await vi.advanceTimersByTimeAsync(21);await inspect;expect(stream.destroyed).toBe(true);
  const action=fixture({timeoutMs:20});action.overrides.set(`POST /containers/${target}/stop?t=10`,()=>new Promise(()=>{}));const result=action.host.action(target,{endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt});await vi.advanceTimersByTimeAsync(21);expect((await result).outcome).toBe('uncertain');expect(mutations(action)).toHaveLength(1);expect(action.request.mock.calls.find(([method])=>method==='POST')![4]!.aborted).toBe(true);
 });
 it('bounds decoded logs, handles multiplex and TTY text, and denies invalid tails before engine calls',async()=>{
  const c=fixture();expect(await c.host.logs(target)).toEqual({id:target,name:'foreign-worker',logs:'<script>untrusted log</script>\n',truncated:false});c.container.Config.Tty=true;
  c.overrides.set(`GET /containers/${target}/logs?stdout=1&stderr=1&timestamps=1&tail=200`,async()=>response(Buffer.alloc(300*1024,120)));const bounded=await c.host.logs(target);expect(bounded.truncated).toBe(true);expect(Buffer.byteLength(bounded.logs)).toBe(256*1024);
  c.container.Config.Tty=false;const header=Buffer.alloc(8);header[0]=1;header.writeUInt32BE(300*1024,4);c.overrides.set(`GET /containers/${target}/logs?stdout=1&stderr=1&timestamps=1&tail=200`,async()=>response(Buffer.concat([header,Buffer.alloc(300*1024,120)])));expect((await c.host.logs(target)).logs.length).toBe(256*1024-8);
  c.request.mockClear();for(const tail of [0,1001,1.5,NaN])await expect(c.host.logs(target,tail)).rejects.toMatchObject({code:'invalid_input'});expect(c.request).not.toHaveBeenCalled();
 });
 it('rejects oversized or malformed metadata and wrong log framing instead of returning success',async()=>{
  const c=fixture();c.overrides.set(`GET /containers/${target}/json`,async()=>response(Buffer.alloc(4*1024*1024+1,120)));await expect(c.host.inspect(target)).rejects.toMatchObject({code:'docker_response_limit'});c.overrides.delete(`GET /containers/${target}/json`);
  c.overrides.set(`GET /containers/${target}/logs?stdout=1&stderr=1&timestamps=1&tail=200`,async()=>response(Buffer.from('not multiplexed')));await expect(c.host.logs(target)).rejects.toMatchObject({code:'docker_invalid_response'});
 });
});

describe('real owner host Docker HTTP authorization',()=>{
 let f:IntegrationFixture,app:FastifyInstance|undefined;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await app?.close();app=undefined;await f?.close();},60000);
 async function setup(){
  const c=fixture(),principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));app=Fastify();principals.install(app);
  app.setErrorHandler((error,_request,reply)=>{const status=error instanceof AppError?error.status:typeof error==='object'&&error!==null&&'statusCode'in error&&typeof error.statusCode==='number'?error.statusCode:500;return reply.code(status).send({error:{code:error instanceof AppError?error.code:'internal_error'}});});registerDockerHostRoutes(app,{docker:c.host,auth});await app.ready();return {...c,principals,auth,app};
 }
 async function ownerSession(auth:AuthService){
  const password='Synthetic-docker-owner-'+randomUUID();await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)})`;
  const host=new URL(f.config.origin).host,headers={host,origin:f.config.origin,'content-type':'application/json'},login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers,body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));expect(login.status).toBe(200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),session=await auth.handler(new Request(f.config.origin+'/api/owner/session',{headers:{...headers,cookie}}));expect(session.status).toBe(200);const {csrfToken}=await session.json() as {csrfToken:string};return {host,origin:f.config.origin,cookie,'x-agent-os-csrf':csrfToken};
 }
 const paths=['/api/docker/host',`/api/docker/host/containers/${target}`,`/api/docker/host/containers/${target}/logs`];
 const endpointId='6c1b8e1e-6f55-4d6f-9f43-1c7f3e1f2a10';
 const mutationRoutes:Array<['POST'|'DELETE',string]>=[['POST','/api/docker/host/prune/preview'],['POST','/api/docker/host/prune/apply'],['POST','/api/docker/host/endpoints'],['POST',`/api/docker/host/endpoints/${endpointId}/test`],['POST',`/api/docker/host/endpoints/${endpointId}/select`],['DELETE',`/api/docker/host/endpoints/${endpointId}`],
  // Object management (docker-host-manage.ts): owner only, no agent path.
  ...([`/api/docker/host/containers`,`/api/docker/host/containers/${target}/remove`,`/api/docker/host/containers/${target}/rename`,`/api/docker/host/containers/${target}/recreate`,'/api/docker/host/images/pull',`/api/docker/host/images/sha256:${'a'.repeat(64)}/remove`,`/api/docker/host/images/sha256:${'a'.repeat(64)}/tag`,'/api/docker/host/volumes','/api/docker/host/volumes/foreign-data/remove','/api/docker/host/networks',`/api/docker/host/networks/${'d'.repeat(64)}/remove`,`/api/docker/host/networks/${'d'.repeat(64)}/connect`,`/api/docker/host/networks/${'d'.repeat(64)}/disconnect`].map(url=>['POST',url] as ['POST',string]))];
 const managePaths=[`/api/docker/host/containers/${target}/inspect`,`/api/docker/host/images/sha256:${'a'.repeat(64)}`,'/api/docker/host/volumes/foreign-data',`/api/docker/host/networks/${'d'.repeat(64)}`,'/api/docker/host/jobs','/api/docker/host/jobs/6c1b8e1e-6f55-4d6f-9f43-1c7f3e1f2a10'];
 it('denies unauthenticated reads/actions and owner actions without session-bound CSRF before engine effects',async()=>{
  const c=await setup();for(const url of [...paths,...managePaths])expect((await c.app.inject({url})).statusCode,url).toBe(401);
  const action=`/api/docker/host/containers/${target}/actions`,payload={endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt};expect((await c.app.inject({method:'POST',url:action,headers:{origin:f.config.origin},payload})).statusCode).toBe(401);
  for(const [method,url] of mutationRoutes)expect((await c.app.inject({method,url,headers:{origin:f.config.origin},payload:{}})).statusCode,url).toBe(401);
  const headers=await ownerSession(c.auth),{['x-agent-os-csrf']:csrf,...withoutCsrf}=headers;expect(csrf).toBeTruthy();for(const invalid of [withoutCsrf,{...headers,'x-agent-os-csrf':'wrong'},{...headers,origin:'https://attacker.invalid'}])expect((await c.app.inject({method:'POST',url:action,headers:invalid,payload})).statusCode).toBe(403);expect(c.request).not.toHaveBeenCalled();
 });
 it('centrally denies every host route for Main/subagent owner-shaped credentials even combined with owner cookies',async()=>{
  const c=await setup(),headers=await ownerSession(c.auth),agent=await seedAgent(f);
  for(const actor of [{kind:'main' as const,id:randomUUID()},{kind:'subagent' as const,id:agent.id}]){const credential=await c.principals.mint({actor,purpose:'tools'});for(const credentials of [{authorization:'Bearer '+credential.token},{...headers,authorization:'Bearer '+credential.token}]){
   for(const url of [...paths,...managePaths,'/api/docker/host/endpoints']){const result=await c.app.inject({url,headers:credentials});expect(result.statusCode).toBe(403);expect(result.json().error.code).toBe('agent_forbidden_account_scope');}
   const result=await c.app.inject({method:'POST',url:`/api/docker/host/containers/${target}/actions`,headers:credentials,payload:{endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt}});expect(result.statusCode).toBe(403);expect(result.json().error.code).toBe('agent_forbidden_account_scope');
   // Agents can neither prune nor see, add, test, select or remove external engines.
   for(const [method,url] of mutationRoutes){const denied=await c.app.inject({method,url,headers:credentials,payload:{scope:'system'}});expect(denied.statusCode,url).toBe(403);expect(denied.json().error.code).toBe('agent_forbidden_account_scope');}
  }}expect(c.request).not.toHaveBeenCalled();expect((await f.db.sql`SELECT id FROM agent_host_approvals`).length).toBe(0);
 });
 it('exposes safe no-store foreign inventory/details/logs and confirmed lifecycle through the public owner API',async()=>{
  const c=await setup(),headers=await ownerSession(c.auth);for(const url of paths){const result=await c.app.inject({url,headers});expect(result.statusCode).toBe(200);expect(result.headers['cache-control']).toBe('no-store');expect(result.body).not.toContain('do-not-project');}
  const result=await c.app.inject({method:'POST',url:`/api/docker/host/containers/${target}/actions`,headers,payload:{endpointId:'local',action:'stop',confirmName:'foreign-worker',expectedStartedAt:startedAt}});expect(result.statusCode).toBe(200);expect(result.json()).toMatchObject({id:target,outcome:'applied',state:'exited'});
  expect((await c.app.inject({url:'/api/docker/host/containers/short',headers})).statusCode).toBe(422);expect((await c.app.inject({url:`/api/docker/host/containers/${target}/logs?tail=200&follow=1`,headers})).statusCode).toBe(422);
  c.container.Config.Labels={'ai.agent-os.role':'control'};expect((await c.app.inject({method:'POST',url:`/api/docker/host/containers/${target}/actions`,headers,payload:{endpointId:'local',action:'start',confirmName:'foreign-worker',expectedStartedAt:startedAt}})).statusCode).toBe(403);expect(mutations(c)).toHaveLength(1);
  const preview=await c.app.inject({method:'POST',url:'/api/docker/host/prune/preview',headers,payload:{scope:'system'}});expect(preview.statusCode).toBe(200);expect(preview.headers['cache-control']).toBe('no-store');
  const {digest}=preview.json();expect((await c.app.inject({method:'POST',url:'/api/docker/host/prune/apply',headers,payload:{digest,endpointId:'local',items:[{kind:'container',id:target,identity:'x'}],confirmation:'prune local 1'}})).statusCode).toBe(422);
  expect(mutations(c)).toHaveLength(1);expect(c.request.mock.calls.some(([method,path])=>method==='DELETE'||String(path).includes('/prune'))).toBe(false);
 });
});
