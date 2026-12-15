import {Readable,type Duplex} from 'node:stream';
import type {IncomingMessage,IncomingHttpHeaders,ServerResponse} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {AppError} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import {HostDockerEngine,type DockerDisk,type DockerEngine,type DockerResponse} from './docker-engine.ts';
import {assertComputeBudget,releaseComputeReservation} from './compute-budget.ts';

export type DockerTenant={kind:'main'|'agent';id:string;generation:string|number};
export type DockerRequest=AsyncIterable<Uint8Array>&{method?:string;url?:string;headers:IncomingHttpHeaders};
export const TENANT_LABEL='ai.agent-os.docker.tenant',GENERATION_LABEL='ai.agent-os.docker.generation';
export const DOCKER_DISK_RESERVE=5*1024**3;
type ObjectValue=Record<string,any>;
const MAX_JSON=1024*1024,MAX_BUILD=64*1024*1024,MEMORY=1024**3,AGGREGATE=4*MEMORY;
function deny(message='Docker operation is not permitted'):never{throw new AppError('docker_forbidden',message,403);}
function missing():never{throw new AppError('not_found','Docker resource not found',404);}
function object(value:unknown):ObjectValue{if(!value||typeof value!=='object'||Array.isArray(value))deny('Expected a JSON object');return value as ObjectValue;}
async function bytes(body:AsyncIterable<Uint8Array>,limit=MAX_JSON):Promise<Buffer>{const chunks:Buffer[]=[];let size=0;for await(const chunk of body){size+=chunk.length;if(size>limit)throw new AppError('docker_body_limit','Docker request is too large',413);chunks.push(Buffer.from(chunk));}return Buffer.concat(chunks);}
function jsonResponse(value:unknown,statusCode=200):DockerResponse{return {statusCode,headers:{'content-type':'application/json'},body:Readable.from([JSON.stringify(value)])};}
function identity(tenant:DockerTenant){if(!['main','agent'].includes(tenant.kind)||!/^[A-Za-z0-9_-]{1,128}$/.test(tenant.id)||!/^[A-Za-z0-9_-]{1,128}$/.test(String(tenant.generation)))deny('Invalid Docker tenant');return tenant.kind+':'+tenant.id;}
function labels(tenant:DockerTenant){return {[TENANT_LABEL]:identity(tenant),[GENERATION_LABEL]:String(tenant.generation)};}
function safeName(tenant:DockerTenant,name:string){const prefix='aos-'+createHash('sha256').update(identity(tenant)+':'+tenant.generation).digest('hex').slice(0,20)+'-';if(!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,120}$/.test(name))deny('Invalid Docker name');return prefix+name;}
function zero(value:unknown):boolean{if(value===undefined||value===null||value===false||value===0||value==='')return true;if(Array.isArray(value))return value.every(zero);if(typeof value==='object')return Object.values(value).every(zero);return false;}
function safeHeaders(headers:IncomingHttpHeaders):IncomingHttpHeaders{const result:IncomingHttpHeaders={};for(const name of ['content-type','accept','content-length'])if(headers[name])result[name]=headers[name];return result;}
function execStartBody(raw:Buffer):Buffer{const value=raw.length?object(JSON.parse(raw.toString())):{};if(Object.entries(value).some(([key,entry])=>!['Detach','Tty','ConsoleSize'].includes(key)&&!zero(entry)))deny('Unsupported exec start option');return Buffer.from(JSON.stringify({Detach:value.Detach===true,Tty:value.Tty===true,...Array.isArray(value.ConsoleSize)?{ConsoleSize:value.ConsoleSize}:{}}));}
/** Tenant-private tag for a repository reference: pulls and builds never create or move a shared tag. */
function tenantImageRef(tenant:DockerTenant,reference:string):string|null{
 const match=/^(?:docker\.io\/)?(?:library\/)?([a-z0-9][a-z0-9_./-]{0,200}?)(?::([\w][\w.-]{0,127}))?$/.exec(reference);if(!match||reference.includes('@'))return null;
 const repo=match[1]!.replaceAll('/','.');if(!/^[a-z0-9][a-z0-9_.-]{0,100}$/.test(repo))return null;return safeName(tenant,repo)+':'+(match[2]??'latest');
}

