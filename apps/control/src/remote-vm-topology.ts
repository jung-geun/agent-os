import type {RemoteVmLinkState,RemoteVmTopology,RemoteVmTopologyDevice,RemoteVmTopologyDeviceKind,RemoteVmTopologyNetwork,RemoteVmTopologyPort,RemoteVmTopologySubnet} from '@agent-os/contracts/remote-vm';
import {cleanCloudText,ipOrNull} from './remote-vm-common.ts';

/*
 * Turns the Neutron and Nova lists of one project into the port-and-cable picture (RemoteVmTopology). Pure: the OpenStack driver does the
 * reading. Everything a cloud returns is untrusted, so only checked ids, literal IPs and bounded printable names pass through.
 * Sources: https://docs.openstack.org/api-ref/network/v2/#ports , #routers-routers , #floating-ips-floatingips
 */

export type OpenStackRow=Record<string,unknown>;
/** The raw lists. null: that list could not be read (its warning says why). */
export interface OpenStackTopologyRows {
 projectId:string|null;
 networks:OpenStackRow[];ports:OpenStackRow[];
 subnets:OpenStackRow[]|null;routers:OpenStackRow[]|null;floatingIps:OpenStackRow[]|null;servers:OpenStackRow[]|null;
 warnings:string[];truncated:boolean;
}

const ID=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CIDR=/^[0-9A-Fa-f:.]{2,45}\/\d{1,3}$/;
const MAC=/^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
const idOf=(value:unknown)=>typeof value==='string'&&ID.test(value)?value:'';
const text=(value:unknown,max=80)=>typeof value==='string'?cleanCloudText(value,[],max):'';
const object=(value:unknown):OpenStackRow=>value&&typeof value==='object'&&!Array.isArray(value)?value as OpenStackRow:{};
const rows=(value:unknown):OpenStackRow[]=>Array.isArray(value)?value.map(object):[];
const short=(id:string)=>id.slice(0,8);

const portStates:Record<string,RemoteVmLinkState>={ACTIVE:'up',DOWN:'down',BUILD:'building',ERROR:'error'};
/** Neutron port, network and router: the administrative switch wins over the reported status. */
const linkState=(row:OpenStackRow):RemoteVmLinkState=>row.admin_state_up===false?'disabled':portStates[String(row.status)]??'unknown';
const serverStates:Record<string,RemoteVmLinkState>={ACTIVE:'up',SHUTOFF:'down',STOPPED:'down',SUSPENDED:'down',PAUSED:'down',SHELVED:'down',SHELVED_OFFLOADED:'down',DELETED:'down',SOFT_DELETED:'down',BUILD:'building',REBUILD:'building',REBOOT:'building',HARD_REBOOT:'building',MIGRATING:'building',RESIZE:'building',VERIFY_RESIZE:'building',ERROR:'error'};

/** Whose port is it (Neutron device_owner). null: internal plumbing that is not drawn (the floating IP's own port, HA heartbeat ports). */
function kindOfOwner(owner:string,deviceId:string):RemoteVmTopologyDeviceKind|null{
 if(owner==='network:floatingip'||owner==='network:router_ha_interface')return null;
 if(owner.startsWith('compute:')||owner.startsWith('baremetal:'))return 'server';
 if(owner==='network:router_interface'||owner==='network:router_interface_distributed'||owner==='network:ha_router_replicated_interface'||owner==='network:router_gateway')return 'router';
 if(owner==='Octavia'||owner.toLowerCase().startsWith('network:loadbalancer')||owner==='neutron:LOADBALANCERV2')return 'load_balancer';
 if(owner.startsWith('network:'))return 'service';
 return !owner&&!deviceId?'unattached':'other';
}
const kindOrder:RemoteVmTopologyDeviceKind[]=['router','load_balancer','server','unattached','other','service'];
const names=new Intl.Collator('ko-KR',{numeric:true,sensitivity:'base'});
const byName=(a:{name:string;id:string},b:{name:string;id:string})=>names.compare(a.name,b.name)||a.id.localeCompare(b.id);

