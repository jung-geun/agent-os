import {randomBytes} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import type {RemoteVmImageChoice,RemoteVmNetworkChoice,RemoteVmSizeChoice,RemoteVmState} from '@agent-os/contracts/remote-vm';
import {checkedBaseUrl,cleanCloudText,cloudRequest,guessLoginUser,ipOrNull,joinUrl,responseJson,sshCidrsOf,tagValue,type CloudCreateSpec,type CloudCreated,type CloudDriver,type CloudFloatingAttached,type CloudFloatingDetached,type CloudRemoveReport,type CloudVm,type Fetcher} from './remote-vm-common.ts';

/*
 * OpenStack: Keystone v3 token + service catalog, then Nova (compute), Glance (image) and Neutron (network) REST APIs.
 * Sources:
 *   Keystone v3 POST /v3/auth/tokens (password, application_credential, X-Subject-Token, catalog): https://docs.openstack.org/api-ref/identity/v3/#password-authentication-with-scoped-authorization
 *   Application credentials:               https://docs.openstack.org/api-ref/identity/v3/#authenticating-with-an-application-credential
 *   Nova servers (list detail, create, delete, actions os-start/os-stop/reboot): https://docs.openstack.org/api-ref/compute/#servers-servers
 *   Nova os-getConsoleOutput:              https://docs.openstack.org/api-ref/compute/#show-console-output-os-getconsoleoutput-action
 *   Nova flavors / os-keypairs:            https://docs.openstack.org/api-ref/compute/#flavors , https://docs.openstack.org/api-ref/compute/#keypairs-keypairs
 *   Glance v2 images:                      https://docs.openstack.org/api-ref/image/v2/#list-images
 *   Neutron networks / security groups / rules: https://docs.openstack.org/api-ref/network/v2/#security-groups-security-groups
 */

export interface OpenStackConfig {
 authUrl:string;region?:string;method:'password'|'application_credential';
 username?:string;userDomainName?:string;password?:string;projectName?:string;projectId?:string;projectDomainName?:string;
 applicationCredentialId?:string;applicationCredentialSecret?:string;
}
export interface OpenStackDriverOptions {fetch?:Fetcher;allowInsecureLoopback?:boolean;now?:()=>number}
interface CatalogEntry {type:string;endpoints:{interface:string;region?:string;region_id?:string;url:string}[]}
const stateMap:Record<string,RemoteVmState>={ACTIVE:'running',BUILD:'pending',REBUILD:'pending',SHUTOFF:'stopped',STOPPED:'stopped',SUSPENDED:'stopped',PAUSED:'stopped',SHELVED:'stopped',SHELVED_OFFLOADED:'stopped',REBOOT:'rebooting',HARD_REBOOT:'rebooting',ERROR:'error',DELETED:'terminated',SOFT_DELETED:'terminated',MIGRATING:'pending',RESIZE:'pending',VERIFY_RESIZE:'pending'};
const UUID=/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const osId=(id:string,what='서버')=>{if(!UUID.test(id))throw new AppError('invalid_input','OpenStack '+what+' ID(UUID) 형식이 아닙니다',422);return id;};

/** Keystone auth URL with /v3 (owners often paste the bare :5000 address). */
export function keystoneV3(url:string){const base=url.replace(/\/+$/,'');return /\/v3$/.test(base)?base:base+'/v3';}

interface FloatingIp {id:string;floating_ip_address:string;port_id?:string|null;status?:string;project_id?:string;floating_network_id?:string}

