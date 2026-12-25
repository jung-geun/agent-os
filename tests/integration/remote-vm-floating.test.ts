import {test} from 'vitest';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {AppError,type Principal} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {SSH_BINARY,SSH_KEYGEN,SSH_KEYSCAN,sshFingerprint,type runProcess,type SshConfigSource} from '../../apps/host-bridge/src/ssh.ts';
import {SshHostService} from '../../apps/control/src/ssh-hosts.ts';
import type {AgentSshIdentity} from '../../apps/control/src/ssh-identity.ts';
import {SecretRefResolver} from '../../apps/control/src/secret-ref.ts';
import {RemoteVmService} from '../../apps/control/src/remote-vm.ts';
import {installRemoteVm,remoteVmTool} from '../../apps/control/src/remote-vm-tool.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {integrationFixture} from './fixtures.ts';
import {cloudInitConsole,startFake,type FakeServer} from './fake-cloud-common.ts';
import {startFakeAws} from './fake-cloud-aws.ts';
import {startFakeGcp} from './fake-cloud-gcp.ts';
import {OS_IMAGE,OS_NETWORK,startFakeOpenStack} from './fake-cloud-openstack.ts';

import {isPrivateV4,localRouteSource} from '../../apps/control/src/remote-vm-common.ts';

/* Floating IPs and SSH source CIDRs of agent/owner VMs (OpenStack Neutron, AWS Elastic IP, GCP access config) against the loopback fake clouds. */

function ed25519(){
 const {publicKey}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
 const key=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),publicKey.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
 return {type:'ssh-ed25519',key,fingerprint:sshFingerprint(key)};
}
const outcome=(code:number|null,output:string)=>({code,output,truncated:false,timedOut:false,aborted:false});
const noConfig:SshConfigSource={read:async()=>undefined,list:async()=>[]};
const code=(value:string)=>(error:unknown)=>{assert.ok(error instanceof AppError,String(error));assert.equal(error.code,value,error.message);return true;};

async function harness(options:{endpoints?:ConstructorParameters<typeof RemoteVmService>[0]['endpoints'];checkIp?:string|null}={}){
 const f=await integrationFixture(),hostKey=ed25519(),agentKey=ed25519(),keys={current:hostKey},scan={fail:false};
 const run:typeof runProcess=async(program,args)=>{
  if(program===SSH_KEYSCAN){if(scan.fail)return outcome(1,'');const host=args[args.length-1]!,port=args[args.indexOf('-p')+1];return outcome(0,(port==='22'?host:'['+host+']:'+port)+' '+keys.current.type+' '+keys.current.key+'\n');}
  if(program===SSH_KEYGEN)return outcome(1,'');
  if(program===SSH_BINARY)return outcome(0,'Linux x86_64\n');
  return outcome(1,'');
 };
 const identityStatus={publicKey:'ssh-ed25519 '+agentKey.key+' agent-os@test',fingerprint:agentKey.fingerprint,type:'ssh-ed25519' as const,comment:'agent-os@test',publicKeyPath:join(f.config.privateDir,'ssh-identity','id_ed25519.pub'),createdAt:new Date().toISOString()};
 const identity={ensure:async()=>({identity:identityStatus,created:false}),status:async()=>identityStatus,identityFile:async()=>join(f.config.privateDir,'ssh-identity','id_ed25519')} as unknown as AgentSshIdentity;
 const ssh=new SshHostService(f.db,{privateDir:f.config.privateDir,home:'/h',env:{HOME:'/h'},run,config:noConfig,identity,agent:{locate:async()=>({socket:'/private/tmp/agent.sock',source:'env' as const,rejected:[]}),invalidate:()=>{}}});
 const resolver=new SecretRefResolver({env:{}});
 // Cloud calls go through this wrapper so a test can make DELETEs fail (auto-delete retry).
 const failing={deletes:false};
 const fetcher:typeof fetch=async(input,init)=>{if(failing.deletes&&String(init?.method??'GET').toUpperCase()==='DELETE')throw new TypeError('network down');return fetch(input,init);};
 const service=new RemoteVmService({store:f.store,db:f.db,ssh,resolve:value=>resolver.resolve(value),allowInsecureLoopback:true,pollMs:5,waitMs:2000,fetch:fetcher,endpoints:{checkIp:options.checkIp===undefined?null:options.checkIp,...options.endpoints}});
 const events=async()=>JSON.stringify(await f.db.sql`SELECT type,payload FROM events WHERE type LIKE 'remote_vm.%' OR type LIKE 'ssh.%' ORDER BY seq`);
 const sessionId=randomUUID();
 const ctx=(requester:NativeRequester|null,role:NativeRunContext['role']='main',taintedBy?:NativeRequester|null):NativeRunContext=>({runId:'run-'+randomUUID().slice(0,8),sessionId,role,authority:()=>({requester,taintedBy}),afterRun:()=>{}});
 const tool=(run?:NativeRunContext)=>{
  // installRemoteVm is the production wiring: the tool is built per run.
  const host={runTools:(_run:NativeRunContext)=>[] as ReturnType<typeof remoteVmTool>[]};installRemoteVm(host,service);
  const instance=run?host.runTools(run)[0]!:remoteVmTool(service);
  return async(args:Record<string,unknown>)=>(await instance.execute('t',args as never,undefined as never)).content.map(item=>'text' in item?item.text:'').join('');
 };
 return {f,ssh,service,hostKey,keys,scan,failing,events,sessionId,ctx,tool,owner:f.owner};
}

