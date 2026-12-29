import {discoveryDates} from './remote-vm-common.ts';
import {keystoneV3,mfaError,passwordAuthBody} from './remote-vm-openstack-login.ts';
import {buildTopology,type OpenStackRow} from './remote-vm-topology.ts';
import {randomBytes} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import type {RemoteVmImageChoice,RemoteVmNetworkChoice,RemoteVmSizeChoice,RemoteVmState,RemoteVmTopology} from '@agent-os/contracts/remote-vm';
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
 username?:string;userDomainName?:string;userDomainId?:string;password?:string;projectName?:string;projectId?:string;projectDomainName?:string;projectDomainId?:string;
 applicationCredentialId?:string;applicationCredentialSecret?:string;
}
export interface OpenStackDriverOptions {fetch?:Fetcher;allowInsecureLoopback?:boolean;now?:()=>number}
/** Topology lists: rows asked per page and pages followed; more than that is reported as incomplete. */
const TOPOLOGY_PAGE=500,TOPOLOGY_PAGES=4;
interface CatalogEntry {type:string;endpoints:{interface:string;region?:string;region_id?:string;url:string}[]}
const stateMap:Record<string,RemoteVmState>={ACTIVE:'running',BUILD:'pending',REBUILD:'pending',SHUTOFF:'stopped',STOPPED:'stopped',SUSPENDED:'stopped',PAUSED:'stopped',SHELVED:'stopped',SHELVED_OFFLOADED:'stopped',REBOOT:'rebooting',HARD_REBOOT:'rebooting',ERROR:'error',DELETED:'terminated',SOFT_DELETED:'terminated',MIGRATING:'pending',RESIZE:'pending',VERIFY_RESIZE:'pending'};
const UUID=/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const osId=(id:string,what='서버')=>{if(!UUID.test(id))throw new AppError('invalid_input','OpenStack '+what+' ID(UUID) 형식이 아닙니다',422);return id;};

export {keystoneV3};

// Fixed read-only catalog paths. No ledger field may supply a URL, service or HTTP method.
const assets={
 snapshot:['volumev3','snapshots','snapshot'],image:['image','images',''],network:['network','networks','network'],subnet:['network','subnets','subnet'],router:['network','routers','router'],
 load_balancer:['load-balancer','lbaas/loadbalancers','loadbalancer'],database:['database','instances','instance'],cluster:['container-infra','clusters',''],
 domain:['identity','domains','domain'],project:['identity','projects','project'],user:['identity','users','user'],
} as const;
type CatalogService=typeof assets[keyof typeof assets][0]|'network'|'compute'|'volumev3';
interface FloatingIp {id:string;floating_ip_address:string;port_id?:string|null;status?:string;project_id?:string;floating_network_id?:string}

