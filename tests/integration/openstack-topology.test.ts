import {test} from 'vitest';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {buildTopology,type OpenStackRow,type OpenStackTopologyRows} from '../../apps/control/src/remote-vm-topology.ts';
import {OpenStackDriver} from '../../apps/control/src/remote-vm-openstack.ts';
import {RemoteVmService} from '../../apps/control/src/remote-vm.ts';
import {registerRemoteVmRoutes} from '../../apps/control/src/remote-vm-routes.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import type {SshHostService} from '../../apps/control/src/ssh-hosts.ts';
import {integrationFixture} from './fixtures.ts';
import {sendJson,startFake} from './fake-cloud-common.ts';
import {NET,PROJECT,ROUTER,SERVER,topologyRows,uid} from './openstack-topology-fixtures.ts';

/* Fake data only; no real cloud. The builder, the driver against a loopback fake OpenStack, and the owner-only route. */
const AT=Date.parse('2026-12-30T00:00:00.000Z');
const password='fake-password-only-for-the-loopback-server';
const config=(authUrl:string)=>({authUrl,method:'password' as const,username:'fake-user',password,projectName:'fake-project',region:'RegionOne'});

interface Options {pageSize?:number;refuse?:Record<string,number>}
/** Keystone, the Neutron lists (filtered by project_id, paged by marker) and Nova's server list, from the fixture rows. */
async function fakeCloud(options:Options={}){
 const rows=topologyRows(),requests:{method:string;path:string;query:URLSearchParams}[]=[];let base='';
 const server=await startFake((request,_body,response)=>{
  const url=new URL(request.url!,'http://fake'),path=url.pathname,method=request.method!;
  requests.push({method,path,query:url.searchParams});
  if(path==='/identity/v3/auth/tokens'){
   const endpoint=(type:string,suffix:string)=>({type,endpoints:[{interface:'public',region_id:'RegionOne',url:base+suffix}]});
   return sendJson(response,201,{token:{project:{id:PROJECT},catalog:[endpoint('compute','/compute/v2.1'),endpoint('network','/network')]}},{'x-subject-token':'fake-token'});
  }
  const lists:Record<string,[string,OpenStackRow[]]>={'/network/v2.0/networks':['networks',rows.networks],'/network/v2.0/ports':['ports',rows.ports],'/network/v2.0/subnets':['subnets',rows.subnets!],
   '/network/v2.0/routers':['routers',rows.routers!],'/network/v2.0/floatingips':['floatingips',rows.floatingIps!],'/compute/v2.1/servers/detail':['servers',rows.servers!]};
  const found=lists[path];if(!found)return sendJson(response,404,{itemNotFound:{code:404,message:'unknown '+path}});
  const [key,all]=found,status=options.refuse?.[key];if(status)return sendJson(response,status,{NeutronError:{message:'policy does not allow '+key}});
  const project=url.searchParams.get('project_id');
  const list=all.filter(row=>!project||row.project_id===project||!('project_id' in row));
  const marker=url.searchParams.get('marker'),from=marker?list.findIndex(row=>row.id===marker)+1:0,size=options.pageSize??Number(url.searchParams.get('limit'));
  const page=list.slice(from,from+size);
  return sendJson(response,200,{[key]:page,...from+size<list.length?{[key+'_links']:[{rel:'next',href:'http://10.0.0.1/ignored'}]}:{}});
 });
 base=server.url;
 const driver=new OpenStackDriver(config(server.url+'/identity'),{allowInsecureLoopback:true,now:()=>AT});
 return {server,requests,driver,rows};
}