const creds=()=>({username:'demo',password:'os-pass-'+randomUUID(),project:'lab',appId:'app1',appSecret:'app-secret-'+randomUUID(),region:'RegionOne'});
/** An OpenStack account with agent VM management on; the route to Keystone looks private (10.20.30.50) like behind the company VPN. */
async function openstack(manage:Record<string,unknown>={}){
 const credentials=creds(),os=await startFakeOpenStack(credentials),checkIp:FakeServer=await startFake((_request,_body,response)=>{response.end('203.0.113.77\n');});
 const x=await harness({checkIp:checkIp.url+'/',endpoints:{routeSource:async()=>'10.20.30.50'}});
 const account=await x.service.addAccount(x.owner,{provider:'openstack',label:'os-lab',authUrl:os.authUrl,region:'RegionOne',method:'password',username:credentials.username,password:credentials.password,projectName:credentials.project,maxCreated:10});
 await x.service.updateAccount(x.owner,account.id,{agentManage:{enabled:true,maxVms:8,...manage}});
 const call=x.tool(x.ctx({kind:'owner'}));
 const server=(name:string)=>[...os.servers.values()].find(item=>item.name===name)!;
 const make=async(name:string,extra:Record<string,unknown>={},active=true)=>{const text=await call({action:'create',name,image:OS_IMAGE,size:'f1',network:OS_NETWORK,reason:'floating ip test',...extra});if(active)server('tarsus-agent-'+name.replace(/^agent-/,'')).status='ACTIVE';return text;};
 const events=async()=>(JSON.parse(await x.events()) as {type:string;payload:Record<string,unknown>}[]);
 const close=async()=>{await os.close();await checkIp.close();await x.f.close();};
 return {os,x,account,call,server,make,events,close,credentials};
}

test('private route helpers: RFC1918/CGNAT are private, loopback is not; the local route source of a loopback host is loopback',async()=>{
 for(const ip of ['10.20.30.50','172.16.0.1','172.31.255.255','192.168.1.2','100.64.0.9'])assert.equal(isPrivateV4(ip),true,ip);
 for(const ip of ['127.0.0.1','203.0.113.7','172.32.0.1','169.254.1.1','8.8.8.8','::1','nope'])assert.equal(isPrivateV4(ip),false,ip);
 assert.equal(await localRouteSource('127.0.0.1'),'127.0.0.1');
});

test('OpenStack create: both the public IP and the private-route source become SSH rules, with the private-route note; options show the new floating IP text',async()=>{
 const t=await openstack();
 try{
  const options=await t.call({action:'options'});
  assert.match(options,/기본 SSH 허용 CIDR: 203\.0\.113\.77\/32, 10\.20\.30\.50\/32/);assert.match(options,/사설 경로입니다\. 연결이 안 되면 ssh_access로 실제 출발지를 추가하세요/);
  assert.match(options,/플로팅 IP 연결: 허용/);assert.match(options,/attach_floating_ip/);assert.doesNotMatch(options,/자동으로 붙이지 않습니다/);
  const created=await t.make('box',{},false);
  assert.match(created,/SSH 허용 CIDR: 203\.0\.113\.77\/32, 10\.20\.30\.50\/32/);assert.match(created,/사설 경로입니다/);
  const group=[...t.os.groups.values()].find(item=>t.server('tarsus-agent-box').securityGroups.includes(item.name))!;
  assert.deepEqual(group.rules.map(rule=>rule.cidr),['203.0.113.77/32','10.20.30.50/32']);
  // An explicit sshCidr is taken as is: no guessing, no extra rule.
  await t.make('manual',{sshCidr:'192.0.2.0/24'},false);
  const manual=[...t.os.groups.values()].find(item=>t.server('tarsus-agent-manual').securityGroups.includes(item.name))!;assert.deepEqual(manual.rules.map(rule=>rule.cidr),['192.0.2.0/24']);
  const audit=(await t.events()).find(item=>item.type==='remote_vm.created'&&item.payload.name==='tarsus-agent-box')!.payload;assert.deepEqual(audit.extraSshCidrs,['10.20.30.50/32']);
 }finally{await t.close();}
});

