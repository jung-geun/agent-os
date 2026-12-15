import {lstat,open,realpath,unlink} from 'node:fs/promises';
import {constants} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createSecureContext} from 'node:tls';
import {isAbsolute,join} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {DockerEndpointInput,DockerEndpointHost,DockerEndpointName,DockerSshAuth,DockerTlsMaterial,type DockerEndpointList,type DockerEndpointRef,type DockerEndpointStage,type DockerEndpointSummary} from '@agent-os/contracts/docker-host';
import {resolveLocalDockerEndpoint} from '@agent-os/runtime/docker-context';
import {PrivateStore} from './config.ts';
import {SocketDockerEngine,SshDockerEngine,TcpDockerEngine,loopbackLiteral,type DockerRequester,type DockerTlsFiles} from './docker-engine.ts';

const REGISTRY='docker-endpoints.json',MAX_ENDPOINTS=16,MAX_PEM=65536;
const port=z.number().int().min(1).max(65535);
const base={id:z.uuid(),name:DockerEndpointName,createdAt:z.iso.datetime()};
/** Non-secret registry only. TLS material (inline PEM or file paths) lives in a separate 0600 PrivateStore entry. */
const StoredEndpoint=z.discriminatedUnion('kind',[
 z.object({...base,kind:z.literal('unix'),socketPath:z.string().min(1).max(4096)}).strict(),
 z.object({...base,kind:z.literal('context'),context:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)}).strict(),
 z.object({...base,kind:z.literal('tcp'),host:DockerEndpointHost,port,tls:z.boolean(),plaintextLoopbackApproved:z.boolean()}).strict(),
 // user/host/port of a server-linked record are a display snapshot; the connection always re-reads the registered SSH server.
 z.object({...base,kind:z.literal('ssh'),user:z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/).nullable(),host:DockerEndpointHost,port:port.nullable(),sshHostId:z.uuid().nullable().default(null),auth:DockerSshAuth.default('host-user'),alias:z.string().max(63).nullable().default(null)}).strict(),
]);
type StoredEndpoint=z.infer<typeof StoredEndpoint>;
const Registry=z.object({version:z.literal(1),selectedId:z.union([z.literal('local'),z.uuid()]),endpoints:z.array(StoredEndpoint).max(MAX_ENDPOINTS)}).strict();
type Registry=z.infer<typeof Registry>;
const TlsSecret=z.object({ca:DockerTlsMaterial,cert:DockerTlsMaterial,key:DockerTlsMaterial}).strict();
type TlsSecret=z.infer<typeof TlsSecret>;
const secretName=(id:string)=>'docker-endpoint-'+id+'-tls';
const invalid=(message:string,code='invalid_input')=>new AppError(code,message,422);

