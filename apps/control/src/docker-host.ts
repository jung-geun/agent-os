import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {AppError} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import {DockerHostId,DockerHostActionInput,DockerHostImage,DockerHostNetwork,DockerHostNetworkId,DockerHostVolume,DockerEndpointId,DockerPruneOptions,DockerPruneApplyInput,dockerPruneConfirmation,type DockerHostResources,type DockerHostOverview,type DockerHostContainer,type DockerHostInspect,type DockerHostActionResult,type DockerHostLogs,type DockerEndpointRef,type DockerEndpointList,type DockerEndpointSummary,type DockerEndpointTestResult,type DockerPruneCandidate,type DockerPruneExcluded,type DockerPrunePreview,type DockerPruneItemResult,type DockerPruneApplyResult} from '@agent-os/contracts/docker-host';
import type {DockerProxyService} from './docker-proxy.ts';
import type {DockerRequester,DockerResponse} from './docker-engine.ts';
import type {DockerEndpointRegistry} from './docker-endpoints.ts';
import {DockerHostManager} from './docker-host-manage.ts';

type ObjectValue=Record<string,any>;
interface CpuCounters {total:number|null;system:number|null}
const MAX_JSON=4*1024*1024,MAX_LOGS=256*1024,MAX_CONTAINERS=1024,MAX_RESOURCES=4096;
const object=(value:unknown):ObjectValue=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as ObjectValue:{};
const text=(value:unknown)=>typeof value==='string'?value:'';
const number=(value:unknown):number|null=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;
// Docker CPU nanosecond counters exceed 2^53 on long-lived multi-CPU hosts.
// Their float64 deltas retain ample precision; byte/PID fields still require safe integers.
const cpuCounter=(value:unknown):number|null=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const started=(value:ObjectValue):string|null=>{const at=text(value.State?.StartedAt);return at&&!at.startsWith('0001-')?at:null;};
const invalid=()=>new AppError('invalid_input','A full lowercase Docker container ID and valid input are required',422);
function id(value:unknown):string{const parsed=DockerHostId.safeParse(value);if(!parsed.success)throw invalid();return parsed.data;}
const strings=(value:unknown)=>Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):[];
export const OPENSHELL_IMAGE=/(?:^|\/)openshell(?:[-_/:@]|$)/i;
/** Labels/names that mark AgentOS control-plane, runtime, tenant or OpenShell objects on ANY engine kind. */
export function labelProtection(labels:ObjectValue,name:string):string|null{
 if(/^agent-os(?:$|[-_])/.test(text(labels['com.docker.compose.project'])))return 'AgentOS control-plane project';
 if(Object.keys(labels).some(key=>key.startsWith('ai.agent-os.')||key.startsWith('agent-os.')))return 'AgentOS-managed runtime';
 if(Object.entries(labels).some(([key,label])=>/openshell/i.test(key)||key==='io.kubernetes.pod.namespace'&&/openshell/i.test(text(label))))return 'OpenShell-managed resource';
 // Gateway and nested Kubernetes resources can predate user runtime labels.
 if(/^(?:openshell(?:[-_]|$)|k8s_.*openshell)/i.test(name))return 'OpenShell-managed resource';
 if(/^agent-os[-_.]/.test(name))return 'AgentOS-named resource';
 return null;
}
export function protectedReason(value:ObjectValue):string|null{
 return labelProtection(object(value.Config?.Labels),text(value.Name).replace(/^\//,''))??(OPENSHELL_IMAGE.test(text(value.Config?.Image))?'OpenShell-managed resource':null);
}
// Known foreign workloads on the owner's hosts; they are listed for prune but never preselected.
const FOREIGN=/(?:^|[/_.:-])(?:blog|postgres|postgresql|pgvector|redis|qdrant)(?:$|[/_.:@-])/i;
function foreignWorkload(labels:ObjectValue,...names:string[]){return !!text(labels['com.docker.compose.project'])||names.some(name=>FOREIGN.test(name));}
export const STOPPED=['created','exited','dead'],BUILTIN_NETWORKS=['bridge','host','none'];
export const containerName=(value:ObjectValue)=>text(value.Name).replace(/^\//,'');
const containerIdentity=(value:ObjectValue)=>text(value.Created)+'|'+text(value.State?.StartedAt);
/** List `Created` is Unix seconds; inspect `Created` is RFC3339 with nanoseconds. */
const imageIdentity=(created:unknown)=>typeof created==='number'?String(created):String(Math.floor(Date.parse(text(created))/1000));
export const VOLUME_NAME=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/,IMAGE_REFERENCE=/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,511}$/,BUILD_CACHE_ID=/^[a-z0-9]{1,64}$/;
const LOCAL_ENDPOINT:DockerEndpointRef={id:'local',name:'local',kind:'local',isDefault:true};
export type Session={ref:DockerEndpointRef;engine:DockerRequester};
interface PruneInventory {containers:ObjectValue[];images:ObjectValue[]|null;networks:ObjectValue[]|null;volumes:ObjectValue[]|null;df:ObjectValue|null;sampledAt:number}
const pruneUnavailable=(what:string)=>new AppError('docker_prune_inventory_unavailable',what+' inventory is unavailable; prune candidates cannot be computed safely',503);

/** Images AgentOS depends on, on ANY engine (a unix/context endpoint can alias the AgentOS socket): the live agent image
 * setting, every pinned image identity, the agent build tag and every tenant image in the proxy's `docker_images` ledger. */
export async function recordedProtectedImages(db:Database):Promise<string[]>{
 const [row]=await db.sql`SELECT value FROM settings WHERE key='agent_image'`,value=row?.value,ledger=await db.sql`SELECT DISTINCT image_id FROM docker_images`;
 const identities=object(JSON.parse(await readFile(new URL('../../../infra/image-identities.json',import.meta.url),'utf8')));
 return [typeof value==='string'?value:text(object(value).image)||text(object(value).digest),...Object.values(identities).map(entry=>text(object(entry).image)),'agent-os-agent:0.1.0',...ledger.map(entry=>text(entry.image_id))].filter(Boolean);
}
// Tenant-private tags created by proxy pulls/builds (`aos-<20 hex>-repo:tag`); pulled images carry no labels.
export const TENANT_IMAGE=/^aos-[a-f0-9]{20}-/;

const digestOf=(reference:string)=>reference.slice(reference.indexOf('@')+1);
/** Console lock for an image: used by a protected container, tenant/AgentOS/OpenShell references, labels, or the recorded set.
 * `recorded` null means the record is unavailable, which locks every image (fail closed). */
export function imageProtection(image:ObjectValue,labels:ObjectValue,containers:readonly ObjectValue[],recorded:readonly string[]|null):string|null{
 const imageId=text(image.Id),references=[...strings(image.RepoTags).filter(tag=>tag!=='<none>:<none>'),...strings(image.RepoDigests)];
 if(containers.some(container=>(container.Image===imageId||container.ImageID===imageId)&&protectedReason(container)))return '보호된 컨테이너가 사용하는 이미지';
 if(references.some(reference=>TENANT_IMAGE.test(reference)))return 'AgentOS 격리 tenant 이미지';
 if(references.some(reference=>/^(?:[^/]+\/)*agent-os[-_.]/.test(reference)))return 'AgentOS 이미지';
 const label=labelProtection(labels,'')??(references.some(reference=>OPENSHELL_IMAGE.test(reference))?'OpenShell-managed resource':null);if(label)return label;
 if(recorded===null)return 'AgentOS 보호 이미지 기록을 확인하지 못해 잠갔습니다';
 const set=new Set(recorded.flatMap(reference=>reference.includes('@')?[reference,digestOf(reference)]:[reference]));
 if(set.has(imageId)||references.some(reference=>set.has(reference)||reference.includes('@')&&set.has(digestOf(reference))))return 'AgentOS가 기록한 런타임·tenant 이미지';
 return null;
}
/** Docker's own networks (bridge/host/none, ingress) and AgentOS/OpenShell networks are never removed from the console. */
export function networkProtection(network:ObjectValue):string|null{
 const name=text(network.Name);
 if(BUILTIN_NETWORKS.includes(name)||['host','null'].includes(text(network.Driver))||network.Ingress===true)return 'Docker 기본 네트워크';
 return labelProtection(object(network.Labels),name);
}
/** Pure candidate computation from ONE bounded sample; protection and in-use checks always win over selection. */
export function prunePlan(inventory:PruneInventory,options:DockerPruneOptions,protectedReferences:readonly string[]){
 // Both the full `repo@sha256:` reference and its bare digest: the digest may be the image ID or a manifest digest.
 const digestOf=(reference:string)=>reference.slice(reference.indexOf('@')+1),{scope}=options,system=scope==='system',recorded=new Set(protectedReferences.flatMap(reference=>reference.includes('@')?[reference,digestOf(reference)]:[reference]));
 const candidates:DockerPruneCandidate[]=[],excluded:DockerPruneExcluded[]=[],warnings:string[]=[],byId=new Map<string,DockerPruneCandidate>(),removable=new Set<string>();
 const add=(candidate:DockerPruneCandidate)=>{candidates.push(candidate);byId.set(candidate.id,candidate);};
 const df=inventory.df,dfList=(key:string)=>Array.isArray(df?.[key])?(df[key] as unknown[]).map(object):null;
 // A dependent object is removable only when EVERY referencing container is a stopped candidate of this same plan.
 const dependency=(users:ObjectValue[])=>users.every(container=>removable.has(container.Id))?users.map(container=>text(container.Id)):null;
 const preselect=(dependsOn:string[])=>dependsOn.every(dependency=>byId.get(dependency)?.defaultSelected===true);
 const inUse=(users:ObjectValue[])=>users.map(containerName).join(', ');
 if(system||scope==='containers'){
  const sizes=new Map(dfList('Containers')?.map(item=>[text(item.Id),number(item.SizeRw)] as const)??[]);
  for(const container of inventory.containers){
   const state=text(container.State?.Status);if(!STOPPED.includes(state))continue;
   const name=containerName(container),reason=protectedReason(container);
   if(reason){excluded.push({kind:'container',id:container.Id,name,reason});continue;}
   const foreign=foreignWorkload(object(container.Config?.Labels),name,text(container.Config?.Image));removable.add(container.Id);
   add({kind:'container',id:container.Id,name,identity:containerIdentity(container),sizeBytes:sizes.get(container.Id)??null,reason:'중지된 컨테이너 ('+state+')',warning:null,foreign,defaultSelected:!foreign,dependsOn:[]});
  }
 }
 if(system||scope==='networks'){
  if(!inventory.networks)throw pruneUnavailable('Network');
  for(const network of inventory.networks){
   const networkId=text(network.Id),name=text(network.Name),labels=object(network.Labels);if(!DockerHostNetworkId.safeParse(networkId).success)continue;
   if(BUILTIN_NETWORKS.includes(name)||['host','null'].includes(text(network.Driver))||network.Ingress===true){excluded.push({kind:'network',id:networkId,name,reason:'Docker 기본 네트워크'});continue;}
   if(text(network.Scope)==='swarm'){excluded.push({kind:'network',id:networkId,name,reason:'Swarm 범위 네트워크'});continue;}
   const reason=labelProtection(labels,name);if(reason){excluded.push({kind:'network',id:networkId,name,reason});continue;}
   const users=inventory.containers.filter(container=>Object.entries(object(container.NetworkSettings?.Networks)).some(([key,value])=>key===name||object(value).NetworkID===networkId)),dependsOn=dependency(users);
   if(!dependsOn){excluded.push({kind:'network',id:networkId,name,reason:'연결된 컨테이너: '+inUse(users)});continue;}
   const foreign=foreignWorkload(labels,name);
   add({kind:'network',id:networkId,name,identity:text(network.Created),sizeBytes:null,reason:dependsOn.length?'삭제 대상 중지 컨테이너만 연결됨':'연결된 컨테이너 없음',warning:null,foreign,defaultSelected:!foreign&&preselect(dependsOn),dependsOn});
  }
 }
 if((system||scope==='volumes')&&options.includeVolumes){
  if(!inventory.volumes)throw pruneUnavailable('Volume');
  const sizes=new Map(dfList('Volumes')?.map(item=>[text(item.Name),number(object(item.UsageData).Size)] as const)??[]);
  for(const volume of inventory.volumes){
   const name=text(volume.Name),labels=object(volume.Labels);if(!VOLUME_NAME.test(name))continue;
   const reason=labelProtection(labels,name);if(reason){excluded.push({kind:'volume',id:name,name,reason});continue;}
   const users=inventory.containers.filter(container=>(Array.isArray(container.Mounts)?container.Mounts:[]).some((mount:ObjectValue)=>mount.Type==='volume'&&mount.Name===name)),dependsOn=dependency(users);
   if(!dependsOn){excluded.push({kind:'volume',id:name,name,reason:'마운트한 컨테이너: '+inUse(users)});continue;}
   // Volumes hold data and start unticked. The one exception is a volume Docker itself marked anonymous
   // (`com.docker.volume.anonymous`, the marker `docker volume prune` relies on) that no container references at all;
   // a 64-hex name alone does not prove anonymity, and a volume of a stopped candidate is still referenced.
   const anonymous=Object.hasOwn(labels,'com.docker.volume.anonymous')&&/^[a-f0-9]{64}$/.test(name)&&!text(labels['com.docker.compose.project']),foreign=foreignWorkload(labels,name);
   add({kind:'volume',id:name,name,identity:text(volume.CreatedAt),sizeBytes:sizes.get(name)??number(object(volume.UsageData).Size),reason:anonymous?'참조 없는 익명 볼륨':dependsOn.length?'삭제 대상 중지 컨테이너만 마운트한 볼륨':'사용되지 않는 볼륨',warning:'볼륨 데이터는 영구 삭제되며 되돌릴 수 없습니다.'+(anonymous?'':' 익명 여부를 증명할 수 없어 기본 선택하지 않았습니다.'),foreign,defaultSelected:anonymous&&!foreign&&dependsOn.length===0,dependsOn});
  }
 }
 if(system||scope==='images'){
  if(!inventory.images)throw pruneUnavailable('Image');
  const parents=new Set(inventory.images.map(image=>text(image.ParentId)).filter(Boolean)),sizes=new Map(dfList('Images')?.map(item=>[text(item.Id),item] as const)??[]);
  for(const image of inventory.images){
   const imageId=text(image.Id);if(!/^sha256:[a-f0-9]{64}$/.test(imageId))continue;
   const tags=strings(image.RepoTags).filter(tag=>tag!=='<none>:<none>'),references=[...tags,...strings(image.RepoDigests)],name=references[0]??imageId.slice(7,19);
   const users=inventory.containers.filter(container=>container.Image===imageId);
   const reason=users.some(container=>protectedReason(container))?'보호된 컨테이너가 사용하는 이미지':references.some(reference=>TENANT_IMAGE.test(reference))?'AgentOS 격리 tenant 이미지':recorded.has(imageId)||references.some(reference=>recorded.has(reference)||reference.includes('@')&&recorded.has(digestOf(reference)))?'AgentOS가 기록한 런타임·tenant 이미지':labelProtection(object(image.Labels),'')??(references.some(reference=>OPENSHELL_IMAGE.test(reference))?'OpenShell-managed resource':null);
   if(reason){excluded.push({kind:'image',id:imageId,name,reason});continue;}
   if(tags.length&&!options.allImages)continue;
   if(parents.has(imageId)){excluded.push({kind:'image',id:imageId,name,reason:'다른 이미지가 이 이미지를 부모로 사용함'});continue;}
   const dependsOn=dependency(users);if(!dependsOn){excluded.push({kind:'image',id:imageId,name,reason:'사용 중인 컨테이너: '+inUse(users)});continue;}
   const foreign=foreignWorkload({},...references),agentOs=references.some(reference=>/^(?:[^/]+\/)*agent-os-/.test(reference));
   const usage=sizes.get(imageId),size=number(usage?.Size),shared=number(usage?.SharedSize);
   add({kind:'image',id:imageId,name,identity:imageIdentity(image.Created),sizeBytes:size!==null&&shared!==null&&shared<=size?size-shared:null,reason:tags.length?'컨테이너가 사용하지 않는 이미지':'태그 없는 이미지(dangling)',warning:agentOs?'AgentOS 이미지이지만 현재 기록된 런타임이 아닙니다. 롤백 태그일 수 있으니 확인 후 선택하세요.':null,foreign,defaultSelected:!foreign&&!agentOs&&preselect(dependsOn),dependsOn});
  }
 }
 if(scope==='build-cache'||system&&options.includeBuildCache){
  const cache=dfList('BuildCache');
  if(!cache){if(scope==='build-cache')throw pruneUnavailable('Build cache');warnings.push('엔진이 빌드 캐시 목록을 보고하지 않아 빌드 캐시는 제외했습니다.');}
  else{
   if(cache.length>MAX_RESOURCES)throw pruneUnavailable('Build cache');
   for(const entry of cache){
    const cacheId=text(entry.ID),name=(text(entry.Description)||text(entry.Type)||cacheId).slice(0,200);if(!BUILD_CACHE_ID.test(cacheId))continue;
    if(entry.InUse===true){excluded.push({kind:'build-cache',id:cacheId,name,reason:'사용 중인 빌드 캐시'});continue;}
    add({kind:'build-cache',id:cacheId,name,identity:text(entry.CreatedAt),sizeBytes:number(entry.Size),reason:'사용 중이 아닌 빌드 캐시'+(entry.Shared===true?' (공유 레코드)':''),warning:null,foreign:false,defaultSelected:true,dependsOn:[]});
   }
  }
 }
 const sized=candidates.filter(candidate=>candidate.kind!=='network'),unknownSizeCount=sized.filter(candidate=>candidate.sizeBytes===null).length;
 if(!df)warnings.push('엔진이 디스크 사용량(system df)을 보고하지 않아 회수 용량을 추정할 수 없습니다.');
 else if(unknownSizeCount)warnings.push(unknownSizeCount+'개 항목은 엔진이 크기를 보고하지 않아 합계에서 제외했습니다.');
 return {candidates,excluded,warnings,reclaimableBytes:sized.reduce((sum,candidate)=>sum+(candidate.sizeBytes??0),0),unknownSizeCount,sizeReport:(!df?'unavailable':unknownSizeCount?'partial':'complete') as DockerPrunePreview['sizeReport']};
}
function ports(value:ObjectValue):DockerHostContainer['ports']{
 const result:DockerHostContainer['ports']=[];
 for(const [key,bindings]of Object.entries(object(value.NetworkSettings?.Ports))){
  const match=/^(\d+)\/([a-z0-9]+)$/.exec(key);if(!match)continue;const containerPort=Number(match[1]);if(containerPort<1||containerPort>65535)continue;
  for(const binding of Array.isArray(bindings)&&bindings.length?bindings:[null]){const hostPort=binding?Number(binding.HostPort):null;result.push({containerPort,protocol:match[2]!,hostIp:binding?text(binding.HostIp)||null:null,hostPort:hostPort!==null&&Number.isInteger(hostPort)&&hostPort>0&&hostPort<=65535?hostPort:null});}
 }
 return result;
}
function stats(value:ObjectValue,baseline:CpuCounters|null):NonNullable<DockerHostContainer['stats']>{
 const cpu=object(value.cpu_stats),previous=object(value.precpu_stats),usage=object(cpu.cpu_usage),oldUsage=object(previous.cpu_usage);
 const total=cpuCounter(usage.total_usage),system=cpuCounter(cpu.system_cpu_usage),nativeTotal=cpuCounter(oldUsage.total_usage),nativeSystem=cpuCounter(previous.system_cpu_usage);
 const oldTotal=nativeTotal!==null&&nativeSystem!==null&&nativeSystem>0?nativeTotal:baseline?.total??null;
 const oldSystem=nativeTotal!==null&&nativeSystem!==null&&nativeSystem>0?nativeSystem:baseline?.system??null;
 const cpus=number(cpu.online_cpus)??(Array.isArray(usage.percpu_usage)?usage.percpu_usage.length:null);
 const cpuPercent=total!==null&&oldTotal!==null&&system!==null&&oldSystem!==null&&total>=oldTotal&&system>oldSystem&&cpus!==null&&cpus>0?(total-oldTotal)/(system-oldSystem)*cpus*100:null;
 const memory=object(value.memory_stats),cache=number(memory.stats?.inactive_file)??number(memory.stats?.total_inactive_file),used=number(memory.usage);
 return {cpuPercent:cpuPercent!==null&&Number.isFinite(cpuPercent)?cpuPercent:null,memoryBytes:used===null?null:cache!==null&&cache<=used?used-cache:used,memoryLimitBytes:number(memory.limit),pids:number(value.pids_stats?.current)};
}
export function summary(value:ObjectValue,sample:DockerHostContainer['stats']):DockerHostContainer{
 const labels=object(value.Config?.Labels),state=text(value.State?.Status),health=text(value.State?.Health?.Status)||null,created=Date.parse(text(value.Created));
 if(!DockerHostId.safeParse(value.Id).success||!text(value.Name)||!Number.isFinite(created)||!state)throw new AppError('docker_invalid_response','Docker container identity or metadata is invalid',502);
 return {id:value.Id,name:text(value.Name).replace(/^\//,''),image:text(value.Config?.Image),state,status:state+(health?' ('+health+')':''),health,project:text(labels['com.docker.compose.project'])||null,service:text(labels['com.docker.compose.service'])||null,createdAt:created,startedAt:started(value),ports:ports(value),stats:sample,protectedReason:protectedReason(value)};
}
function resourceProjection(raw:[unknown[]|null,unknown[]|null,unknown[]|null],containers:ObjectValue[],recorded:readonly string[]|null):DockerHostResources{
 const names=(matches:(container:ObjectValue)=>boolean)=>containers.filter(matches).map(containerName).sort();
 function project<T>(items:unknown[]|null,convert:(item:ObjectValue)=>T):T[]|null{if(items===null)return null;try{return items.map(item=>convert(object(item)));}catch{return null;}}
 return {
  images:project(raw[0],item=>DockerHostImage.parse({id:item.Id,tags:strings(item.RepoTags).filter(tag=>tag!=='<none>:<none>'),digests:strings(item.RepoDigests),createdAt:number(item.Created)===null?null:item.Created*1000,sizeBytes:number(item.Size),containerNames:names(container=>container.Image===item.Id),protectedReason:imageProtection(item,object(item.Labels),containers,recorded)})),
  networks:project(raw[1],item=>DockerHostNetwork.parse({id:item.Id,name:item.Name,driver:text(item.Driver),scope:text(item.Scope),internal:item.Internal,ipv6:item.EnableIPv6,subnets:(Array.isArray(item.IPAM?.Config)?item.IPAM.Config:[]).map((entry:unknown)=>text(object(entry).Subnet)).filter(Boolean),containerNames:names(container=>Object.entries(object(container.NetworkSettings?.Networks)).some(([name,value])=>name===item.Name||object(value).NetworkID===item.Id)),protectedReason:networkProtection(item)})),
  volumes:project(raw[2],item=>DockerHostVolume.parse({name:typeof item.Name==='string'&&item.Name?item.Name:undefined,driver:text(item.Driver),scope:text(item.Scope),createdAt:text(item.CreatedAt)||null,sizeBytes:number(item.UsageData?.Size),containerNames:names(container=>(Array.isArray(container.Mounts)?container.Mounts:[]).some((mount:ObjectValue)=>mount.Type==='volume'&&mount.Name===item.Name)),protectedReason:labelProtection(object(item.Labels),text(item.Name))})),
 };
}

/** Owner host console. The default endpoint is the SAME local engine as the isolated tenant proxy; a selected external
 * endpoint changes only this console and is never handed to the proxy, compute admission or local runtime paths. */
export interface DockerHostOptions {timeoutMs?:number;cacheMs?:number;sampleTimeoutMs?:number;statsTimeoutMs?:number;previewTtlMs?:number;endpoints?:DockerEndpointRegistry;audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;protectedImages?:()=>Promise<string[]>;
 /** Budget of one long engine stream (image pull) inside a job. */
 streamTimeoutMs?:number}
type ItemOutcome={outcome:DockerPruneItemResult['outcome'];reason:string|null;estimatedBytes?:number|null};
const ORDER:DockerPruneCandidate['kind'][]=['container','network','volume','image','build-cache'],DF_TIMEOUT=45_000;
const skipped=(reason:string):ItemOutcome=>({outcome:'skipped',reason});
const uncertain=(reason:string):ItemOutcome=>({outcome:'uncertain',reason});
function endpointId(value:unknown){const parsed=DockerEndpointId.safeParse(value);if(!parsed.success)throw new AppError('invalid_input','A valid Docker endpoint ID is required',422);return parsed.data;}
export class DockerHostService {
 private sample:{at:number;value:DockerHostOverview}|undefined;
 private sampling:{endpointId:string;promise:Promise<DockerHostOverview>}|undefined;
 private epoch=0;
 private statsCursor=0;
 private readonly resources=new Map<string,{at:number;identity:string;value:DockerHostContainer['stats'];cpu:CpuCounters|null}>();
 private readonly samplingStats=new Map<string,Promise<DockerHostContainer['stats']>>();
 private readonly acting=new Set<string>();
 private pruning=false;
 private readonly previews=new Map<string,{preview:DockerPrunePreview;candidates:Map<string,DockerPruneCandidate>}>();
 /** Create, remove and update operations (docker-host-manage.ts); they share this service's engine session, budgets and locks. */
 readonly manage:DockerHostManager;
 constructor(readonly docker:Pick<DockerProxyService,'engine'|'options'|'diskStatus'|'reserveBytes'>,readonly options:DockerHostOptions={}){this.manage=new DockerHostManager(this);}
 /** @internal The selected engine session (shared with DockerHostManager). */
 async session(selected?:string):Promise<Session>{
  if(!this.options.endpoints){if(selected!==undefined&&selected!=='local')throw new AppError('not_found','Docker endpoint not found',404);return {ref:LOCAL_ENDPOINT,engine:this.docker.engine};}
  const resolved=await this.options.endpoints.resolve(selected);
  return {ref:resolved.ref,engine:resolved.engine??this.docker.engine};
 }
 private registry(){if(!this.options.endpoints)throw new AppError('docker_endpoints_unavailable','External Docker endpoints are not configured',503);return this.options.endpoints;}
 private assertIdle(){if(this.pruning||this.acting.size)throw new AppError('docker_action_busy','A Docker lifecycle or prune operation is in progress',409);}
 /** @internal Per-object lock shared by lifecycle actions and management; refused while a prune runs. */
 claim(key:string){if(this.pruning||this.acting.has(key))throw new AppError('docker_action_busy','다른 Docker 작업이 이 대상에서 진행 중입니다. 끝난 뒤 다시 시도하세요.',409);this.acting.add(key);return ()=>{this.acting.delete(key);};}
 // Fails closed: without the recorded image set, the current agent image would look like an unused tag.
 /** @internal */
 async protectedImages(){
  if(!this.options.protectedImages)throw new AppError('docker_prune_unavailable','Protected AgentOS image records are not configured',503);
  try{return await this.options.protectedImages();}catch{throw new AppError('docker_prune_inventory_unavailable','AgentOS runtime and tenant image records are unavailable',503);}
 }
 private async response(s:Session,method:string,path:string,limit=MAX_JSON,truncate=false,outer?:AbortSignal,timeoutMs?:number):Promise<{body:Buffer;truncated:boolean;status:number}>{
  const result=await this.exchange(s,method,path,{limit,truncate,signal:outer,timeoutMs});
  if(result.status<200||result.status>=300)throw new AppError('docker_engine_error','Docker engine rejected the operation',result.status===404?404:result.status===409?409:503);
  return result;
 }
 /** @internal One bounded engine request with an optional JSON body; any HTTP status is returned to the caller. */
 async exchange(s:Session,method:string,path:string,{limit=MAX_JSON,truncate=false,signal:outer,timeoutMs,body}:{limit?:number;truncate?:boolean;signal?:AbortSignal;timeoutMs?:number;body?:unknown}={}):Promise<{body:Buffer;truncated:boolean;status:number}>{
  const controller=new AbortController(),signal=outer?AbortSignal.any([controller.signal,outer]):controller.signal;
  let response:DockerResponse|undefined;
  const timer=setTimeout(()=>controller.abort(),this.options.timeoutMs??timeoutMs??(method==='GET'?8_000:20_000));
  const aborted=()=>response?.body.destroy();signal.addEventListener('abort',aborted,{once:true});
  try{
   // The race also bounds context discovery and fixture engines. Late responses are closed, never consumed.
   const payload=body===undefined?undefined:Buffer.from(JSON.stringify(body));
   const pending=s.engine.request(method,path,payload,payload?{'content-type':'application/json','content-length':String(payload.length)}:{},signal);
   void pending.then(value=>{if(signal.aborted)value.body.destroy();},()=>{});
   const interrupted=Promise.withResolvers<never>();const reject=()=>interrupted.reject(new AppError('docker_timeout','Docker request timed out',504));
   signal.addEventListener('abort',reject,{once:true});
   try{
    signal.throwIfAborted();response=await Promise.race([pending,interrupted.promise]);
    const collect=async()=>{const chunks:Buffer[]=[];let length=0,truncated=false;
     for await(const chunk of response!.body){const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk),remaining=limit-length;if(bytes.length>remaining){if(!truncate)throw new AppError('docker_response_limit','Docker response exceeds its safety limit',502);if(remaining>0)chunks.push(bytes.subarray(0,remaining));length+=Math.max(0,remaining);truncated=true;response!.body.destroy();break;}chunks.push(bytes);length+=bytes.length;}
     return {body:Buffer.concat(chunks,length),truncated,status:response!.statusCode};};
    return await Promise.race([collect(),interrupted.promise]);
   }finally{signal.removeEventListener('abort',reject);}
  }catch(error){if(error instanceof AppError)throw error;if(signal.aborted)throw new AppError('docker_timeout','Docker request timed out',504);throw new AppError('docker_unavailable','Docker engine connection failed',503);}
  finally{clearTimeout(timer);signal.removeEventListener('abort',aborted);response?.body.destroy();}
 }
 /** @internal */
 async json(s:Session,path:string,signal?:AbortSignal,timeoutMs?:number):Promise<any>{const result=await this.response(s,'GET',path,MAX_JSON,false,signal,timeoutMs);try{return JSON.parse(result.body.toString());}catch{throw new AppError('docker_invalid_response','Docker returned invalid JSON',502);}}
 private async resourceList(s:Session,path:string,signal:AbortSignal,volumes=false):Promise<unknown[]|null>{
  try{const response=await this.json(s,path,signal),items=volumes&&response?.Volumes===null?[]:volumes?response?.Volumes:response;if(volumes&&response?.Warnings?.length)return null;if(!Array.isArray(items)||items.length>MAX_RESOURCES)return null;return items;}catch{return null;}
 }
 /** @internal */
 async target(s:Session,targetId:string,signal?:AbortSignal):Promise<ObjectValue>{const value=object(await this.json(s,'/containers/'+targetId+'/json',signal));if(value.Id!==targetId)throw new AppError('docker_target_changed','Docker target identity changed',409);return value;}
 private async resourcesFor(s:Session,value:ObjectValue,signal?:AbortSignal):Promise<DockerHostContainer['stats']>{
  if(!value.State?.Running||signal?.aborted)return null;
  const targetId=id(value.Id),identity=text(value.State?.StartedAt),cacheKey=s.ref.id+':'+targetId,cached=this.resources.get(cacheKey),key=cacheKey+':'+identity;
  if(cached&&cached.identity===identity&&Date.now()-cached.at<(this.options.cacheMs??2_000))return cached.value;
  const existing=this.samplingStats.get(key);
  if(existing){
   if(!signal)return existing;
   const cancelled=Promise.withResolvers<null>(),onAbort=()=>cancelled.resolve(null);signal.addEventListener('abort',onAbort,{once:true});
   try{return await Promise.race([existing,cancelled.promise]);}finally{signal.removeEventListener('abort',onAbort);}
  }
  const operation=this.json(s,'/containers/'+targetId+'/stats?stream=false&one-shot=true',signal).then(raw=>{
   const sample=object(raw),baseline=cached?.identity===identity?cached.cpu:null;
   return {value:stats(sample,baseline),cpu:{total:cpuCounter(sample.cpu_stats?.cpu_usage?.total_usage),system:cpuCounter(sample.cpu_stats?.system_cpu_usage)}};
  }).catch(()=>({value:null,cpu:cached?.identity===identity?cached.cpu:null})).then(({value,cpu})=>{
   if(this.resources.size>=MAX_CONTAINERS)this.resources.delete(this.resources.keys().next().value!);
   this.resources.set(cacheKey,{at:Date.now(),identity,value,cpu});return value;
  }).finally(()=>this.samplingStats.delete(key));
  this.samplingStats.set(key,operation);return operation;
 }
 async overview():Promise<DockerHostOverview>{
  const s=await this.session();
  if(this.sample&&this.sample.value.endpoint.id===s.ref.id&&Date.now()-this.sample.at<(this.options.cacheMs??2_000))return this.sample.value;
  if(this.sampling?.endpointId===s.ref.id)return this.sampling.promise;
  const epoch=this.epoch;
  const promise=this.sampleOverview(s).then(value=>{if(epoch===this.epoch)this.sample={at:Date.now(),value};return value;}).finally(()=>{if(this.sampling?.promise===promise)this.sampling=undefined;});
  this.sampling={endpointId:s.ref.id,promise};return promise;
 }
 /** Full inspection of every listed container; containers removed after listing are omitted, not failed. */
 private inspectAll(s:Session,listed:unknown[],signal:AbortSignal,pending:Promise<unknown>[]):Promise<ObjectValue[]>{
  const entries:Array<ObjectValue|undefined>=new Array(listed.length);let next=0;
  const workers=Array.from({length:Math.min(8,listed.length)},async()=>{while(next<listed.length){
   signal.throwIfAborted();const index=next++,targetId=id(object(listed[index]).Id);
   try{entries[index]=await this.target(s,targetId,signal);}catch(error){if(error instanceof AppError&&error.status===404)continue;throw error;}
  }});
  pending.push(...workers);return Promise.all(workers).then(()=>entries.filter((entry):entry is ObjectValue=>entry!==undefined));
 }
 private async sampleOverview(s:Session):Promise<DockerHostOverview>{
  const controller=new AbortController(),signal=controller.signal,timer=setTimeout(()=>controller.abort(),this.options.sampleTimeoutMs??25_000);
  const pending:Promise<unknown>[]=[];
  try{
   const versionRequest=this.json(s,'/version',signal),infoRequest=this.json(s,'/info',signal),listRequest=this.json(s,'/containers/json?all=1',signal),diskRequest=this.disk(s,signal);
   const resourcesRequest=Promise.all([this.resourceList(s,'/images/json?all=1',signal),this.resourceList(s,'/networks',signal),this.resourceList(s,'/volumes',signal,true)]);
   const recordedRequest=this.options.protectedImages?this.options.protectedImages().catch(()=>null):Promise.resolve(null);
   pending.push(recordedRequest,versionRequest,infoRequest,listRequest,diskRequest,resourcesRequest);
   const [version,info,listed,disk]=await Promise.all([versionRequest,infoRequest,listRequest,diskRequest]);
   if(!Array.isArray(listed)||listed.length>MAX_CONTAINERS)throw new AppError('docker_inventory_limit','Docker inventory exceeds the supported bounded sample',503);
   const metadata=await this.inspectAll(s,listed,signal,pending);signal.throwIfAborted();
   const live=metadata.map(value=>({container:summary(value,null),running:value.State?.Running===true,metadata:value}));
   if(!text(version.Version)||!text(version.Os)||!text(version.Arch)||number(info.NCPU)===null||number(info.MemTotal)===null)throw new AppError('docker_invalid_response','Docker engine metadata is unavailable',502);
   const resources=resourceProjection(await resourcesRequest,metadata,await recordedRequest);signal.throwIfAborted();clearTimeout(timer);
   const statsController=new AbortController(),statsTimer=setTimeout(()=>statsController.abort(),this.options.statsTimeoutMs??4_000),offset=this.statsCursor;
   let statsNext=0;
   try{
    const statsWorkers=Array.from({length:Math.min(8,live.length)},async()=>{while(statsNext<live.length&&!statsController.signal.aborted){
     const entry=live[(offset+statsNext++)%live.length]!,container=entry.container;
     container.stats=await this.resourcesFor(s,{Id:container.id,State:{Running:entry.running,StartedAt:container.startedAt}},statsController.signal);
    }});
    pending.push(...statsWorkers);await Promise.all(statsWorkers);
   }finally{clearTimeout(statsTimer);statsController.abort();this.statsCursor=live.length?(offset+statsNext)%live.length:0;}
   return {endpoint:s.ref,context:s.ref.isDefault?this.docker.options.context??null:null,version:version.Version,os:version.Os,architecture:version.Arch,cpus:info.NCPU,memoryBytes:info.MemTotal,disk,sampledAt:Date.now(),containers:live.map(entry=>entry.container),resources};
  }catch(error){controller.abort();await Promise.allSettled(pending);if(error instanceof AppError)throw error;throw new AppError('docker_timeout','Docker inventory sample timed out',504);}
  finally{clearTimeout(timer);controller.abort();}
 }
 private async disk(s:Session,signal:AbortSignal):Promise<DockerHostOverview['disk']>{
  const unknown={freeBytes:null,vmBytes:null,hostBytes:null,reserveBytes:this.docker.reserveBytes,ready:false};
  // Capacity is measured only for the AgentOS local engine; a remote engine's storage is never shown as the Mac's.
  if(!s.ref.isDefault)return {...unknown,availability:'not-local'};
  const interrupted=Promise.withResolvers<never>(),reject=()=>interrupted.reject(new Error('disk timeout'));signal.addEventListener('abort',reject,{once:true});
  try{signal.throwIfAborted();return {...await Promise.race([this.docker.diskStatus(),interrupted.promise]),availability:'measured'};}catch{return {...unknown,availability:'unavailable'};}finally{signal.removeEventListener('abort',reject);}
 }
 async inspect(input:string):Promise<DockerHostInspect>{
  const targetId=id(input),s=await this.session(),value=await this.target(s,targetId),base=summary(value,await this.resourcesFor(s,value));
  return {...base,mounts:(Array.isArray(value.Mounts)?value.Mounts:[]).map((mount:ObjectValue)=>({type:text(mount.Type),source:text(mount.Source),destination:text(mount.Destination),readOnly:mount.RW===false})),restartPolicy:text(value.HostConfig?.RestartPolicy?.Name),networkNames:Object.keys(object(value.NetworkSettings?.Networks))};
 }
 async logs(input:string,tail=200):Promise<DockerHostLogs>{
  const targetId=id(input);if(!Number.isInteger(tail)||tail<1||tail>1000)throw invalid();
  const s=await this.session(),value=await this.target(s,targetId),base=summary(value,null),result=await this.response(s,'GET',`/containers/${targetId}/logs?stdout=1&stderr=1&timestamps=1&tail=${tail}`,MAX_LOGS,true);
  let logs:string;
  if(value.Config?.Tty)logs=result.body.toString();else{
   const chunks:Buffer[]=[];let offset=0;
   while(offset<result.body.length){if(offset+8>result.body.length){if(result.truncated)break;throw new AppError('docker_invalid_response','Docker log framing is invalid',502);}const header=result.body.subarray(offset,offset+8);if(header[0]!>2||header[1]||header[2]||header[3])throw new AppError('docker_invalid_response','Docker log framing is invalid',502);const size=header.readUInt32BE(4),end=offset+8+size;if(end>result.body.length&&!result.truncated)throw new AppError('docker_invalid_response','Docker log frame is incomplete',502);chunks.push(result.body.subarray(offset+8,Math.min(end,result.body.length)));offset=end;}
   logs=Buffer.concat(chunks).toString();
  }
  return {id:targetId,name:base.name,logs,truncated:result.truncated};
 }
 async action(input:string,body:unknown):Promise<DockerHostActionResult>{
  const targetId=id(input),parsed=DockerHostActionInput.safeParse(body);if(!parsed.success)throw invalid();const {action,confirmName,expectedStartedAt}=parsed.data;
  const s=await this.session();if(s.ref.id!==parsed.data.endpointId)throw new AppError('docker_endpoint_changed','The selected Docker engine changed; inspect the target again',409);
  const key=s.ref.id+':'+targetId;
  if(this.pruning||this.acting.has(key))throw new AppError('docker_action_busy','A Docker action is already in progress for this target',409);
  this.acting.add(key);
  try{
   const value=await this.target(s,targetId),before=summary(value,null);
   if(before.protectedReason)throw new AppError('docker_protected',before.protectedReason,403);
   if(before.name!==confirmName||before.startedAt!==expectedStartedAt)throw new AppError('docker_target_changed','Docker target name or start identity changed; inspect it again',409);
   const allowed=action==='start'?['created','exited'].includes(before.state):action==='unpause'?before.state==='paused':before.state==='running';
   if(!allowed)throw new AppError('docker_state_conflict','Docker target state does not permit this action',409);
   this.invalidate(s,targetId);
   let outcome:'applied'|'uncertain'='uncertain';
   const suffix=action==='stop'||action==='restart'?'?t=10':'';
   try{const result=await this.response(s,'POST',`/containers/${targetId}/${action}${suffix}`,64*1024);if(result.status===204)outcome='applied';}
   catch(error){if(error instanceof AppError&&error.code==='docker_engine_error')throw error;}
   let result:DockerHostActionResult;
   try{const after=summary(await this.target(s,targetId),null);const desired=action==='stop'||action==='kill'?['exited','dead'].includes(after.state):action==='pause'?after.state==='paused':after.state==='running';if(after.name!==before.name||!desired||action==='restart'&&after.startedAt===before.startedAt)outcome='uncertain';result={id:targetId,action,state:after.state,startedAt:after.startedAt,outcome};}
   catch{result={id:targetId,action,state:'unknown',startedAt:null,outcome:'uncertain'};}
   // Lifecycle actions were never audited before; the record is best effort and never changes the answer.
   if(this.options.audit)await this.options.audit('docker.host.manage_result',{operation:'container.'+action,endpointId:s.ref.id,endpointName:s.ref.name,endpointKind:s.ref.kind,id:targetId,name:before.name,outcome:result.outcome}).catch(()=>{});
   return result;
  }finally{this.invalidate(s,targetId);this.acting.delete(key);}
 }
 private invalidate(s:Session,targetId:string){this.epoch++;this.sample=undefined;this.sampling=undefined;this.resources.delete(s.ref.id+':'+targetId);}
 /** @internal */
 invalidateAll(){this.epoch++;this.sample=undefined;this.sampling=undefined;this.resources.clear();}

 async endpoints():Promise<DockerEndpointList>{return this.registry().list(this.docker.options.context);}
 async addEndpoint(input:unknown):Promise<DockerEndpointSummary>{return this.registry().add(input);}
 async selectEndpoint(input:unknown):Promise<DockerEndpointList>{const selected=endpointId(input),registry=this.registry();this.assertIdle();const list=await registry.select(selected);this.invalidateAll();return list;}
 async removeEndpoint(input:unknown):Promise<DockerEndpointList>{
  const removed=endpointId(input),registry=this.registry();if(removed==='local')throw new AppError('invalid_input','The AgentOS local engine cannot be removed',422);
  this.assertIdle();const list=await registry.remove(removed);
  for(const [digest,stored]of this.previews)if(stored.preview.endpoint.id===removed)this.previews.delete(digest);
  this.invalidateAll();return list;
 }
 /** Read-only `/version` probe; error text is AgentOS-authored classification, never raw engine or TLS output. */
 async testEndpoint(input:unknown):Promise<DockerEndpointTestResult>{
  const tested=endpointId(input),testedAt=Date.now(),failed={version:null,apiVersion:null,os:null,architecture:null};
  // Registered SSH servers are probed first so a failure names its stage (SSH session, remote docker) instead of a bare API error.
  const stages=this.options.endpoints?await this.options.endpoints.probe(tested):[];
  const stopped=stages.find(stage=>stage.state==='failed');
  if(stopped)return {id:tested,ok:false,...failed,error:stopped.detail,testedAt,stages:[...stages,{id:'api',state:'skipped',detail:'앞 단계 실패로 건너뜀'}]};
  try{
   const s=await this.session(tested),version=object(await this.json(s,'/version'));if(!text(version.Version))throw new AppError('docker_invalid_response','Docker 엔진 버전을 확인하지 못했습니다.',502);
   return {id:tested,ok:true,version:text(version.Version),apiVersion:text(version.ApiVersion)||null,os:text(version.Os)||null,architecture:text(version.Arch)||null,error:null,testedAt,stages:[...stages,{id:'api',state:'ok',detail:'Engine API '+(text(version.ApiVersion)||'버전 확인 불가')+' · '+(text(version.Os)||'?')+'/'+(text(version.Arch)||'?')}]};
  }catch(error){const message=error instanceof AppError?error.message:'Docker 엔진에 연결하지 못했습니다.';return {id:tested,ok:false,...failed,error:message,testedAt,stages:[...stages,{id:'api',state:'failed',detail:message}]};}
 }

 private async pruneInventory(s:Session):Promise<PruneInventory>{
  const controller=new AbortController(),signal=controller.signal,timer=setTimeout(()=>controller.abort(),this.options.sampleTimeoutMs??60_000),pending:Promise<unknown>[]=[];
  try{
   const listRequest=this.json(s,'/containers/json?all=1',signal),resourcesRequest=Promise.all([this.resourceList(s,'/images/json?all=1',signal),this.resourceList(s,'/networks',signal),this.resourceList(s,'/volumes',signal,true)]);
   // A full df sizes every volume and routinely exceeds the ordinary 8s read budget on large engines.
   const dfRequest=this.json(s,'/system/df',signal,DF_TIMEOUT).then(value=>Object.keys(object(value)).length?object(value):null,()=>null);
   pending.push(listRequest,resourcesRequest,dfRequest);
   const listed=await listRequest;if(!Array.isArray(listed)||listed.length>MAX_CONTAINERS)throw new AppError('docker_inventory_limit','Docker inventory exceeds the supported bounded sample',503);
   const containers=await this.inspectAll(s,listed,signal,pending),[[images,networks,volumes],df]=await Promise.all([resourcesRequest,dfRequest]);signal.throwIfAborted();
   const objects=(items:unknown[]|null)=>items?.map(object)??null;
   return {containers,images:objects(images),networks:objects(networks),volumes:objects(volumes),df,sampledAt:Date.now()};
  }catch(error){controller.abort();await Promise.allSettled(pending);if(error instanceof AppError)throw error;throw new AppError('docker_timeout','Docker prune inventory sample timed out',504);}
  finally{clearTimeout(timer);controller.abort();}
 }
 async prunePreview(body:unknown):Promise<DockerPrunePreview>{
  const parsed=DockerPruneOptions.safeParse(body);if(!parsed.success)throw new AppError('invalid_input','Valid Docker prune options are required',422);
  const options=parsed.data;if(options.scope==='volumes'&&!options.includeVolumes)throw new AppError('invalid_input','Volume prune requires explicitly including volumes',422);
  const s=await this.session(),[inventory,recorded]=await Promise.all([this.pruneInventory(s),this.protectedImages()]);
  const plan=prunePlan(inventory,options,recorded),now=Date.now();
  const digest=createHash('sha256').update(JSON.stringify({endpoint:s.ref.id,options,sampledAt:inventory.sampledAt,candidates:plan.candidates.map(candidate=>[candidate.kind,candidate.id,candidate.identity,candidate.dependsOn])})).digest('hex');
  const preview:DockerPrunePreview={digest,endpoint:s.ref,options,sampledAt:inventory.sampledAt,expiresAt:now+(this.options.previewTtlMs??600_000),...plan};
  for(const [key,stored]of this.previews)if(stored.preview.expiresAt<=now)this.previews.delete(key);
  while(this.previews.size>=8)this.previews.delete(this.previews.keys().next().value!);
  this.previews.set(digest,{preview,candidates:new Map(plan.candidates.map(candidate=>[candidate.kind+':'+candidate.id,candidate]))});
  return preview;
 }
 /** One attempt per selected item, in Docker's prune order, each re-sampled and deleted by full ID. Never retried. */
 async pruneApply(body:unknown):Promise<DockerPruneApplyResult>{
  const parsed=DockerPruneApplyInput.safeParse(body);if(!parsed.success)throw new AppError('invalid_input','A preview digest, endpoint, selected items and confirmation are required',422);
  const {digest,items,confirmation}=parsed.data,stored=this.previews.get(digest);
  if(!stored||stored.preview.expiresAt<=Date.now())throw new AppError('docker_prune_preview_expired','The prune preview is missing or expired; create a new preview',409);
  const s=await this.session();
  if(s.ref.id!==parsed.data.endpointId||stored.preview.endpoint.id!==s.ref.id)throw new AppError('docker_endpoint_changed','The selected Docker engine changed after the preview',409);
  const keys=new Set<string>(),selected:DockerPruneCandidate[]=[];
  for(const item of items){
   const key=item.kind+':'+item.id,candidate=stored.candidates.get(key);
   // Protected and in-use objects are never candidates, so a client cannot add them here.
   if(!candidate||candidate.identity!==item.identity||keys.has(key))throw new AppError('docker_prune_selection','Every selected item must be a distinct candidate of this exact preview',422);
   keys.add(key);selected.push(candidate);
  }
  if(confirmation!==dockerPruneConfirmation(s.ref.name,selected.length,selected.filter(candidate=>candidate.kind==='volume').length))throw new AppError('docker_prune_confirmation','Type the exact confirmation phrase for this engine, item count and volume count',422);
  const audit=this.options.audit;if(!audit)throw new AppError('docker_prune_unavailable','Docker prune audit is not configured',503);
  this.assertIdle();this.pruning=true;this.previews.delete(digest);
  try{
   const context={endpointId:s.ref.id,endpointName:s.ref.name,endpointKind:s.ref.kind,digest,options:stored.preview.options};
   try{await audit('docker.host.prune_requested',{...context,items:selected.map(({kind,id,name})=>({kind,id,name}))});}catch{throw new AppError('docker_prune_audit_failed','The prune request could not be audited; nothing was deleted',503);}
   const recorded=await this.protectedImages(),applied=new Set<string>(),results:DockerPruneItemResult[]=[];let halted=false,df:ObjectValue|null|undefined;
   this.invalidateAll();
   for(const candidate of selected.sort((left,right)=>ORDER.indexOf(left.kind)-ORDER.indexOf(right.kind))){
    let outcome:ItemOutcome;
    if(halted)outcome=skipped('앞선 항목의 결과가 불확실하여 시도하지 않았습니다.');
    else if(!candidate.dependsOn.every(dependency=>applied.has(dependency)))outcome=skipped('이 항목을 사용하던 중지 컨테이너가 먼저 삭제되지 않았습니다.');
    else{
     try{
      if(candidate.kind==='build-cache'&&df===undefined)df=await this.json(s,'/system/df?type=build-cache',undefined,DF_TIMEOUT).then(object,()=>null);
      outcome=await this.pruneItem(s,candidate,stored.preview.options,recorded,df??null);
     }catch{outcome=skipped('대상을 다시 확인하지 못해 삭제를 시도하지 않았습니다.');}
    }
    if(outcome.outcome==='applied')applied.add(candidate.id);else if(outcome.outcome==='uncertain')halted=true;
    results.push({kind:candidate.kind,id:candidate.id,name:candidate.name,outcome:outcome.outcome,reason:outcome.reason,estimatedBytes:outcome.outcome!=='applied'?null:outcome.estimatedBytes!==undefined?outcome.estimatedBytes:candidate.sizeBytes});
   }
   let auditRecorded=true;
   try{await audit('docker.host.prune_result',{...context,results:results.map(({kind,id,outcome,reason})=>({kind,id,outcome,reason}))});}catch{auditRecorded=false;}
   return {digest,endpoint:s.ref,results,auditRecorded};
  }finally{this.pruning=false;this.invalidateAll();}
 }
 private async present(s:Session,path:string):Promise<ObjectValue|null>{try{return object(await this.json(s,path));}catch(error){if(error instanceof AppError&&error.code==='docker_engine_error'&&error.status===404)return null;throw error;}}
 /** Fresh list-level references (image ID, volume mounts, networks) of every running and stopped container. */
 private async liveContainers(s:Session):Promise<ObjectValue[]>{const listed=await this.json(s,'/containers/json?all=1');if(!Array.isArray(listed)||listed.length>MAX_CONTAINERS)throw new AppError('docker_inventory_limit','Docker inventory exceeds the supported bounded sample',503);return listed.map(object);}
 private async remove(s:Session,deletePath:string,verifyPath:string):Promise<ItemOutcome>{
  let rejected:number|null=null;
  try{await this.response(s,'DELETE',deletePath,64*1024);}
  catch(error){if(!(error instanceof AppError&&error.code==='docker_engine_error'))return uncertain('엔진 응답을 확인하지 못했습니다. 적용 여부가 불확실하며 자동 재시도하지 않았습니다.');rejected=error.status;}
  if(rejected===404)return skipped('이미 존재하지 않습니다.');
  let present:boolean|null;
  try{await this.response(s,'GET',verifyPath);present=true;}catch(error){present=error instanceof AppError&&error.code==='docker_engine_error'&&error.status===404?false:null;}
  if(rejected!==null)return present?skipped(rejected===409?'엔진이 충돌로 거절했습니다(사용 중이거나 의존 객체가 있음).':'엔진이 삭제를 거절했습니다.'):uncertain('엔진이 거절했지만 대상 상태를 확인할 수 없습니다.');
  return present===false?{outcome:'applied',reason:null}:uncertain(present?'삭제 응답 후에도 대상이 남아 있습니다.':'삭제 후 상태를 확인하지 못했습니다.');
 }
 private async pruneItem(s:Session,candidate:DockerPruneCandidate,options:DockerPruneOptions,protectedReferences:string[],df:ObjectValue|null):Promise<ItemOutcome>{
  const changed=skipped('미리보기 이후 대상의 식별 정보가 바뀌었습니다.'),gone=skipped('이미 존재하지 않습니다.'),target=candidate.id;
  switch(candidate.kind){
   case 'container':{
    const value=await this.present(s,'/containers/'+id(target)+'/json');if(!value)return gone;
    if(value.Id!==target||containerIdentity(value)!==candidate.identity)return changed;
    const reason=protectedReason(value);if(reason)return skipped('보호 대상: '+reason);
    if(!STOPPED.includes(text(value.State?.Status)))return skipped('더 이상 중지 상태가 아닙니다.');
    return this.remove(s,'/containers/'+target+'?force=0&v=0','/containers/'+target+'/json');
   }
   case 'network':{
    if(!DockerHostNetworkId.safeParse(target).success)return changed;
    const value=await this.present(s,'/networks/'+target);if(!value)return gone;
    const name=text(value.Name);if(value.Id!==target||text(value.Created)!==candidate.identity)return changed;
    const reason=BUILTIN_NETWORKS.includes(name)||text(value.Scope)==='swarm'?'Docker 기본 또는 Swarm 네트워크':labelProtection(object(value.Labels),name);if(reason)return skipped('보호 대상: '+reason);
    if(Object.keys(object(value.Containers)).length||(await this.liveContainers(s)).some(container=>Object.entries(object(container.NetworkSettings?.Networks)).some(([key,entry])=>key===name||object(entry).NetworkID===target)))return skipped('컨테이너가 연결되어 있습니다.');
    return this.remove(s,'/networks/'+target,'/networks/'+target);
   }
   case 'volume':{
    if(!VOLUME_NAME.test(target))return changed;
    const value=await this.present(s,'/volumes/'+target);if(!value)return gone;
    if(value.Name!==target||text(value.CreatedAt)!==candidate.identity)return changed;
    const reason=labelProtection(object(value.Labels),target);if(reason)return skipped('보호 대상: '+reason);
    if((await this.liveContainers(s)).some(container=>(Array.isArray(container.Mounts)?container.Mounts:[]).some((mount:ObjectValue)=>mount.Type==='volume'&&mount.Name===target)))return skipped('컨테이너가 마운트하고 있습니다.');
    return this.remove(s,'/volumes/'+target,'/volumes/'+target);
   }
   case 'image':{
    if(!/^sha256:[a-f0-9]{64}$/.test(target))return changed;
    const value=await this.present(s,'/images/'+target+'/json');if(!value)return gone;
    if(value.Id!==target||imageIdentity(value.Created)!==candidate.identity)return changed;
    const tags=strings(value.RepoTags).filter(tag=>tag!=='<none>:<none>'),digests=strings(value.RepoDigests);
    // Same protection rules as the preview, re-evaluated against the freshly inspected tags, digests and labels.
    if(prunePlan({containers:[],images:[{Id:target,RepoTags:tags,RepoDigests:digests,Labels:object(value.Config?.Labels),Created:0}],networks:null,volumes:null,df:null,sampledAt:0},{scope:'images',allImages:true,includeVolumes:false,includeBuildCache:false},protectedReferences).excluded.length)return skipped('보호된 AgentOS/OpenShell/tenant 이미지입니다.');
    if(tags.length&&!options.allImages)return skipped('미리보기 이후 태그가 생겨 태그 없는 이미지가 아닙니다.');
    if((await this.liveContainers(s)).some(container=>container.ImageID===target))return skipped('컨테이너가 사용 중입니다.');
    if(tags.some(tag=>!IMAGE_REFERENCE.test(tag)||tag.includes('..')))return skipped('엔진이 보고한 태그 형식을 확인할 수 없습니다.');
    // Deleting a multi-tag image by ID needs force, which would also detach stopped-container references; untag first.
    for(const [index,tag]of tags.slice(0,-1).entries()){
     const current=await this.present(s,'/images/'+tag+'/json').catch(()=>null);
     if(current?.Id!==target)return index?uncertain('일부 태그만 제거되었습니다. 남은 태그를 확인하세요.'):changed;
     const untagged=await this.remove(s,'/images/'+tag+'?noprune=1','/images/'+tag+'/json');
     if(untagged.outcome!=='applied')return index||untagged.outcome==='uncertain'?uncertain('일부 태그만 제거되었습니다. 남은 태그를 확인하세요.'):untagged;
    }
    return this.remove(s,'/images/'+target+'?noprune=1','/images/'+target+'/json');
   }
   case 'build-cache':{
    if(!df)return skipped('빌드 캐시 목록을 다시 읽지 못해 시도하지 않았습니다.');
    const entry=(Array.isArray(df.BuildCache)?(df.BuildCache as unknown[]).map(object):[]).find(item=>item.ID===target);
    if(!entry)return gone;if(text(entry.CreatedAt)!==candidate.identity)return changed;if(entry.InUse===true)return skipped('빌드 캐시가 사용 중입니다.');
    // The id filter targets exactly one record; the reported deletion set is verified rather than trusted.
    let result;
    try{result=await this.response(s,'POST','/build/prune?all=1&filters='+encodeURIComponent(JSON.stringify({id:[target]})));}
    catch(error){return error instanceof AppError&&error.code==='docker_engine_error'?skipped('엔진이 빌드 캐시 삭제를 거절했습니다.'):uncertain('엔진 응답을 확인하지 못했습니다. 자동 재시도하지 않았습니다.');}
    let reply:ObjectValue;try{reply=object(JSON.parse(result.body.toString()));}catch{return uncertain('엔진 응답 형식을 확인하지 못했습니다.');}
    const deleted=strings(reply.CachesDeleted),others=deleted.filter(item=>item!==target);
    if(others.length)return uncertain('엔진이 선택하지 않은 빌드 캐시 '+others.length+'개도 삭제했다고 보고했습니다.');
    return deleted.includes(target)?{outcome:'applied',reason:null,estimatedBytes:number(reply.SpaceReclaimed)}:skipped('엔진이 이 빌드 캐시를 삭제하지 않았습니다.');
   }
  }
 }
}
