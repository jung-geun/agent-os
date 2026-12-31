import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import {buildTopology} from '../../apps/control/src/remote-vm-topology.ts';
import {topologyRailLimit,topologyView} from '../../apps/web/src/openstack-topology-model.ts';
import {TopologyDiagram} from '../../apps/web/src/openstack-topology.tsx';
import {NET,SERVER,topologyRows,uid} from './openstack-topology-fixtures.ts';

const topology=buildTopology(topologyRows(),Date.parse('2026-12-30T00:00:00.000Z'));

describe('OpenStack topology view model',()=>{
 it('draws every network as a column and leaves service devices out until asked',()=>{
  const view=topologyView(topology);
  expect(view.fit).toBe('rails');
  expect(view.rails.map(item=>[item.id,item.colour,item.ports])).toEqual([[NET.public,'external',1],[NET.app,'0',4],[NET.db,'1',2],[NET.private,'2',4]]);
  expect(view.hidden).toBe(2);
  expect(view.devices.some(item=>item.kind==='service')).toBe(false);
  const all=topologyView(topology,{service:true});
  expect(all.hidden).toBe(0);expect(all.devices.length).toBe(view.devices.length+2);
 });
 it('filters to one network, keeping the other cables of its devices and the colours',()=>{
  const view=topologyView(topology,{network:NET.db});
  expect(view.devices.map(item=>item.name)).toEqual(['tarsus-router-inner','tarsus-db-01']);
  expect(view.rails.map(item=>[item.id,item.colour])).toEqual([[NET.app,'0'],[NET.db,'1']]);
  expect(view.networks.length).toBe(4);
  // A network that is gone after a reload no longer filters anything.
  expect(topologyView(topology,{network:uid(999)}).devices.length).toBe(topologyView(topology).devices.length);
 });
 it('lists ports instead of columns when there are too many networks',()=>{
  const rows=topologyRows();
  for(let index=0;index<topologyRailLimit;index++)rows.networks.push({id:uid(500+index),name:'extra-'+index,status:'ACTIVE',admin_state_up:true,project_id:rows.projectId!});
  expect(topologyView(buildTopology(rows,0)).fit).toBe('stack');
 });
});

describe('OpenStack topology markup',()=>{
 const html=renderToStaticMarkup(createElement(TopologyDiagram,{topology}));
 it('writes every connection out in text: device, address, state and network',()=>{
  expect(html).toContain('tarsus-web-01');
  expect(html).toContain('10.0.0.11');
  expect(html).toContain('플로팅 IP 203.0.113.50');
  expect(html).toContain('게이트웨이');
  expect(html).toContain('연결된 포트 없음');
  expect(html).toContain('어느 포트에도 연결되지 않은 플로팅 IP: 203.0.113.51');
  expect(html).toContain('DHCP 등 네트워크 서비스 2개 보기');
  for(const label of ['끊김','오류','정지','전환 중','외부','공유'])expect(html).toContain(label);
  // One cable per listed port, each naming the network it ends in.
  const view=topologyView(topology),ports=view.devices.flatMap(item=>item.ports);
  expect([...html.matchAll(/class="otp-cable"[^>]*data-network="([^"]+)"/g)].map(match=>match[1])).toEqual(ports.map(port=>port.networkId));
 });
 it('offers no way to change the cloud',()=>{
  expect(html).not.toContain('<form');
  expect(html).not.toMatch(/삭제|만들기|연결 해제|재부팅/);
  expect(html).not.toContain(SERVER.web);
 });
 it('says so when the project has nothing',()=>{
  const empty=renderToStaticMarkup(createElement(TopologyDiagram,{topology:{networks:[],devices:[],idleFloatingIps:[],warnings:[],truncated:false,collectedAt:topology.collectedAt}}));
  expect(empty).toContain('이 프로젝트에 네트워크나 장치가 없습니다.');
 });
});
