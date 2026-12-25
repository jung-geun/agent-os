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

/*
 * Agent-managed VMs (remote-vm.ts agent*, remote-vm-tool.ts create/connect/delete/options, the agentManage account setting and the
 * auto-delete sweep) against the loopback fake clouds. Only the OpenSSH binaries are doubles: every address presents `hostKey`.
 */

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

test('agentManage setting: off by default and for old files, owner only, validated, merged, audited; agent-only patch keeps credentials and the test result',async()=>{
 const creds={username:'demo',password:'os-pass-'+randomUUID(),project:'lab',appId:'app1',appSecret:'app-secret-'+randomUUID(),region:'RegionOne'};
 const os=await startFakeOpenStack(creds),x=await harness();
 try{
  // A file written before agent VM management (no agentManage field) still loads and means "off".
  const legacyId=randomUUID(),stamp=new Date().toISOString();
  await x.f.store.set('remote-vm.json',JSON.stringify({version:1,accounts:[{id:legacyId,provider:'openstack',label:'legacy',createdAt:stamp,updatedAt:stamp,maxCreated:5,settings:{authUrl:os.authUrl,method:'password',username:creds.username,projectName:creds.project,region:'RegionOne'},secrets:{password:creds.password},lastTest:{ok:true,at:stamp,detail:'ok'}}],vms:[{accountId:legacyId,vmId:randomUUID(),name:'old',managed:true,createdAt:stamp,deletedAt:null,loginUser:'ubuntu',extras:{},sshHostId:null,alias:null}]}));
  const legacy=(await x.service.accounts(x.owner)).accounts[0]!;
  assert.deepEqual(legacy.agentManage,{enabled:false,maxVms:3,allowedSizes:[],autoDeleteHours:null,allowFloatingIp:true});assert.equal(legacy.agentCreated,0,'old managed records count as the owner\'s');
  const call=x.tool(x.ctx({kind:'owner'}));
  await assert.rejects(()=>call({action:'create',name:'box',image:OS_IMAGE,size:'f1',sshCidr:'192.0.2.0/24',reason:'test'}),code('remote_vm_agent_disabled'));
  assert.equal(os.calls.some(item=>item==='POST /compute/v2.1/servers'),false,'nothing is created while switched off');
  assert.match(await call({action:'options'}),/에이전트 VM 관리: 꺼짐[\s\S]*켜 달라고/);
  // Owner only.
  const agentPrincipal:Principal={id:'agent:x',kind:'agent',permissions:['*'],prefixes:[]};
  await assert.rejects(()=>x.service.updateAccount(agentPrincipal,legacyId,{agentManage:{enabled:true}}),code('forbidden'));
  await assert.rejects(()=>x.service.setAgentManage(agentPrincipal,legacyId,{enabled:true}),code('forbidden'));
  // Validation: 1..20 VMs, 1..720 hours, size ids.
  for(const bad of [{maxVms:21},{maxVms:0},{autoDeleteHours:0},{autoDeleteHours:721},{allowedSizes:['bad size']},{enabled:'yes'},{extra:1}])await assert.rejects(()=>x.service.updateAccount(x.owner,legacyId,{agentManage:bad}));
  // Partial patches merge onto the stored value; the credentials are not re-validated and the test result stays.
  const on=await x.service.updateAccount(x.owner,legacyId,{agentManage:{enabled:true,allowedSizes:['f1','f1']}});
  assert.deepEqual(on.agentManage,{enabled:true,maxVms:3,allowedSizes:['f1'],autoDeleteHours:null,allowFloatingIp:true});assert.equal(on.lastTest?.ok,true);
  const limits=await x.service.updateAccount(x.owner,legacyId,{agentManage:{maxVms:7,autoDeleteHours:24}});
  assert.deepEqual(limits.agentManage,{enabled:true,maxVms:7,allowedSizes:['f1'],autoDeleteHours:24,allowFloatingIp:true});
  // Together with other fields it goes through the normal update path.
  const mixed=await x.service.updateAccount(x.owner,legacyId,{label:'legacy-2',agentManage:{autoDeleteHours:null}});
  assert.equal(mixed.label,'legacy-2');assert.equal(mixed.agentManage.autoDeleteHours,null);assert.equal(mixed.agentManage.maxVms,7);
  const off=await x.service.updateAccount(x.owner,legacyId,{agentManage:{enabled:false}});assert.equal(off.agentManage.enabled,false);
  const stored=JSON.parse((await x.f.store.get('remote-vm.json'))!);assert.deepEqual(stored.accounts[0].agentManage,{enabled:false,maxVms:7,allowedSizes:['f1'],autoDeleteHours:null,allowFloatingIp:true});
  const events=await x.events();
  const parsed=JSON.parse(events) as {type:string;payload:Record<string,unknown>}[];
  const changes=parsed.filter(item=>item.type==='remote_vm.agent_manage_changed');assert.equal(changes.length,3,'agent-only patches');
  assert.deepEqual(changes[0]!.payload.old,{enabled:false,maxVms:3,allowedSizes:[],autoDeleteHours:null,allowFloatingIp:true});assert.equal(changes[0]!.payload.owner,x.owner.id);
  assert.deepEqual((parsed.find(item=>item.type==='remote_vm.account_updated')!.payload.agentManage as {new:{autoDeleteHours:null}}).new.autoDeleteHours,null);
  assert.equal(events.includes(creds.password),false);assert.equal(JSON.stringify(await x.service.accounts(x.owner)).includes(creds.password),false);
 }finally{await os.close();await x.f.close();}
});

