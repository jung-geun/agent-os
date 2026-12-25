import {randomBytes,randomUUID} from 'node:crypto';
import {sendJson,startFake,type FakeServer} from './fake-cloud-common.ts';

/**
 * Fake OpenStack: Keystone v3 (password with project scope, or application credential) returning X-Subject-Token and a catalog that
 * points compute/image/network at this same server; Nova, Glance and Neutron answer only with that token.
 */
export interface FakeOsServer {description?:string|undefined;metadata?:Record<string,string>;id:string;name:string;status:string;flavor:string;image:string;floating:string|null;fixed:string;keyName:string;securityGroups:string[];userData:string|null;bootVolume:number|null;console:string}
export interface FakeOsFloatingIp {id:string;address:string;portId:string|null;projectId:string;networkId:string;description:string}
export interface FakeOpenStack extends FakeServer {
 authUrl:string;servers:Map<string,FakeOsServer>;keypairs:Map<string,string>;
 groups:Map<string,{name:string;description?:string;rules:{readonly id:string;cidr:string;min:number;max:number;protocol:string;direction:string}[]}>;
 authBodies:unknown[];calls:string[];
 /** Neutron floating IPs (the project's, linked to a server port or idle) and the external networks they come from. */
 projectId:string;floatingIps:Map<string,FakeOsFloatingIp>;externalNetworks:{id:string;name:string}[];
 /** Routers by id: the internal network they serve and the external network of their gateway. */
 routers:Map<string,{networkId:string;gatewayNetworkId:string}>;
 /** Port id of a server (stable). */
 portOf:(serverId:string)=>string;
 /** What the owner does in the console: an address allocated to the project, linked to a server when given. */
 addFloating:(address:string,serverId?:string)=>FakeOsFloatingIp;
}
export const OS_FLAVORS=[{id:'f1',name:'m1.small',vcpus:1,ram:2048,disk:20},{id:'f2',name:'m1.medium',vcpus:2,ram:4096,disk:40}];
export const OS_IMAGE='6f1b6c2a-0c4e-4a7e-9a55-6a1f0c2b7d11',OS_NETWORK='0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
export async function startFakeOpenStack(credentials:{username:string;password:string;project:string;appId:string;appSecret:string;region:string}):Promise<FakeOpenStack>{
 const floatingIps=new Map<string,FakeOsFloatingIp>(),externalNetworks=[{id:'ffffffff-4e5f-4a6b-8c7d-9e0f1a2b3c4d',name:'public'}],routers:FakeOpenStack['routers']=new Map(),ports=new Map<string,string>(),projectId='7d0a5b11c2e34f60a1b2c3d4e5f60718';
 const namedPorts=new Map<string,{id:string;name:string;description:string;network_id:string;security_groups:string[];device_id:string}>(),volumes=new Map<string,{id:string;size:number;imageRef:string;name:string;description:string;metadata:Record<string,string>;status:string}>(),bootIds=new Map<string,string>();
 const portOf=(serverId:string)=>{let id=ports.get(serverId);if(!id){id=randomUUID();ports.set(serverId,id);}return id;};
 const linkedAddress=(serverId:string)=>[...floatingIps.values()].find(item=>item.portId&&item.portId===ports.get(serverId))?.address??null;
 const servers=new Map<string,FakeOsServer>(),keypairs=new Map<string,string>(),groups:FakeOpenStack['groups']=new Map(),authBodies:unknown[]=[],calls:string[]=[],tokens=new Set<string>();
 const existing=randomUUID();
 servers.set(existing,{id:existing,name:'build-runner',status:'SHUTOFF',flavor:'f2',image:OS_IMAGE,floating:null,fixed:'10.0.0.7',keyName:'owner',securityGroups:['default'],userData:null,bootVolume:null,console:''});
 let base='';
 const serverView=(item:FakeOsServer)=>({id:item.id,name:item.name,status:item.status,flavor:{id:item.flavor,links:[]},image:item.bootVolume?'':{id:item.image},key_name:item.keyName,'OS-EXT-AZ:availability_zone':'nova',created:'2026-12-01T00:00:00Z',metadata:item.metadata??{},
  addresses:{private:[{addr:item.fixed,version:4,'OS-EXT-IPS:type':'fixed'},...(item.floating??linkedAddress(item.id))?[{addr:(item.floating??linkedAddress(item.id))!,version:4,'OS-EXT-IPS:type':'floating'}]:[]]},security_groups:item.securityGroups.map(name=>({name}))});
 const server=await startFake((request,body,response)=>{
  const url=new URL(request.url!,'http://fake'),path=url.pathname,method=request.method!;
  if(path==='/identity/v3/auth/tokens'&&method==='POST'){
   const value=JSON.parse(body) as {auth:{identity:{methods:string[];password?:{user:{name:string;domain:{name:string};password:string}};application_credential?:{id:string;secret:string}};scope?:{project:{name?:string;id?:string;domain?:{name:string}}}}};
   authBodies.push(value);
   const identity=value.auth.identity;
   const ok=identity.methods[0]==='password'?identity.password?.user.name===credentials.username&&identity.password.user.password===credentials.password&&identity.password.user.domain.name==='Default'&&value.auth.scope?.project.name===credentials.project
    :identity.methods[0]==='application_credential'&&identity.application_credential?.id===credentials.appId&&identity.application_credential.secret===credentials.appSecret;
   if(!ok)return sendJson(response,401,{error:{code:401,title:'Unauthorized',message:'The request you have made requires authentication.'}});
   const token='gAAAA'+randomBytes(16).toString('hex');tokens.add(token);
   const endpoint=(type:string,suffix:string)=>({type,endpoints:[{interface:'public',region_id:credentials.region,region:credentials.region,url:base+suffix},{interface:'internal',region_id:credentials.region,url:'http://10.0.0.1/internal'}]});
   return sendJson(response,201,{token:{project:{id:projectId,name:credentials.project},expires_at:new Date(Date.now()+3600_000).toISOString(),catalog:[endpoint('compute','/compute/v2.1'),endpoint('image','/image'),endpoint('network','/network'),endpoint('identity','/identity/v3'),endpoint('volumev3','/volume/v3/'+projectId)]}},{'x-subject-token':token});
  }
  if(!tokens.has(String(request.headers['x-auth-token']??'')))return sendJson(response,401,{error:{code:401,message:'The request you have made requires authentication.'}});
  calls.push(method+' '+path);
  const parts=path.split('/').filter(Boolean);
  if(parts[0]==='volume'&&parts[3]==='volumes'){
   if(method==='POST'){const {volume}=JSON.parse(body),id=randomUUID();volumes.set(id,{...volume,id,status:'available'});return sendJson(response,202,{volume:volumes.get(id)});}
   if(parts[4]==='detail')return sendJson(response,200,{volumes:[...volumes.values()]});
   const volume=volumes.get(parts[4]!);return sendJson(response,volume?200:404,volume?{volume}:{error:{message:'Volume not found'}});
  }
  if(parts[0]==='compute'){
   const rest=parts.slice(2);
   if(rest[0]==='flavors'&&rest[1]==='detail')return sendJson(response,200,{flavors:OS_FLAVORS});
   if(rest[0]==='os-keypairs'&&method==='GET'){const name=rest[1]??'';if(!name)return sendJson(response,200,{keypairs:[...keypairs.entries()].map(([n,k])=>({keypair:{name:n,public_key:k}}))});return sendJson(response,keypairs.has(name)?200:404,keypairs.has(name)?{keypair:{name,public_key:keypairs.get(name)}}:{itemNotFound:{message:'no key'}});}
   if(rest[0]==='os-keypairs'&&method==='POST'){const value=JSON.parse(body) as {keypair:{name:string;public_key:string}};if(keypairs.has(value.keypair.name))return sendJson(response,409,{conflictingRequest:{code:409,message:'Key pair \''+value.keypair.name+'\' already exists.'}});keypairs.set(value.keypair.name,value.keypair.public_key);return sendJson(response,200,{keypair:{name:value.keypair.name}});}
   if(rest[0]==='servers'&&!rest[1]&&method==='GET')return sendJson(response,200,{servers:[...servers.values()].map(item=>({id:item.id,name:item.name,links:[]}))},request.headers['x-openstack-nova-api-version']==='2.19'?{'x-openstack-nova-api-version':'2.19'}:{});
   if(rest[0]==='servers'&&rest[1]==='detail')return sendJson(response,200,{servers:[...servers.values()].map(serverView)});
   if(rest[0]==='servers'&&!rest[1]&&method==='POST'){
    const value=JSON.parse(body) as {server:{name:string;description?:string;flavorRef:string;imageRef?:string;key_name:string;security_groups?:{name:string}[];networks:{port?:string}[];user_data?:string;metadata?:Record<string,string>;block_device_mapping_v2?:{uuid:string;volume_size:number}[]}};
    if(!keypairs.has(value.server.key_name))return sendJson(response,400,{badRequest:{code:400,message:'Invalid key_name provided.'}});
    if(!OS_FLAVORS.some(item=>item.id===value.server.flavorRef))return sendJson(response,400,{badRequest:{code:400,message:'Flavor not found'}});
    const id=randomUUID(),bdm=value.server.block_device_mapping_v2?.[0];
    const port=namedPorts.get(value.server.networks[0]?.port??'');if(!port)return sendJson(response,400,{badRequest:{message:'Unknown port'}});port.device_id=id;ports.set(id,port.id);const volume=bdm?volumes.get(bdm.uuid):undefined;if(bdm&&!volume)return sendJson(response,400,{badRequest:{message:'Unknown boot volume'}});if(volume){volume.status='in-use';bootIds.set(id,volume.id);}
    servers.set(id,{id,name:value.server.name,description:value.server.description,status:'BUILD',flavor:value.server.flavorRef,image:value.server.imageRef??volume?.imageRef??'',floating:null,fixed:'10.0.0.'+(servers.size+20),keyName:value.server.key_name,securityGroups:port.security_groups.map(id=>groups.get(id)!.name),userData:value.server.user_data?Buffer.from(value.server.user_data,'base64').toString():null,bootVolume:volume?.size??null,console:'',metadata:value.server.metadata??{}});
    return sendJson(response,202,{server:{id,links:[],adminPass:'should-not-matter'}});
   }
   if(rest[0]==='servers'&&rest[1]){
    const item=servers.get(rest[1]);if(!item)return sendJson(response,404,{itemNotFound:{code:404,message:'Instance '+rest[1]+' could not be found.'}});
    if(!rest[2]&&method==='GET')return sendJson(response,200,{server:serverView(item)});
    if(!rest[2]&&method==='DELETE'){for(const fip of floatingIps.values())if(fip.portId&&fip.portId===ports.get(item.id))fip.portId=null;const p=namedPorts.get(ports.get(item.id)!);if(p)p.device_id='';volumes.delete(bootIds.get(item.id)!);servers.delete(item.id);response.writeHead(204);response.end();return;}
    if(rest[2]==='action'){
     const value=JSON.parse(body) as Record<string,unknown>;
     if('os-start' in value){item.status='ACTIVE';response.writeHead(202);response.end();return;}
     if('os-stop' in value){item.status='SHUTOFF';response.writeHead(202);response.end();return;}
     if('reboot' in value){item.status='ACTIVE';response.writeHead(202);response.end();return;}
     if('os-getConsoleOutput' in value)return sendJson(response,200,{output:item.console});
    }
   }
  }
  if(parts[0]==='image'&&parts[1]==='v2'&&parts[2]==='images')return sendJson(response,200,{images:[{id:'1d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a',name:'cirros-0.6',visibility:'public',os_distro:'cirros'},{id:OS_IMAGE,name:'Ubuntu 24.04 LTS',visibility:'public',os_distro:'ubuntu',os_version:'24.04',min_disk:10}]});
  if(parts[0]==='network'&&parts[1]==='v2.0'){
   if(parts[2]==='networks'){
    const all=[{id:OS_NETWORK,name:'private','router:external':false},...externalNetworks.map(item=>({id:item.id,name:item.name,'router:external':true}))];
    return sendJson(response,200,{networks:url.searchParams.get('router:external')==='true'?all.filter(item=>item['router:external']):all});
   }
   if(parts[2]==='ports'&&method==='POST'){const {port}=JSON.parse(body),id=randomUUID();namedPorts.set(id,{...port,id,device_id:''});return sendJson(response,201,{port:namedPorts.get(id)});}
   if(parts[2]==='ports'&&parts[3]){const port=namedPorts.get(parts[3]);if(!port)return sendJson(response,404,{NeutronError:{message:'No such port'}});if(method==='DELETE'){namedPorts.delete(port.id);response.writeHead(204);response.end();return;}return sendJson(response,200,{port});}
   if(parts[2]==='ports'&&method==='GET'){
    const device=url.searchParams.get('device_id');
    if(device){const item=servers.get(device);return sendJson(response,200,{ports:item?[{id:portOf(item.id),network_id:OS_NETWORK,device_id:item.id,fixed_ips:[{ip_address:item.fixed}]}]:[]});}
    if(url.searchParams.get('device_owner')==='network:router_interface'){const network=url.searchParams.get('network_id');return sendJson(response,200,{ports:[...routers.entries()].filter(([,router])=>router.networkId===network).map(([id])=>({id:randomUUID(),device_id:id,network_id:network}))});}
    return sendJson(response,200,{ports:[...namedPorts.values()].filter(p=>!url.searchParams.get('name')||p.name===url.searchParams.get('name'))});
   }
   if(parts[2]==='routers'&&parts[3]){const router=routers.get(parts[3]);if(!router)return sendJson(response,404,{NeutronError:{message:'Router not found'}});return sendJson(response,200,{router:{id:parts[3],external_gateway_info:{network_id:router.gatewayNetworkId}}});}
   if(parts[2]==='floatingips'){
    const view=(item:FakeOsFloatingIp)=>({id:item.id,floating_ip_address:item.address,port_id:item.portId,status:item.portId?'ACTIVE':'DOWN',project_id:item.projectId,floating_network_id:item.networkId,description:item.description});
    if(method==='GET'&&!parts[3]){
     const port=url.searchParams.get('port_id'),status=url.searchParams.get('status'),project=url.searchParams.get('project_id');
     return sendJson(response,200,{floatingips:[...floatingIps.values()].filter(item=>(!port||item.portId===port)&&(!status||(item.portId?'ACTIVE':'DOWN')===status)&&(!project||item.projectId===project)).map(view)});
    }
    if(method==='POST'&&!parts[3]){
     const value=JSON.parse(body) as {floatingip:{floating_network_id:string;description?:string}};
     if(!externalNetworks.some(item=>item.id===value.floatingip.floating_network_id))return sendJson(response,400,{NeutronError:{message:'Network '+value.floatingip.floating_network_id+' is not a valid external network'}});
     const item:FakeOsFloatingIp={id:randomUUID(),address:'10.20.30.'+(100+floatingIps.size),portId:null,projectId,networkId:value.floatingip.floating_network_id,description:value.floatingip.description??''};floatingIps.set(item.id,item);
     return sendJson(response,201,{floatingip:view(item)});
    }
    const item=floatingIps.get(parts[3]??'');
    if(!item)return sendJson(response,404,{NeutronError:{message:'Floating IP '+parts[3]+' could not be found'}});
    if(method==='PUT'){
     const value=JSON.parse(body) as {floatingip:{port_id?:string|null}};
     if(value.floatingip.port_id){if(![...ports.values()].includes(value.floatingip.port_id))return sendJson(response,404,{NeutronError:{message:'Port not found'}});if([...floatingIps.values()].some(other=>other.id!==item.id&&other.portId===value.floatingip.port_id))return sendJson(response,409,{NeutronError:{message:'port already has a floating IP'}});}
     item.portId=value.floatingip.port_id??null;return sendJson(response,200,{floatingip:view(item)});
    }
    if(method==='DELETE'){floatingIps.delete(item.id);response.writeHead(204);response.end();return;}
    return sendJson(response,200,{floatingip:view(item)});
   }
   if(parts[2]==='security-groups'&&method==='GET'){const id=parts[3];if(!id)return sendJson(response,200,{security_groups:[...groups.entries()].map(([id,g])=>({id,...g}))});return sendJson(response,groups.has(id)?200:404,groups.has(id)?{security_group:{id,...groups.get(id)}}:{NeutronError:{message:'group not found'}});}
   if(parts[2]==='security-groups'&&method==='POST'){const value=JSON.parse(body) as {security_group:{name:string;description:string}};const id=randomUUID();groups.set(id,{name:value.security_group.name,description:value.security_group.description,rules:[]});return sendJson(response,201,{security_group:{id,name:value.security_group.name}});}
   if(parts[2]==='security-groups'&&method==='DELETE'){const group=groups.get(parts[3]!);const inUse=group&&([...servers.values()].some(item=>item.securityGroups.includes(group.name))||[...namedPorts.values()].some(p=>p.security_groups.includes(parts[3]!)));if(inUse)return sendJson(response,409,{NeutronError:{message:'Security Group in use',type:'SecurityGroupInUse'}});groups.delete(parts[3]!);response.writeHead(204);response.end();return;}
   if(parts[2]==='security-group-rules'&&method==='POST'){const {security_group_rule:r}=JSON.parse(body),id=randomUUID(),group=groups.get(r.security_group_id);if(!group)return sendJson(response,404,{NeutronError:{message:'group not found'}});
    group.rules.push(Object.defineProperties({cidr:r.remote_ip_prefix,min:r.port_range_min,max:r.port_range_max,protocol:r.protocol,direction:r.direction},{id:{value:id},description:{value:r.description}}) as never);return sendJson(response,201,{security_group_rule:{id}});}
   if(parts[2]==='security-group-rules'&&method==='GET'){
    const g=url.searchParams.get('security_group_id'),rules=[...groups.entries()].filter(([id])=>!g||id===g).flatMap(([id,group])=>group.rules.map(r=>({id:r.id,description:(r as {description?:string}).description,security_group_id:id,direction:r.direction,protocol:r.protocol,port_range_min:r.min,port_range_max:r.max,remote_ip_prefix:r.cidr,ethertype:'IPv4'})));
    if(!parts[3])return sendJson(response,200,{security_group_rules:rules});const rule=rules.find(r=>r.id===parts[3]);return sendJson(response,rule?200:404,rule?{security_group_rule:rule}:{NeutronError:{message:'rule not found'}});}
   if(parts[2]==='security-group-rules'&&method==='DELETE'){for(const group of groups.values())group.rules=group.rules.filter(rule=>rule.id!==parts[3]);response.writeHead(204);response.end();return;}
  }
  return sendJson(response,404,{itemNotFound:{code:404,message:'unknown '+method+' '+path}});
 });
 base=server.url;
 return {...server,authUrl:server.url+'/identity',servers,keypairs,groups,authBodies,calls,projectId,floatingIps,externalNetworks,routers,portOf,
  addFloating:(address,serverId)=>{const item:FakeOsFloatingIp={id:randomUUID(),address,portId:serverId?portOf(serverId):null,projectId,networkId:externalNetworks[0]!.id,description:'owner'};floatingIps.set(item.id,item);return item;}};
}