test('builder: switches and cables of one project, with router uplinks, floating IPs and loose ends',()=>{
 const view=buildTopology(topologyRows(),AT);
 assert.equal(view.collectedAt,'2026-12-30T00:00:00.000Z');
 assert.equal(view.truncated,false);
 assert.deepEqual(view.networks.map(item=>item.id),[NET.public,NET.app,NET.db,NET.private],'external first, then by name; the other project\'s network is left out');
 const external=view.networks[0]!;assert.equal(external.external,true);assert.equal(external.shared,true);
 assert.deepEqual(external.subnets.map(item=>[item.cidr,item.gateway,item.dhcp]),[['203.0.113.0/24','203.0.113.1',false]]);
 assert.deepEqual(view.devices.map(item=>item.kind),['router','router','load_balancer','server','server','server','server','unattached','service','service']);
 const device=(id:string)=>view.devices.find(item=>item.id===id)!;
 // Neutron hid the gateway port from the project: the uplink comes from the router, first among its ports.
 assert.deepEqual(device(ROUTER.main).ports.map(port=>[port.networkId,port.gateway,port.addresses,port.state]),[[NET.public,true,['203.0.113.10'],'up'],[NET.app,false,['10.1.0.1'],'up'],[NET.private,false,['10.0.0.1'],'up']]);
 assert.deepEqual(device(ROUTER.inner).ports.map(port=>[port.networkId,port.gateway]),[[NET.app,false],[NET.db,false]]);
 assert.equal(view.devices.some(item=>item.name==='other-router'),false);
 const web=device(SERVER.web);assert.equal(web.name,'tarsus-web-01');assert.equal(web.state,'up');
 assert.deepEqual(web.ports.map(port=>[port.networkId,port.addresses,port.floatingIps]),[[NET.app,['10.1.0.11'],[]],[NET.private,['10.0.0.11'],['203.0.113.50']]]);
 assert.equal(device(SERVER.stopped).state,'down');assert.equal(device(SERVER.stopped).status,'SHUTOFF');assert.equal(device(SERVER.stopped).ports[0]!.state,'down');
 assert.equal(device(SERVER.broken).ports[0]!.state,'error');
 assert.equal(device(SERVER.building).state,'building');assert.deepEqual(device(SERVER.building).ports,[],'a server with no port is still listed');
 const loose=view.devices.find(item=>item.kind==='unattached')!;assert.equal(loose.name,'tarsus-spare-port');assert.equal(loose.ports[0]!.state,'down');
 assert.equal(view.devices.find(item=>item.kind==='load_balancer')!.name,'octavia-lb-tarsus');
 assert.deepEqual(view.devices.filter(item=>item.kind==='service').map(item=>item.name),['DHCP','DHCP']);
 assert.deepEqual(view.idleFloatingIps,['203.0.113.51']);
 const text=JSON.stringify(view);
 assert.equal(text.includes('192.168.9.9'),false,'another project\'s port (an administrator\'s list) is not shown');
 assert.equal(text.includes(uid(213)),false,'the floating IP\'s own port is plumbing, not a device');
});

test('builder: a visible gateway port is not doubled, switched-off links read as disabled, and unsafe values are dropped',()=>{
 const rows=topologyRows();
 rows.ports.push({id:uid(300),network_id:NET.public,device_owner:'network:router_gateway',device_id:ROUTER.main,status:'DOWN',admin_state_up:true,project_id:PROJECT,fixed_ips:[{ip_address:'203.0.113.10'}]});
 rows.ports[4]!.admin_state_up=false;
 rows.ports.push({id:'../../etc',network_id:NET.private,device_owner:'compute:nova',device_id:SERVER.web,project_id:PROJECT});
 rows.ports.push({id:uid(301),network_id:NET.private,device_owner:'compute:nova',device_id:SERVER.web,project_id:PROJECT,status:'weird',mac_address:'<b>',fixed_ips:[{ip_address:'javascript:alert(1)'}]});
 rows.servers![0]!.name='tarsus\u0007-web\n-01 '+'x'.repeat(200);
 rows.subnets!.push({id:uid(302),network_id:NET.private,cidr:'not a cidr'});
 rows.floatingIps!.push({id:uid(303),floating_ip_address:'nonsense',port_id:null});
 const view=buildTopology(rows,AT),main=view.devices.find(item=>item.id===ROUTER.main)!,web=view.devices.find(item=>item.id===SERVER.web)!;
 assert.deepEqual(main.ports.filter(port=>port.networkId===NET.public).map(port=>[port.id,port.gateway,port.state]),[[uid(300),true,'down']]);
 assert.equal(web.ports.find(port=>port.id===uid(205))!.state,'disabled');
 const odd=web.ports.find(port=>port.id===uid(301))!;assert.deepEqual([odd.state,odd.mac,odd.addresses],['unknown',null,[]]);
 assert.equal(web.ports.length,3,'a port without a safe id is dropped');
 assert.ok(web.name.startsWith('tarsus -web -01 '));assert.ok(web.name.length<=81);
 assert.deepEqual(view.networks.find(item=>item.id===NET.private)!.subnets.map(item=>item.cidr),['10.0.0.0/24']);
 assert.deepEqual(view.idleFloatingIps,['203.0.113.51']);
});