test('OpenStack floating IP: new allocation, reuse of an idle one, the owner\'s own; delete gives back only what the agent allocated',async()=>{
 const t=await openstack();
 try{
  // create asks for a floating IP: nothing while BUILD, attached by the connect step once ACTIVE (no idle IP: a new one is allocated).
  assert.match(await t.make('alloc',{floatingIp:true},false),/아직 부팅 중/);assert.equal(t.os.floatingIps.size,0);
  await assert.rejects(()=>t.call({action:'attach_floating_ip',vm:'tarsus-agent-alloc'}),code('remote_vm_conflict'));
  const alloc=t.server('tarsus-agent-alloc');alloc.status='ACTIVE';
  assert.match(await t.call({action:'connect',vm:'tarsus-agent-alloc'}),/호스트 키 지문 확인이 필요합니다/);
  const [first]=[...t.os.floatingIps.values()];assert.equal(t.os.floatingIps.size,1);assert.equal(first!.portId,t.os.portOf(alloc.id));assert.equal(first!.projectId,t.os.projectId);assert.match(first!.address,/^10\.20\.30\./);
  assert.match(await t.call({action:'status',vm:'tarsus-agent-alloc'}),new RegExp(first!.address.replace(/\./g,'\\.')+' / 10\\.0\\.0\\.'));
  let state=JSON.parse((await t.x.f.store.get('remote-vm.json'))!) as {vms:{name:string;extras:Record<string,string>}[]};
  assert.equal(state.vms.find(vm=>vm.name==='tarsus-agent-alloc')!.extras.floatingIpId,first!.id,'the address AgentOS allocated is recorded for the delete');
  // The SSH host is registered with the floating address once the console shows the host key.
  alloc.console=cloudInitConsole('',[t.x.hostKey],false);assert.match(await t.call({action:'connect',vm:'tarsus-agent-alloc'}),/SSH 호스트로 등록했습니다/);
  assert.equal((await t.x.ssh.overview(t.x.owner)).hosts.find(item=>item.alias==='tarsus-agent-alloc')!.host,first!.address);
  // Attaching again is a no-op; detach keeps the allocation (still recorded); delete gives it back.
  assert.match(await t.call({action:'attach_floating_ip',vm:'tarsus-agent-alloc'}),/이미 외부 IP/);assert.equal(t.os.floatingIps.size,1);
  assert.match(await t.call({action:'detach_floating_ip',vm:'tarsus-agent-alloc'}),/할당은 그대로 남아 있습니다/);assert.equal(first!.portId,null);assert.equal(t.os.floatingIps.size,1);
  const deleted=await t.call({action:'delete',vm:'tarsus-agent-alloc'});assert.match(deleted,/삭제했습니다/);assert.match(deleted,/반납했습니다/);assert.equal(t.os.floatingIps.size,0);
  let events=await t.events();assert.deepEqual(events.filter(item=>item.type==='remote_vm.floating_ip_released').map(item=>[item.payload.address,item.payload.via]),[[first!.address,'delete']]);
  assert.deepEqual(events.filter(item=>item.type==='remote_vm.floating_ip_attached').map(item=>[item.payload.allocated,item.payload.releasedAtDelete]),[[true,true]]);
  assert.ok(events.some(item=>item.type==='remote_vm.floating_ip_detached'&&item.payload.address===first!.address&&item.payload.released===false));

  // An idle address of the project (allocated, no port) is reused first and is never given back: it is the owner's.
  const idle=t.os.addFloating('192.0.2.50');
  await t.make('reuse',{floatingIp:true});assert.match(await t.call({action:'connect',vm:'tarsus-agent-reuse'}),/호스트 키 지문 확인이 필요합니다/);
  assert.equal(t.os.floatingIps.size,1,'no new address was allocated');assert.equal(idle.portId,t.os.portOf(t.server('tarsus-agent-reuse').id));
  state=JSON.parse((await t.x.f.store.get('remote-vm.json'))!);assert.equal(state.vms.find(vm=>vm.name==='tarsus-agent-reuse')!.extras.floatingIpId,undefined);
  assert.match(await t.call({action:'delete',vm:'tarsus-agent-reuse'}),/삭제했습니다/);
  assert.equal(t.os.floatingIps.get(idle.id)!.portId,null,'only detached');assert.equal(t.os.floatingIps.has(idle.id),true);
  // The owner attached one in the console: attach says so; delete only detaches it.
  await t.make('own');const own=t.server('tarsus-agent-own'),mine=t.os.addFloating('192.0.2.77',own.id);
  assert.match(await t.call({action:'attach_floating_ip',vm:'tarsus-agent-own'}),/이미 외부 IP 192\.0\.2\.77/);
  assert.match(await t.call({action:'delete',vm:'tarsus-agent-own'}),/삭제했습니다/);assert.equal(t.os.floatingIps.has(mine.id),true);assert.equal(t.os.floatingIps.get(mine.id)!.portId,null);
  assert.equal(t.os.floatingIps.size,2);
  events=await t.events();assert.equal(events.filter(item=>item.type==='remote_vm.floating_ip_released').length,1,'only the first delete released something');

  // detach with release: an idle one that was reused is not the agent's to give back; a new allocation is.
  await t.make('rel');
  assert.match(await t.call({action:'attach_floating_ip',vm:'tarsus-agent-rel'}),/프로젝트의 놀던 IP를 재사용/);
  assert.match(await t.call({action:'detach_floating_ip',vm:'tarsus-agent-rel',release:true}),/반납하지 않고 남겼습니다/);assert.equal(t.os.floatingIps.size,2);
  t.os.floatingIps.clear();
  assert.match(await t.call({action:'attach_floating_ip',vm:'tarsus-agent-rel'}),/새로 할당: VM을 삭제할 때 반납합니다/);assert.equal(t.os.floatingIps.size,1);
  assert.match(await t.call({action:'detach_floating_ip',vm:'tarsus-agent-rel',release:true}),/할당도 반납/);assert.equal(t.os.floatingIps.size,0);
  assert.ok((await t.events()).some(item=>item.type==='remote_vm.floating_ip_released'&&item.payload.via==='detach'));
  await assert.rejects(()=>t.call({action:'detach_floating_ip',vm:'tarsus-agent-rel'}),code('invalid_input'));
 }finally{await t.close();}
});

