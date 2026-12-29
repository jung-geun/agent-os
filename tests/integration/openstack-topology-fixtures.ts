/*
 * Fake data only: one made-up OpenStack project as Neutron and Nova list it (documentation and private addresses, made-up ids), for the
 * topology tests, the real-browser test and the window audit. It covers two routers, a visible and a hidden gateway port, a floating IP on
 * a server and an idle one, a down and an errored port, a load balancer, DHCP ports, a port with no device, a server with no port, and
 * resources of another project that an administrator's token would also list.
 */
import type {OpenStackRow,OpenStackTopologyRows} from '../../apps/control/src/remote-vm-topology.ts';

export const PROJECT='7d0a5b11c2e34f60a1b2c3d4e5f60718';
const OTHER='0000000000000000000000000000beef';
export const uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
export const NET={public:uid(1),private:uid(2),app:uid(3),db:uid(4),foreign:uid(9)};
export const ROUTER={main:uid(11),inner:uid(12)};
export const SERVER={web:uid(21),stopped:uid(22),broken:uid(23),building:uid(24)};

const network=(id:string,name:string,extra:OpenStackRow={}):OpenStackRow=>({id,name,status:'ACTIVE',admin_state_up:true,project_id:PROJECT,shared:false,'router:external':false,...extra});
const subnet=(n:number,networkId:string,cidr:string,gateway:string|null,dhcp=true):OpenStackRow=>({id:uid(100+n),network_id:networkId,name:'subnet-'+n,cidr,gateway_ip:gateway,enable_dhcp:dhcp,ip_version:4});
const port=(n:number,networkId:string,deviceOwner:string,deviceId:string,ip:string,extra:OpenStackRow={}):OpenStackRow=>({id:uid(200+n),network_id:networkId,device_owner:deviceOwner,device_id:deviceId,name:'',status:'ACTIVE',admin_state_up:true,project_id:PROJECT,mac_address:'fa:16:3e:00:00:'+String(n).padStart(2,'0'),fixed_ips:[{ip_address:ip,subnet_id:uid(101)}],...extra});
const router=(id:string,name:string,gateway:OpenStackRow|null):OpenStackRow=>({id,name,status:'ACTIVE',admin_state_up:true,project_id:PROJECT,external_gateway_info:gateway});

export function topologyRows():OpenStackTopologyRows{
 return {
  projectId:PROJECT,warnings:[],truncated:false,
  networks:[
   network(NET.private,'tarsus-private'),
   network(NET.public,'public',{project_id:OTHER,'router:external':true,shared:true}),
   network(NET.app,'tarsus-app-tier-network-with-a-rather-long-name-for-layout'),
   network(NET.db,'tarsus-db 데이터베이스 전용망'),
   network(NET.foreign,'someone-else',{project_id:OTHER}),
  ],
  subnets:[subnet(1,NET.public,'203.0.113.0/24','203.0.113.1',false),subnet(2,NET.private,'10.0.0.0/24','10.0.0.1'),subnet(3,NET.app,'10.1.0.0/24','10.1.0.1'),subnet(4,NET.db,'10.2.0.0/24',null)],
  routers:[router(ROUTER.main,'tarsus-router-main',{network_id:NET.public,external_fixed_ips:[{ip_address:'203.0.113.10'}]}),router(ROUTER.inner,'tarsus-router-inner',null),{...router(uid(13),'other-router',null),project_id:OTHER}],
  ports:[
   port(1,NET.private,'network:router_interface',ROUTER.main,'10.0.0.1'),
   port(2,NET.app,'network:router_interface',ROUTER.main,'10.1.0.1'),
   port(3,NET.app,'network:router_interface_distributed',ROUTER.inner,'10.1.0.2'),
   port(4,NET.db,'network:router_interface',ROUTER.inner,'10.2.0.2'),
   port(5,NET.private,'compute:nova',SERVER.web,'10.0.0.11'),
   port(6,NET.app,'compute:nova',SERVER.web,'10.1.0.11'),
   port(7,NET.private,'compute:az1',SERVER.stopped,'10.0.0.12',{status:'DOWN'}),
   port(8,NET.db,'compute:nova',SERVER.broken,'10.2.0.13',{status:'ERROR'}),
   port(9,NET.app,'Octavia','lb-'+uid(31),'10.1.0.40',{name:'octavia-lb-tarsus'}),
   port(10,NET.private,'network:dhcp','dhcp-'+NET.private,'10.0.0.2'),
   port(11,NET.app,'network:dhcp','dhcp-'+NET.app,'10.1.0.3'),
   port(12,NET.private,'',  '','10.0.0.200',{name:'tarsus-spare-port',status:'DOWN'}),
   port(13,NET.public,'network:floatingip',uid(41),'203.0.113.50'),
   port(14,NET.foreign,'compute:nova',uid(42),'192.168.9.9',{project_id:OTHER}),
  ],
  floatingIps:[
   {id:uid(51),floating_ip_address:'203.0.113.50',port_id:uid(205),fixed_ip_address:'10.0.0.11',floating_network_id:NET.public},
   {id:uid(52),floating_ip_address:'203.0.113.51',port_id:null,floating_network_id:NET.public},
  ],
  servers:[
   {id:SERVER.web,name:'tarsus-web-01',status:'ACTIVE'},
   {id:SERVER.stopped,name:'tarsus-batch-worker-with-a-very-long-server-name-that-has-to-wrap',status:'SHUTOFF'},
   {id:SERVER.broken,name:'tarsus-db-01',status:'ERROR'},
   {id:SERVER.building,name:'tarsus-new-server',status:'BUILD'},
  ],
 };
}
