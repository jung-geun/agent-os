import {discoveryDates} from './remote-vm-common.ts';
import {googleServices,inspectGoogle,searchGoogle} from './cloud-resource-google.ts';
import {createPrivateKey,randomBytes,sign} from 'node:crypto';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {RemoteVmImageChoice,RemoteVmNetworkChoice,RemoteVmSizeChoice,RemoteVmState} from '@agent-os/contracts/remote-vm';
import {cloudChildName,sshCidrsOf,type CloudFloatingAttached,type CloudFloatingDetached,checkedBaseUrl,cleanCloudText,cloudRequest,delay,gcpLabel,ipOrNull,joinUrl,lastSegment,parseJson,tagValue,type CloudCreateSpec,type CloudCreated,type CloudDriver,type CloudVm,type Fetcher} from './remote-vm-common.ts';

/*
 * Google Compute Engine v1 REST with a service-account key: a self-signed RS256 JWT is exchanged for an access token (no SDK).
 * Sources:
 *   Service account OAuth (JWT bearer, claims iss/scope/aud/iat/exp): https://developers.google.com/identity/protocols/oauth2/service-account#httprest
 *   Compute scope:                         https://cloud.google.com/compute/docs/api/how-tos/authorization
 *   instances (aggregatedList, get, insert, start, stop, reset, delete, setMetadata): https://cloud.google.com/compute/docs/reference/rest/v1/instances
 *   instances.getSerialPortOutput:         https://cloud.google.com/compute/docs/reference/rest/v1/instances/getSerialPortOutput
 *   images.getFromFamily:                  https://cloud.google.com/compute/docs/reference/rest/v1/images/getFromFamily
 *   firewalls.insert / delete:             https://cloud.google.com/compute/docs/reference/rest/v1/firewalls
 *   networks.list:                         https://cloud.google.com/compute/docs/reference/rest/v1/networks/list
 *   zoneOperations / globalOperations get: https://cloud.google.com/compute/docs/reference/rest/v1/zoneOperations/get
 *   Public image families (ubuntu-os-cloud, debian-cloud): https://cloud.google.com/compute/docs/images/os-details
 *   SSH keys in metadata (ssh-keys "user:key"): https://cloud.google.com/compute/docs/connect/add-ssh-keys#metadata
 */

export const GCP_TOKEN_URL='https://oauth2.googleapis.com/token';
export const GCP_COMPUTE_URL='https://compute.googleapis.com/compute/v1';
export const GCP_SCOPE='https://www.googleapis.com/auth/compute';
export const ServiceAccountKey=z.object({
 type:z.literal('service_account'),project_id:z.string().optional(),private_key_id:z.string().optional(),
 private_key:z.string().min(100).max(16384).refine(value=>value.includes('PRIVATE KEY-----')),
 client_email:z.string().regex(/^[A-Za-z0-9._%+-]{1,128}@[A-Za-z0-9.-]{1,253}$/),
 token_uri:z.string().optional(),
}).passthrough();
export type ServiceAccountKey=z.infer<typeof ServiceAccountKey>;
/** Parses the JSON key without ever putting its text in an error. */
export function parseServiceAccountKey(text:string):ServiceAccountKey{
 let value:unknown;try{value=JSON.parse(text);}catch{throw new AppError('invalid_input','서비스 계정 키가 JSON 형식이 아닙니다',422);}
 const parsed=ServiceAccountKey.safeParse(value);
 if(!parsed.success)throw new AppError('invalid_input','서비스 계정 JSON 키(type service_account, client_email, private_key)가 아닙니다',422);
 try{createPrivateKey(parsed.data.private_key);}catch{throw new AppError('invalid_input','서비스 계정 키의 private_key를 읽지 못했습니다',422);}
 return parsed.data;
}
const b64url=(data:string|Buffer)=>Buffer.from(data).toString('base64url');
/** RS256 JWT assertion for the token endpoint (header.claims.signature). */
export function serviceAccountAssertion(key:ServiceAccountKey,audience:string,nowSeconds:number,scope=GCP_SCOPE):string{
 const header=b64url(JSON.stringify({alg:'RS256',typ:'JWT',...key.private_key_id?{kid:key.private_key_id}:{}}));
 const claims=b64url(JSON.stringify({iss:key.client_email,scope,aud:audience,iat:nowSeconds,exp:nowSeconds+3600}));
 const signature=sign('RSA-SHA256',Buffer.from(header+'.'+claims),createPrivateKey(key.private_key));
 return header+'.'+claims+'.'+b64url(signature);
}