test('OpenStack floating IP: several external networks need a hint (floatingNetwork or the router of the VM network)',async()=>{
 const t=await openstack();
 try{
  await t.make('multi');
  const dmz={id:'eeeeeeee-4e5f-4a6b-8c7d-9e0f1a2b3c4d',name:'dmz'};t.os.externalNetworks.push(dmz);
  await assert.rejects(()=>t.call({action:'attach_floating_ip',vm:'tarsus-agent-multi'}),(error:Error)=>error instanceof AppError&&error.code==='invalid_input'&&/floatingNetwork/.test(error.message)&&/dmz/.test(error.message));
  assert.equal(t.os.floatingIps.size,0);
  await assert.rejects(()=>t.call({action:'attach_floating_ip',vm:'tarsus-agent-multi',floatingNetwork:'nowhere'}),code('invalid_input'));
  assert.match(await t.call({action:'attach_floating_ip',vm:'tarsus-agent-multi',floatingNetwork:'dmz'}),/새로 할당/);assert.equal([...t.os.floatingIps.values()][0]!.networkId,dmz.id);
  await t.call({action:'detach_floating_ip',vm:'tarsus-agent-multi',release:true});assert.equal(t.os.floatingIps.size,0);
  // The router of the VM's network leads to the first network: chosen without a hint.
  t.os.routers.set(randomUUID(),{networkId:OS_NETWORK,gatewayNetworkId:t.os.externalNetworks[0]!.id});
  await t.call({action:'attach_floating_ip',vm:'tarsus-agent-multi'});assert.equal([...t.os.floatingIps.values()][0]!.networkId,t.os.externalNetworks[0]!.id);
 }finally{await t.close();}
});

