import type {RemoteVmLinkState,RemoteVmTopology,RemoteVmTopologyDevice,RemoteVmTopologyDeviceKind,RemoteVmTopologyNetwork} from '@agent-os/contracts/remote-vm';

/* What openstack-topology.tsx draws: which networks get a switch, which devices are listed and how wide the picture may be. Pure. */

/** Switch columns drawn side by side (openstack-topology.css). More networks are listed with each port's cable and network name. */
export const topologyRailLimit=6;
/** Cable colours of internal networks (openstack-topology.css data-net); external networks have their own. */
export const topologyColours=6;

export const linkLabels:Record<RemoteVmLinkState,string>={up:'연결됨',down:'끊김',building:'준비 중',error:'오류',disabled:'사용 안 함',unknown:'상태 모름'};
export const deviceStateLabels:Record<RemoteVmLinkState,string>={up:'동작 중',down:'정지',building:'전환 중',error:'오류',disabled:'사용 안 함',unknown:'상태 모름'};
export const deviceKindLabels:Record<RemoteVmTopologyDeviceKind,string>={router:'라우터',load_balancer:'부하 분산기',server:'서버',unattached:'장치 없음',other:'기타 장치',service:'네트워크 서비스'};

export interface TopologySwitch extends RemoteVmTopologyNetwork {colour:string;/** Cables of the listed devices into this network. */ports:number}
export interface TopologyView {
 /** Every network, for the filter and the switch list. */
 networks:TopologySwitch[];
 /** The networks of the listed devices (all of them without a filter): the switch columns. */
 rails:TopologySwitch[];
 devices:RemoteVmTopologyDevice[];
 /** DHCP and other Neutron service devices left out. */
 hidden:number;
 fit:'rails'|'stack';
}

export function topologyView(topology:RemoteVmTopology,{network='',service=false}:{network?:string;service?:boolean}={}):TopologyView{
 const selected=topology.networks.some(item=>item.id===network)?network:'';
 const matching=topology.devices.filter(device=>!selected||device.ports.some(port=>port.networkId===selected));
 const devices=matching.filter(device=>service||device.kind!=='service');
 const count=new Map<string,number>();
 for(const device of devices)for(const port of device.ports)count.set(port.networkId,(count.get(port.networkId)??0)+1);
 let internal=0;
 const networks=topology.networks.map(item=>({...item,colour:item.external?'external':String(internal++%topologyColours),ports:count.get(item.id)??0}));
 const rails=selected?networks.filter(item=>item.id===selected||count.has(item.id)):networks;
 return {networks,rails,devices,hidden:matching.length-devices.length,fit:rails.length>0&&rails.length<=topologyRailLimit?'rails':'stack'};
}