export interface GcpConfig {project:string;zone:string;key:ServiceAccountKey}
export interface GcpDriverOptions {fetch?:Fetcher;tokenUrl?:string;computeUrl?:string;allowInsecureLoopback?:boolean;now?:()=>number;pollMs?:number;waitMs?:number}
const stateMap:Record<string,RemoteVmState>={PROVISIONING:'pending',STAGING:'pending',RUNNING:'running',STOPPING:'stopping',SUSPENDING:'stopping',SUSPENDED:'stopped',STOPPED:'stopped',TERMINATED:'stopped',REPAIRING:'pending'};
const GCP_SIZES:RemoteVmSizeChoice[]=[
 {id:'e2-micro',description:'2 vCPU(공유) · 1 GB',vcpus:2,memoryMiB:1024},{id:'e2-small',description:'2 vCPU(공유) · 2 GB',vcpus:2,memoryMiB:2048},
 {id:'e2-medium',description:'2 vCPU(공유) · 4 GB',vcpus:2,memoryMiB:4096},{id:'e2-standard-2',description:'2 vCPU · 8 GB',vcpus:2,memoryMiB:8192},
 {id:'e2-standard-4',description:'4 vCPU · 16 GB',vcpus:4,memoryMiB:16384},{id:'n2-standard-2',description:'2 vCPU · 8 GB (N2)',vcpus:2,memoryMiB:8192},
 {id:'t2a-standard-1',description:'1 vCPU · 4 GB (Arm, arm64 이미지 필요)',vcpus:1,memoryMiB:4096},
];
const FAMILIES=[
 {project:'ubuntu-os-cloud',family:'ubuntu-2404-lts-amd64',label:'Ubuntu 24.04 LTS (amd64)'},
 {project:'ubuntu-os-cloud',family:'ubuntu-2404-lts-arm64',label:'Ubuntu 24.04 LTS (arm64)'},
 {project:'ubuntu-os-cloud',family:'ubuntu-2204-lts',label:'Ubuntu 22.04 LTS'},
 {project:'debian-cloud',family:'debian-12',label:'Debian 12'},
];
const NAME=/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IMAGE=/^(?:https:\/\/(?:www|compute)\.googleapis\.com\/compute\/v1\/)?(projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/global\/images\/(?:family\/)?[a-z]([-a-z0-9]{0,61}[a-z0-9])?)$/;
/** GCP VM ids are "zone:name" so that the aggregated list can show every zone. */
export function gcpVmId(zone:string,name:string){return zone+':'+name;}
function splitId(id:string){const match=/^([a-z]+-[a-z]+\d+-[a-z]):([a-z]([a-z0-9-]{0,61}[a-z0-9])?)$/.exec(id);if(!match)throw new AppError('invalid_input','GCP VM ID는 zone:이름 형식이어야 합니다',422);return {zone:match[1]!,name:match[2]!};}
interface Operation {name?:string;status?:string;zone?:string;error?:{errors?:{code?:string;message?:string}[]};targetId?:string}