test('ssh_access: add and replace on the agent security group; too wide or invalid CIDRs, owner VMs and unconnected VMs refused; audited',async()=>{
 const t=await openstack();
 try{
  await t.make('acl');const rules=()=>[...t.os.groups.values()].find(item=>t.server('tarsus-agent-acl').securityGroups.includes(item.name))!.rules.map(rule=>rule.cidr);
  assert.deepEqual(rules(),['203.0.113.77/32','10.20.30.50/32']);
  const added=await t.call({action:'ssh_access',vm:'tarsus-agent-acl',cidr:'192.0.2.5/32',mode:'add'});assert.match(added,/추가 완료/);assert.match(added,/지금: 203\.0\.113\.77\/32, 10\.20\.30\.50\/32, 192\.0\.2\.5\/32/);
  assert.deepEqual(rules(),['203.0.113.77/32','10.20.30.50/32','192.0.2.5/32']);
  await t.call({action:'ssh_access',vm:'tarsus-agent-acl',cidr:'192.0.2.5/32'});assert.equal(rules().length,3,'adding what is there changes nothing (mode defaults to add)');
  const replaced=await t.call({action:'ssh_access',vm:'tarsus-agent-acl',cidr:'192.0.2.0/28',mode:'replace'});assert.match(replaced,/교체 완료/);assert.deepEqual(rules(),['192.0.2.0/28']);
  for(const bad of ['0.0.0.0/0','10.0.0.0/7','0.0.0.0/8','1.2.3.4/33','1.2.3.4','not-a-cidr','::/0'])await assert.rejects(()=>t.call({action:'ssh_access',vm:'tarsus-agent-acl',cidr:bad,mode:'add'}),(error:Error)=>error instanceof AppError&&error.code==='invalid_input'&&/CIDR/.test(error.message),bad);
  await assert.rejects(()=>t.call({action:'ssh_access',vm:'tarsus-agent-acl'}),code('invalid_input'));
  assert.deepEqual(rules(),['192.0.2.0/28'],'refusals changed nothing');
  // Owner VMs and VMs AgentOS did not create are not the agent's.
  const ownerVm=await t.x.service.createVm(t.x.owner,t.account.id,{name:'owner-box',image:OS_IMAGE,size:'f1',sshCidr:'192.0.2.0/24',confirm:true});
  await assert.rejects(()=>t.call({action:'ssh_access',vm:'owner-box',cidr:'192.0.2.9/32'}),code('forbidden'));
  await assert.rejects(()=>t.call({action:'attach_floating_ip',vm:'owner-box'}),code('forbidden'));
  await assert.rejects(()=>t.call({action:'detach_floating_ip',vm:'owner-box'}),code('forbidden'));
  await assert.rejects(()=>t.call({action:'ssh_access',vm:'build-runner',cidr:'192.0.2.9/32'}),code('forbidden'));
  // The owner (web service) may change an owner VM, with the same CIDR rules; a VM AgentOS did not create has no group to change.
  const ownerGroup=()=>[...t.os.groups.values()].find(item=>t.os.servers.get(ownerVm.vm.id)!.securityGroups.includes(item.name))!.rules.map(rule=>rule.cidr);
  const result=await t.x.service.sshAccess(t.x.owner,t.account.id,ownerVm.vm.id,{cidr:'10.20.30.7/32',mode:'add'});assert.deepEqual(result.after,['192.0.2.0/24','10.20.30.7/32']);assert.deepEqual(ownerGroup(),['192.0.2.0/24','10.20.30.7/32']);
  await assert.rejects(()=>t.x.service.sshAccess(t.x.owner,t.account.id,ownerVm.vm.id,{cidr:'0.0.0.0/0',mode:'replace'}));
  await assert.rejects(()=>t.x.service.sshAccess(t.x.owner,t.account.id,[...t.os.servers.values()].find(item=>item.name==='build-runner')!.id,{cidr:'192.0.2.9/32',mode:'add'}),code('forbidden'));
  await assert.rejects(()=>t.x.service.sshAccess({id:'agent:x',kind:'agent',permissions:['*'],prefixes:[]} as Principal,t.account.id,ownerVm.vm.id,{cidr:'192.0.2.9/32',mode:'add'}),code('forbidden'));
  const changes=(await t.events()).filter(item=>item.type==='remote_vm.ssh_access_changed');
  assert.deepEqual(changes.map(item=>[item.payload.mode,item.payload.cidr]),[['add','192.0.2.5/32'],['add','192.0.2.5/32'],['replace','192.0.2.0/28'],['add','10.20.30.7/32']]);
  assert.deepEqual(changes[2]!.payload.after,['192.0.2.0/28']);assert.equal(changes[2]!.payload.requester,'웹 콘솔 소유자');assert.equal(changes[3]!.payload.owner,t.x.owner.id);
  // Switched off: nothing of this works for the agent.
  await t.x.service.updateAccount(t.x.owner,t.account.id,{agentManage:{enabled:false}});
  for(const args of [{action:'ssh_access',vm:'tarsus-agent-acl',cidr:'192.0.2.9/32'},{action:'attach_floating_ip',vm:'tarsus-agent-acl'},{action:'detach_floating_ip',vm:'tarsus-agent-acl'}])await assert.rejects(()=>t.call(args),code('remote_vm_agent_disabled'));
 }finally{await t.close();}
});