export class OpenStackDriver implements CloudDriver{
 readonly defaultDiskGb=20;
 private session:{token:string;expires:number;catalog:CatalogEntry[];projectId:string|null}|null=null;
 private flavorCache:Map<string,{name:string;vcpus:number;ram:number;disk:number}>|null=null;
 constructor(private readonly config:OpenStackConfig,private readonly options:OpenStackDriverOptions={}){checkedBaseUrl(config.authUrl,options.allowInsecureLoopback===true,'OpenStack 인증');}
 private now(){return this.options.now?.()??Date.now();}
 private get secrets(){return [this.config.password??'',this.config.applicationCredentialSecret??'',this.session?.token??''];}
 private authBody(){
  const c=this.config;
  if(c.method==='application_credential'){
   if(!c.applicationCredentialId||!c.applicationCredentialSecret)throw new AppError('invalid_input','애플리케이션 자격 증명 ID와 비밀값이 필요합니다',422);
   return {auth:{identity:{methods:['application_credential'],application_credential:{id:c.applicationCredentialId,secret:c.applicationCredentialSecret}}}};
  }
  if(!c.username||!c.password)throw new AppError('invalid_input','OpenStack 사용자 이름과 비밀번호가 필요합니다',422);
  if(!c.projectId&&!c.projectName)throw new AppError('invalid_input','OpenStack 프로젝트 이름 또는 ID가 필요합니다',422);
  return {auth:{identity:{methods:['password'],password:{user:{name:c.username,domain:{name:c.userDomainName??'Default'},password:c.password}}},
   scope:{project:c.projectId?{id:c.projectId}:{name:c.projectName,domain:{name:c.projectDomainName??'Default'}}}}};
 }
 private async auth(){
  if(this.session&&this.session.expires-60_000>this.now())return this.session;
  const url=joinUrl(keystoneV3(this.config.authUrl),'auth/tokens');
  const response=await cloudRequest(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(this.authBody())},{fetch:this.options.fetch});
  const body=responseJson(response,url,'OpenStack 인증(Keystone)',this.secrets) as {token?:{expires_at?:string;catalog?:CatalogEntry[];project?:{id?:string}};error?:{message?:string}};
  const token=response.headers.get('x-subject-token');
  if(response.status>=400||!token)throw new AppError('remote_vm_auth_failed','OpenStack 인증 실패 ('+response.status+')'+(body.error?.message?': '+cleanCloudText(body.error.message,this.secrets):''),401);
  const expires=Date.parse(body.token?.expires_at??'');
  this.session={token,expires:Number.isFinite(expires)?expires:this.now()+3600_000,catalog:Array.isArray(body.token?.catalog)?body.token!.catalog:[],projectId:typeof body.token?.project?.id==='string'?body.token.project.id:this.config.projectId??null};
  return this.session;
 }
 /** Public endpoint of a service type in the configured region; catalog URLs must pass the same https rule as the auth URL. */
 private async endpoint(type:string){
  const session=await this.auth(),entry=session.catalog.find(item=>item.type===type);
  const endpoint=entry?.endpoints.find(item=>item.interface==='public'&&(!this.config.region||item.region_id===this.config.region||item.region===this.config.region));
  if(!endpoint)throw new AppError('remote_vm_cloud_error','OpenStack 서비스 카탈로그에 '+type+' 공개 엔드포인트가 없습니다'+(this.config.region?' (리전 '+this.config.region+')':''),502);
  return checkedBaseUrl(endpoint.url.replace(/\/+$/,''),this.options.allowInsecureLoopback===true,'OpenStack '+type).toString().replace(/\/+$/,'');
 }
 private async api(type:'compute'|'image'|'network',method:string,path:string,body?:unknown):Promise<unknown>{
  let base=await this.endpoint(type);
  if(type==='image'&&!/\/v2(\.\d+)?$/.test(base))base+='/v2';
  if(type==='network'&&!/\/v2\.0$/.test(base))base+='/v2.0';
  const session=await this.auth();
  const url=joinUrl(base,path),response=await cloudRequest(url,{method,headers:{'x-auth-token':session.token,accept:'application/json',...body===undefined?{}:{'content-type':'application/json'}},...body===undefined?{}:{body:JSON.stringify(body)}},{fetch:this.options.fetch});
  const value=responseJson(response,url,'OpenStack '+type,this.secrets) as Record<string,unknown>;
  if(response.status>=400){
   if(response.status===401)this.session=null;
   const first=Object.values(value)[0] as {message?:string}|undefined,message=cleanCloudText(String(first?.message??(value as {NeutronError?:{message?:string}}).NeutronError?.message??''),this.secrets);
   throw new AppError(response.status===401||response.status===403?'remote_vm_auth_failed':response.status===404?'not_found':response.status===409?'remote_vm_conflict':'remote_vm_cloud_error','OpenStack '+type+' '+response.status+(message?': '+message:''),response.status===401||response.status===403?401:response.status===404?404:response.status===409?409:502,false,{cloudCode:String(response.status)});
  }
  return value;
 }
 private async flavors(){
  if(this.flavorCache)return this.flavorCache;
  const value=await this.api('compute','GET','flavors/detail') as {flavors?:{id:string;name:string;vcpus:number;ram:number;disk:number}[]};
  this.flavorCache=new Map((value.flavors??[]).map(item=>[String(item.id),{name:String(item.name),vcpus:Number(item.vcpus),ram:Number(item.ram),disk:Number(item.disk)}]));
  return this.flavorCache;
 }
 private vm(raw:Record<string,unknown>,flavors:Map<string,{name:string}>):CloudVm{
  const addresses=Object.values((raw.addresses??{}) as Record<string,{addr?:string;version?:number;'OS-EXT-IPS:type'?:string}[]>).flat();
  const v4=addresses.filter(item=>item.version!==6),floating=v4.find(item=>item['OS-EXT-IPS:type']==='floating'),fixed=v4.find(item=>item['OS-EXT-IPS:type']!=='floating');
  const flavor=(raw.flavor??{}) as {id?:string;original_name?:string},image=(raw.image??{}) as {id?:string},status=String(raw.status??'');
  return {id:String(raw.id),name:String(raw.name??raw.id),state:stateMap[status]??'unknown',rawState:status,publicIp:ipOrNull(floating?.addr),privateIp:ipOrNull(fixed?.addr),
   size:flavor.original_name??flavors.get(String(flavor.id))?.name??String(flavor.id??''),location:String(raw['OS-EXT-AZ:availability_zone']??this.config.region??''),image:typeof image==='object'&&image?.id?String(image.id):'(볼륨 부팅)',
   launchedAt:typeof raw['OS-SRV-USG:launched_at']==='string'?raw['OS-SRV-USG:launched_at'] as string:typeof raw.created==='string'?raw.created:null,tags:(raw.metadata??{}) as Record<string,string>};
 }
 async test(){await this.auth();await this.api('compute','GET','servers?limit=1');return 'Keystone 인증과 Nova 조회 확인'+(this.config.region?' (리전 '+this.config.region+')':'');}
 async list(){
  const [value,flavors]=await Promise.all([this.api('compute','GET','servers/detail?limit=500') as Promise<{servers?:Record<string,unknown>[]}>,this.flavors().catch(()=>new Map())]);
  return (value.servers??[]).map(raw=>this.vm(raw,flavors));
 }
 async get(id:string){const [value,flavors]=await Promise.all([this.api('compute','GET','servers/'+osId(id)) as Promise<{server?:Record<string,unknown>}>,this.flavors().catch(()=>new Map())]);if(!value.server)throw new AppError('not_found','OpenStack 서버를 찾지 못했습니다',404);return this.vm(value.server,flavors);}
 async power(id:string,action:'start'|'stop'|'reboot'){await this.api('compute','POST','servers/'+osId(id)+'/action',action==='start'?{'os-start':null}:action==='stop'?{'os-stop':null}:{reboot:{type:'SOFT'}});}
 async remove(id:string,extras:Record<string,string>):Promise<CloudRemoveReport>{
  const report:CloudRemoveReport={released:[],warnings:[]};
  // Floating IPs first (the port still exists): the one AgentOS allocated goes back, any other (the owner's, an idle one reused) is only detached and stays.
  try{
   const attached=await this.floatingOfServer(id);let ownDone=false;
   for(const item of attached){
    if(extras.floatingIpId&&item.id===extras.floatingIpId){await this.api('network','DELETE','floatingips/'+item.id);report.released.push(item.floating_ip_address);ownDone=true;}
    else await this.api('network','PUT','floatingips/'+item.id,{floatingip:{port_id:null}}).catch(()=>undefined);
   }
   if(extras.floatingIpId&&UUID.test(extras.floatingIpId)&&!ownDone){
    try{
     const known=await this.api('network','GET','floatingips/'+extras.floatingIpId) as {floatingip?:FloatingIp};
     await this.api('network','DELETE','floatingips/'+extras.floatingIpId);report.released.push(known.floatingip?.floating_ip_address??extras.floatingIpId);
    }
    catch(error){if(!(error instanceof AppError&&error.code==='not_found'))throw error;}
   }
  }catch(error){report.warnings.push('플로팅 IP를 정리하지 못했습니다'+(extras.floatingIpId?' (할당한 IP ID '+extras.floatingIpId+' 확인 필요)':'')+': '+(error instanceof AppError?error.message:'알 수 없는 오류'));}
  await this.api('compute','DELETE','servers/'+osId(id));
  // The group is still in use until Nova has released the port; best effort, a leftover group is harmless (it only allows SSH from the owner's CIDR).
  if(extras.securityGroupId&&UUID.test(extras.securityGroupId))await this.api('network','DELETE','security-groups/'+extras.securityGroupId).catch(()=>undefined);
  return report;
 }
 /* ---------- floating IPs (Neutron) ---------- */
 private async portsOf(id:string){
  const value=await this.api('network','GET','ports?device_id='+osId(id)) as {ports?:{id:string;network_id?:string;fixed_ips?:{ip_address?:string}[]}[]};
  return (value.ports??[]).filter(port=>UUID.test(String(port.id)));
 }
 private async floatingOfServer(id:string){
  const out:FloatingIp[]=[];
  for(const port of await this.portsOf(id)){
   const value=await this.api('network','GET','floatingips?port_id='+port.id) as {floatingips?:FloatingIp[]};
   for(const item of value.floatingips??[])if(UUID.test(String(item.id)))out.push(item);
  }
  return out;
 }
 /** The external network to allocate from: the given one (id or name), the only one, or the one the VM network's router uses. */
 private async externalNetwork(requested:string|undefined,vmNetworkId:string|undefined){
  const value=await this.api('network','GET','networks?router:external=true') as {networks?:{id:string;name?:string;'router:external'?:boolean}[]};
  const external=(value.networks??[]).filter(item=>item['router:external']!==false&&UUID.test(String(item.id)));
  if(!external.length)throw new AppError('remote_vm_cloud_error','외부 네트워크(router:external)가 없어 플로팅 IP를 할당할 수 없습니다',409);
  if(requested){const found=external.find(item=>item.id===requested||item.name===requested);if(!found)throw new AppError('invalid_input','외부 네트워크를 찾지 못했습니다: '+requested+' (있는 것: '+external.map(item=>item.name||item.id).join(', ')+')',422);return found;}
  if(external.length===1)return external[0]!;
  if(vmNetworkId){
   const routerPorts=await this.api('network','GET','ports?network_id='+vmNetworkId+'&device_owner=network:router_interface') as {ports?:{device_id?:string}[]};
   for(const port of routerPorts.ports??[]){
    if(!UUID.test(String(port.device_id)))continue;
    const router=await this.api('network','GET','routers/'+port.device_id) as {router?:{external_gateway_info?:{network_id?:string}|null}};
    const gateway=router.router?.external_gateway_info?.network_id,found=external.find(item=>item.id===gateway);if(found)return found;
   }
  }
  throw new AppError('invalid_input','외부 네트워크가 여러 개이고 VM 네트워크의 라우터에서 알아내지 못했습니다. floatingNetwork(이름 또는 ID)로 고르세요: '+external.map(item=>(item.name||'')+' '+item.id).join(', '),422);
 }
 async attachFloatingIp(id:string,options:{network?:string|undefined}):Promise<CloudFloatingAttached>{
  // Nova's address list can lag behind Neutron: never attach a second address when one is already linked.
  const present=(await this.floatingOfServer(id))[0];
  if(present)return {address:present.floating_ip_address,allocated:false,extras:{}};
  const ports=await this.portsOf(id),port=ports.find(item=>item.fixed_ips?.some(ip=>ipOrNull(ip.ip_address)))??ports[0];
  if(!port)throw new AppError('remote_vm_conflict','VM의 네트워크 포트를 찾지 못했습니다. VM이 완전히 부팅된 뒤 다시 시도하세요',409);
  const fixed=port.fixed_ips?.map(ip=>ipOrNull(ip.ip_address)).find(ip=>ip&&!ip.includes(':'))??undefined;
  const link=async(floating:FloatingIp)=>{
   await this.api('network','PUT','floatingips/'+floating.id,{floatingip:{port_id:port.id,...fixed?{fixed_ip_address:fixed}:{}}});
   return floating.floating_ip_address;
  };
  // 1. an address of this project that is allocated but idle (DOWN, no port) is reused: it is the owner's, so AgentOS never gives it back.
  const project=(await this.auth()).projectId;
  if(project){
   const idle=await this.api('network','GET','floatingips?status=DOWN&project_id='+encodeURIComponent(project)) as {floatingips?:FloatingIp[]};
   const wanted=options.network?(await this.externalNetwork(options.network,port.network_id)).id:undefined;
   const free=(idle.floatingips??[]).find(item=>UUID.test(String(item.id))&&!item.port_id&&ipOrNull(item.floating_ip_address)&&(!item.project_id||item.project_id===project)&&(!wanted||item.floating_network_id===wanted));
   if(free)return {address:await link(free),allocated:false,extras:{}};
  }
  // 2. allocate a new one from the external network and link it; a failed link gives the new address back at once.
  const network=await this.externalNetwork(options.network,port.network_id);
  const created=await this.api('network','POST','floatingips',{floatingip:{floating_network_id:network.id,description:'AgentOS'}}) as {floatingip?:FloatingIp};
  const floating=created.floatingip;if(!floating||!UUID.test(String(floating.id))||!ipOrNull(floating.floating_ip_address))throw new AppError('remote_vm_bad_response','할당한 플로팅 IP를 확인하지 못했습니다',502);
  try{return {address:await link(floating),allocated:true,extras:{floatingIpId:floating.id}};}
  catch(error){await this.api('network','DELETE','floatingips/'+floating.id).catch(()=>undefined);throw error;}
 }
 async detachFloatingIp(id:string,extras:Record<string,string>,options:{release:boolean;any:boolean}):Promise<CloudFloatingDetached>{
  const attached=await this.floatingOfServer(id);
  if(!attached.length)throw new AppError('invalid_input','이 VM에는 연결된 플로팅 IP가 없습니다',422);
  let address:string|null=null,released=false;const clear:string[]=[];
  for(const item of attached){
   address=item.floating_ip_address;
   const mine=!!extras.floatingIpId&&item.id===extras.floatingIpId;
   if(options.release&&(mine||options.any)){await this.api('network','DELETE','floatingips/'+item.id);released=true;if(mine)clear.push('floatingIpId');}
   else await this.api('network','PUT','floatingips/'+item.id,{floatingip:{port_id:null}});
  }
  return {address,released,clearExtras:clear};
 }
 /* ---------- SSH sources (security group rules) ---------- */
 private async sshRules(groupId:string){
  const value=await this.api('network','GET','security-group-rules?security_group_id='+groupId) as {security_group_rules?:{id:string;direction?:string;protocol?:string|null;port_range_min?:number|null;port_range_max?:number|null;remote_ip_prefix?:string|null;ethertype?:string}[]};
  return (value.security_group_rules??[]).filter(rule=>rule.direction==='ingress'&&rule.protocol==='tcp'&&rule.port_range_min===22&&rule.port_range_max===22&&rule.remote_ip_prefix&&UUID.test(String(rule.id)));
 }
 async sshCidrs(extras:Record<string,string>){
  const group=extras.securityGroupId;if(!group||!UUID.test(group))throw new AppError('invalid_input','이 VM에는 AgentOS가 만든 보안 그룹이 없습니다',422);
  return (await this.sshRules(group)).map(rule=>rule.remote_ip_prefix!);
 }
 async updateSshAccess(extras:Record<string,string>,cidrs:string[],mode:'add'|'replace'){
  const group=extras.securityGroupId;if(!group||!UUID.test(group))throw new AppError('invalid_input','이 VM에는 AgentOS가 만든 보안 그룹이 없습니다',422);
  const rules=await this.sshRules(group),before=rules.map(rule=>rule.remote_ip_prefix!);
  for(const cidr of cidrs)if(!before.includes(cidr))await this.api('network','POST','security-group-rules',{security_group_rule:{security_group_id:group,direction:'ingress',ethertype:'IPv4',protocol:'tcp',port_range_min:22,port_range_max:22,remote_ip_prefix:cidr,description:'AgentOS SSH'}});
  // replace: the new rules exist first, so SSH is never closed in between.
  if(mode==='replace')for(const rule of rules)if(!cidrs.includes(rule.remote_ip_prefix!))await this.api('network','DELETE','security-group-rules/'+rule.id);
  return {before,after:mode==='replace'?[...cidrs]:[...new Set([...before,...cidrs])]};
 }
 async images():Promise<RemoteVmImageChoice[]>{
  const value=await this.api('image','GET','images?status=active&limit=200&sort=created_at:desc') as {images?:{id:string;name?:string;visibility?:string;os_distro?:string;os_version?:string;min_disk?:number}[]};
  const items=(value.images??[]).filter(item=>UUID.test(String(item.id)));
  const ranked=[...items.filter(item=>/ubuntu/i.test(item.name??'')||item.os_distro==='ubuntu'),...items.filter(item=>!(/ubuntu/i.test(item.name??'')||item.os_distro==='ubuntu'))];
  return ranked.slice(0,60).map(item=>({id:item.id,name:cleanCloudText(item.name??item.id,[],100),description:[item.visibility,item.os_distro&&item.os_distro+(item.os_version?' '+item.os_version:''),item.min_disk?'최소 디스크 '+item.min_disk+'GB':''].filter(Boolean).join(' · '),defaultUser:guessLoginUser(item.name??item.os_distro??'')}));
 }
 async sizes():Promise<RemoteVmSizeChoice[]>{
  return [...(await this.flavors()).entries()].sort(([,a],[,b])=>a.vcpus-b.vcpus||a.ram-b.ram).map(([id,item])=>({id,description:cleanCloudText(item.name,[],60)+' · '+item.vcpus+' vCPU · '+Math.round(item.ram/1024*10)/10+' GiB'+(item.disk?' · 디스크 '+item.disk+'GB':''),vcpus:item.vcpus,memoryMiB:item.ram,diskGb:item.disk}));
 }
 async networks():Promise<RemoteVmNetworkChoice[]>{
  const value=await this.api('network','GET','networks') as {networks?:{id:string;name?:string;'router:external'?:boolean;status?:string}[]};
  return (value.networks??[]).filter(item=>UUID.test(String(item.id))&&!item['router:external']).map(item=>({id:item.id,name:cleanCloudText(item.name||item.id,[],80)}));
 }
 async create(spec:CloudCreateSpec):Promise<CloudCreated>{
  osId(spec.image,'이미지');if(spec.network)osId(spec.network,'네트워크');
  if(!(await this.flavors()).has(spec.size))throw new AppError('invalid_input','OpenStack flavor를 찾지 못했습니다: '+spec.size,422);
  try{await this.api('compute','POST','os-keypairs',{keypair:{name:spec.keyName,public_key:spec.publicKey}});}
  catch(error){if(!(error instanceof AppError&&error.code==='remote_vm_conflict'))throw error;}
  const group=await this.api('network','POST','security-groups',{security_group:{name:'agentos-'+spec.name+'-'+randomBytes(4).toString('hex'),description:'AgentOS: SSH from '+sshCidrsOf(spec).join(', ')+' only'}}) as {security_group?:{id?:string;name?:string}};
  const groupId=String(group.security_group?.id??'');if(!UUID.test(groupId))throw new AppError('remote_vm_bad_response','보안 그룹 ID를 확인하지 못했습니다',502);
  try{
   for(const cidr of sshCidrsOf(spec))await this.api('network','POST','security-group-rules',{security_group_rule:{security_group_id:groupId,direction:'ingress',ethertype:'IPv4',protocol:'tcp',port_range_min:22,port_range_max:22,remote_ip_prefix:cidr,description:'AgentOS SSH'}});
   const server:Record<string,unknown>={name:spec.name,flavorRef:spec.size,key_name:spec.keyName,security_groups:[{name:group.security_group!.name}],metadata:{agentos:'managed',...Object.fromEntries(Object.entries(spec.tags??{}).slice(0,10).map(([key,value])=>[key.slice(0,255),tagValue(value,255)]))},
    networks:spec.network?[{uuid:spec.network}]:'auto',...spec.userData?{user_data:Buffer.from(spec.userData,'utf8').toString('base64')}:{}};
   // A disk size means boot-from-volume (Cinder); without one the flavor's root disk is used.
   if(spec.diskGb)server.block_device_mapping_v2=[{boot_index:0,uuid:spec.image,source_type:'image',destination_type:'volume',volume_size:spec.diskGb,delete_on_termination:true}];else server.imageRef=spec.image;
   const created=await this.api('compute','POST','servers',{server}) as {server?:{id?:string}};
   const id=String(created.server?.id??'');if(!UUID.test(id))throw new AppError('remote_vm_bad_response','생성된 서버 ID를 확인하지 못했습니다',502);
   const vm=await this.get(id).catch(()=>({id,name:spec.name,state:'pending' as const,rawState:'BUILD',publicIp:null,privateIp:null,size:spec.size,location:this.config.region??'',image:spec.image,launchedAt:null,tags:{}}));
   return {vm,extras:{securityGroupId:groupId,keyName:spec.keyName}};
  }catch(error){await this.api('network','DELETE','security-groups/'+groupId).catch(()=>undefined);throw error;}
 }
 async consoleOutput(id:string){const value=await this.api('compute','POST','servers/'+osId(id)+'/action',{'os-getConsoleOutput':{}}) as {output?:string};return typeof value.output==='string'?value.output:'';}
}