/** Socket must resolve to a real socket owned by the host user; resolution happens again on every connection. */
export async function ownedSocket(path:string):Promise<string>{
 if(!isAbsolute(path)||path.includes('\0'))throw invalid('Docker socket path must be absolute');
 let real:string;try{real=await realpath(path);}catch{throw new AppError('docker_endpoint_unreachable','Docker socket path does not exist',503);}
 const stat=await lstat(real);
 if(!stat.isSocket())throw invalid('Docker endpoint path is not a Unix socket');
 if(stat.uid!==process.getuid?.())throw new AppError('forbidden','Docker socket must be owned by the host user',403);
 return real;
}
async function materialBytes(material:z.infer<typeof DockerTlsMaterial>,key:boolean):Promise<string>{
 let text:string;
 if(material.source==='pem')text=material.pem;
 else{
  if(!isAbsolute(material.path)||material.path.includes('\0'))throw invalid('TLS file paths must be absolute');
  let file;try{file=await open(await realpath(material.path),constants.O_RDONLY|constants.O_NOFOLLOW);}catch{throw new AppError('docker_endpoint_unreachable','A TLS file is unavailable',503);}
  try{
   const stat=await file.stat();
   if(!stat.isFile()||stat.size>MAX_PEM)throw invalid('TLS files must be regular files under 64 KiB');
   if(stat.uid!==process.getuid?.()&&!(stat.uid===0&&!key))throw new AppError('forbidden','TLS files must be owned by the host user',403);
   if(key&&(stat.mode&0o077)!==0)throw new AppError('forbidden','The TLS client key file must not be group or world accessible',403);
   text=await file.readFile('utf8');
  }finally{await file.close();}
 }
 if(!text.includes('-----BEGIN ')||key&&!/PRIVATE KEY-----/.test(text))throw invalid('TLS material must be PEM encoded');
 return text;
}
async function tlsFiles(secret:TlsSecret):Promise<DockerTlsFiles>{
 const files={ca:await materialBytes(secret.ca,false),cert:await materialBytes(secret.cert,false),key:await materialBytes(secret.key,true)};
 try{createSecureContext(files);}catch{throw invalid('TLS CA, client certificate and key are invalid or do not match');}
 return files;
}
function target(endpoint:StoredEndpoint):string{
 switch(endpoint.kind){
  case 'unix':return 'unix://'+endpoint.socketPath;
  case 'context':return 'docker context '+endpoint.context;
  case 'tcp':return (endpoint.tls?'tcp+tls://':'tcp://')+(endpoint.host.includes(':')?'['+endpoint.host+']':endpoint.host)+':'+endpoint.port;
  case 'ssh':return 'ssh://'+(endpoint.user?endpoint.user+'@':'')+(endpoint.host.includes(':')?'['+endpoint.host+']':endpoint.host)+(endpoint.port?':'+endpoint.port:'')+(endpoint.alias?' · SSH 서버 '+endpoint.alias:'');
 }
}
export interface SelectedDockerEndpoint {ref:DockerEndpointRef;engine:DockerRequester|null}
/** Registered SSH servers (owned by SshHostService): pinned host keys, AgentOS identity and staged probes. */
export interface DockerSshHosts {
 describe(id:string):Promise<{alias:string;user:string;host:string;port:number}>;
 dockerDial(id:string,auth:DockerSshAuth):Promise<{args:string[];env:NodeJS.ProcessEnv}>;
 dockerProbe(id:string,auth:DockerSshAuth):Promise<DockerEndpointStage[]>;
}
export interface DockerEndpointRegistryOptions {connect?:(endpoint:StoredEndpoint,tls:(()=>Promise<DockerTlsFiles>)|null)=>DockerRequester;sshHosts?:DockerSshHosts}