test('builder: without router and server lists the ports still draw the picture, and a network known only by its port is named',()=>{
 const rows:OpenStackTopologyRows={...topologyRows(),routers:null,servers:null,subnets:null,floatingIps:null,warnings:['라우터를 읽지 못했습니다: 403']};
 rows.networks=rows.networks.filter(item=>item.id!==NET.db);
 const view=buildTopology(rows,AT);
 const router=view.devices.find(item=>item.id===ROUTER.main)!;assert.equal(router.kind,'router');assert.equal(router.state,'unknown');assert.match(router.name,/^라우터 00000000$/);
 assert.equal(router.ports.length,2,'no uplink without the router list');
 assert.equal(view.devices.find(item=>item.id===SERVER.web)!.state,'unknown');
 assert.equal(view.networks.find(item=>item.id===NET.db)!.state,'unknown');
 assert.deepEqual(view.warnings,['라우터를 읽지 못했습니다: 403']);
});

test('driver: only reads after sign-in, asks for this project\'s ports, routers and floating IPs, and follows pages',async()=>{
 const cloud=await fakeCloud({pageSize:5});
 try{
  const view=await cloud.driver.topology();
  assert.deepEqual(view,buildTopology(topologyRows(),AT));
  const api=cloud.requests.filter(item=>!item.path.endsWith('/auth/tokens'));
  assert.equal(cloud.requests.length-api.length,1,'one sign-in');
  assert.deepEqual([...new Set(api.map(item=>item.method))],['GET']);
  for(const list of ['ports','routers','floatingips'])assert.ok(api.filter(item=>item.path.endsWith('/'+list)).every(item=>item.query.get('project_id')===PROJECT),list);
  const ports=api.filter(item=>item.path.endsWith('/ports'));assert.equal(ports.length,3,'13 ports of the project in pages of five');assert.ok(ports[1]!.query.get('marker'));
 }finally{await cloud.server.close();}
});

test('driver: a list longer than the page bound says so, a refused optional list warns, a refused port list fails',async()=>{
 const long=await fakeCloud({pageSize:3});
 try{const view=await long.driver.topology();assert.equal(view.truncated,true);assert.equal(long.requests.filter(item=>item.path.endsWith('/ports')).length,4);}
 finally{await long.server.close();}
 const partial=await fakeCloud({refuse:{routers:403,floatingips:404}});
 try{
  const view=await partial.driver.topology();
  assert.equal(view.warnings.length,2);assert.match(view.warnings[0]!,/^라우터를 읽지 못했습니다:/);assert.match(view.warnings[1]!,/^플로팅 IP를 읽지 못했습니다:/);
  assert.ok(view.devices.some(item=>item.kind==='server'));assert.deepEqual(view.idleFloatingIps,[]);
 }finally{await partial.server.close();}
 const broken=await fakeCloud({refuse:{ports:500}});
 try{await assert.rejects(()=>broken.driver.topology(),(error:unknown)=>error instanceof AppError&&error.status===502&&!error.message.includes(password));}
 finally{await broken.server.close();}
});

test('service and route: owner only, OpenStack accounts only, never cached, and agents are refused by policy',async()=>{
 const f=await integrationFixture(),cloud=await fakeCloud();
 const service=new RemoteVmService({store:f.store,db:f.db,ssh:{} as SshHostService,allowInsecureLoopback:true,endpoints:{checkIp:null}});
 const owner=async()=>f.owner,delegated:Principal={...f.owner,delegated:true};
 const app=(principal:()=>Promise<Principal>)=>{const server=Fastify();server.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal'}}));
  registerRemoteVmRoutes(server,{remoteVms:service,auth:{ownerPrincipal:principal,requireOwnerMutation:principal} as unknown as AuthService,autoDelete:false});return server;};
 const server=app(owner),other=app(async()=>delegated);
 try{
  const account=await service.addAccount(f.owner,{provider:'openstack',label:'fake-openstack',...config(cloud.server.url+'/identity')});
  const url='/api/remote-vm/accounts/'+account.id+'/topology';
  const answer=await server.inject({url});
  assert.equal(answer.statusCode,200,answer.body);assert.equal(answer.headers['cache-control'],'no-store');
  assert.equal(answer.json().networks.length,4);assert.equal(answer.body.includes(password),false);assert.equal(answer.body.includes('fake-token'),false);
  const refused=await other.inject({url});assert.equal(refused.statusCode,403);
  const aws=await service.addAccount(f.owner,{provider:'aws',label:'fake-aws',region:'ap-northeast-2',accessKeyId:'AKIAFAKEFAKEFAKE',secretAccessKey:'fake-only'});
  const wrong=await server.inject({url:'/api/remote-vm/accounts/'+aws.id+'/topology'});assert.equal(wrong.statusCode,422);assert.equal(wrong.json().error.code,'invalid_input');
  assert.equal(agentRoutePolicy('GET','/api/remote-vm/accounts/:id/topology'),'deny');
 }finally{await server.close();await other.close();await cloud.server.close();await f.close();}
});