test('OpenStack: agent create (prefix, markers, allowed sizes, maxVms, maxCreated, CIDR rule, default CIDR), connect booting/needs_confirmation/connected, delete only agent VMs',async()=>{
 const creds={username:'demo',password:'os-pass-'+randomUUID(),project:'lab',appId:'app1',appSecret:'app-secret-'+randomUUID(),region:'RegionOne'};
 const os=await startFakeOpenStack(creds),checkIp:FakeServer=await startFake((_request,_body,response)=>{response.end('203.0.113.77\n');});
 const x=await harness({checkIp:checkIp.url+'/'});
 try{
  const account=await x.service.addAccount(x.owner,{provider:'openstack',label:'os-lab',authUrl:os.authUrl,region:'RegionOne',method:'password',username:creds.username,password:creds.password,projectName:creds.project,maxCreated:3});
  await x.service.updateAccount(x.owner,account.id,{agentManage:{enabled:true,maxVms:2,allowedSizes:['f1']}});
  const call=x.tool(x.ctx({kind:'owner'}));
  const options=await call({action:'options'});
  assert.match(options,/에이전트 VM 관리: 켜짐 · 에이전트 VM 0\/2대/);assert.match(options,/기본 SSH 허용 CIDR: 203\.0\.113\.77\/32/);assert.match(options,new RegExp(OS_IMAGE));
  assert.match(options,/## 크기 \(size\)\nf1 /);assert.equal(/\nf2 /.test(options),false,'only allowed sizes are offered');
  assert.equal(options.includes(creds.password),false);
  // Refusals before any cloud write.
  await assert.rejects(()=>call({action:'create',name:'big',image:OS_IMAGE,size:'f2',reason:'test'}),code('remote_vm_agent_size'));
  await assert.rejects(()=>call({action:'create',name:'open',image:OS_IMAGE,size:'f1',sshCidr:'0.0.0.0/0',reason:'test'}),(error:Error)=>/CIDR/.test(error.message));
  await assert.rejects(()=>call({action:'create',name:'wide',image:OS_IMAGE,size:'f1',sshCidr:'10.0.0.0/7',reason:'test'}),(error:Error)=>/CIDR/.test(error.message));
  await assert.rejects(()=>call({action:'create',name:'Bad_Name',image:OS_IMAGE,size:'f1',reason:'test'}),code('invalid_input'));
  await assert.rejects(()=>call({action:'create',name:'noreason',image:OS_IMAGE,size:'f1'}),code('invalid_input'));
  assert.equal(os.calls.some(item=>item==='POST /compute/v2.1/servers'),false);
  // Create: agent- prefix, markers in metadata, default CIDR = this host's public IP /32, a connection attempt that reports booting.
  const created=await call({action:'create',name:'box',image:OS_IMAGE,size:'f1',network:OS_NETWORK,reason:'owner asked for a build test'});
  assert.match(created,/tarsus-agent-box/);assert.match(created,/\[에이전트\]/);assert.match(created,/아직 부팅 중/);assert.match(created,/에이전트 VM 1\/2대/);
  const server=[...os.servers.values()].find(item=>item.name==='tarsus-agent-box')!;
  const [serverRow]=await x.f.db.sql`SELECT * FROM cloud_resources WHERE kind='instance' AND purpose=${'owner asked for a build test'}`;
  assert.equal(server.description,serverRow!.description);
  assert.deepEqual(server.metadata,{ledger:serverRow!.id,creator:'AgentOS (Tarsus)',classification:'for testing',environment:'test',purpose:'owner asked for a build test',created:serverRow!.created_at,removal:'not planned',agentos:'managed','agentos.createdBy':'agent','agentos.session':x.sessionId,'agentos.reason':'owner asked for a build test'});
  const group=[...os.groups.values()].find(item=>server.securityGroups.includes(item.name))!;assert.deepEqual(group.rules.map(rule=>rule.cidr),['203.0.113.77/32']);
  // Already prefixed names are kept.
  assert.match(await call({action:'create',name:'agent-two',image:OS_IMAGE,size:'f1',sshCidr:'192.0.2.0/24',reason:'second'}),/tarsus-agent-two/);
  assert.equal([...os.servers.values()].some(item=>item.name==='agent-tarsus-agent-two'),false);
  await assert.rejects(()=>call({action:'create',name:'three',image:OS_IMAGE,size:'f1',reason:'third'}),code('remote_vm_agent_limit'));
  // The account-wide limit (maxCreated 3) still applies on top of maxVms.
  const ownerVm=await x.service.createVm(x.owner,account.id,{name:'owner-box',image:OS_IMAGE,size:'f2',sshCidr:'192.0.2.0/24',confirm:true});
  await x.service.updateAccount(x.owner,account.id,{agentManage:{maxVms:5}});
  await assert.rejects(()=>call({action:'create',name:'four',image:OS_IMAGE,size:'f1',reason:'fourth'}),code('remote_vm_limit'));
  const view=(await x.service.accounts(x.owner)).accounts[0]!;assert.equal(view.created,3);assert.equal(view.agentCreated,2);
  const listed=await x.service.listVms(x.owner,account.id);
  assert.deepEqual(listed.vms.map(vm=>[vm.name,vm.createdBy]).sort(),[['build-runner',null],['owner-box','owner'],['tarsus-agent-box','agent'],['tarsus-agent-two','agent']]);
  // Connect: booting (BUILD) → needs_confirmation (running, no host keys on the console) → connected (console keys match the live scan).
  assert.match(await call({action:'connect',vm:'tarsus-agent-box'}),/아직 부팅 중/);
  server.status='ACTIVE';
  x.scan.fail=true;assert.match(await call({action:'connect',vm:'tarsus-agent-box'}),/SSH가 아직 응답하지 않습니다/);x.scan.fail=false;
  const needs=await call({action:'connect',vm:'tarsus-agent-box'});
  assert.match(needs,/호스트 키 지문 확인이 필요합니다/);assert.ok(needs.includes(x.hostKey.fingerprint));
  assert.equal((await x.ssh.overview(x.owner)).hosts.length,0,'nothing pinned without the console or the owner');
  server.console=cloudInitConsole('',[x.hostKey],false);
  const connected=await call({action:'connect',vm:'tarsus-agent-box'});
  assert.match(connected,/SSH 호스트로 등록했습니다: 별칭 tarsus-agent-box/);
  const host=(await x.ssh.overview(x.owner)).hosts.find(item=>item.alias==='tarsus-agent-box')!;
  assert.equal(host.auth,'agentos-key');assert.equal(host.hostKey.fingerprint,x.hostKey.fingerprint);assert.equal(host.host,server.fixed);
  assert.match(await call({action:'connect',vm:'tarsus-agent-box'}),/이미 등록되어 있습니다: 별칭 tarsus-agent-box/);
  // A console key that differs from the live one is an error, never a pin.
  const two=[...os.servers.values()].find(item=>item.name==='tarsus-agent-two')!;two.status='ACTIVE';two.console=cloudInitConsole('',[ed25519()],false);
  await assert.rejects(()=>call({action:'connect',vm:'tarsus-agent-two'}),code('ssh_host_key_mismatch'));
  // Connecting or deleting the owner's VMs is refused.
  await assert.rejects(()=>call({action:'connect',vm:'owner-box'}),code('forbidden'));
  await assert.rejects(()=>call({action:'delete',vm:'owner-box'}),code('forbidden'));
  await assert.rejects(()=>call({action:'delete',vm:'build-runner'}),code('forbidden'));
  // A VM the owner only connected (managed:false record) is refused as well.
  const runner=[...os.servers.values()].find(item=>item.name==='build-runner')!;runner.status='ACTIVE';runner.console=cloudInitConsole('',[x.hostKey],false);
  const ownerConnect=await x.service.connect(x.owner,account.id,runner.id,{alias:'runner'});assert.equal(ownerConnect.state,'connected');
  await assert.rejects(()=>call({action:'delete',vm:runner.id}),(error:Error)=>error instanceof AppError&&error.code==='forbidden'&&/소유자가 연결한/.test(error.message));
  assert.equal(os.servers.has(ownerVm.vm.id)&&os.servers.has(runner.id),true);
  // Delete the agent's own VM: server, security group and SSH host go.
  const groupsBefore=os.groups.size;
  assert.match(await call({action:'delete',vm:'tarsus-agent-box'}),/삭제했습니다 \(SSH 호스트 등록도 제거\)/);
  assert.equal(os.servers.has(server.id),false);assert.equal(os.groups.size,groupsBefore-1);
  assert.equal((await x.ssh.overview(x.owner)).hosts.some(item=>item.alias==='tarsus-agent-box'),false);
  assert.equal((await x.service.accounts(x.owner)).accounts[0]!.agentCreated,1);
  // Switched off: no create, connect or delete any more (list still works).
  await x.service.updateAccount(x.owner,account.id,{agentManage:{enabled:false}});
  await assert.rejects(()=>call({action:'delete',vm:'tarsus-agent-two'}),code('remote_vm_agent_disabled'));
  await assert.rejects(()=>call({action:'connect',vm:'tarsus-agent-two'}),code('remote_vm_agent_disabled'));
  assert.match(await call({action:'list'}),/tarsus-agent-two.*\[에이전트\]/);
  const events=await x.events();
  const parsed=JSON.parse(events) as {type:string;payload:Record<string,unknown>}[];
  const createdEvent=parsed.find(item=>item.type==='remote_vm.created'&&item.payload.name==='tarsus-agent-box')!.payload;
  assert.equal(createdEvent.createdBy,'agent');assert.equal(createdEvent.requester,'웹 콘솔 소유자');assert.equal(createdEvent.reason,'owner asked for a build test');assert.equal(createdEvent.sessionId,x.sessionId);
  const deletedEvent=parsed.find(item=>item.type==='remote_vm.deleted')!.payload;
  assert.equal(deletedEvent.createdBy,'agent');assert.deepEqual(deletedEvent.actor,{kind:'main',id:'native-main'});
  assert.equal(parsed.find(item=>item.type==='ssh.host_registered'&&item.payload.alias==='tarsus-agent-box')!.payload.owner,'agent:remote-vm:native-main');
  assert.equal(events.includes(creds.password),false);
 }finally{await os.close();await checkIp.close();await x.f.close();}
});

test('AWS and GCP: agent create carries the markers (EC2 tags, GCP labels + metadata) and deletes only its own VM; no default CIDR without a public IP',async()=>{
 const secret='aws-secret-'+randomUUID(),aws=await startFakeAws({accessKeyId:'AKIAAGENTAGENTAG',secretAccessKey:secret,region:'us-east-1'});
 const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048}),clientEmail='agentos@demo-project-1.iam.gserviceaccount.com';
 const gcp=await startFakeGcp({project:'demo-project-1',clientEmail,publicKey});
 const x=await harness({endpoints:{aws:()=>aws.url+'/',gcpToken:gcp.tokenUrl,gcpCompute:gcp.computeUrl}});
 try{
  const pem=String(privateKey.export({type:'pkcs8',format:'pem'})),key=JSON.stringify({type:'service_account',project_id:'demo-project-1',private_key_id:'abc123',private_key:pem,client_email:clientEmail});
  const awsAccount=await x.service.addAccount(x.owner,{provider:'aws',label:'aws-lab',region:'us-east-1',accessKeyId:'AKIAAGENTAGENTAG',secretAccessKey:secret});
  const gcpAccount=await x.service.addAccount(x.owner,{provider:'gcp',label:'gcp-lab',zone:'asia-northeast3-a',serviceAccountKey:key});
  for(const id of [awsAccount.id,gcpAccount.id])await x.service.updateAccount(x.owner,id,{agentManage:{enabled:true}});
  const call=x.tool(x.ctx({kind:'discord',userId:'42',manager:true}));
  // Two accounts: account is required; no public IP known: sshCidr is required.
  await assert.rejects(()=>call({action:'create',name:'x',image:'ami-0d111111111111111',size:'t3.micro',reason:'r'}),code('not_found'));
  await assert.rejects(()=>call({action:'create',account:'aws-lab',name:'x',image:'ami-0d111111111111111',size:'t3.micro',reason:'r'}),(error:Error)=>/sshCidr/.test(error.message));
  const made=await call({action:'create',account:'aws-lab',name:'ci',image:'ami-0d111111111111111',size:'t3.micro',sshCidr:'203.0.113.0/24',reason:'ci run for PR 12'});
  assert.match(made,/tarsus-agent-ci/);
  const instance=[...aws.instances.values()].find(item=>item.name==='tarsus-agent-ci')!;
  const [instanceRow]=await x.f.db.sql`SELECT * FROM cloud_resources WHERE kind='instance' AND purpose=${'ci run for PR 12'}`;
  const [publicIp]=await x.f.db.sql`SELECT description FROM cloud_resources WHERE parent_id=${instanceRow!.id} AND kind='floating_ip'`;
  assert.deepEqual(instance.tags,{'public-ip':publicIp!.description,ledger:instanceRow!.id,creator:'AgentOS (Tarsus)',classification:'for testing',environment:'test',purpose:'ci run for PR 12',created:instanceRow!.created_at,removal:'not planned',Name:'tarsus-agent-ci',agentos:'managed','agentos.createdBy':'agent','agentos.session':x.sessionId,'agentos.reason':'ci run for PR 12'});
  await assert.rejects(()=>call({action:'delete',account:'aws-lab',vm:'legacy-web'}),code('forbidden'));
  assert.match(await call({action:'delete',account:'aws-lab',vm:'tarsus-agent-ci'}),/삭제했습니다/);assert.equal(instance.state,'terminated');
  await call({action:'create',account:'gcp-lab',name:'gce',image:'projects/ubuntu-os-cloud/global/images/ubuntu-2404-lts-v20261201',size:'e2-small',sshCidr:'198.51.100.0/24',reason:'Needs Linux: kernel test'});
  const vm=gcp.instances.get('asia-northeast3-a/tarsus-agent-gce')!;
  const [vmRow]=await x.f.db.sql`SELECT * FROM cloud_resources WHERE kind='instance' AND purpose=${'Needs Linux: kernel test'}`;
  assert.equal(vm.description,vmRow!.description);
  assert.deepEqual(vm.labels,{ledger:vmRow!.id,creator:'agentos-tarsus',classification:'for-testing',environment:'test',purpose:'needs-linux-kernel-test',created:String(vmRow!.created_at).toLowerCase().replace(/[^a-z0-9_-]+/g,'-'),removal:'not-planned',agentos:'managed','agentos-created-by':'agent','agentos-session':x.sessionId});
  const gceParts=await x.f.db.sql`SELECT kind,description FROM cloud_resources WHERE parent_id=${vmRow!.id}`;
  assert.deepEqual(vm.metadata.items.filter(item=>item.key.startsWith('agentos')),[{key:'agentos-created-by',value:'agent'},{key:'agentos-session',value:x.sessionId},{key:'agentos-reason',value:'Needs Linux: kernel test'},{key:'agentos-public-ip',value:gceParts.find(r=>r.kind==='floating_ip')!.description},{key:'agentos-nic',value:gceParts.find(r=>r.kind==='port')!.description}]);
  await assert.rejects(()=>call({action:'delete',account:'gcp-lab',vm:'old-db'}),code('forbidden'));
  await call({action:'delete',account:'gcp-lab',vm:'tarsus-agent-gce'});assert.equal(gcp.instances.has('asia-northeast3-a/tarsus-agent-gce'),false);assert.equal(gcp.firewalls.size,0);
  const text=await x.events()+JSON.stringify(await x.service.accounts(x.owner))+await call({action:'options',account:'aws-lab'})+await call({action:'list'});
  for(const value of [secret,pem.slice(40,80),'PRIVATE KEY'])assert.equal(text.includes(value),false);
 }finally{await aws.close();await gcp.close();await x.f.close();}
});