/** Owner host-console engines only. Never consulted by the tenant proxy, compute admission or local runtime paths. */
export class DockerEndpointRegistry {
 private readonly store:PrivateStore;
 private chain:Promise<unknown>=Promise.resolve();
 private readonly engines=new Map<string,DockerRequester>();
 constructor(readonly privateDir:string,readonly options:DockerEndpointRegistryOptions={}){this.store=new PrivateStore(privateDir);}
 private serial<T>(work:()=>Promise<T>):Promise<T>{const next=this.chain.then(work,work);this.chain=next.catch(()=>{});return next;}
 private async read():Promise<Registry>{const text=await this.store.get(REGISTRY);if(text===undefined)return {version:1,selectedId:'local',endpoints:[]};return Registry.parse(JSON.parse(text));}
 private async write(value:Registry){await this.store.set(REGISTRY,JSON.stringify(Registry.parse(value),null,2));}
 private async removeSecret(id:string){
  const path=join(this.privateDir,secretName(id));
  try{const stat=await lstat(path);if(!stat.isFile()||stat.uid!==process.getuid?.())throw new AppError('forbidden','Endpoint secret must be an owner file',403);await unlink(path);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 }
 private summary(endpoint:StoredEndpoint|null,selectedId:string,context?:string):DockerEndpointSummary{
  if(!endpoint)return {id:'local',name:'local',kind:'local',isDefault:true,target:context?'docker context '+context:'AgentOS 기본 로컬 엔진',tls:null,selected:selectedId==='local',createdAt:null,sshHostId:null,auth:null};
  return {id:endpoint.id,name:endpoint.name,kind:endpoint.kind,isDefault:false,target:target(endpoint),tls:endpoint.kind==='tcp'?endpoint.tls:null,selected:selectedId===endpoint.id,createdAt:endpoint.createdAt,sshHostId:endpoint.kind==='ssh'?endpoint.sshHostId:null,auth:endpoint.kind==='ssh'?endpoint.auth:null};
 }
 async list(context?:string):Promise<DockerEndpointList>{
  const registry=await this.read();
  return {selectedId:registry.selectedId,endpoints:[this.summary(null,registry.selectedId,context),...registry.endpoints.map(endpoint=>this.summary(endpoint,registry.selectedId))]};
 }
 async add(input:unknown):Promise<DockerEndpointSummary>{
  const parsed=DockerEndpointInput.safeParse(input);if(!parsed.success)throw invalid('A valid Docker endpoint name and connection are required');
  const value=parsed.data,id=randomUUID(),createdAt=new Date().toISOString();let endpoint:StoredEndpoint,secret:TlsSecret|null=null;
  switch(value.kind){
   case 'unix':await ownedSocket(value.socketPath);endpoint={id,name:value.name,createdAt,kind:'unix',socketPath:value.socketPath};break;
   case 'context':await ownedSocket((await resolveLocalDockerEndpoint(value.context)).socketPath);endpoint={id,name:value.name,createdAt,kind:'context',context:value.context};break;
   case 'tcp':
    if(!value.tls&&!(loopbackLiteral(value.host)&&value.allowPlaintextLoopback))throw invalid('Plaintext Docker TCP is refused unless the host is a loopback literal and plaintext is explicitly approved','docker_endpoint_plaintext_refused');
    if(value.tls){secret=TlsSecret.parse(value.tls);await tlsFiles(secret);}
    endpoint={id,name:value.name,createdAt,kind:'tcp',host:value.host,port:value.port,tls:!!value.tls,plaintextLoopbackApproved:!value.tls};break;
   case 'ssh':
    if(value.sshHostId){const host=await this.sshHosts().describe(value.sshHostId);endpoint={id,name:value.name,createdAt,kind:'ssh',user:host.user,host:host.host,port:host.port,sshHostId:value.sshHostId,auth:value.auth,alias:host.alias};}
    else endpoint={id,name:value.name,createdAt,kind:'ssh',user:value.user,host:value.host!,port:value.port,sshHostId:null,auth:'host-user',alias:null};
    break;
  }
  return this.serial(async()=>{
   const registry=await this.read();
   if(registry.endpoints.length>=MAX_ENDPOINTS)throw new AppError('docker_endpoint_limit','At most 16 external Docker endpoints can be registered',409);
   if(registry.endpoints.some(item=>item.name===endpoint.name))throw new AppError('docker_endpoint_exists','A Docker endpoint with this name already exists',409);
   if(secret)await this.store.set(secretName(id),JSON.stringify(secret));
   try{await this.write({...registry,endpoints:[...registry.endpoints,endpoint]});}catch(error){if(secret)await this.removeSecret(id).catch(()=>{});throw error;}
   return this.summary(endpoint,registry.selectedId);
  });
 }
 async remove(id:string):Promise<DockerEndpointList>{
  return this.serial(async()=>{
   const registry=await this.read();if(!registry.endpoints.some(item=>item.id===id))throw new AppError('not_found','Docker endpoint not found',404);
   await this.write({...registry,selectedId:registry.selectedId===id?'local':registry.selectedId,endpoints:registry.endpoints.filter(item=>item.id!==id)});
   this.release(id);await this.removeSecret(id);return this.list();
  });
 }
 async select(id:string):Promise<DockerEndpointList>{
  return this.serial(async()=>{
   const registry=await this.read();if(id!=='local'&&!registry.endpoints.some(item=>item.id===id))throw new AppError('not_found','Docker endpoint not found',404);
   await this.write({...registry,selectedId:id as Registry['selectedId']});
   // Pooled sessions (ssh children, TLS sockets) of deselected engines are closed, not left idling.
   for(const engineId of [...this.engines.keys()])if(engineId!==id)this.release(engineId);
   return this.list();
  });
 }
 private sshHosts(){if(!this.options.sshHosts)throw new AppError('docker_endpoints_unavailable','Registered SSH servers are not available to the Docker console',503);return this.options.sshHosts;}
 /** Pre-API diagnostics for endpoints that have them (registered SSH servers); empty for every other kind. */
 async probe(id:string):Promise<DockerEndpointStage[]>{
  if(id==='local')return [];
  const endpoint=(await this.read()).endpoints.find(item=>item.id===id);if(!endpoint)throw new AppError('not_found','Docker endpoint not found',404);
  if(endpoint.kind!=='ssh'||!endpoint.sshHostId)return [];
  try{return await this.sshHosts().dockerProbe(endpoint.sshHostId,endpoint.auth);}
  catch(error){return [{id:'ssh',state:'failed',detail:error instanceof AppError?error.message:'SSH 서버 정보를 확인하지 못했습니다.'},{id:'docker',state:'skipped',detail:'SSH 단계 실패로 건너뜀'}];}
 }
 private release(id:string){this.engines.get(id)?.close?.();this.engines.delete(id);}
 private engineFor(endpoint:StoredEndpoint):DockerRequester{
  const tls=endpoint.kind==='tcp'&&endpoint.tls?async()=>{const raw=await this.store.get(secretName(endpoint.id));if(raw===undefined)throw new AppError('docker_endpoint_unreachable','TLS material for this endpoint is missing',503);return tlsFiles(TlsSecret.parse(JSON.parse(raw)));}:null;
  if(this.options.connect)return this.options.connect(endpoint,tls);
  switch(endpoint.kind){
   case 'unix':return new SocketDockerEngine(()=>ownedSocket(endpoint.socketPath));
   case 'context':return new SocketDockerEngine(async()=>ownedSocket((await resolveLocalDockerEndpoint(endpoint.context)).socketPath));
   case 'tcp':if(!tls&&!endpoint.plaintextLoopbackApproved)throw new AppError('docker_endpoint_plaintext_refused','Plaintext Docker TCP was not approved',422);return new TcpDockerEngine({host:endpoint.host,port:endpoint.port},tls);
   case 'ssh':{
    const {sshHostId,auth}=endpoint;
    if(!sshHostId)return new SshDockerEngine({user:endpoint.user,host:endpoint.host,port:endpoint.port});
    const hosts=this.sshHosts();return new SshDockerEngine(()=>hosts.dockerDial(sshHostId,auth));
   }
  }
 }
 /** `engine:null` means the AgentOS local default engine owned by the tenant proxy. */
 async resolve(id?:string):Promise<SelectedDockerEndpoint>{
  const registry=await this.read(),selected=id??registry.selectedId;
  if(selected==='local')return {ref:{id:'local',name:'local',kind:'local',isDefault:true},engine:null};
  const endpoint=registry.endpoints.find(item=>item.id===selected);if(!endpoint)throw new AppError('not_found','Docker endpoint not found',404);
  // Endpoints are immutable once registered, so one pooled engine per endpoint is reused across requests.
  let engine=this.engines.get(endpoint.id);if(!engine){engine=this.engineFor(endpoint);this.engines.set(endpoint.id,engine);}
  return {ref:{id:endpoint.id,name:endpoint.name,kind:endpoint.kind,isDefault:false},engine};
 }
}