export class GcpDriver implements CloudDriver{
 private readonly pages=new Map<string,string>();
 readonly defaultDiskGb=20;
 private tokens=new Map<string,{value:string;expires:number}>();
 private readonly tokenUrl:string;private readonly computeUrl:string;
 constructor(private readonly config:GcpConfig,private readonly options:GcpDriverOptions={}){
  const insecure=options.allowInsecureLoopback===true;
  this.tokenUrl=checkedBaseUrl(options.tokenUrl??GCP_TOKEN_URL,insecure,'Google OAuth').toString();
  this.computeUrl=checkedBaseUrl(options.computeUrl??GCP_COMPUTE_URL,insecure,'Compute Engine API').toString().replace(/\/+$/,'');
 }
 private now(){return this.options.now?.()??Date.now();}
 containsSecret(text:string){return this.secrets.some(s=>s.length>=4&&text.includes(s));}
 private get secrets(){return [this.config.key.private_key,...Array.from(this.tokens.values(),v=>v.value)];}
 private async accessToken(scope=GCP_SCOPE):Promise<string>{
  const cached=this.tokens.get(scope);if(cached&&cached.expires-60_000>this.now())return cached.value;
  // The key file's token_uri is ignored: the assertion and the key only ever go to Google's token endpoint (or the test double).
  const assertion=serviceAccountAssertion(this.config.key,GCP_TOKEN_URL,Math.floor(this.now()/1000),scope);
  const response=await cloudRequest(this.tokenUrl,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}).toString()},{fetch:this.options.fetch});
  const body=parseJson(response.text) as {access_token?:unknown;expires_in?:unknown;error?:unknown;error_description?:unknown};
  if(response.status>=400||typeof body.access_token!=='string')throw new AppError('remote_vm_auth_failed','Google 서비스 계정 인증 실패: '+cleanCloudText(String(body.error_description??body.error??response.status),this.secrets),401);
  this.tokens.set(scope,{value:body.access_token,expires:this.now()+Math.max(60,Number(body.expires_in)||3600)*1000});
  return body.access_token;
 }
 private async api(method:string,path:string,body?:unknown):Promise<unknown>{
  const token=await this.accessToken();
  const response=await cloudRequest(joinUrl(this.computeUrl,path),{method,headers:{authorization:'Bearer '+token,...body===undefined?{}:{'content-type':'application/json'}},...body===undefined?{}:{body:JSON.stringify(body)}},{fetch:this.options.fetch});
  const value=parseJson(response.text) as {error?:{code?:number;message?:string;errors?:{reason?:string}[]}};
  if(response.status>=400){
   const reason=value.error?.errors?.[0]?.reason??'',message=cleanCloudText(value.error?.message??'',this.secrets);
   if(response.status===401)this.tokens.delete(GCP_SCOPE);
   if(response.status===404&&(value.error?.code!==404||reason!=='notFound'&&(value.error as {status?:string}).status!=='NOT_FOUND'))throw new AppError('remote_vm_bad_response','GCP 리소스 부재를 확인하지 못했습니다',502);
   throw new AppError(response.status===401||response.status===403?'remote_vm_auth_failed':response.status===404?'not_found':'remote_vm_cloud_error','GCP '+response.status+(reason?' '+reason:'')+(message?': '+message:''),response.status===401||response.status===403?401:response.status===404?404:502,false,{cloudCode:reason||String(response.status)});
  }
  return value;
 }
 private get project(){return encodeURIComponent(this.config.project);}
 private vm(raw:Record<string,unknown>,zoneHint=''):CloudVm{
  const zone=lastSegment(raw.zone)||zoneHint,nic=(raw.networkInterfaces as {networkIP?:string;accessConfigs?:{natIP?:string}[]}[]|undefined)?.[0];
  const disk=(raw.disks as {boot?:boolean;licenses?:string[]}[]|undefined)?.find(item=>item.boot)??(raw.disks as {licenses?:string[]}[]|undefined)?.[0];
  const labels={...(raw.labels??{}) as Record<string,string>},status=String(raw.status??'');
  for(const m of (raw.metadata as {items?:{key:string;value:string}[]}|undefined)?.items??[]){if(['created','removal','purpose'].includes(m.key))labels[m.key]=m.value;}
  return {id:gcpVmId(zone,String(raw.name)),name:String(raw.name),state:stateMap[status]??'unknown',rawState:status,publicIp:ipOrNull(nic?.accessConfigs?.[0]?.natIP),privateIp:ipOrNull(nic?.networkIP),
   size:lastSegment(raw.machineType),location:zone,image:lastSegment(disk?.licenses?.[0])||'',launchedAt:typeof raw.lastStartTimestamp==='string'?raw.lastStartTimestamp:typeof raw.creationTimestamp==='string'?raw.creationTimestamp:null,tags:labels};
 }
 /** Waits for a zone or global operation; returns early (still running) after waitMs. */
 private async wait(operation:Operation){
  const deadline=this.now()+(this.options.waitMs??120_000);let current=operation;
  while(current.status!=='DONE'&&this.now()<deadline&&current.name){
   await delay(this.options.pollMs??2000);
   current=await this.api('GET',current.zone?'projects/'+this.project+'/zones/'+lastSegment(current.zone)+'/operations/'+encodeURIComponent(current.name):'projects/'+this.project+'/global/operations/'+encodeURIComponent(current.name)) as Operation;
  }
  const failure=current.error?.errors?.[0];
  if(failure)throw new AppError('remote_vm_cloud_error','GCP 작업 실패 '+(failure.code??'')+': '+cleanCloudText(failure.message??'',this.secrets),502,false,{cloudCode:failure.code});
  return current;
 }
 async resourceScope(){return {source:this.options.computeUrl??'https://compute.googleapis.com',user:this.config.key.client_email,project:this.config.project,region:this.config.zone};}
 async test(){await this.api('GET','projects/'+this.project+'/zones/'+this.config.zone+'/instances?maxResults=1');return 'Compute Engine '+this.config.project+' / '+this.config.zone+' 인증 확인 ('+this.config.key.client_email+')';}
 async list(){return (await this.inventory()).vms;}
 async inventory(advance=false){
  const cursor=advance?this.pages.get('instances')??'':'';if(advance)this.pages.delete('instances');
  const out:CloudVm[]=[];let token=cursor,complete=!cursor;
  for(let page=0;page<(advance?1:10);page++){
   const value=await this.api('GET','projects/'+this.project+'/aggregated/instances?maxResults=500&returnPartialSuccess=true'+(token?'&pageToken='+encodeURIComponent(token):'')) as {items?:Record<string,{instances?:Record<string,unknown>[];warning?:{code?:string}}> ;unreachables?:string[];nextPageToken?:string};
   if(!value.items||value.unreachables?.length||Object.values(value.items).some(e=>e.warning&&e.warning.code!=='NO_RESULTS_ON_PAGE'))complete=false;
   for(const [scope,entry] of Object.entries(value.items??{}))for(const raw of entry.instances??[])out.push(this.vm(raw,lastSegment(scope)));
   token=value.nextPageToken??'';if(!token)break;
  }
  if(advance&&token)this.pages.set('instances',token);return {vms:out,complete:complete&&!token};
 }
 private instancePath(id:string){const {zone,name}=splitId(id);return 'projects/'+this.project+'/zones/'+zone+'/instances/'+name;}
 async plannedInstance(name:string,ledger:string){if(!NAME.test(name))return undefined;
  try{const vm=await this.get(gcpVmId(this.config.zone,name));return vm.tags.ledger===ledger?vm:undefined;}catch(e){if(e instanceof AppError&&e.code==='not_found')return null;throw e;}
 }
 async get(id:string){const vm=this.vm(await this.api('GET',this.instancePath(id)) as Record<string,unknown>);if(vm.id!==id)throw new AppError('remote_vm_bad_response','GCP 인스턴스 조회 응답을 확인할 수 없습니다',502);return vm;}
 async power(id:string,action:'start'|'stop'|'reboot'){await this.api('POST',this.instancePath(id)+'/'+(action==='reboot'?'reset':action));}
 async remove(id:string,extras:Record<string,string>){
  await this.api('DELETE',this.instancePath(id));
  if(extras.firewall&&NAME.test(extras.firewall))await this.api('DELETE','projects/'+this.project+'/global/firewalls/'+extras.firewall).catch(()=>undefined);
 }
 async images():Promise<RemoteVmImageChoice[]>{
  const out:RemoteVmImageChoice[]=[];
  for(const family of FAMILIES){
   try{const image=await this.api('GET','projects/'+family.project+'/global/images/family/'+family.family) as {name?:string;description?:string};
    if(image.name&&NAME.test(image.name))out.push({id:'projects/'+family.project+'/global/images/'+image.name,name:family.label,description:image.name+(image.description?' · '+cleanCloudText(image.description,[],120):''),defaultUser:'agentos'});}
   catch(error){if(!(error instanceof AppError&&error.code==='not_found'))throw error;}
  }
  return out;
 }
 async sizes(){return GCP_SIZES;}
 async networks():Promise<RemoteVmNetworkChoice[]>{
  const value=await this.api('GET','projects/'+this.project+'/global/networks') as {items?:{name?:string}[]};
  return (value.items??[]).filter(item=>item.name&&NAME.test(item.name)).map(item=>({id:item.name!,name:item.name!}));
 }
 async create(spec:CloudCreateSpec):Promise<CloudCreated>{
  const image=IMAGE.exec(spec.image)?.[1];if(!image)throw new AppError('invalid_input','GCP 이미지는 projects/<프로젝트>/global/images/<이름> 형식이어야 합니다',422);
  const network=spec.network??'default';if(!NAME.test(network))throw new AppError('invalid_input','GCP 네트워크 이름 형식이 아닙니다',422);
  const tag=(spec.name.startsWith('tarsus-')?spec.name+'-ssh':'agentos-ssh-'+spec.name).slice(0,50).replace(/-+$/,'')+'-'+randomBytes(3).toString('hex'),zone=this.config.zone;
  const firewall=await spec.planChild?.('security_group',tag);
  await this.wait(await this.api('POST','projects/'+this.project+'/global/firewalls',{name:tag,network:'global/networks/'+network,direction:'INGRESS',priority:1000,description:firewall?.description??'AgentOS: SSH from '+sshCidrsOf(spec).join(', ')+' only',allowed:[{IPProtocol:'tcp',ports:['22']}],sourceRanges:sshCidrsOf(spec),targetTags:[tag]}) as Operation);
  try{
   await firewall?.created(tag);
   const diskName=spec.name, disk=await spec.planChild?.('volume',diskName);
   // Labels allow only [a-z0-9_-]: the markers go there as agentos-created-by etc.; free text (the reason) only into metadata.
   const tags=Object.entries(spec.tags??{}).slice(0,10),labels:Record<string,string>={agentos:'managed'};
   for(const [key,value] of tags){const name=gcpLabel(key.replace(/([a-z])([A-Z])/g,'$1-$2').replace(/\./g,'-')),label=gcpLabel(value);if(name&&label&&!/reason/i.test(key))labels[name]=label;}
   const metadata=[{key:'ssh-keys',value:spec.loginUser+':'+spec.publicKey},...spec.userData?[{key:'user-data',value:spec.userData}]:[],
    ...tags.map(([key,value])=>({key:key.replace(/([a-z])([A-Z])/g,'$1-$2').replace(/[^A-Za-z0-9_-]+/g,'-').toLowerCase().slice(0,128),value:tagValue(value,250)}))];
   const access=await spec.planChild?.('floating_ip',cloudChildName(spec.name,'-ip')),nic=await spec.planChild?.('port',cloudChildName(spec.name,'-nic'));
   if(access)metadata.push({key:'agentos-public-ip',value:access.description});if(nic)metadata.push({key:'agentos-nic',value:nic.description});
   const operation=await this.api('POST','projects/'+this.project+'/zones/'+zone+'/instances',{
    name:spec.name,description:spec.description,machineType:'zones/'+zone+'/machineTypes/'+spec.size,labels,tags:{items:[tag]},
    disks:[{boot:true,autoDelete:true,initializeParams:{diskName,description:disk?.description,labels:disk?{ledger:disk.id,environment:disk.tags.environment}:undefined,sourceImage:image,diskSizeGb:String(spec.diskGb??this.defaultDiskGb)}}],
    networkInterfaces:[{network:'global/networks/'+network,accessConfigs:[{type:'ONE_TO_ONE_NAT',name:access?.name??'External NAT'}]}],
    metadata:{items:metadata},
   }) as Operation;
   await this.wait(operation);const parent=gcpVmId(zone,spec.name);await disk?.created(zone+':'+diskName);await nic?.created(parent+'/nic0');if(access)await access.created(parent+'/'+access.name);
  }catch(error){await this.api('DELETE','projects/'+this.project+'/global/firewalls/'+tag).catch(()=>undefined);throw error;}
  return {vm:await this.get(gcpVmId(zone,spec.name)),network,extras:{firewall:tag}};
 }
 /* ---------- external IP (access config; ephemeral, goes away with the VM) ---------- */
 async attachFloatingIp(id:string,options:{planAddress?:()=>Promise<import('./cloud-resources.ts').ResourceTicket>}={}):Promise<CloudFloatingAttached>{
  const raw=await this.api('GET',this.instancePath(id)) as {metadata?:{fingerprint?:string;items?:{key:string;value:string}[]};networkInterfaces?:{name?:string;accessConfigs?:{natIP?:string}[]}[]},nic=raw.networkInterfaces?.[0];
  if(!nic)throw new AppError('remote_vm_conflict','VM의 네트워크 인터페이스를 찾지 못했습니다',409);
  if(nic.accessConfigs?.length)throw new AppError('remote_vm_conflict','이 VM에는 이미 외부 IP가 있습니다',409);
  const nicName=nic.name&&NAME.test(nic.name)?nic.name:'nic0';
  const ticket=await options.planAddress?.();
  if(ticket){
   if(!raw.metadata?.fingerprint)throw new AppError('remote_vm_conflict','기존 메타데이터의 변경 확인값이 없어 외부 IP를 할당하지 않았습니다',409);
   const items=(raw.metadata.items??[]).filter(i=>i.key!=='agentos-public-ip');items.push({key:'agentos-public-ip',value:ticket.description});
   await this.wait(await this.api('POST',this.instancePath(id)+'/setMetadata',{fingerprint:raw.metadata.fingerprint,items}) as Operation);
  }
  await this.wait(await this.api('POST',this.instancePath(id)+'/addAccessConfig?networkInterface='+nicName,{type:'ONE_TO_ONE_NAT',name:ticket?.name??'External NAT'}) as Operation);
  const address=(await this.get(id)).publicIp;if(!address)throw new AppError('remote_vm_bad_response','외부 IP를 확인하지 못했습니다',502);
  await ticket?.created(id+'/'+ticket.name);return {address,providerId:ticket?id+'/'+ticket.name:undefined,allocated:true,extras:{}};
 }
 async detachFloatingIp(id:string):Promise<CloudFloatingDetached>{
  const raw=await this.api('GET',this.instancePath(id)) as {networkInterfaces?:{name?:string;accessConfigs?:{name?:string;natIP?:string}[]}[]},nic=raw.networkInterfaces?.[0],config=nic?.accessConfigs?.[0];
  if(!nic||!config)throw new AppError('invalid_input','이 VM에는 외부 IP(access config)가 없습니다',422);
  const nicName=nic.name&&NAME.test(nic.name)?nic.name:'nic0';
  await this.wait(await this.api('POST',this.instancePath(id)+'/deleteAccessConfig?accessConfig='+encodeURIComponent(config.name??'External NAT')+'&networkInterface='+nicName) as Operation);
  return {address:config.natIP??null,released:true,releasedIds:[id+'/'+(config.name??'External NAT')],clearExtras:[]};
 }
 /* ---------- SSH sources (firewall rule) ---------- */
 private firewallName(extras:Record<string,string>){const name=extras.firewall;if(!name||!NAME.test(name))throw new AppError('invalid_input','이 VM에는 AgentOS가 만든 방화벽 규칙이 없습니다',422);return name;}
 async sshCidrs(extras:Record<string,string>){
  const value=await this.api('GET','projects/'+this.project+'/global/firewalls/'+this.firewallName(extras)) as {sourceRanges?:string[]};
  return [...value.sourceRanges??[]];
 }
 async updateSshAccess(extras:Record<string,string>,cidrs:string[],mode:'add'|'replace'){
  const name=this.firewallName(extras),before=await this.sshCidrs(extras),after=mode==='replace'?[...cidrs]:[...new Set([...before,...cidrs])];
  if(after.join()!==before.join())await this.wait(await this.api('PATCH','projects/'+this.project+'/global/firewalls/'+name,{sourceRanges:after}) as Operation);
  return {before,after};
 }
 /** Provider IDs are names within this project's collection (zone:name for VM disks). */
 private assetPaths(){const region='regions/'+this.config.zone.slice(0,-2)+'/';return {
  security_group:'global/firewalls',volume:'zones/'+this.config.zone+'/disks',snapshot:'global/snapshots',image:'global/images',network:'global/networks',
  subnet:region+'subnetworks',router:region+'routers',floating_ip:region+'addresses',load_balancer:region+'forwardingRules',
 } as const;}
 async discoverChildren(){
  const out:import('./remote-vm-common.ts').DiscoveredChild[]=[];
  const paths=this.assetPaths();for(const kind of Object.keys(paths) as (keyof typeof paths)[]){const path=paths[kind];
   const cursor=this.pages.get(path);this.pages.delete(path);
   try{const data=await this.api('GET','projects/'+this.project+'/'+path+'?maxResults=500'+(cursor?'&pageToken='+encodeURIComponent(cursor):'')) as {items?:{name:string;description?:string}[];nextPageToken?:string};if(data.nextPageToken)this.pages.set(path,data.nextPageToken);
    for(const item of data.items??[]){const match=/^AgentOS \(Tarsus\); (for testing|production); ledger=([0-9a-f-]{36});/.exec(item.description??'');if(!match||!NAME.test(item.name))continue;
     out.push({...discoveryDates(undefined,item.description),kind,id:kind==='volume'?this.config.zone+':'+item.name:item.name,name:item.name,ledger:match[2],test:match[1]==='for testing'});}
   }catch{/* Reading one kind can be forbidden independently. */}
  }
  const cursor=this.pages.get('assets');this.pages.delete('assets');try{const page=await searchGoogle(this.config.project,this.config.zone,cursor,url=>this.metadataGet(url,'cloud-platform'));out.push(...page.items);if(page.next)this.pages.set('assets',page.next);}catch{/* Optional Cloud Asset Viewer permission. */}
  return out;
 }
 private async metadataGet(url:string,scopeName:string){
  // Keep metadata GET tokens separate from Compute mutations. An endpoint override also isolates all service reads in tests.
  const scope='https://www.googleapis.com/auth/'+scopeName,target=new URL(url);
  const endpoint=this.options.computeUrl?joinUrl(this.computeUrl,'services/'+target.hostname+target.pathname+target.search):url;
  const r=await cloudRequest(endpoint,{method:'GET',headers:{authorization:'Bearer '+await this.accessToken(scope)}},{fetch:this.options.fetch});
  if(r.status===401)this.tokens.delete(scope);return r;
 }
 async inspectChild(q:import('./remote-vm-common.ts').ChildLookup){
  if(googleServices.has(q.kind))return inspectGoogle(q,this.config.project,this.config.zone,url=>this.metadataGet(url,q.kind==='domain'?'ndev.clouddns.readonly':q.kind==='bucket'||q.kind==='project'?'cloud-platform.read-only':'cloud-platform'));
  if(q.kind==='port'||q.kind==='floating_ip'&&(q.providerId?.includes('/')||!q.providerId&&q.parentProviderId)){
   const [parent,member]=q.providerId?.split('/')??[],id=parent??q.parentProviderId;if(!id)return undefined;
   const wanted=member??(q.kind==='port'?'nic0':q.name);
   try{const raw=await this.api('GET',this.instancePath(id)) as {networkInterfaces?:{name:string;accessConfigs?:{name:string}[]}[]};if(!raw.networkInterfaces)return undefined;
    const found=raw.networkInterfaces.some(n=>q.kind==='port'?n.name===wanted:n.accessConfigs?.some(a=>a.name===wanted));
    return found?{id:id+'/'+wanted}:q.providerId?null:undefined;
   }catch(e){if(q.providerId&&e instanceof AppError&&e.code==='not_found')return null;throw e;}
  }
  const paths=this.assetPaths();if(!Object.hasOwn(paths,q.kind))return undefined;
  const disk=q.kind==='volume'&&q.providerId?splitId(q.providerId):undefined;
  if(disk&&disk.zone!==this.config.zone)return undefined;
  const name=disk?.name??q.providerId??q.name;if(!NAME.test(name))return undefined;
  const path='projects/'+this.project+'/'+paths[q.kind as keyof typeof paths]+'/'+name;
  try{const item=await this.api('GET',path) as {name?:string;labels?:Record<string,string>;description?:string;users?:string[]};
   if(item.name!==name)return undefined;if(!q.providerId&&item.labels?.ledger!==q.ledgerId&&!item.description?.includes('ledger='+q.ledgerId))return undefined;
   return {id:q.kind==='volume'?this.config.zone+':'+name:name,...q.kind==='volume'||q.kind==='floating_ip'?{unattached:!item.users?.length}:{}};
  }catch(e){if(e instanceof AppError&&e.code==='not_found')return null;throw e;}
 }
 async consoleOutput(id:string){const value=await this.api('GET',this.instancePath(id)+'/serialPort?port=1') as {contents?:string};return typeof value.contents==='string'?value.contents:'';}
 /** Appends "user:key" to the instance's ssh-keys metadata (optimistic lock on the metadata fingerprint). Existing lines are kept. */
 async installKey(id:string,user:string,publicKey:string){
  const raw=await this.api('GET',this.instancePath(id)) as {metadata?:{fingerprint?:string;items?:{key:string;value:string}[]}};
  const items=[...raw.metadata?.items??[]],line=user+':'+publicKey,current=items.find(item=>item.key==='ssh-keys');
  if(current?.value.split('\n').includes(line))return;
  if(current)current.value=current.value.replace(/\n*$/,'\n')+line;else items.push({key:'ssh-keys',value:line});
  await this.wait(await this.api('POST',this.instancePath(id)+'/setMetadata',{fingerprint:raw.metadata?.fingerprint,items}) as Operation);
 }
}