test('tool authority: sub-agents read only; non-managers, automations, unknown and tainted runs cannot create/connect/delete; managers can',async()=>{
 const secret='aws-secret-'+randomUUID(),aws=await startFakeAws({accessKeyId:'AKIAAGENTAGENTAG',secretAccessKey:secret,region:'us-east-1'});
 const x=await harness({endpoints:{aws:()=>aws.url+'/'}});
 try{
  const account=await x.service.addAccount(x.owner,{provider:'aws',label:'aws-lab',region:'us-east-1',accessKeyId:'AKIAAGENTAGENTAG',secretAccessKey:secret});
  await x.service.updateAccount(x.owner,account.id,{agentManage:{enabled:true}});
  const spec={action:'create',name:'auth',image:'ami-0d111111111111111',size:'t3.micro',sshCidr:'203.0.113.0/24',reason:'r'};
  const refusals:[NativeRunContext,RegExp][]=[
   [x.ctx({kind:'owner'},'coding'),/메인 에이전트만/],[x.ctx({kind:'owner'},'task'),/메인 에이전트만/],
   [x.ctx({kind:'discord',userId:'7',manager:false}),/소유자나 관리자가 요청한/],[x.ctx({kind:'telegram',userId:'7',manager:false}),/소유자나 관리자가 요청한/],
   [x.ctx({kind:'automation',id:'nightly'}),/소유자나 관리자가 요청한/],[x.ctx(null),/소유자나 관리자가 요청한/],
   [x.ctx({kind:'owner'},'main',{kind:'slack',userId:'9',manager:false}),/다른 사람/],[x.ctx({kind:'owner'},'main',null),/다른 사람/],
  ];
  for(const [run,message] of refusals){
   const call=x.tool(run);
   for(const action of ['create','connect','delete'])await assert.rejects(()=>call({...spec,action,vm:'auth'}),(error:Error)=>error instanceof AppError&&error.code==='forbidden'&&message.test(error.message));
   assert.match(await call({action:'list'}),/legacy-web/,'reading still works');
  }
  await assert.rejects(()=>x.tool(x.ctx({kind:'owner'},'coding'))({action:'stop',vm:'legacy-web'}),code('forbidden'));
  assert.match(await x.tool(x.ctx({kind:'owner'},'coding'))({action:'options'}),/에이전트 VM 관리: 켜짐/);
  assert.equal(aws.calls.some(call=>call.action==='RunInstances'),false);
  for(const requester of [{kind:'owner'},{kind:'slack',userId:'1',manager:true}] as NativeRequester[]){
   const call=x.tool(x.ctx(requester,'main',undefined));
   assert.match(await call({...spec,name:'ok-'+requester.kind}),/만들었습니다/);
   assert.match(await call({action:'delete',vm:'tarsus-agent-ok-'+requester.kind}),/삭제했습니다/);
  }
  assert.equal(aws.calls.filter(call=>call.action==='RunInstances').length,2);
 }finally{await aws.close();await x.f.close();}
});