export function buildTopology(raw:OpenStackTopologyRows,now:number):RemoteVmTopology{
 const mine=(row:OpenStackRow)=>{const project=String(row.project_id??row.tenant_id??'');return !raw.projectId||project===raw.projectId;};
 const addresses=(list:unknown)=>[...new Set(rows(list).map(item=>ipOrNull(item.ip_address)).filter((ip):ip is string=>!!ip))];

 const floating=new Map<string,string[]>(),idle:string[]=[];
 for(const item of raw.floatingIps??[]){
  const address=ipOrNull(item.floating_ip_address),port=idOf(item.port_id);if(!address)continue;
  if(port)floating.set(port,[...floating.get(port)??[],address]);
  else if(!item.port_id)idle.push(address);
 }

 const devices=new Map<string,RemoteVmTopologyDevice>();
 const device=(key:string,create:()=>Omit<RemoteVmTopologyDevice,'ports'>)=>{let found=devices.get(key);if(!found){found={...create(),ports:[]};devices.set(key,found);}return found;};
 for(const server of raw.servers??[]){
  const id=idOf(server.id);if(!id)continue;const status=text(server.status,30);
  device('server:'+id,()=>({id,kind:'server',name:text(server.name)||'서버 '+short(id),state:serverStates[status]??'unknown',status}));
 }
 const routers=new Map<string,OpenStackRow>();
 for(const router of raw.routers??[]){
  const id=idOf(router.id);if(!id||!mine(router))continue;routers.set(id,router);
  device('router:'+id,()=>({id,kind:'router',name:text(router.name)||'라우터 '+short(id),state:linkState(router),status:text(router.status,30)}));
 }

 for(const port of raw.ports){
  const id=idOf(port.id),networkId=idOf(port.network_id);if(!id||!networkId||!mine(port))continue;
  const owner=typeof port.device_owner==='string'?port.device_owner:'',deviceId=idOf(port.device_id),kind=kindOfOwner(owner,deviceId);if(!kind)continue;
  const state=linkState(port),status=text(port.status,30),named=text(port.name);
  const key=kind==='unattached'||!deviceId?kind+':'+id:kind+':'+deviceId;
  const target=device(key,()=>{
   const label=kind==='server'?'서버 '+short(deviceId||id):kind==='router'?'라우터 '+short(deviceId||id):kind==='load_balancer'?named||'부하 분산기 '+short(deviceId||id):kind==='unattached'?named||'분리된 포트 '+short(id):kind==='service'?(owner==='network:dhcp'?'DHCP':owner==='network:distributed'?'메타데이터':named||owner.slice('network:'.length)||'네트워크 서비스'):named||text(owner,40)||'장치 '+short(deviceId||id);
   // A server or router that its own list did not name has an unknown state; the others are their port.
   const own=kind==='server'||kind==='router';
   return {id:deviceId&&kind!=='unattached'?deviceId:id,kind,name:label,state:own?'unknown':state,status:own?'':status};
  });
  target.ports.push({id,networkId,state,addresses:addresses(port.fixed_ips),floatingIps:floating.get(id)??[],mac:MAC.test(String(port.mac_address))?String(port.mac_address):null,gateway:owner==='network:router_gateway'});
 }

 // Neutron usually hides a router's gateway port from the project that owns the router: its uplink comes from the router itself.
 for(const [id,router] of routers){
  const gateway=object(router.external_gateway_info),networkId=idOf(gateway.network_id);if(!networkId)continue;
  const target=devices.get('router:'+id)!;
  if(target.ports.some(port=>port.networkId===networkId)){for(const port of target.ports)if(port.networkId===networkId)port.gateway=true;continue;}
  target.ports.push({id:'gateway-'+id,networkId,state:linkState(router),addresses:addresses(gateway.external_fixed_ips),floatingIps:[],mac:null,gateway:true});
 }

 const used=new Set([...devices.values()].flatMap(item=>item.ports.map(port=>port.networkId)));
 const subnets=new Map<string,RemoteVmTopologySubnet[]>();
 for(const subnet of raw.subnets??[]){
  const id=idOf(subnet.id),networkId=idOf(subnet.network_id),cidr=String(subnet.cidr??'');if(!id||!networkId||!CIDR.test(cidr))continue;
  subnets.set(networkId,[...subnets.get(networkId)??[],{id,name:text(subnet.name),cidr,gateway:ipOrNull(subnet.gateway_ip),dhcp:subnet.enable_dhcp===true}]);
 }
 const networks=new Map<string,RemoteVmTopologyNetwork>();
 for(const network of raw.networks){
  const id=idOf(network.id);if(!id)continue;
  const external=network['router:external']===true,shared=network.shared===true;
  // An administrator's token lists every project's networks: only this project's, the shared and external ones, and those it is cabled to.
  if(!mine(network)&&!shared&&!external&&!used.has(id))continue;
  networks.set(id,{id,name:text(network.name)||'네트워크 '+short(id),external,shared,state:linkState(network),subnets:(subnets.get(id)??[]).sort((a,b)=>a.cidr.localeCompare(b.cidr))});
 }
 for(const id of used)if(!networks.has(id))networks.set(id,{id,name:'네트워크 '+short(id),external:false,shared:false,state:'unknown',subnets:subnets.get(id)??[]});

 const ordered=[...networks.values()].sort((a,b)=>Number(b.external)-Number(a.external)||byName(a,b));
 const rank=new Map(ordered.map((network,index)=>[network.id,index]));
 const portOrder=(a:RemoteVmTopologyPort,b:RemoteVmTopologyPort)=>Number(b.gateway)-Number(a.gateway)||rank.get(a.networkId)!-rank.get(b.networkId)!||names.compare(a.addresses[0]??'',b.addresses[0]??'')||a.id.localeCompare(b.id);
 return {
  networks:ordered,
  devices:[...devices.values()].map(item=>({...item,ports:item.ports.sort(portOrder)})).sort((a,b)=>kindOrder.indexOf(a.kind)-kindOrder.indexOf(b.kind)||byName(a,b)),
  idleFloatingIps:idle.sort(names.compare),warnings:[...raw.warnings],truncated:raw.truncated,collectedAt:new Date(now).toISOString(),
 };
}