export class OpenStackDriver implements CloudDriver{
 private readonly pages=new Map<string,string>();
 readonly defaultDiskGb=20;
 private session:{token:string;expires:number;catalog:CatalogEntry[];user?:string|undefined;domain?:string|undefined;projectId:string|null}|null=null;
 private flavorCache:Map<string,{name:string;vcpus:number;ram:number;disk:number}>|null=null;
 constructor(private readonly config:OpenStackConfig,private readonly options:OpenStackDriverOptions={}){checkedBaseUrl(config.authUrl,options.allowInsecureLoopback===true,'OpenStack 인증');}
 private now(){return this.options.now?.()??Date.now();}
 containsSecret(text:string){return this.secrets.some(s=>s.length>=4&&text.includes(s));}
 private get secrets(){return [this.config.password??'',this.config.applicationCredentialSecret??'',this.session?.token??''];}
 private authBody(){
  const c=this.config;
  if(c.method==='application_credential'){
   if(!c.applicationCredentialId||!c.applicationCredentialSecret)throw new AppError('invalid_input','애플리케이션 자격 증명 ID와 비밀값이 필요합니다',422);
   return {auth:{identity:{methods:['application_credential'],application_credential:{id:c.applicationCredentialId,secret:c.applicationCredentialSecret}}}};
  }
  return passwordAuthBody({...c,passcode:undefined});
 }
 private async auth(){
  if(this.session&&this.session.expires-60_000>this.now())return this.session;
  const url=joinUrl(keystoneV3(this.config.authUrl),'auth/tokens');
  const response=await cloudRequest(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(this.authBody())},{fetch:this.options.fetch});
  const body=responseJson(response,url,'OpenStack 인증(Keystone)',this.secrets) as {token?:{expires_at?:string;catalog?:CatalogEntry[];user?:{name?:string;domain?:{name?:string}};project?:{id?:string}};error?:{message?:string}};
  const mfa=mfaError(response,body,false);if(mfa)throw mfa;
  const token=response.headers.get('x-subject-token');
  if(response.status>=400||!token)throw new AppError('remote_vm_auth_failed','OpenStack 인증 실패 ('+response.status+')'+(body.error?.message?': '+cleanCloudText(body.error.message,this.secrets):''),401);
  const expires=Date.parse(body.token?.expires_at??'');
  this.session={token,user:body.token?.user?.name,domain:body.token?.user?.domain?.name,expires:Number.isFinite(expires)?expires:this.now()+3600_000,catalog:Array.isArray(body.token?.catalog)?body.token!.catalog:[],projectId:typeof body.token?.project?.id==='string'?body.token.project.id:this.config.projectId??null};
  return this.session;
 }
 /** Public endpoint of a service type in the configured region; catalog URLs must pass the same https rule as the auth URL. */
 private async endpoint(type:string){
  const session=await this.auth(),entry=session.catalog.find(item=>item.type===type);
  const endpoint=entry?.endpoints.find(item=>item.interface==='public'&&(!this.config.region||item.region_id===this.config.region||item.region===this.config.region));
  if(!endpoint)throw new AppError('remote_vm_cloud_error','OpenStack 서비스 카탈로그에 '+type+' 공개 엔드포인트가 없습니다'+(this.config.region?' (리전 '+this.config.region+')':''),502);
  return checkedBaseUrl(endpoint.url.replace(/\/+$/,''),this.options.allowInsecureLoopback===true,'OpenStack '+type).toString().replace(/\/+$/,'');
 }
 private novaDescription:boolean|undefined;
 private async api(type:CatalogService,method:string,path:string,body?:unknown,nova219=false):Promise<unknown>{
  let base=type==='identity'?keystoneV3(this.config.authUrl):await this.endpoint(type);
  if(type==='load-balancer'&&!/\/v2(?:\.0)?$/.test(base))base+='/v2';
  if(type==='container-infra'&&!/\/v1$/.test(base))base+='/v1';
  if(type==='image'&&!/\/v2(\.\d+)?$/.test(base))base+='/v2';
  if(type==='network'&&!/\/v2\.0$/.test(base))base+='/v2.0';
  const session=await this.auth();
  const url=joinUrl(base,path),response=await cloudRequest(url,{method,headers:{'x-auth-token':session.token,accept:'application/json',...nova219?{'X-OpenStack-Nova-API-Version':'2.19'}:{},...body===undefined?{}:{'content-type':'application/json'}},...body===undefined?{}:{body:JSON.stringify(body)}},{fetch:this.options.fetch});
  if(nova219&&method==='GET')this.novaDescription=response.status===200&&(response.headers.get('x-openstack-nova-api-version')==='2.19'||response.headers.get('openstack-api-version')==='compute 2.19');
  const value=responseJson(response,url,'OpenStack '+type,this.secrets) as Record<string,unknown>;
  if(response.status>=400){
   if(response.status===401)this.session=null;
   if(response.status===404&&!Object.entries(value).some(([k,v])=>v&&typeof v==='object'&&('message' in v)&&(['itemNotFound','NeutronError','notFound','ResourceNotFound'].includes(k)||('code' in v&&v.code===404))))throw new AppError('remote_vm_bad_response','OpenStack 리소스 부재를 확인하지 못했습니다',502);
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
 async resourceScope(){const auth=await this.auth();return {source:keystoneV3(this.config.authUrl),project:auth.projectId??this.config.projectName,user:auth.user??this.config.username,domain:auth.domain??this.config.userDomainName,region:this.config.region};}
 /** Login only (a new application credential is checked with it before it replaces anything). */
 async authenticate(){await this.auth();}
 async test(){await this.auth();await this.api('compute','GET','servers?limit=1');return 'Keystone 인증과 Nova 조회 확인'+(this.config.region?' (리전 '+this.config.region+')':'');}
 async list(){return (await this.inventory()).vms;}
 async inventory(advance=false){
  const cursor=advance?this.pages.get('instances')??'':'';if(advance)this.pages.delete('instances');
  const [value,flavors]=await Promise.all([this.api('compute','GET','servers/detail?limit=500'+(cursor?'&marker='+encodeURIComponent(cursor):'')) as Promise<{servers?:Record<string,unknown>[];servers_links?:{rel:string}[]}>,this.flavors().catch(()=>new Map())]);
  if(!Array.isArray(value.servers))throw new AppError('remote_vm_bad_response','OpenStack 서버 목록 형식이 아닙니다',502);
  const more=value.servers.length>=500||value.servers_links?.some(link=>link.rel==='next'),last=String(value.servers.at(-1)?.id??'');if(advance&&more&&UUID.test(last))this.pages.set('instances',last);
  return {vms:value.servers.map(raw=>this.vm(raw,flavors)),complete:!cursor&&!more};
 }
 async plannedInstance(name:string,ledger:string){
  if(!/^[a-z0-9-]{1,63}$/.test(name))return undefined;
  const result=await this.api('compute','GET','servers/detail?limit=100&name='+encodeURIComponent('^'+name+'$')) as {servers?:Record<string,unknown>[];servers_links?:{rel:string}[]};
  const partial=result.servers_links?.some(link=>link.rel==='next');
  if(!Array.isArray(result.servers)||result.servers.length>=100||partial) return undefined;
  const rows=result.servers.filter(r=>r.name===name);if(!rows.length)return null;
  const marked=rows.filter(r=>(r.metadata as {ledger?:string})?.ledger===ledger);return marked.length===1?this.vm(marked[0]!,new Map()):undefined;
 }
 async get(id:string){const [value,flavors]=await Promise.all([this.api('compute','GET','servers/'+osId(id)) as Promise<{server?:Record<string,unknown>}>,this.flavors().catch(()=>new Map())]);if(value.server?.id!==id)throw new AppError('remote_vm_bad_response','OpenStack 서버 조회 응답을 확인할 수 없습니다',502);return this.vm(value.server,flavors);}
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
  if(extras.portId&&UUID.test(extras.portId)){
   try{const port=await this.api('network','GET','ports/'+extras.portId) as {port?:{id?:string;device_id?:string}};
    if(port.port?.id===extras.portId&&!port.port.device_id)await this.api('network','DELETE','ports/'+extras.portId);
    else report.warnings.push('포트 분리 확인 필요: '+extras.portId);
   }catch(e){if(!(e instanceof AppError&&e.code==='not_found'))report.warnings.push('포트 반납 확인 필요: '+extras.portId);}
  }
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
 async attachFloatingIp(id:string,options:{planAddress?:()=>Promise<import('./cloud-resources.ts').ResourceTicket>;network?:string|undefined}):Promise<CloudFloatingAttached>{
  // Nova's address list can lag behind Neutron: never attach a second address when one is already linked.
  const present=(await this.floatingOfServer(id))[0];
  if(present)return {providerId:present.id,address:present.floating_ip_address,allocated:false,extras:{}};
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
   if(free)return {providerId:free.id,address:await link(free),allocated:false,extras:{}};
  }
  // 2. allocate a new one from the external network and link it; a failed link gives the new address back at once.
  const network=await this.externalNetwork(options.network,port.network_id);
  const ticket=await options.planAddress?.();
  const created=await this.api('network','POST','floatingips',{floatingip:{floating_network_id:network.id,description:ticket?.description??'AgentOS'}}) as {floatingip?:FloatingIp};
  const floating=created.floatingip;if(!floating||!UUID.test(String(floating.id))||!ipOrNull(floating.floating_ip_address))throw new AppError('remote_vm_bad_response','할당한 플로팅 IP를 확인하지 못했습니다',502);
  await ticket?.created(floating.id);
  try{return {providerId:floating.id,address:await link(floating),allocated:true,extras:{floatingIpId:floating.id}};}
  catch(error){await this.api('network','DELETE','floatingips/'+floating.id).catch(()=>undefined);throw error;}
 }
 async detachFloatingIp(id:string,extras:Record<string,string>,options:{release:boolean;any:boolean}):Promise<CloudFloatingDetached>{
  const attached=await this.floatingOfServer(id);
  if(!attached.length)throw new AppError('invalid_input','이 VM에는 연결된 플로팅 IP가 없습니다',422);
  let address:string|null=null,released=false;const clear:string[]=[],releasedIds:string[]=[];
  for(const item of attached){
   address=item.floating_ip_address;
   const mine=!!extras.floatingIpId&&item.id===extras.floatingIpId;
   if(options.release&&(mine||options.any)){await this.api('network','DELETE','floatingips/'+item.id);released=true;releasedIds.push(item.id);if(mine)clear.push('floatingIpId');}
   else await this.api('network','PUT','floatingips/'+item.id,{floatingip:{port_id:null}});
  }
  return {address,released,clearExtras:clear,releasedIds};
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
 private async addRule(group:string,cidr:string,ticket?:import('./cloud-resources.ts').ResourceTicket){
  const added=await this.api('network','POST','security-group-rules',{security_group_rule:{security_group_id:group,direction:'ingress',ethertype:'IPv4',protocol:'tcp',port_range_min:22,port_range_max:22,remote_ip_prefix:cidr,description:ticket?.description??'AgentOS SSH'}}) as {security_group_rule?:{id?:string}};
  await ticket?.created(osId(String(added.security_group_rule?.id??''),'보안 그룹 규칙'));
 }
 async updateSshAccess(extras:Record<string,string>,cidrs:string[],mode:'add'|'replace',plan?:(cidr:string)=>Promise<import('./cloud-resources.ts').ResourceTicket>){
  const group=extras.securityGroupId;if(!group||!UUID.test(group))throw new AppError('invalid_input','이 VM에는 AgentOS가 만든 보안 그룹이 없습니다',422);
  const rules=await this.sshRules(group),before=rules.map(rule=>rule.remote_ip_prefix!);
  for(const cidr of cidrs)if(!before.includes(cidr))await this.addRule(group,cidr,await plan?.(cidr));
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
 /** Follows Neutron's and Nova's marker pagination (<key>_links: next) for a bounded number of pages. GET only. */
 private async listAll(service:CatalogService,path:string,key:string):Promise<{items:OpenStackRow[];truncated:boolean}>{
  const items:OpenStackRow[]=[];let marker='';
  for(let page=0;page<TOPOLOGY_PAGES;page++){
   const value=await this.api(service,'GET',path+(path.includes('?')?'&':'?')+'limit='+TOPOLOGY_PAGE+(marker?'&marker='+marker:'')) as Record<string,unknown>,list=value[key];
   if(!Array.isArray(list))throw new AppError('remote_vm_bad_response','OpenStack '+key+' 목록 형식이 아닙니다',502);
   items.push(...list.filter((row):row is OpenStackRow=>!!row&&typeof row==='object'));
   const links=value[key+'_links'];
   if(!Array.isArray(links)||!links.some(link=>(link as {rel?:string}|null)?.rel==='next'))return {items,truncated:false};
   const last=String((list.at(-1) as {id?:unknown}|undefined)?.id??'');if(!UUID.test(last)||last===marker)break;
   marker=last;
  }
  return {items,truncated:true};
 }
 /**
  * Read-only network topology of this project: Neutron lists (ports, routers and floating IPs filtered to the project) and the Nova server
  * list for names. Networks and ports are required; the other lists may be refused by policy and then only a warning says so.
  */
 async topology():Promise<RemoteVmTopology>{
  const {projectId}=await this.auth(),project=projectId&&/^[A-Za-z0-9_-]{1,64}$/.test(projectId)?projectId:null,scope=project?'?project_id='+project:'';
  let truncated=false;const read=async(service:CatalogService,path:string,key:string)=>{const found=await this.listAll(service,path,key);truncated||=found.truncated;return found.items;};
  const optional=async(label:string,service:CatalogService,path:string,key:string)=>{
   try{return {rows:await read(service,path,key),warning:null};}
   catch(error){return {rows:null,warning:label+' 읽지 못했습니다: '+(error instanceof AppError?error.message:'알 수 없는 오류')};}
  };
  const [networks,ports,subnets,routers,floatingIps,servers]=await Promise.all([
   read('network','networks','networks'),read('network','ports'+scope,'ports'),
   optional('서브넷을','network','subnets','subnets'),optional('라우터를','network','routers'+scope,'routers'),
   optional('플로팅 IP를','network','floatingips'+scope,'floatingips'),optional('서버 이름을','compute','servers/detail','servers'),
  ]);
  const warnings=[subnets,routers,floatingIps,servers].flatMap(item=>item.warning?[item.warning]:[]);
  return buildTopology({projectId:project,networks,ports,subnets:subnets.rows,routers:routers.rows,floatingIps:floatingIps.rows,servers:servers.rows,warnings,truncated},this.now());
 }
 async create(spec:CloudCreateSpec):Promise<CloudCreated>{
  osId(spec.image,'이미지');if(spec.network)osId(spec.network,'네트워크');
  if(!(await this.flavors()).has(spec.size))throw new AppError('invalid_input','OpenStack flavor를 찾지 못했습니다: '+spec.size,422);
  if(spec.description&&this.novaDescription===undefined){try{await this.api('compute','GET','servers?limit=1',undefined,true);}catch{this.novaDescription=false;}}
  const key=await spec.planChild?.('key_pair',spec.keyName);
  await this.api('compute','POST','os-keypairs',{keypair:{name:spec.keyName,public_key:key?spec.publicKey+' '+key.description:spec.publicKey}});await key?.created(spec.keyName);
  const groupName=spec.name+'-ssh-'+randomBytes(4).toString('hex'),sg=await spec.planChild?.('security_group',groupName);
  const group=await this.api('network','POST','security-groups',{security_group:{name:groupName,description:sg?.description??'AgentOS SSH'}}) as {security_group?:{id?:string;name?:string}};
  const groupId=String(group.security_group?.id??'');if(!UUID.test(groupId))throw new AppError('remote_vm_bad_response','보안 그룹 ID를 확인하지 못했습니다',502);
  await sg?.created(groupId);
  try{
   for(const cidr of sshCidrsOf(spec))await this.addRule(groupId,cidr,await spec.planChild?.('other',spec.name+'-ssh-'+cidr.replace(/[^a-z0-9]/g,'-'),{parent:sg?.id,subkind:'security_group_rule'}));
   // A Nova-created unnamed port/volume cannot be identified after a partial failure. Allocate them with their own markers.
   const choices=spec.network?[]:await this.networks(),network=spec.network??(choices.length===1?choices[0]!.id:undefined);
   if(!network)throw new AppError('invalid_input','사용할 네트워크를 명시하세요 (network)',422);
   const portName=spec.name+'-nic',portTicket=await spec.planChild?.('port',portName,{network});
   const port=await this.api('network','POST','ports',{port:{name:portName,description:portTicket?.description??'AgentOS VM interface',network_id:network,security_groups:[groupId]}}) as {port?:{id?:string}};
   const portId=osId(String(port.port?.id??''),'포트');await portTicket?.created(portId);
   const server:Record<string,unknown>={name:spec.name,...this.novaDescription?{description:spec.description}:{},flavorRef:spec.size,key_name:spec.keyName,metadata:{agentos:'managed',...Object.fromEntries(Object.entries(spec.tags??{}).slice(0,10).map(([key,value])=>[key.slice(0,255),tagValue(value,255)]))},
    networks:[{port:portId}],...spec.userData?{user_data:Buffer.from(spec.userData,'utf8').toString('base64')}:{}};
   if(spec.diskGb){
    const name=spec.name+'-root',ticket=await spec.planChild?.('volume',name);
    const response=await this.api('volumev3','POST','volumes',{volume:{name,size:spec.diskGb,imageRef:spec.image,description:ticket?.description??'AgentOS boot volume',metadata:ticket?.tags??{}}}) as {volume?:{id?:string;status?:string}};
    const volumeId=osId(String(response.volume?.id??''),'볼륨');await ticket?.created(volumeId);
    let status=response.volume?.status;for(let i=0;i<60&&status!=='available';i++){
     if(status?.startsWith('error'))throw new AppError('remote_vm_conflict','부팅 볼륨 준비 실패 (원장 확인)',409);
     if(i)await new Promise(r=>setTimeout(r,2000));const v=await this.api('volumev3','GET','volumes/'+volumeId) as {volume?:{status?:string}};status=v.volume?.status;
    }
    if(status!=='available')throw new AppError('remote_vm_conflict','부팅 볼륨이 아직 준비되지 않았습니다 (원장 확인)',409);
    server.block_device_mapping_v2=[{boot_index:0,uuid:volumeId,source_type:'volume',destination_type:'volume',delete_on_termination:true}];
   }else server.imageRef=spec.image;
   const created=await this.api('compute','POST','servers',{server},this.novaDescription===true) as {server?:{id?:string}};
   const id=String(created.server?.id??'');if(!UUID.test(id))throw new AppError('remote_vm_bad_response','생성된 서버 ID를 확인하지 못했습니다',502);
   const vm=await this.get(id).catch(()=>({id,name:spec.name,state:'pending' as const,rawState:'BUILD',publicIp:null,privateIp:null,size:spec.size,location:this.config.region??'',image:spec.image,launchedAt:null,tags:{}}));
   return {vm,network,extras:{securityGroupId:groupId,keyName:spec.keyName,portId}};
  }catch(error){await this.api('network','DELETE','security-groups/'+groupId).catch(()=>undefined);throw error;}
 }
 async discoverChildren(){
  const out:import('./remote-vm-common.ts').DiscoveredChild[]=[];
  for(const [kind,service,path,set] of [['security_group','network','security-groups','security_groups'],['port','network','ports','ports'],['other','network','security-group-rules','security_group_rules'],['floating_ip','network','floatingips','floatingips'],['volume','volumev3','volumes/detail','volumes'],['snapshot','volumev3','snapshots/detail','snapshots'],['image','image','images','images'],['network','network','networks','networks'],['subnet','network','subnets','subnets'],['router','network','routers','routers'],['load_balancer','load-balancer','lbaas/loadbalancers','loadbalancers'],['database','database','instances','instances'],['cluster','container-infra','clusters','clusters'],['project','identity','projects','projects'],['domain','identity','domains','domains'],['user','identity','users','users']] as const){
   const key=service+':'+path,cursor=this.pages.get(key);this.pages.delete(key);
   try{const data=await this.api(service,'GET',path+'?limit=100'+(cursor?'&marker='+encodeURIComponent(cursor):'')) as Record<string,{id?:string;uuid?:string;name?:string;description?:string;metadata?:Record<string,string>;project_id?:string;tenant_id?:string;owner?:string;rel?:string}[]>;
    const list=data[set]??[],tail=list.at(-1),last=tail?.id??tail?.uuid;if(last&&UUID.test(last)&&(list.length>=100||data[set+'_links']?.some(l=>l.rel==='next')))this.pages.set(key,last);
    for(const item of list.slice(0,100)){const id=item.id??item.uuid;if(!id||!UUID.test(id))continue;
     const project=item.project_id??item.tenant_id??(kind==='image'?item.owner:undefined);if(project&&project!==this.session?.projectId)continue;
     const match=/^AgentOS \(Tarsus\); (for testing|production); ledger=([0-9a-f-]{36});/.exec(item.description??'');
     const tags=item.metadata,ledger=match?.[2]??(tags?.creator==='AgentOS (Tarsus)'?tags.ledger:undefined);if(!ledger||!UUID.test(ledger))continue;
     out.push({...discoveryDates(tags,item.description),kind,...kind==='other'?{subkind:'security_group_rule'}:{},id,name:item.name||id,ledger,test:match?match[1]==='for testing':tags?.environment==='test'});
    }
   }catch{/* Inaccessible service. */}
  }
  try{const data=await this.api('compute','GET','os-keypairs') as {keypairs?:{keypair:{name:string;public_key?:string}}[]};
   for(const {keypair:k} of data.keypairs??[]){if(!/^(?:tarsus-for-testing|agentos)-key-[0-9a-f-]{36}$/.test(k.name))continue;const marker=/ AgentOS \(Tarsus\); (for testing|production); ledger=([0-9a-f-]{36});/.exec(k.public_key??'');if(marker)out.push({...discoveryDates(undefined,k.public_key?.slice(k.public_key.indexOf('AgentOS (Tarsus);'))),kind:'key_pair',id:k.name,name:k.name,ledger:marker[2],test:marker[1]==='for testing'});}
  }catch{/* This Keystone user may not have keypair list permission. */}
  // Swift's account list has no container metadata. Rotate a small page of HEADs; never list or read objects.
  const cursor=this.pages.get('swift');this.pages.delete('swift');try{const base=await this.endpoint('object-store');if(/\/v1\/[^/]+$/.test(base)){
   const session=await this.auth(),headers={'x-auth-token':session.token};const r=await cloudRequest(base+'?format=json&limit=8'+(cursor?'&marker='+encodeURIComponent(cursor):''),{method:'GET',headers},{fetch:this.options.fetch});
   if(r.status===200){const page=JSON.parse(r.text) as {name:string}[];for(const {name} of page.slice(0,8)){if(!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(name))continue;
    const h=await cloudRequest(joinUrl(base,encodeURIComponent(name)),{method:'HEAD',headers},{fetch:this.options.fetch});if(h.status!==204&&h.status!==200)continue;
    const ledger=h.headers.get('x-container-meta-ledger');if(ledger&&UUID.test(ledger)&&h.headers.get('x-container-meta-creator')==='AgentOS (Tarsus)')out.push({kind:'bucket',id:name,name,ledger,test:h.headers.get('x-container-meta-environment')==='test'});
   }if(page.length>=8)this.pages.set('swift',page[7]!.name);}
  }}catch{/* No Swift catalog entry or no container metadata permission. */}
  return out;
 }
 private async inspectCatalogAsset(q:import('./remote-vm-common.ts').ChildLookup){
  const id=q.providerId;if(!id)return undefined;
  if(q.kind==='bucket'){
   if(!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(id))return undefined;
   const base=await this.endpoint('object-store');if(!/\/v1\/[^/]+$/.test(base))return undefined;
   const session=await this.auth(),r=await cloudRequest(joinUrl(base,encodeURIComponent(id)),{method:'HEAD',headers:{'x-auth-token':session.token}},{fetch:this.options.fetch});
   return r.status===404&&r.headers.has('x-trans-id')?null:r.status>=200&&r.status<300&&r.headers.has('x-container-object-count')?{id}:undefined;
  }
  const [service,path,entity]=assets[q.kind as keyof typeof assets];
  if(service==='identity'?!/^[a-zA-Z0-9_-]{1,64}$/.test(id):!UUID.test(id))return undefined;
  try{const response=await this.api(service,'GET',path+'/'+encodeURIComponent(id)) as Record<string,unknown>;
   const item=(entity?response[entity]:response) as {id?:string;uuid?:string;status?:string}|undefined;
   if((q.kind==='cluster'?item?.uuid:item?.id)!==id)return undefined;
   return {id,...q.kind==='database'&&item?.status==='SHUTDOWN'?{stopped:true}:{}};
  }catch(e){if(e instanceof AppError&&e.code==='not_found')return null;throw e;}
 }
 async inspectChild(q:import('./remote-vm-common.ts').ChildLookup){
  if(q.kind==='bucket'||Object.hasOwn(assets,q.kind))return this.inspectCatalogAsset(q);
  if(q.kind==='other'&&q.subkind!=='security_group_rule')return undefined;
  let id=q.providerId;
  if(!id&&q.kind==='key_pair'&&/^(?:tarsus-for-testing|agentos)-key-[0-9a-f-]{36}$/.test(q.name))id=q.name;
  if(!id&&['security_group','floating_ip','port','volume','other'].includes(q.kind)){
   const paths:Record<string,[string,string]>={other:['security-group-rules','security_group_rules'],security_group:['security-groups','security_groups'],floating_ip:['floatingips','floatingips'],port:['ports','ports'],volume:['volumes/detail','volumes']};
   const [path,set]=paths[q.kind]!,query=q.kind==='other'||q.kind==='floating_ip'?'?limit=100':'?limit=100&name='+encodeURIComponent(q.name);
   const data=await this.api(q.kind==='volume'?'volumev3':'network','GET',path+query) as Record<string,{id:string;description?:string;metadata?:{ledger?:string}}[]>;
   const matches=data[set]?.filter(v=>v.description?.includes('ledger='+q.ledgerId)||v.metadata?.ledger===q.ledgerId);if(matches?.length===1)id=matches[0]!.id;else if(matches?.length===0&&data[set]!.length<100&&!(data[set+'_links'] as {rel?:string}[]|undefined)?.some(l=>l.rel==='next'))return null;
  }
  if(!id||(q.kind==='key_pair'?!/^[A-Za-z0-9_-]{1,255}$/.test(id):!UUID.test(id)))return undefined;
  const endpoints={other:['network','security-group-rules','security_group_rule'],key_pair:['compute','os-keypairs','keypair'],volume:['volumev3','volumes','volume'],security_group:['network','security-groups','security_group'],port:['network','ports','port'],floating_ip:['network','floatingips','floatingip']} as const;
  const path=endpoints[q.kind as keyof typeof endpoints];if(!path)return undefined;
  try{const result=await this.api(path[0],'GET',path[1]+'/'+encodeURIComponent(id)) as Record<string,{id?:string;name?:string;status?:string;port_id?:string|null}>;
   const item=result[path[2]];if(!item||(q.kind==='key_pair'?item.name:item.id)!==id)return undefined;
   if(!q.providerId&&q.kind==='key_pair'&&!String((item as {public_key?:string}).public_key??'').includes('ledger='+q.ledgerId))return undefined;
   return {id,...q.kind==='volume'?{unattached:item.status==='available'}:q.kind==='floating_ip'?{unattached:!item.port_id}:q.kind==='port'?{unattached:!(item as {device_id?:string}).device_id}:{}};
  }catch(e){if(e instanceof AppError&&e.code==='not_found'&&(q.providerId||q.kind==='key_pair'))return null;throw e;}
 }
 async consoleOutput(id:string){const value=await this.api('compute','POST','servers/'+osId(id)+'/action',{'os-getConsoleOutput':{}}) as {output?:string};return typeof value.output==='string'?value.output:'';}
}