export class DockerProxyService {
 readonly engine:DockerEngine;
 readonly reserveBytes:number;
 private readonly queues=new Map<string,Promise<void>>();
 private diskSample:{at:number;value:DockerDisk}|undefined;
 private diskProbe:Promise<DockerDisk>|undefined;
 constructor(readonly options:{db:Database;context?:string;engine?:DockerEngine;reserveBytes?:number;diskTtlMs?:number}){this.engine=options.engine??new HostDockerEngine(options.context);this.reserveBytes=options.reserveBytes??DOCKER_DISK_RESERVE;}
 private async serialized<T>(tenant:DockerTenant,operation:()=>Promise<T>):Promise<T>{
  const key=identity(tenant),previous=this.queues.get(key)??Promise.resolve(),done=Promise.withResolvers<void>();this.queues.set(key,done.promise);
  await previous;try{return await operation();}finally{done.resolve();if(this.queues.get(key)===done.promise)this.queues.delete(key);}
 }
 private async activate(tenant:DockerTenant){const key=identity(tenant),generation=String(tenant.generation);await this.options.db.sql`INSERT INTO docker_tenants(tenant,generation,kind,tenant_id) VALUES(${key},${generation},${tenant.kind},${tenant.id}) ON CONFLICT DO NOTHING`;const [row]=await this.options.db.sql`SELECT deleted_at FROM docker_tenants WHERE tenant=${key} AND generation=${generation}`;if(!row||row.deleted_at)deny('Docker tenant was deleted');}
 /** Single-flight probe; only successful samples are cached (default 30s) so failures keep failing closed. */
 async diskStatus(){
  const ttl=this.options.diskTtlMs??30_000;
  if(!this.diskSample||Date.now()-this.diskSample.at>=ttl){this.diskProbe??=this.engine.disk().finally(()=>{this.diskProbe=undefined;});const value=await this.diskProbe;this.diskSample={at:Date.now(),value};}
  const {freeBytes,vmBytes,hostBytes}=this.diskSample.value;if([freeBytes,vmBytes,hostBytes].some(value=>!Number.isSafeInteger(value)||value<0))throw new AppError('docker_disk_unknown','Docker data filesystem capacity is unknown',503);
  return {freeBytes,vmBytes,hostBytes,reserveBytes:this.reserveBytes,ready:freeBytes>=this.reserveBytes};
 }
 private async guardDisk(){const disk=await this.diskStatus();if(!disk.ready)throw new AppError('docker_disk_reserve','Docker data filesystem has less than the required reserve',507);}
 private async admitCompute(tenant:DockerTenant,container?:ObjectValue,launch?:()=>Promise<unknown>){
  const resourceId=await this.options.db.tx(async sql=>{await sql`SELECT pg_advisory_xact_lock(43100040)`;const [row]=container?await sql`SELECT resource_id FROM docker_compute WHERE container_id=${container.Id}`:[];const id=String(row?.resource_id??randomUUID()),memoryBytes=container?Number(container.HostConfig.Memory):MEMORY;if(!row)await sql`INSERT INTO docker_compute(resource_id,container_id,tenant,generation,memory_bytes,operation) VALUES(${id},${container?.Id??null},${identity(tenant)},${String(tenant.generation)},${memoryBytes},${container?'container':'build'})`;await assertComputeBudget(sql,{resourceKind:'docker',resourceId:id,generation:0,memoryBytes});return id;});
  if(launch)await this.options.db.tx(async sql=>{await sql`SELECT pg_advisory_xact_lock(43100040)`;await assertComputeBudget(sql,{resourceKind:'docker',resourceId,generation:0,memoryBytes:Number(container!.HostConfig.Memory)});await launch();});
  return resourceId;
 }
 private async settleCompute(containerId:string){return this.options.db.tx(async sql=>{
  await sql`SELECT pg_advisory_xact_lock(43100040)`;const [row]=await sql`SELECT resource_id,tenant,generation,memory_bytes FROM docker_compute WHERE container_id=${containerId}`;if(!row)return;
  let stopped=false;try{const container=await this.engineJson('GET','/containers/'+containerId+'/json');if(container.Config?.Labels?.[TENANT_LABEL]!==row.tenant||container.Config?.Labels?.[GENERATION_LABEL]!==row.generation||Number(container.HostConfig?.Memory)!==Number(row.memory_bytes))deny('Docker compute ownership mismatch');stopped=!container.State.Running;}catch(error){if(error instanceof AppError&&error.status===404)stopped=true;else throw error;}if(stopped)await releaseComputeReservation(sql,{resourceKind:'docker',resourceId:row.resource_id,generation:0},'stopped');
 });}
 private async engineJson(method:string,path:string,value?:unknown):Promise<any>{const body=value===undefined?undefined:Buffer.from(JSON.stringify(value)),result=await this.engine.request(method,path,body,body?{'content-type':'application/json','content-length':String(body.length)}:{}),raw=await bytes(result.body,16*MAX_JSON);if(result.statusCode>=400){if(result.statusCode===404)missing();throw new AppError('docker_engine_error','Docker engine rejected the operation',result.statusCode);}return raw.length?JSON.parse(raw.toString()):undefined;}
 // Tenant-chosen names are stored with a tenant prefix; exact prefixed names win over raw ID/name lookups.
 private async owned(tenant:DockerTenant,kind:'containers'|'volumes'|'networks',name:string):Promise<ObjectValue>{
  if(typeof name!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(name))missing();
  const suffix=kind==='containers'?'/json':'',candidates=[...name.startsWith('aos-')||name.length>120?[]:[safeName(tenant,name)],name];
  for(const candidate of candidates){
   let value:ObjectValue;
   try{value=object(await this.engineJson('GET',`/${kind}/${candidate}${suffix}`));}catch(error){if(error instanceof AppError&&error.status===404)continue;throw error;}
   const actual=kind==='containers'?value.Config?.Labels:value.Labels,expected=labels(tenant);
   if(!actual||Object.entries(expected).some(([key,val])=>actual[key]!==val))missing();
   return value;
  }
  missing();
 }
 private async image(tenant:DockerTenant,reference:string):Promise<ObjectValue>{
  if(!/^[a-zA-Z0-9][-a-zA-Z0-9_./:@]{0,511}$/.test(reference)||reference.includes('..'))missing();
  const local=tenantImageRef(tenant,reference),candidates=[...local&&!reference.startsWith('aos-')?[local]:[],reference];
  for(const candidate of candidates){
   let value:ObjectValue;
   try{value=object(await this.engineJson('GET','/images/'+candidate+'/json'));}catch(error){if(error instanceof AppError&&error.status===404)continue;throw error;}
   const rows=await this.options.db.sql`SELECT image_id FROM docker_images WHERE tenant=${identity(tenant)} AND generation=${String(tenant.generation)} AND image_id=${value.Id}`;if(!rows.length)missing();return value;
  }
  missing();
 }
 private async remember(tenant:DockerTenant,imageId:string,reference:string,pulledReference:string|null=null){await this.options.db.sql`INSERT INTO docker_images(tenant,generation,image_id,image_references,pulled_reference) VALUES(${identity(tenant)},${String(tenant.generation)},${imageId},${this.options.db.sql.json([reference])},${pulledReference}) ON CONFLICT(tenant,generation,image_id) DO UPDATE SET image_references=(SELECT json_group_array(value) FROM (SELECT value FROM json_each(docker_images.image_references) UNION SELECT value FROM json_each(excluded.image_references) ORDER BY value)),pulled_reference=COALESCE(docker_images.pulled_reference,excluded.pulled_reference)`;}
 private async list(tenant:DockerTenant,kind:'containers'|'volumes'|'networks',query=new URLSearchParams(kind==='containers'?'all=1':'')){
  let filters:ObjectValue={};try{filters=query.has('filters')?object(JSON.parse(query.get('filters')!)):{};}catch{deny('Invalid Docker filters');}
  // Docker accepts both legacy array and map filter encodings.
  const existing=filters.label??[],current=Array.isArray(existing)?existing:Object.keys(object(existing));filters.label=[...current,...Object.entries(labels(tenant)).map(([key,value])=>key+'='+value)];query.set('filters',JSON.stringify(filters));
  return this.engineJson('GET',`/${kind}${kind==='containers'?'/json':''}?${query}`);
 }
 private async containerBody(tenant:DockerTenant,value:ObjectValue){
  // Docker CLI serializes many disabled fields as zero values; only non-zero unknown fields are refused.
  const allowed=['Hostname','Domainname','User','AttachStdin','AttachStdout','AttachStderr','ExposedPorts','Tty','OpenStdin','StdinOnce','Env','Cmd','Healthcheck','ArgsEscaped','Image','Volumes','WorkingDir','Entrypoint','NetworkDisabled','Labels','StopSignal','StopTimeout','Shell','HostConfig','NetworkingConfig'];
  if(Object.entries(value).some(([key,entry])=>!allowed.includes(key)&&!zero(entry)))deny('Unsupported container configuration');
  const host=object(value.HostConfig??{}),hostAllowed=['Binds','Mounts','VolumesFrom','Links','ExtraHosts','NetworkMode','Privileged','CapAdd','CapDrop','Devices','DeviceRequests','DeviceCgroupRules','SecurityOpt','PidMode','IpcMode','UTSMode','UsernsMode','CgroupnsMode','PortBindings','PublishAllPorts','Sysctls','Runtime','CgroupParent','OomKillDisable','Memory','MemorySwap','MemoryReservation','NanoCpus','CpuShares','PidsLimit','LogConfig','ReadonlyRootfs','Tmpfs','Init','AutoRemove','ShmSize','RestartPolicy','Dns','DnsOptions','DnsSearch','ConsoleSize'];
  // The CLI sends MemorySwappiness=-1 to mean "engine default".
  const unsupported=Object.entries(host).find(([key,entry])=>!hostAllowed.includes(key)&&!zero(entry)&&!(key==='MemorySwappiness'&&entry===-1));if(unsupported)deny('Unsupported host configuration: '+unsupported[0]);
  if(host.Privileged||host.OomKillDisable||host.PublishAllPorts||host.CapAdd?.length||host.Devices?.length||host.DeviceRequests?.length||host.DeviceCgroupRules?.length||Object.keys(host.PortBindings??{}).length||Object.keys(host.Sysctls??{}).length||host.CgroupParent||host.Runtime&&host.Runtime!=='runc')deny('Host privileges, devices and published ports are forbidden');
  for(const key of ['PidMode','IpcMode','UTSMode','UsernsMode','CgroupnsMode'])if(host[key]&&!(['IpcMode','CgroupnsMode'].includes(key)&&host[key]==='private'||key==='IpcMode'&&host[key]==='none'))deny('Shared host namespaces are forbidden');
  const security=host.SecurityOpt??[];if(!Array.isArray(security)||security.some((entry:unknown)=>entry!=='no-new-privileges'&&entry!=='no-new-privileges:true'))deny('Only no-new-privileges security options are supported');host.SecurityOpt=['no-new-privileges:true'];
  if(!zero(host.LogConfig))deny('Custom logging drivers are forbidden');host.LogConfig={Type:'json-file',Config:{'max-size':'10m','max-file':'3'}};
  if(host.RestartPolicy&&host.RestartPolicy.Name&&host.RestartPolicy.Name!=='no')deny('Unattended restart policies are forbidden');
  if(host.ExtraHosts?.some((entry:string)=>entry.includes('host-gateway')))deny('Host gateway aliases are forbidden');
  // Absent/default means no network: Docker's default bridge is shared with foreign workloads.
  const network=host.NetworkMode||'default';if(['host','bridge'].includes(network)||network.startsWith('container:'))deny('Host, default bridge and shared container networks are forbidden');if(network==='default'||network==='none')host.NetworkMode='none';else{const owned=await this.owned(tenant,'networks',network);host.NetworkMode=owned.Id;}
  const endpoints=object(value.NetworkingConfig?.EndpointsConfig??{}),rewritten:ObjectValue={};
  for(const [name,endpoint] of Object.entries(endpoints)){
   const settings=object(endpoint??{});if(Object.entries(settings).some(([key,entry])=>key!=='Aliases'&&!zero(entry)))deny('Only network aliases are supported');
   // The CLI always names the selected mode; a zero-valued default/none endpoint carries no attachment.
   if(host.NetworkMode==='none'&&['default','none'].includes(name)&&zero(settings))continue;
   const owned=await this.owned(tenant,'networks',name);if(owned.Id!==host.NetworkMode||Object.keys(rewritten).length)deny('Endpoint settings must name the selected owned network');
   rewritten[owned.Id]=zero(settings.Aliases)?{}:{Aliases:settings.Aliases};
  }
  value.NetworkingConfig={EndpointsConfig:rewritten};
  const covered=new Set<string>();
  host.Binds=await Promise.all((host.Binds??[]).map(async(bind:string)=>{if(typeof bind!=='string')deny();const parts=bind.split(':');if(parts.length<2||parts.length>3||parts[2]&&parts[2]!=='ro'||!parts[1]?.startsWith('/')||parts[0]!.startsWith('/'))deny('Only owned named-volume binds are permitted');const volume=await this.owned(tenant,'volumes',parts[0]!);covered.add(parts[1]!);return [volume.Name,...parts.slice(1)].join(':');}));
  host.Mounts=await Promise.all((host.Mounts??[]).map(async(raw:unknown)=>{const mount=object(raw);if(Object.keys(mount).some(key=>!['Type','Source','Target','ReadOnly','TmpfsOptions','VolumeOptions'].includes(key))||!mount.Target?.startsWith('/'))deny('Invalid mount');covered.add(mount.Target);if(mount.Type==='tmpfs'){if(mount.Source||mount.VolumeOptions)deny('Invalid tmpfs mount');return mount;}if(mount.Type!=='volume'||mount.VolumeOptions&&Object.keys(mount.VolumeOptions).some(key=>key!=='NoCopy'))deny('Only owned local volumes and tmpfs are permitted');const volume=await this.owned(tenant,'volumes',mount.Source);return {...mount,Source:volume.Name};}));
  host.VolumesFrom=await Promise.all((host.VolumesFrom??[]).map(async(entry:string)=>{const [name,mode,...extra]=entry.split(':');if(extra.length||mode&&mode!=='ro')deny();const container=await this.owned(tenant,'containers',name!);return container.Id+(mode?':'+mode:'');}));
  // Legacy links couple network namespaces and are unnecessary on owned networks.
  if(!zero(host.Links))deny('Use tenant network aliases instead of legacy links');
  const image=await this.image(tenant,String(value.Image));value.Image=image.Id;
  for(const path of Object.keys({...image.Config?.Volumes,...value.Volumes}))if(!covered.has(path))deny('Image and container volumes require an explicit owned-volume mount');
  const memory=Number(host.Memory||MEMORY);if(!Number.isSafeInteger(memory)||memory<6*1024**2||memory>MEMORY)deny('Container memory must be between 6 MiB and 1 GiB');host.Memory=memory;host.MemorySwap=memory;host.MemoryReservation=0;
  const cpus=Number(host.NanoCpus||1e9);if(!Number.isSafeInteger(cpus)||cpus<=0||cpus>1e9)deny('Container CPU limit exceeds one CPU');host.NanoCpus=cpus;
  // 0/-1/null mean "unlimited" in the Docker API; replace them with the enforced default.
  const pids=Number(host.PidsLimit)>0?Number(host.PidsLimit):512;if(!Number.isSafeInteger(pids)||pids>512)deny('Container PID limit exceeds 512');host.PidsLimit=pids;
  if(host.ShmSize!=null&&(!Number.isSafeInteger(host.ShmSize)||host.ShmSize<0||host.ShmSize>64*1024**2))deny('Shared memory exceeds 64 MiB');
  const containers=await this.list(tenant,'containers');let reserved=0;for(const entry of containers){const container=await this.owned(tenant,'containers',entry.Id);reserved+=Number(container.HostConfig?.Memory||MEMORY);}if(reserved+memory>AGGREGATE)throw new AppError('docker_memory_quota','Tenant container memory quota is 4 GiB',409);
  value.HostConfig=host;value.Labels={...object(value.Labels??{}),...labels(tenant)};return value;
 }
 private async buildBody(tenant:DockerTenant,raw:Buffer,query:URLSearchParams){
  if([...query.keys()].some(key=>!['dockerfile','t','q','nocache','rm','forcerm','buildargs','labels','networkmode','version','memory','memswap','cpushares','cpuperiod','cpuquota','shmsize'].includes(key)))deny('Unsupported build option');
  const network=query.get('networkmode')||'none';if(['host','bridge','default'].includes(network)||network.startsWith('container:'))deny('Build network must be none or a tenant-owned network');query.set('networkmode',network==='none'?'none':(await this.owned(tenant,'networks',network)).Id);
  query.set('version','1');query.set('memory',String(MEMORY));query.set('memswap',String(MEMORY));query.set('cpuperiod','100000');query.set('cpuquota','100000');query.set('shmsize',String(64*1024**2));query.delete('cpushares');
  const tag=tenantImageRef(tenant,query.get('t')||'build-'+randomUUID());if(!tag)deny('Build tags must be local repository names');query.set('t',tag);query.set('labels',JSON.stringify(labels(tenant)));
  const tar=raw[0]===0x1f&&raw[1]===0x8b?gunzipSync(raw,{maxOutputLength:MAX_BUILD}):raw,dockerfile=(query.get('dockerfile')??'Dockerfile').replace(/^\.\//,'');
  // Root-level only: a nested path could be redirected through an archive symlink component.
  if(!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(dockerfile))deny('The Dockerfile must be a file at the build context root');
  // Only plain ustar entries: PAX/GNU long-name records (x/g/L/K) could rename an entry after validation.
  const entries:{header:Buffer;data:Buffer}[]=[];let target=-1;
  for(let offset=0;offset+512<=tar.length;){
   const header=Buffer.from(tar.subarray(offset,offset+512));if(header.every(byte=>byte===0))break;
   const type=String.fromCharCode(header[156]!);if(!['0','\0','5','2'].includes(type))deny('Build archives may contain only regular files, directories and symlinks');
   const field=(start:number,end:number)=>header.subarray(start,end).toString().replace(/\0.*$/s,''),prefix=header.subarray(257,262).toString()==='ustar'?field(345,500):'';
   const name=(prefix?prefix+'/':'')+field(0,100),size=parseInt(field(124,136).trim()||'0',8);if(!Number.isSafeInteger(size)||size<0||offset+512+size>tar.length)deny('Invalid build archive');
   if(name.replace(/^\.\//,'').replace(/\/$/,'')===dockerfile){if(target>=0||type!=='0'&&type!=='\0')deny('The Dockerfile must be exactly one regular file');target=entries.length;}
   entries.push({header,data:Buffer.from(tar.subarray(offset+512,offset+512+size))});offset+=512+Math.ceil(size/512)*512;
  }
  const source=target<0?undefined:entries[target]!.data.toString();
  if(!source||/^\s*#\s*(?:syntax|escape)\s*=/mi.test(source))deny('Unsupported Dockerfile parser directives');
  // The legacy builder resolves FROM by raw (shared) tag and may auto-pull it; every external base is rewritten to the
  // ledger-verified image ID resolved through the tenant namespace, so builds never read or create shared tags.
  const stages=new Set<string>(),rewritten:string[]=[];let seenFrom=false;
  for(const line of source.replace(/\\\r?\n/g,' ').split(/\r?\n/)){
   if(/^\s*ONBUILD\b/i.test(line)||/^\s*ADD\b/i.test(line)||!seenFrom&&/^\s*ARG\b/i.test(line))deny('ONBUILD, ADD and ARG before FROM are not permitted');
   const from=/^\s*FROM\s+(\S+)(?:\s+AS\s+([\w.-]+))?\s*$/i.exec(line);if(/^\s*FROM\b/i.test(line)&&!from)deny('Unsupported FROM syntax');
   if(from){seenFrom=true;let base=from[1]!;if(base!=='scratch'&&!stages.has(base.toLowerCase()))base=(await this.image(tenant,base)).Id;if(from[2])stages.add(from[2].toLowerCase());rewritten.push('FROM '+base+(from[2]?' AS '+from[2]:''));continue;}
   const copy=/--from[=\s]+([^\s]+)/i.exec(line);if(copy&&!stages.has(copy[1]!.toLowerCase())&&!/^\d+$/.test(copy[1]!))deny('External COPY images are forbidden');if(/--(?:mount|network|security)\b/i.test(line))deny('Build entitlements are forbidden');
   rewritten.push(line);
  }
  const content=Buffer.from(rewritten.join('\n')+'\n'),header=entries[target]!.header;header.write(content.length.toString(8).padStart(11,'0')+'\0',124,'ascii');header.fill(0x20,148,156);let sum=0;for(const byte of header)sum+=byte;header.write(sum.toString(8).padStart(6,'0')+'\0 ',148,'ascii');entries[target]!.data=content;
  return Buffer.concat([...entries.flatMap(entry=>[entry.header,entry.data,Buffer.alloc((512-entry.data.length%512)%512)]),Buffer.alloc(1024)]);
 }
 async handle(tenant:DockerTenant,request:DockerRequest):Promise<DockerResponse>{
  // Only quota/ledger-changing creation is serialized; wait/attach/logs may block indefinitely and must not hold the tenant lock.
  const creation=request.method==='POST'&&/^(?:\/v1\.\d+)?\/(?:containers\/create|images\/create|build|volumes\/create|networks\/create|images\/.+\/tag|containers\/[^/]+\/(?:exec|start|restart|stop|kill|unpause))(?:\?|$)/.test(request.url??'')||request.method==='DELETE'&&/^(?:\/v1\.\d+)?\/(?:images|containers)\//.test(request.url??'');
  try{if(creation)return await this.serialized(tenant,async()=>{await this.activate(tenant);return this.dispatch(tenant,request);});await this.activate(tenant);return await this.dispatch(tenant,request);}catch(error){if(error instanceof AppError)return jsonResponse({message:error.message},error.status);if(error instanceof SyntaxError)return jsonResponse({message:'Invalid JSON request'},400);return jsonResponse({message:'Docker request failed'},502);}
 }
 private async dispatch(tenant:DockerTenant,request:DockerRequest):Promise<DockerResponse>{
  const raw=request.url??'/';if(raw.length>8192||raw.includes('#')||/%2f|%5c|%00|\\|\/\//i.test(raw.split('?')[0]!))deny('Ambiguous Docker path');
  const url=new URL(raw,'http://docker.invalid'),path=url.pathname.replace(/^\/v1\.\d+(?=\/)/,''),query=url.searchParams,method=request.method??'GET';
  if(path.split('/').some(part=>part==='.'||part==='..'))deny();
  // A bodiless forward must not inherit the client's Content-Length, or the engine waits for bytes that never come.
  const forward=(target:string,body?:Readable|Buffer)=>{const headers=body instanceof Buffer?{'content-type':'application/json','content-length':String(body.length)}:safeHeaders(request.headers);if(!body)delete headers['content-length'];return this.engine.request(method,target+(query.size?'?'+query:''),body,headers);};
  // The CLI negotiates API and builder from ping; advertise only the legacy builder.
  if(path==='/_ping'&&['GET','HEAD'].includes(method)){const response=await this.engine.request(method,'/_ping');const headers:IncomingHttpHeaders={'content-type':'text/plain','builder-version':'1'};for(const name of ['api-version','ostype','docker-experimental'])if(response.headers[name])headers[name]=response.headers[name];return {statusCode:response.statusCode,headers,body:Readable.from([await bytes(response.body)])};}
  if(path==='/version'&&method==='GET'){const value=await this.engineJson('GET','/version');return jsonResponse({Version:value.Version,ApiVersion:value.ApiVersion,MinAPIVersion:value.MinAPIVersion,Os:value.Os,Arch:value.Arch});}
  if(path==='/info'&&method==='GET'){const containers=await this.list(tenant,'containers');return jsonResponse({ID:'agent-os-tenant',Containers:containers.length,ContainersRunning:containers.filter((entry:any)=>entry.State==='running').length,Images:(await this.images(tenant)).length,Driver:'overlayfs',OperatingSystem:'AgentOS isolated Docker',OSType:'linux',NCPU:1,MemTotal:AGGREGATE,SecurityOptions:['name=no-new-privileges']});}
  if(path==='/images/json'&&method==='GET')return jsonResponse(await this.images(tenant));
  for(const kind of ['containers','volumes','networks'] as const)if(path===`/${kind}${kind==='containers'?'/json':''}`&&method==='GET')return jsonResponse(await this.list(tenant,kind,query));
  if(path==='/containers/create'&&method==='POST'){await this.guardDisk();const value=await this.containerBody(tenant,object(JSON.parse((await bytes(request)).toString())));if([...query.keys()].some(key=>!['name','platform'].includes(key))||query.get('platform'))deny('Unsupported create option');query.delete('platform');query.set('name',safeName(tenant,query.get('name')||randomUUID()));return forward(path,Buffer.from(JSON.stringify(value)));}
  if(path==='/volumes/create'&&method==='POST'){await this.guardDisk();const value=object(JSON.parse((await bytes(request)).toString()));if(Object.entries(value).some(([key,entry])=>!['Name','Driver','DriverOpts','Labels'].includes(key)&&!zero(entry))||value.Driver&&value.Driver!=='local'||!zero(value.DriverOpts))deny('Only local volumes without driver options are permitted');return jsonResponse(await this.engineJson('POST',path,{Name:safeName(tenant,value.Name||randomUUID()),Driver:'local',Labels:{...object(value.Labels??{}),...labels(tenant)}}),201);}
  if(path==='/networks/create'&&method==='POST'){
   await this.guardDisk();const value=object(JSON.parse((await bytes(request)).toString()));
   // The CLI always sends IPAM {Driver:'default'} and EnableIPv4:true; any custom IPAM, driver or option is refused.
   const ipam=value.IPAM==null?{}:object(value.IPAM),defaultIpam=(!ipam.Driver||ipam.Driver==='default')&&zero(ipam.Config)&&zero(ipam.Options);
   if(Object.entries(value).some(([key,entry])=>!['Name','Driver','Internal','Attachable','Labels','CheckDuplicate','IPAM','EnableIPv4'].includes(key)&&!zero(entry))||value.Driver&&value.Driver!=='bridge'||!defaultIpam||value.EnableIPv4===false)deny('Only bridge networks without driver, IPAM or ingress options are permitted');
   // Always internal (forced): a routable bridge reaches host.docker.internal/host-gateway and thus the Mac's loopback
   // services (Control, local Postgres, host bridge). Egress, if ever needed, must be a separate mediated path.
   return jsonResponse(await this.engineJson('POST',path,{Name:safeName(tenant,value.Name||randomUUID()),Driver:'bridge',Internal:true,Labels:{...object(value.Labels??{}),...labels(tenant)}}),201);
  }
  if(path==='/images/create'&&method==='POST'){
   await this.guardDisk();const from=query.get('fromImage')??'',tag=query.get('tag')??'';if([...query.keys()].some(key=>!['fromImage','tag','platform'].includes(key))||query.get('platform')||!/^[a-zA-Z0-9][-a-zA-Z0-9_./:@]{0,511}$/.test(from)||from.includes('..')||tag&&!/^(?:[\w][\w.-]{0,127}|sha256:[a-f0-9]{64})$/.test(tag))deny('Only image pulls are permitted');
   // Never pull by tag: that creates or moves a shared engine tag other projects resolve. Resolve the registry digest,
   // pull only `repo@digest` (no tag), then tag the result into the tenant-private namespace.
   const digestRef=/@sha256:[a-f0-9]{64}$/.test(from)?from:tag.startsWith('sha256:')?from+'@'+tag:null,reference=digestRef??from+':'+(tag||'latest'),tenantRef=tenantImageRef(tenant,digestRef?from.split('@')[0]!+':'+(tag.startsWith('sha256:')?'digest':'latest'):reference);
   if(!tenantRef)deny('Image reference cannot be mapped to a tenant tag');
   let pinned=digestRef;if(!pinned){let descriptor:ObjectValue;try{descriptor=object(await this.engineJson('GET','/distribution/'+reference+'/json'));}catch{missing();}const digest=String(object(descriptor.Descriptor??{}).digest??'');if(!/^sha256:[a-f0-9]{64}$/.test(digest))missing();pinned=from+'@'+digest;}
   let existed=true;try{await this.engineJson('GET','/images/'+pinned+'/json');}catch(error){if(!(error instanceof AppError&&error.status===404))throw error;existed=false;}
   let body:Buffer=Buffer.from(JSON.stringify({status:'Image is present locally: '+pinned})+'\n');
   if(!existed){const [repository,digest]=pinned.split('@') as [string,string];const response=await this.engine.request('POST','/images/create?'+new URLSearchParams({fromImage:repository,tag:digest}));body=await bytes(response.body,16*MAX_JSON);if(response.statusCode>=400||body.toString().split('\n').filter(Boolean).some(line=>JSON.parse(line).error))return {statusCode:response.statusCode>=400?response.statusCode:200,headers:{'content-type':'application/json'},body:Readable.from([body])};}
   const image=object(await this.engineJson('GET','/images/'+pinned+'/json')),[repo,localTag]=tenantRef.split(/:(?=[^:]+$)/) as [string,string];
   await this.engineJson('POST',`/images/${image.Id}/tag?`+new URLSearchParams({repo,tag:localTag}));
   await this.remember(tenant,image.Id,tenantRef,existed?null:pinned);
   return {statusCode:200,headers:{'content-type':'application/json'},body:Readable.from([body,Buffer.from(JSON.stringify({status:'Tagged tenant image '+tenantRef+' ('+pinned+')'})+'\n')])};
  }
  if(path==='/build'&&method==='POST'){await this.guardDisk();const raw=await this.buildBody(tenant,await bytes(request,MAX_BUILD),query),reservation=await this.admitCompute(tenant);query.set('rm','1');query.set('forcerm','1');const response=await this.engine.request('POST',path+'?'+query,raw,{'content-type':'application/x-tar','content-length':String(raw.length)}),body=await bytes(response.body,MAX_BUILD);await this.options.db.tx(sql=>releaseComputeReservation(sql,{resourceKind:'docker',resourceId:reservation,generation:0},'stopped'));if(response.statusCode<400){const lines=body.toString().split('\n').filter(Boolean).map(line=>JSON.parse(line));if(!lines.some(line=>line.error)){const image=await this.engineJson('GET','/images/'+query.get('t')!+'/json');await this.remember(tenant,image.Id,query.get('t')!);}}return {...response,body:Readable.from([body])};}
  const container=/^\/containers\/([^/]+)(?:\/(json|start|stop|restart|kill|pause|unpause|wait|logs|top|stats|rename|attach|archive|changes|export|exec|resize))?$/.exec(path);
  if(container){const operation=container[2]??'',methods:Record<string,string[]>={'':['DELETE'],json:['GET'],start:['POST'],stop:['POST'],restart:['POST'],kill:['POST'],pause:['POST'],unpause:['POST'],wait:['POST'],logs:['GET'],top:['GET'],stats:['GET'],rename:['POST'],attach:['POST'],archive:['GET','HEAD','PUT'],changes:['GET'],export:['GET'],exec:['POST'],resize:['POST']};if(!methods[operation]?.includes(method))deny();const value=await this.owned(tenant,'containers',decodeURIComponent(container[1]!));
   if(operation==='rename')query.set('name',safeName(tenant,query.get('name')??''));
   if(operation==='exec'){const execBody=object(JSON.parse((await bytes(request)).toString()));if(Object.entries(execBody).some(([key,entry])=>!['AttachStdin','AttachStdout','AttachStderr','DetachKeys','Tty','Env','Cmd','User','WorkingDir','ConsoleSize'].includes(key)&&!zero(entry)))deny('Privileged or unsupported exec is forbidden');execBody.Privileged=false;const result=await this.engineJson('POST',`/containers/${value.Id}/exec`,execBody);await this.options.db.sql`INSERT INTO docker_execs(exec_id,container_id,tenant,generation) VALUES(${result.Id},${value.Id},${identity(tenant)},${String(tenant.generation)})`;return jsonResponse(result,201);}
   // Archives stay inside the owned container rootfs and owned volume mounts.
   if(['start','restart','unpause'].includes(operation)){await this.admitCompute(tenant,value,()=>this.engineJson(method,`/containers/${value.Id}/${operation}`+(query.size?'?'+query:'')));return {statusCode:204,headers:{},body:Readable.from([])};}
   const response=await forward(`/containers/${value.Id}${operation?'/'+operation:''}`,method==='PUT'?Readable.from(request):undefined);
   if(['start','restart','stop','kill','wait',''].includes(operation))response.body.once('end',()=>{void this.settleCompute(value.Id).catch(()=>{});});
   return response;
  }
  const execution=/^\/exec\/([a-f0-9]{64})\/(start|json|resize)$/.exec(path);if(execution){if(method!==(execution[2]==='json'?'GET':'POST'))deny();await this.ownedExec(tenant,execution[1]!);let body:Buffer|undefined;if(execution[2]==='start'){body=execStartBody(await bytes(request));}return forward(`/exec/${execution[1]}/${execution[2]}`,body);}
  const resource=/^\/(volumes|networks)\/([^/]+)(?:\/(connect|disconnect))?$/.exec(path);if(resource){
   const kind=resource[1] as 'volumes'|'networks',operation=resource[3];if(!operation&&!['GET','DELETE'].includes(method)||operation&&(kind!=='networks'||method!=='POST'))deny();
   const value=await this.owned(tenant,kind,decodeURIComponent(resource[2]!)),id=kind==='volumes'?value.Name:value.Id;if(!operation)return forward(`/${kind}/${id}`);
   const body=object(JSON.parse((await bytes(request)).toString()));if(Object.entries(body).some(([key,entry])=>!['Container','EndpointConfig','Force'].includes(key)&&!zero(entry)))deny();
   const container=await this.owned(tenant,'containers',String(body.Container));if(body.EndpointConfig&&Object.entries(object(body.EndpointConfig)).some(([key,entry])=>key!=='Aliases'&&!zero(entry)))deny('Only endpoint aliases are allowed');
   return forward(`/${kind}/${id}/${operation}`,Buffer.from(JSON.stringify({Container:container.Id,...body.Force?{Force:true}:{},...body.EndpointConfig?.Aliases?{EndpointConfig:{Aliases:body.EndpointConfig.Aliases}}:{}})));
  }
  const image=/^\/images\/(.+?)(?:\/(json|history|tag))?$/.exec(path);if(image){
   const operation=image[2]??'';if(!operation&&method!=='DELETE'||operation==='tag'&&method!=='POST'||['json','history'].includes(operation)&&method!=='GET')deny();
   const value=await this.image(tenant,decodeURIComponent(image[1]!));
   if(operation==='tag'){const repo=query.get('repo')||'image',tag=query.get('tag')||'latest';if([...query.keys()].some(key=>!['repo','tag'].includes(key)))deny('Invalid image tag');const target=tenantImageRef(tenant,repo+':'+tag);if(!target)deny('Invalid image tag');const [targetRepo,targetTag]=target.split(/:(?=[^:]+$)/) as [string,string];query.set('repo',targetRepo);query.set('tag',targetTag);return forward(`/images/${value.Id}/tag`);}
   if(!operation){await this.removeImage(tenant,value.Id);return jsonResponse([{Untagged:value.Id}]);}
   return forward(`/images/${value.Id}/${operation}`);
  }
  deny();
 }
 private async ownedExec(tenant:DockerTenant,execId:string){const [row]=await this.options.db.sql`SELECT container_id FROM docker_execs WHERE exec_id=${execId} AND tenant=${identity(tenant)} AND generation=${String(tenant.generation)}`;if(!row)missing();await this.owned(tenant,'containers',row.container_id);}
 async images(tenant:DockerTenant){const rows=await this.options.db.sql`SELECT image_id FROM docker_images WHERE tenant=${identity(tenant)} AND generation=${String(tenant.generation)}`;const result:ObjectValue[]=[];for(const row of rows){try{const image=await this.engineJson('GET','/images/'+row.image_id+'/json');result.push({Id:image.Id,RepoTags:image.RepoTags??[],RepoDigests:image.RepoDigests??[],Size:image.Size,Created:image.Created});}catch(error){if(!(error instanceof AppError&&error.status===404))throw error;}}return result;}
 private async removeImage(tenant:DockerTenant,imageId:string){
  // Ledger membership is not exclusive ownership of shared content-addressed images:
  // delete only tenant-built, tenant-tagged, unreferenced images; otherwise untag only tenant tags.
  const other=await this.options.db.sql`SELECT 1 FROM docker_images WHERE image_id=${imageId} AND NOT(tenant=${identity(tenant)} AND generation=${String(tenant.generation)}) LIMIT 1`;
  const containers=await this.engineJson('GET','/containers/json?all=1');
  let image:ObjectValue;try{image=await this.engineJson('GET','/images/'+imageId+'/json');}catch(error){if(!(error instanceof AppError&&error.status===404))throw error;image={RepoTags:[],RepoDigests:[]};image.missing=true;}
  const ownedPrefix=safeName(tenant,'image').slice(0,-'image'.length),tags:string[]=image.RepoTags??[],owned=tags.filter(tag=>tag.startsWith(ownedPrefix));
  const [row]=await this.options.db.sql`SELECT pulled_reference FROM docker_images WHERE tenant=${identity(tenant)} AND generation=${String(tenant.generation)} AND image_id=${imageId}`;
  const unused=!other.length&&!containers.some((container:{ImageID?:string})=>container.ImageID===imageId);
  if(!image.missing){
   // Untag only tenant-private tags; a digest reference is deleted only when this proxy's pull created it and nothing else uses the image.
   if(unused&&tags.length===owned.length&&owned.length>0&&(image.RepoDigests??[]).length===0)await this.engineJson('DELETE','/images/'+imageId);
   else{for(const tag of owned)await this.engineJson('DELETE','/images/'+tag+'?noprune=1');if(unused&&tags.length===owned.length&&row?.pulled_reference)await this.engineJson('DELETE','/images/'+row.pulled_reference);}
  }
  await this.options.db.sql`DELETE FROM docker_images WHERE tenant=${identity(tenant)} AND generation=${String(tenant.generation)} AND image_id=${imageId}`;
 }
 async removeTenant(tenant:DockerTenant){return this.serialized(tenant,async()=>{const key=identity(tenant),generation=String(tenant.generation);await this.options.db.sql`INSERT INTO docker_tenants(tenant,generation,kind,tenant_id,deleted_at) VALUES(${key},${generation},${tenant.kind},${tenant.id},now()) ON CONFLICT(tenant,generation) DO UPDATE SET deleted_at=COALESCE(docker_tenants.deleted_at,now())`;for(const container of await this.list(tenant,'containers')){const value=await this.owned(tenant,'containers',container.Id);await this.engineJson('DELETE',`/containers/${value.Id}?force=1&v=1`);await this.settleCompute(value.Id);}for(const kind of ['networks','volumes'] as const){const listed=await this.list(tenant,kind);for(const entry of kind==='volumes'?listed.Volumes??[]:listed){const value=await this.owned(tenant,kind,entry.Id??entry.Name);await this.engineJson('DELETE',`/${kind}/${kind==='volumes'?value.Name:value.Id}`);}}for(const image of await this.images(tenant))await this.removeImage(tenant,image.Id);await this.options.db.sql`DELETE FROM docker_images WHERE tenant=${key} AND generation=${generation}`;await this.options.db.sql`DELETE FROM docker_execs WHERE tenant=${key} AND generation=${generation}`;});}
 requestHandler(resolveTenant:(request:IncomingMessage)=>DockerTenant|Promise<DockerTenant>){return async(request:IncomingMessage,response:ServerResponse)=>{let tenant:DockerTenant;try{tenant=await resolveTenant(request);}catch{response.writeHead(403,{'content-type':'application/json'});response.end('{"message":"Docker identity required"}');return;}const result=await this.handle(tenant,request);
  // Docker clients (e.g. wait) require headers before the engine produces any body bytes.
  response.writeHead(result.statusCode,result.headers);response.flushHeaders();result.body.once('error',()=>response.destroy());response.once('close',()=>result.body.destroy());result.body.pipe(response);};}
 /** Transport-agnostic hijack for attach and exec start; `head` holds bytes already read after the request headers. */
 async upgrade(tenant:DockerTenant,request:IncomingMessage|{method?:string;url?:string;headers:IncomingHttpHeaders},socket:Duplex,head:Buffer){
  // Pause before any await: a flowing socket without a data listener drops request-body bytes.
  socket.pause();if('allowHalfOpen' in socket)socket.allowHalfOpen=true;
  try{
   const path=(request.url??'').replace(/^\/v1\.\d+(?=\/)/,''),match=/^\/(?:containers\/([^/?]+)\/attach|exec\/([a-f0-9]{64})\/start)(\?[A-Za-z0-9=&_.%-]*)?$/.exec(path);if(!match||request.method!=='POST')deny();
   const length=Number(request.headers['content-length']??0);if(!Number.isSafeInteger(length)||length<0||length>MAX_JSON)deny('Invalid upgrade body');
   // Node's parser keeps delivering a Content-Length body to the IncomingMessage even after 'upgrade', while later
   // bytes can also surface on the raw socket; accept whichever source supplies them, bounded by a short deadline.
   const source=request instanceof Readable?request:undefined,parsed:Buffer[]=[];
   if(source)for(let chunk=source.read();chunk!==null;chunk=source.read())parsed.push(Buffer.from(chunk));
   let buffered=Buffer.concat([head,...parsed]);
   while(buffered.length<length){
    const next=Promise.withResolvers<Buffer>(),timer=setTimeout(()=>next.reject(new AppError('docker_upgrade_body','Upgrade request body timed out',408)),10_000);
    const receive=(value:Buffer)=>next.resolve(Buffer.from(value)),end=()=>next.reject(new AppError('docker_upgrade_body','Upgrade body ended early',400));
    for(const stream of source?[source,socket]:[socket]){stream.once('data',receive);stream.once('error',next.reject);stream.resume();}socket.once('end',end);
    try{buffered=Buffer.concat([buffered,await next.promise]);}
    finally{clearTimeout(timer);for(const stream of source?[source,socket]:[socket]){stream.off('data',receive);stream.off('error',next.reject);stream.pause();}socket.off('end',end);}
   }
   const body=buffered.subarray(0,length),rest=buffered.subarray(length);
   await this.activate(tenant);const target=match[1]!==undefined?`/containers/${(await this.owned(tenant,'containers',decodeURIComponent(match[1]))).Id}/attach${match[3]??''}`:(await this.ownedExec(tenant,match[2]!),`/exec/${match[2]}/start`);
   const upstream=await this.engine.upgrade('POST',target,match[2]?execStartBody(body):body,{'content-type':'application/json'});
   socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');if(upstream.head.length)socket.write(upstream.head);if(rest.length)upstream.socket.write(rest);
   // The CLI half-closes stdin after sending it; keep the opposite direction open until Docker finishes output.
   // Destroying on the first close/end races output delivery and cancels the exec in the engine.
   if('allowHalfOpen' in upstream.socket)upstream.socket.allowHalfOpen=true;
   socket.once('error',()=>upstream.socket.destroy());upstream.socket.once('error',()=>socket.destroy());socket.once('close',()=>upstream.socket.destroy());
   socket.pipe(upstream.socket);upstream.socket.pipe(socket);socket.resume();
  }catch(error){const status=error instanceof AppError?error.status:502;socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);}
 }
 upgradeHandler(resolveTenant:(request:IncomingMessage)=>DockerTenant|Promise<DockerTenant>){return async(request:IncomingMessage,socket:Duplex,head:Buffer)=>{socket.pause();let tenant:DockerTenant;try{tenant=await resolveTenant(request);}catch{socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');return;}await this.upgrade(tenant,request,socket,head);};}
 async overview(){const rows=await this.options.db.sql`SELECT kind,tenant_id,generation FROM docker_tenants WHERE deleted_at IS NULL ORDER BY tenant`;const tenants=[];for(const row of rows){const tenant:DockerTenant={kind:row.kind,id:row.tenant_id,generation:row.generation};tenants.push({tenant,containers:await this.list(tenant,'containers'),images:await this.images(tenant),volumes:(await this.list(tenant,'volumes')).Volumes??[],networks:await this.list(tenant,'networks')});}const version=await this.engineJson('GET','/version');let disk;try{disk=await this.diskStatus();}catch{disk={freeBytes:null,vmBytes:null,hostBytes:null,reserveBytes:this.reserveBytes,ready:false};}return {version:version.Version,disk,tenants};}
}
