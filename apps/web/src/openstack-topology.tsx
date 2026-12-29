import {useId,useState,type CSSProperties} from 'react';
import {useQuery} from '@tanstack/react-query';
import type {RemoteVmTopology,RemoteVmTopologyDevice,RemoteVmTopologyPort} from '@agent-os/contracts/remote-vm';
import {api} from './api.ts';
import {errorText,when,monthDayTime} from './format.ts';
import {deviceKindLabels,deviceStateLabels,linkLabels,topologyView,type TopologySwitch} from './openstack-topology-model.ts';
import './openstack-topology.css';

/*
 * 설정 → 원격 VM → 네트워크 연결: the OpenStack project's networks as switches and every port as a cable (issue #22). Read only: it asks
 * GET /api/remote-vm/accounts/:id/topology and offers no change to the cloud.
 */
const pageSize=60;
type Vars=CSSProperties&Record<`--${string}`,string|number>;

function Switches({networks,selected,onSelect}:{networks:TopologySwitch[];selected:string;onSelect:(id:string)=>void}){
 return <ul className="otp-switches" aria-label="네트워크 목록">{networks.map(network=><li key={network.id} className="otp-switch" data-net={network.colour} data-state={network.state}>
  <button type="button" className="otp-switch-name" aria-pressed={selected===network.id} title={selected===network.id?'전체 네트워크 보기':'이 네트워크에 연결된 장치만 보기'} onClick={()=>onSelect(selected===network.id?'':network.id)}>
   <span className="otp-led" data-state={network.state} aria-hidden="true"/><strong>{network.name}</strong>
  </button>
  <p className="otp-tags">{network.external&&<span className="otp-tag">외부</span>}{network.shared&&<span className="otp-tag">공유</span>}{network.state!=='up'&&<span className="otp-tag" data-state={network.state}>{linkLabels[network.state]}</span>}<span>포트 {network.ports}개</span></p>
  {network.subnets.map(subnet=><p key={subnet.id} className="otp-subnet" title={subnet.name||undefined}><code>{subnet.cidr}</code>{subnet.gateway&&<> · 게이트웨이 <code>{subnet.gateway}</code></>}{!subnet.dhcp&&' · DHCP 꺼짐'}</p>)}
 </li>)}</ul>;
}

function Rails({rails}:{rails:TopologySwitch[]}){
 return <>{rails.map((network,index)=><span key={network.id} className="otp-rail" data-net={network.colour} style={{gridColumn:index+2}} aria-hidden="true"/>)}</>;
}

/** One port: the socket on the device, the cable and, at its far end, the network it is plugged into. */
function Port({port,rails}:{port:RemoteVmTopologyPort;rails:TopologySwitch[]}){
 const index=rails.findIndex(item=>item.id===port.networkId),network=rails[index]!;
 return <li className="otp-port" data-net={network.colour} data-state={port.state}>
  <span className="otp-jack" title={port.mac?'MAC '+port.mac:undefined}>
   <span className="otp-socket" aria-hidden="true"><span className="otp-led" data-state={port.state}/></span>
   <span className="otp-info">
    <span className="otp-address">{port.addresses.length?port.addresses.join(', '):'IP 없음'}</span>
    {port.gateway&&<span className="otp-tag">게이트웨이</span>}
    {port.floatingIps.map(address=><span key={address} className="otp-tag otp-floating">플로팅 IP {address}</span>)}
    <span className={port.state==='up'?'sr-only':'otp-tag'} data-state={port.state}>{linkLabels[port.state]}</span>
   </span>
  </span>
  <Rails rails={rails}/>
  <span className="otp-cable" data-state={port.state} data-network={network.id} style={{gridColumn:'2 / '+(index+3),'--otp-span':index+1} as Vars} aria-hidden="true"/>
  <span className="otp-far"><span className="otp-socket" aria-hidden="true"/><span>{network.name}</span></span>
 </li>;
}

function Device({device,rails}:{device:RemoteVmTopologyDevice;rails:TopologySwitch[]}){
 return <li className="otp-device" data-kind={device.kind}>
  <div className="otp-device-head">
   <div className="otp-device-name">
    <strong>{device.name}</strong>
    <span className="otp-tags"><span>{deviceKindLabels[device.kind]}</span>{device.kind!=='unattached'&&<span className="otp-tag" data-state={device.state} title={device.status||undefined}>{deviceStateLabels[device.state]}</span>}</span>
   </div>
   <Rails rails={rails}/>
  </div>
  {device.ports.length?<ul className="otp-ports" aria-label={device.name+'의 포트'}>{device.ports.map(port=><Port key={port.id} port={port} rails={rails}/>)}</ul>:<div className="otp-device-head"><p className="otp-empty">연결된 포트 없음</p><Rails rails={rails}/></div>}
 </li>;
}