test('permissions: only the owner/manager in an untainted main run; allowFloatingIp off blocks attach and create floatingIp but not detach or ssh_access',async()=>{
 const t=await openstack();
 try{
  await t.make('perm');
  const refusals:[NativeRunContext,RegExp][]=[
   [t.x.ctx({kind:'owner'},'coding'),/메인 에이전트만/],[t.x.ctx({kind:'owner'},'task'),/메인 에이전트만/],
   [t.x.ctx({kind:'discord',userId:'7',manager:false}),/소유자나 관리자가 요청한/],[t.x.ctx({kind:'telegram',userId:'7',manager:false}),/소유자나 관리자가 요청한/],
   [t.x.ctx({kind:'automation',id:'nightly'}),/소유자나 관리자가 요청한/],[t.x.ctx(null),/소유자나 관리자가 요청한/],
   [t.x.ctx({kind:'owner'},'main',{kind:'slack',userId:'9',manager:false}),/다른 사람/],
  ];
  for(const [run,message] of refusals)for(const args of [{action:'attach_floating_ip',vm:'tarsus-agent-perm'},{action:'detach_floating_ip',vm:'tarsus-agent-perm'},{action:'ssh_access',vm:'tarsus-agent-perm',cidr:'192.0.2.9/32'}])
   await assert.rejects(()=>t.x.tool(run)(args),(error:Error)=>error instanceof AppError&&error.code==='forbidden'&&message.test(error.message),JSON.stringify(args)+' '+message);
  // Without a run context (the older wiring) they are refused as well.
  await assert.rejects(()=>t.x.tool()({action:'ssh_access',vm:'tarsus-agent-perm',cidr:'192.0.2.9/32'}),code('forbidden'));
  assert.equal(t.os.floatingIps.size,0);assert.equal([...t.os.groups.values()].some(group=>group.rules.some(rule=>rule.cidr==='192.0.2.9/32')),false);
  // A channel manager may.
  const manager=t.x.tool(t.x.ctx({kind:'slack',userId:'1',manager:true}));assert.match(await manager({action:'attach_floating_ip',vm:'tarsus-agent-perm'}),/외부 IP/);
  await manager({action:'detach_floating_ip',vm:'tarsus-agent-perm',release:true});
  // allowFloatingIp: false.
  const off=await t.x.service.updateAccount(t.x.owner,t.account.id,{agentManage:{allowFloatingIp:false}});assert.equal(off.agentManage.allowFloatingIp,false);
  assert.match(await t.call({action:'options'}),/플로팅 IP 연결: 꺼짐/);
  await assert.rejects(()=>t.call({action:'attach_floating_ip',vm:'tarsus-agent-perm'}),code('remote_vm_agent_floating_disabled'));
  await assert.rejects(()=>t.call({action:'create',name:'nofip',image:OS_IMAGE,size:'f1',floatingIp:true,reason:'r'}),code('remote_vm_agent_floating_disabled'));
  assert.equal([...t.os.servers.values()].some(item=>item.name==='tarsus-agent-nofip'),false,'refused before anything was created');
  assert.match(await t.call({action:'ssh_access',vm:'tarsus-agent-perm',cidr:'192.0.2.9/32'}),/추가 완료/);
  assert.match(await t.call({action:'create',name:'plain',image:OS_IMAGE,size:'f1',reason:'r'}),/tarsus-agent-plain/);
  const stored=JSON.parse((await t.x.f.store.get('remote-vm.json'))!).accounts[0].agentManage;assert.equal(stored.allowFloatingIp,false);
  await t.x.service.updateAccount(t.x.owner,t.account.id,{agentManage:{allowFloatingIp:true}});assert.match(await t.call({action:'attach_floating_ip',vm:'tarsus-agent-perm'}),/외부 IP/);
 }finally{await t.close();}
});