test('auto delete: agent VMs older than autoDeleteHours go at the sweep (time injected); failures are audited and retried; gone VMs are marked; switched off: nothing',async()=>{
 const creds={username:'demo',password:'os-pass-'+randomUUID(),project:'lab',appId:'app1',appSecret:'app-secret-'+randomUUID(),region:'RegionOne'};
 const os=await startFakeOpenStack(creds),x=await harness();
 try{
  const account=await x.service.addAccount(x.owner,{provider:'openstack',label:'os-lab',authUrl:os.authUrl,region:'RegionOne',method:'password',username:creds.username,password:creds.password,projectName:creds.project});
  await x.service.updateAccount(x.owner,account.id,{agentManage:{enabled:true,maxVms:5,autoDeleteHours:2}});
  const call=x.tool(x.ctx({kind:'owner'}));
  for(const name of ['old','gone'])await call({action:'create',name,image:OS_IMAGE,size:'f1',sshCidr:'192.0.2.0/24',reason:'auto delete test'});
  const ownerVm=await x.service.createVm(x.owner,account.id,{name:'owner-keep',image:OS_IMAGE,size:'f1',sshCidr:'192.0.2.0/24',confirm:true});
  const listed=await x.service.listVms(x.owner,account.id),old=listed.vms.find(vm=>vm.name==='tarsus-agent-old')!;
  assert.ok(old.autoDeleteAt&&Date.parse(old.autoDeleteAt)>Date.now()+3600_000*1.9);assert.equal(listed.vms.find(vm=>vm.name==='owner-keep')!.autoDeleteAt,null);
  assert.match(await call({action:'status',vm:'tarsus-agent-old'}),/자동 삭제/);
  // Not yet due.
  assert.deepEqual(await x.service.sweepAgentVms(new Date(Date.now()+3600_000)),[]);
  // Removed in the cloud by someone else: just marked.
  const goneId=[...os.servers.values()].find(item=>item.name==='tarsus-agent-gone')!.id;os.servers.delete(goneId);
  // Due, but the cloud fails the delete: audited, kept for the next sweep.
  x.failing.deletes=true;
  const failed=await x.service.sweepAgentVms(new Date(Date.now()+3*3600_000));
  assert.deepEqual(failed.map(item=>[item.name,item.outcome]).sort(),[['tarsus-agent-gone','gone'],['tarsus-agent-old','failed']]);
  assert.equal(os.servers.has(old.id),true);assert.match(await x.events(),/remote_vm\.auto_delete_failed/);
  x.failing.deletes=false;
  // Switched off: the sweep leaves everything alone.
  await x.service.updateAccount(x.owner,account.id,{agentManage:{enabled:false}});
  assert.deepEqual(await x.service.sweepAgentVms(new Date(Date.now()+3*3600_000)),[]);
  await x.service.updateAccount(x.owner,account.id,{agentManage:{enabled:true}});
  const retried=await x.service.sweepAgentVms(new Date(Date.now()+3*3600_000));
  assert.deepEqual(retried.map(item=>[item.name,item.outcome]),[['tarsus-agent-old','deleted']]);
  assert.equal(os.servers.has(old.id),false);assert.equal(os.servers.has(ownerVm.vm.id),true,'the owner\'s VM is never auto-deleted');
  assert.equal((await x.service.accounts(x.owner)).accounts[0]!.agentCreated,0);
  const events=await x.events();assert.match(events,/remote_vm\.auto_deleted[^]*"alreadyGone":true/);assert.match(events,/remote_vm\.auto_deleted[^]*"autoDeleteHours":2/);
  // The in-Control timer runs the same sweep (record made older instead of waiting hours).
  await call({action:'create',name:'timer',image:OS_IMAGE,size:'f1',sshCidr:'192.0.2.0/24',reason:'timer'});
  const state=JSON.parse((await x.f.store.get('remote-vm.json'))!) as {vms:{name:string;createdAt:string}[]};
  state.vms.find(vm=>vm.name==='tarsus-agent-timer')!.createdAt=new Date(Date.now()-3*3600_000).toISOString();await x.f.store.set('remote-vm.json',JSON.stringify(state));
  x.service.startAutoDelete({firstMs:5,intervalMs:50});
  try{for(let index=0;index<200&&[...os.servers.values()].some(item=>item.name==='tarsus-agent-timer');index++)await new Promise(resolve=>setTimeout(resolve,20));}
  finally{x.service.stopAutoDelete();}
  assert.equal([...os.servers.values()].some(item=>item.name==='tarsus-agent-timer'),false);
 }finally{await os.close();await x.f.close();}
});