export function TopologyDiagram({topology}:{topology:RemoteVmTopology}){
 const id=useId(),[network,setNetwork]=useState(''),[service,setService]=useState(false),[limit,setLimit]=useState(pageSize);
 const view=topologyView(topology,{network,service}),select=(value:string)=>{setNetwork(value);setLimit(pageSize);};
 const count=(kind:RemoteVmTopologyDevice['kind'])=>topology.devices.filter(item=>item.kind===kind).length;
 const serviceCount=count('service'),selected=view.networks.some(item=>item.id===network)?network:'';
 if(!topology.networks.length&&!topology.devices.length)return <p className="otp-empty">이 프로젝트에 네트워크나 장치가 없습니다.</p>;
 return <>
  <p className="otp-summary">네트워크 {topology.networks.length}개 · 라우터 {count('router')}개 · 서버 {count('server')}대{count('load_balancer')?' · 부하 분산기 '+count('load_balancer')+'개':''}{count('unattached')?' · 장치 없는 포트 '+count('unattached')+'개':''}</p>
  <Switches networks={view.networks} selected={selected} onSelect={select}/>
  <div className="otp-filters">
   <div className="otp-filter"><label htmlFor={id+'n'}>네트워크</label><select id={id+'n'} value={selected} onChange={event=>select(event.target.value)}><option value="">전체 네트워크</option>{view.networks.map(item=><option key={item.id} value={item.id}>{item.name}{item.subnets[0]?' ('+item.subnets[0].cidr+')':''}</option>)}</select></div>
   {serviceCount>0&&<label className="otp-check"><input type="checkbox" checked={service} onChange={event=>setService(event.target.checked)}/>DHCP 등 네트워크 서비스 {serviceCount}개 보기</label>}
  </div>
  <p className="otp-legend" aria-label="케이블 상태 표시">{(['up','down','building','error','disabled'] as const).map(state=><span key={state}><i data-state={state} aria-hidden="true"/>{linkLabels[state]}</span>)}</p>
  <div className="otp-board" data-fit={view.fit} style={{'--otp-rails':view.rails.length} as Vars}>
   <div className="otp-rail-head" aria-hidden="true"><span>장치 · 포트</span>{view.rails.map(item=><span key={item.id} data-net={item.colour} data-network={item.id} title={item.name+(item.subnets.length?' · '+item.subnets.map(subnet=>subnet.cidr).join(', '):'')}><strong>{item.name}</strong><small>{item.external?'외부':item.subnets[0]?.cidr??'서브넷 없음'}</small></span>)}</div>
   {view.devices.length?<ul className="otp-devices" aria-label="장치">{view.devices.slice(0,limit).map(device=><Device key={device.kind+device.id} device={device} rails={view.rails}/>)}</ul>:<p className="otp-empty">{selected?'이 네트워크에 연결된 장치가 없습니다.':'연결된 장치가 없습니다.'}</p>}
  </div>
  {view.devices.length>limit&&<div className="otp-more"><button type="button" className="secondary" onClick={()=>setLimit(limit+pageSize)}>장치 더 보기 (남은 {view.devices.length-limit}개)</button></div>}
  {topology.idleFloatingIps.length>0&&<p className="otp-idle">어느 포트에도 연결되지 않은 플로팅 IP: {topology.idleFloatingIps.join(', ')}</p>}
 </>;
}

export function OpenStackTopology({accountId}:{accountId:string}){
 const query=useQuery({queryKey:['remote-vm-topology',accountId],queryFn:()=>api<RemoteVmTopology>('/api/remote-vm/accounts/'+accountId+'/topology'),retry:false,refetchOnWindowFocus:false});
 const data=query.data;
 return <div className="otp">
  <div className="otp-head"><p className="otp-note">읽기 전용입니다. 클라우드의 설정은 바꾸지 않습니다.{data&&' 조회 '+when(data.collectedAt,{style:monthDayTime})}</p>
   <button type="button" className="secondary" disabled={query.isFetching} onClick={()=>void query.refetch()}>{query.isFetching?'조회 중…':'새로 고침'}</button></div>
  {query.error&&<p className="otp-error" role="alert">네트워크 연결을 불러오지 못했습니다: {errorText(query.error)}{data?' 아래는 이전에 조회한 내용입니다.':''}</p>}
  {data?<>
   {(data.warnings.length>0||data.truncated)&&<div className="otp-warning" role="status">{data.truncated&&<p>목록이 길어 일부만 읽었습니다. 빠진 장치나 포트가 있을 수 있습니다.</p>}{data.warnings.map(warning=><p key={warning}>{warning}</p>)}</div>}
   <TopologyDiagram topology={data}/>
  </>:!query.error&&<p role="status">네트워크 연결을 불러오는 중…</p>}
 </div>;
}