test('connect failure hints: only a private IP → floating IP; closed port → security group CIDRs; owner connect gets them too',async()=>{
 const t=await openstack();
 try{
  await t.make('hint');const vm=t.server('tarsus-agent-hint');
  t.x.scan.fail=true;
  const privateOnly=await t.call({action:'connect',vm:'tarsus-agent-hint'});
  assert.match(privateOnly,/SSH가 아직 응답하지 않습니다/);assert.match(privateOnly,/사설 IP\(10\.0\.0\.\d+\)만 있습니다/);assert.match(privateOnly,/attach_floating_ip/);
  assert.match(privateOnly,/보안 그룹의 SSH 허용 CIDR\(203\.0\.113\.77\/32, 10\.20\.30\.50\/32\)/);assert.match(privateOnly,/ssh_access/);
  // Owner connect (web): the SSH error carries the same hints, in the owner's words.
  await assert.rejects(()=>t.x.service.connect(t.x.owner,t.account.id,vm.id,{alias:'hint-owner'}),(error:Error)=>error instanceof AppError&&error.code==='ssh_host_unreachable'&&/사설 IP/.test(error.message)&&/플로팅 IP 연결/.test(error.message)&&/SSH 허용 CIDR/.test(error.message));
  // With a floating IP only the closed-port hint stays.
  await t.call({action:'attach_floating_ip',vm:'tarsus-agent-hint'});
  const closed=await t.call({action:'connect',vm:'tarsus-agent-hint'});assert.match(closed,/포트 22가 닫혀 있다면/);assert.doesNotMatch(closed,/사설 IP\(/);
  await t.call({action:'ssh_access',vm:'tarsus-agent-hint',cidr:'198.18.0.1/32'});assert.match(await t.call({action:'connect',vm:'tarsus-agent-hint'}),/198\.18\.0\.1\/32/);
  t.x.scan.fail=false;
 }finally{await t.close();}
});

test('owner (web service): floating IP of any VM, never given back at delete unless the owner releases; an agent principal is refused',async()=>{
 const t=await openstack();
 try{
  const ownerVm=await t.x.service.createVm(t.x.owner,t.account.id,{name:'owner-box',image:OS_IMAGE,size:'f1',sshCidr:'192.0.2.0/24',confirm:true});
  const runner=[...t.os.servers.values()].find(item=>item.name==='build-runner')!;
  await assert.rejects(()=>t.x.service.floatingIp(t.x.owner,t.account.id,ownerVm.vm.id,{action:'attach'}),code('remote_vm_conflict'));
  t.os.servers.get(ownerVm.vm.id)!.status='ACTIVE';
  const attached=await t.x.service.floatingIp(t.x.owner,t.account.id,ownerVm.vm.id,{action:'attach'});assert.equal(attached.action,'attach');assert.equal((attached as {allocated:boolean}).allocated,true);
  assert.equal(t.os.floatingIps.size,1);
  const state=JSON.parse((await t.x.f.store.get('remote-vm.json'))!) as {vms:{extras:Record<string,string>}[]};assert.equal(JSON.stringify(state.vms).includes('floatingIpId'),false,'an owner\'s allocation is not tracked');
  assert.equal((await t.x.service.floatingIp(t.x.owner,t.account.id,ownerVm.vm.id,{action:'attach'}) as {already:boolean}).already,true);
  await t.x.service.deleteVm(t.x.owner,t.account.id,ownerVm.vm.id,{confirm:'owner-box'});
  assert.equal(t.os.floatingIps.size,1,'left allocated for the owner');assert.equal([...t.os.floatingIps.values()][0]!.portId,null);
  // A VM the owner did not create through AgentOS works too; release:true gives back whatever the owner detaches.
  runner.status='ACTIVE';
  const again=await t.x.service.floatingIp(t.x.owner,t.account.id,runner.id,{action:'attach'});assert.equal((again as {allocated:boolean}).allocated,false,'the idle address is reused');
  const detached=await t.x.service.floatingIp(t.x.owner,t.account.id,runner.id,{action:'detach',release:true});assert.equal((detached as {released:boolean}).released,true);assert.equal(t.os.floatingIps.size,0);
  await assert.rejects(()=>t.x.service.floatingIp({id:'agent:x',kind:'agent',permissions:['*'],prefixes:[]} as Principal,t.account.id,runner.id,{action:'attach'}),code('forbidden'));
  await assert.rejects(()=>t.x.service.floatingIp(t.x.owner,t.account.id,runner.id,{action:'bogus'}));
  const events=await t.events();assert.ok(events.filter(item=>item.type==='remote_vm.floating_ip_attached').every(item=>item.payload.releasedAtDelete===false));
  assert.deepEqual(events.filter(item=>item.type==='remote_vm.floating_ip_released').map(item=>item.payload.via),['detach']);
 }finally{await t.close();}
});

test('AWS: Elastic IP attach/detach/release, reuse of a kept allocation, delete releases only the agent\'s; ssh_access add/replace',async()=>{
 const secret='aws-secret-'+randomUUID(),aws=await startFakeAws({accessKeyId:'AKIAFLOATFLOATFL',secretAccessKey:secret,region:'us-east-1'});
 const x=await harness({endpoints:{aws:()=>aws.url+'/'}});
 try{
  const account=await x.service.addAccount(x.owner,{provider:'aws',label:'aws-lab',region:'us-east-1',accessKeyId:'AKIAFLOATFLOATFL',secretAccessKey:secret,maxCreated:10});
  await x.service.updateAccount(x.owner,account.id,{agentManage:{enabled:true,maxVms:5}});
  const call=x.tool(x.ctx({kind:'owner'})),instance=(name:string)=>[...aws.instances.values()].find(item=>item.name===name)!;
  const make=async(name:string)=>{await call({action:'create',name,image:'ami-0d111111111111111',size:'t3.micro',sshCidr:'203.0.113.0/24',reason:'eip test'});const item=instance('tarsus-agent-'+name);item.state='running';return item;};
  const box=await make('eip');
  assert.match(await call({action:'attach_floating_ip',vm:'tarsus-agent-eip'}),/이미 외부 IP/);assert.equal(aws.eips.size,0);
  await assert.rejects(()=>call({action:'detach_floating_ip',vm:'tarsus-agent-eip'}),code('invalid_input'));
  box.publicIp=null;
  assert.match(await call({action:'attach_floating_ip',vm:'tarsus-agent-eip'}),/새로 할당/);assert.equal(aws.eips.size,1);const eip=[...aws.eips.values()][0]!;assert.equal(box.publicIp,eip.publicIp);assert.equal(eip.instanceId,box.id);
  assert.match(await call({action:'detach_floating_ip',vm:'tarsus-agent-eip'}),/할당은 그대로/);assert.equal(box.publicIp,null);assert.equal(aws.eips.size,1);assert.equal(eip.associationId,null);
  assert.match(await call({action:'attach_floating_ip',vm:'tarsus-agent-eip'}),/외부 IP/);assert.equal(aws.eips.size,1,'the kept allocation is reused, no second one');assert.equal(box.publicIp,eip.publicIp);
  assert.match(await call({action:'detach_floating_ip',vm:'tarsus-agent-eip',release:true}),/할당도 반납/);assert.equal(aws.eips.size,0);
  await call({action:'attach_floating_ip',vm:'tarsus-agent-eip'});assert.equal(aws.eips.size,1);
  const deleted=await call({action:'delete',vm:'tarsus-agent-eip'});assert.match(deleted,/반납했습니다/);assert.equal(aws.eips.size,0);assert.equal(aws.calls.filter(item=>item.action==='ReleaseAddress').length,2);
  // The owner attaches one to an agent VM: delete only frees it.
  const second=await make('own');second.publicIp=null;
  const owned=await x.service.floatingIp(x.owner,account.id,second.id,{action:'attach'});assert.equal((owned as {allocated:boolean}).allocated,true);assert.equal(aws.eips.size,1);
  assert.match(await call({action:'delete',vm:'tarsus-agent-own'}),/삭제했습니다/);assert.equal(aws.eips.size,1,'the owner\'s Elastic IP stays');assert.equal([...aws.eips.values()][0]!.associationId,null);
  // ssh_access
  await make('acl');const group=()=>[...aws.groups.values()].find(item=>item.name.startsWith('tarsus-agent-acl-ssh-'))!.rules.map(rule=>rule.cidr);
  assert.deepEqual(group(),['203.0.113.0/24']);
  assert.match(await call({action:'ssh_access',vm:'tarsus-agent-acl',cidr:'192.0.2.5/32',mode:'add'}),/추가 완료/);assert.deepEqual(group(),['203.0.113.0/24','192.0.2.5/32']);
  assert.match(await call({action:'ssh_access',vm:'tarsus-agent-acl',cidr:'10.20.30.50/32',mode:'replace'}),/교체 완료/);assert.deepEqual(group(),['10.20.30.50/32']);
  await assert.rejects(()=>call({action:'ssh_access',vm:'tarsus-agent-acl',cidr:'0.0.0.0/0'}),code('invalid_input'));assert.deepEqual(group(),['10.20.30.50/32']);
  await assert.rejects(()=>call({action:'ssh_access',vm:'legacy-web',cidr:'192.0.2.9/32'}),code('forbidden'));
 }finally{await aws.close();await x.f.close();}
});

test('GCP: external access config attach/detach and firewall source ranges (add/replace)',async()=>{
 const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048}),clientEmail='agentos@demo-project-1.iam.gserviceaccount.com';
 const gcp=await startFakeGcp({project:'demo-project-1',clientEmail,publicKey});
 const x=await harness({endpoints:{gcpToken:gcp.tokenUrl,gcpCompute:gcp.computeUrl}});
 try{
  const key=JSON.stringify({type:'service_account',project_id:'demo-project-1',private_key_id:'abc123',private_key:String(privateKey.export({type:'pkcs8',format:'pem'})),client_email:clientEmail});
  const account=await x.service.addAccount(x.owner,{provider:'gcp',label:'gcp-lab',zone:'asia-northeast3-a',serviceAccountKey:key});
  await x.service.updateAccount(x.owner,account.id,{agentManage:{enabled:true}});
  const call=x.tool(x.ctx({kind:'owner'}));
  await call({action:'create',name:'g',image:'projects/ubuntu-os-cloud/global/images/ubuntu-2404-lts-v20261201',size:'e2-small',sshCidr:'203.0.113.0/24',reason:'gcp test'});
  const item=[...gcp.instances.values()].find(entry=>entry.name==='tarsus-agent-g')!;item.status='RUNNING';
  assert.match(await call({action:'attach_floating_ip',vm:'tarsus-agent-g'}),/이미 외부 IP/);
  assert.match(await call({action:'detach_floating_ip',vm:'tarsus-agent-g'}),/뗐습니다/);assert.equal(item.natIP,null);
  await assert.rejects(()=>call({action:'detach_floating_ip',vm:'tarsus-agent-g'}),code('invalid_input'));
  assert.match(await call({action:'attach_floating_ip',vm:'tarsus-agent-g'}),/외부 IP 34\.64\.1\./);assert.match(item.natIP!,/^34\.64\.1\./);
  assert.ok(gcp.calls.some(entry=>entry.startsWith('POST')&&entry.includes('/addAccessConfig?networkInterface=nic0')));
  const firewall=[...gcp.firewalls.values()][0]!;assert.deepEqual(firewall.sourceRanges,['203.0.113.0/24']);
  assert.match(await call({action:'ssh_access',vm:'tarsus-agent-g',cidr:'192.0.2.5/32',mode:'add'}),/추가 완료/);assert.deepEqual(firewall.sourceRanges,['203.0.113.0/24','192.0.2.5/32']);
  assert.match(await call({action:'ssh_access',vm:'tarsus-agent-g',cidr:'10.20.30.50/32',mode:'replace'}),/교체 완료/);assert.deepEqual(firewall.sourceRanges,['10.20.30.50/32']);
  assert.match(await call({action:'delete',vm:'tarsus-agent-g'}),/삭제했습니다/);assert.equal(gcp.firewalls.size,0);
 }finally{await gcp.close();await x.f.close();}
});
