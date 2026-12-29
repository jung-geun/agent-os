import {test} from 'vitest';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {stat} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify from 'fastify';
import {hashPassword} from 'better-auth/crypto';
import {AppError,type Principal} from '@agent-os/contracts';
import {SSH_BINARY,SSH_KEYGEN,SSH_KEYSCAN,sshFingerprint,type runProcess,type SshConfigSource} from '../../apps/host-bridge/src/ssh.ts';
import {SshHostService} from '../../apps/control/src/ssh-hosts.ts';
import type {AgentSshIdentity} from '../../apps/control/src/ssh-identity.ts';
import {SecretRefResolver} from '../../apps/control/src/secret-ref.ts';
import {RemoteVmService} from '../../apps/control/src/remote-vm.ts';
import {registerRemoteVmRoutes,remoteVmRoutePolicies} from '../../apps/control/src/remote-vm-routes.ts';
import {remoteVmTool} from '../../apps/control/src/remote-vm-tool.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth,type AuthService} from '../../apps/control/src/auth.ts';
import {agentRoutePolicies,agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {integrationFixture} from './fixtures.ts';
import {cloudInitConsole,startFake,type FakeServer} from './fake-cloud-common.ts';
import {startFakeAws} from './fake-cloud-aws.ts';
import {startFakeGcp} from './fake-cloud-gcp.ts';
import {OS_IMAGE,OS_NETWORK,startFakeOpenStack} from './fake-cloud-openstack.ts';
import {responseJson} from '../../apps/control/src/remote-vm-common.ts';

/** Until agent-route-policy.ts lists the remote VM routes (the parent adds the same rows), the test registers them the same way. */
for(const row of remoteVmRoutePolicies)if(agentRoutePolicy(row[0],row[1])===undefined)(agentRoutePolicies as unknown as (readonly [string,string,string])[]).push(row);

function ed25519(){
 const {publicKey}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
 const key=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),publicKey.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
 return {type:'ssh-ed25519',key,fingerprint:sshFingerprint(key)};
}
const outcome=(code:number|null,output:string)=>({code,output,truncated:false,timedOut:false,aborted:false});
const noConfig:SshConfigSource={read:async()=>undefined,list:async()=>[]};
interface SshCall {program:string;args:string[]}

/** Real SshHostService (registration, pinning, approvals); only the OpenSSH binaries are doubles: every address presents `hostKey`. */
async function harness(options:{fetch?:typeof fetch;endpoints?:ConstructorParameters<typeof RemoteVmService>[0]['endpoints'];env?:Record<string,string>}={}){
 const f=await integrationFixture(),hostKey=ed25519(),agentKey=ed25519(),calls:SshCall[]=[],keys={current:hostKey};
 const run:typeof runProcess=async(program,args)=>{
  calls.push({program,args:[...args]});
  if(program===SSH_KEYSCAN){const host=args[args.length-1]!,port=args[args.indexOf('-p')+1];return outcome(0,(port==='22'?host:'['+host+']:'+port)+' '+keys.current.type+' '+keys.current.key+'\n');}
  if(program===SSH_KEYGEN)return outcome(1,'');
  if(program===SSH_BINARY)return outcome(0,'Linux x86_64\n');
  return outcome(1,'');
 };
 const identityStatus={publicKey:'ssh-ed25519 '+agentKey.key+' agent-os@test',fingerprint:agentKey.fingerprint,type:'ssh-ed25519' as const,comment:'agent-os@test',publicKeyPath:join(f.config.privateDir,'ssh-identity','id_ed25519.pub'),createdAt:new Date().toISOString()};
 const identity={ensure:async()=>({identity:identityStatus,created:false}),status:async()=>identityStatus,identityFile:async()=>join(f.config.privateDir,'ssh-identity','id_ed25519')} as unknown as AgentSshIdentity;
 const ssh=new SshHostService(f.db,{privateDir:f.config.privateDir,home:'/h',env:{HOME:'/h'},run,config:noConfig,identity,agent:{locate:async()=>({socket:'/private/tmp/agent.sock',source:'env' as const,rejected:[]}),invalidate:()=>{}}});
 const resolver=new SecretRefResolver({env:options.env??{}});
 const service=new RemoteVmService({store:f.store,db:f.db,ssh,resolve:value=>resolver.resolve(value),allowInsecureLoopback:true,pollMs:5,waitMs:2000,fetch:options.fetch,endpoints:{checkIp:null,...options.endpoints}});
 const events=async()=>JSON.stringify(await f.db.sql`SELECT type,payload FROM events WHERE type LIKE 'remote_vm.%' OR type LIKE 'ssh.%' ORDER BY seq`);
 return {f,ssh,service,hostKey,agentKey,keys,calls,identityStatus,events};
}
const code=(value:string)=>(error:unknown)=>{assert.ok(error instanceof AppError,String(error));assert.equal(error.code,value,error.message);return true;};

test('AWS: SigV4 with a SecretRef secret and session token, list, create (confirm + limit), power, console-pinned connect, agent ssh with AgentOS key, delete',async()=>{
 const secret='wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY-'+randomUUID(),accessKeyId='AKIA'+randomUUID().replace(/-/g,'').slice(0,16).toUpperCase(),sessionToken='FwoGZXIvYXdzE'+randomUUID();
 const aws=await startFakeAws({accessKeyId,secretAccessKey:secret,region:'ap-northeast-2',sessionToken});
 const x=await harness({endpoints:{aws:region=>{assert.equal(region,'ap-northeast-2');return aws.url+'/';}},env:{AWS_TEST_SECRET:secret}});
 try{
  const account=await x.service.addAccount(x.f.owner,{provider:'aws',label:'aws-lab',region:'ap-northeast-2',accessKeyId,secretAccessKey:'env:AWS_TEST_SECRET',sessionToken,maxCreated:1});
  assert.deepEqual(account.secrets,{accessKeyId:{set:true,ref:null},secretAccessKey:{set:true,ref:'env'},sessionToken:{set:true,ref:null}});
  assert.deepEqual(account.settings,{region:'ap-northeast-2'});
  const tested=await x.service.testAccount(x.f.owner,account.id);assert.equal(tested.ok,true,tested.detail);
  assert.ok(aws.calls.every(call=>call.securityToken===sessionToken),'the session token rides on every call');
  // A wrong secret is reported without echoing anything secret.
  const wrong=await x.service.addAccount(x.f.owner,{provider:'aws',label:'aws-wrong',region:'ap-northeast-2',accessKeyId,secretAccessKey:'wrong-secret-'+randomUUID(),sessionToken});
  const failed=await x.service.testAccount(x.f.owner,wrong.id);assert.equal(failed.ok,false);assert.match(failed.detail,/SignatureDoesNotMatch/);
  const listed=await x.service.listVms(x.f.owner,account.id);
  assert.deepEqual(listed.vms.map(vm=>[vm.id,vm.name,vm.state,vm.publicIp,vm.size,vm.location,vm.managed]),[['i-0123456789abcdef0','legacy-web','running','198.51.100.20','t3.small','ap-northeast-2a',false]]);
  const options=await x.service.createOptions(x.f.owner,account.id);
  assert.deepEqual(options.images.map(item=>item.id),['ami-0d111111111111111','ami-0b111111111111111','ami-0c111111111111111'],'newest Canonical image per family');
  assert.ok(options.sizes.some(item=>item.id==='t3.micro'));assert.match(options.billingWarning,/과금/);
  const spec={name:'agent-box',image:options.images[0]!.id,size:'t3.micro',diskGb:30,sshCidr:'203.0.113.7/32',userData:'#cloud-config\npackages: [htop]\n'};
  await assert.rejects(()=>x.service.createVm(x.f.owner,account.id,spec),code('confirmation_required'));
  await assert.rejects(()=>x.service.createVm(x.f.owner,account.id,{...spec,confirm:false}),code('confirmation_required'));
  assert.equal(aws.calls.some(call=>call.action==='RunInstances'),false,'nothing is created without confirm:true');
  await assert.rejects(()=>x.service.createVm(x.f.owner,account.id,{...spec,sshCidr:'0.0.0.0/0',confirm:true}),(error:Error)=>/CIDR/.test(error.message));
  const created=await x.service.createVm(x.f.owner,account.id,{...spec,confirm:true});
  assert.equal(created.vm.managed,true);assert.equal(created.vm.state,'pending');assert.equal(created.vm.loginUser,'ubuntu');
  const run=aws.calls.find(call=>call.action==='RunInstances')!.params;
  assert.equal(run.InstanceType,'t3.micro');assert.equal(run['BlockDeviceMapping.1.Ebs.VolumeSize'],'30');assert.equal(Buffer.from(run.UserData!,'base64').toString(),spec.userData);
  assert.equal(run['NetworkInterface.1.AssociatePublicIpAddress'],'true');
  assert.deepEqual([...aws.keyPairs.values()],[x.identityStatus.publicKey],'only AgentOS\'s PUBLIC key is registered');
  const group=aws.groups.get(run['NetworkInterface.1.SecurityGroupId.1']!)!;assert.deepEqual(group.rules,[{cidr:'203.0.113.7/32',from:'22',to:'22'}]);
  await assert.rejects(()=>x.service.createVm(x.f.owner,account.id,{...spec,name:'second-box',confirm:true}),code('remote_vm_limit'));
  // Power.
  const id=created.vm.id;
  await x.service.power(x.f.owner,account.id,id,{action:'stop'});assert.equal(aws.instances.get(id)!.state,'stopped');
  await assert.rejects(()=>x.service.connect(x.f.owner,account.id,id,{alias:'aws-box'}),(error:AppError)=>error.status===409);
  await x.service.power(x.f.owner,account.id,id,{action:'start'});assert.equal(aws.instances.get(id)!.state,'running');
  await x.service.power(x.f.owner,account.id,id,{action:'reboot'});
  // Host keys come from GetConsoleOutput (base64) and pin the SSH host without an owner prompt.
  aws.consoleFor(id,cloudInitConsole('ec2: ',[x.hostKey]));
  assert.deepEqual((await x.service.hostKeys(x.f.owner,account.id,id)).fingerprints,[{type:'ssh-ed25519',fingerprint:x.hostKey.fingerprint}]);
  const connected=await x.service.connect(x.f.owner,account.id,id,{alias:'aws-box'});
  assert.equal(connected.state,'connected');if(connected.state!=='connected')return;
  assert.equal(connected.pinnedFrom,'console');assert.equal(connected.user,'ubuntu');assert.equal(connected.address,aws.instances.get(id)!.publicIp);assert.equal(connected.host.fingerprint,x.hostKey.fingerprint);
  const host=(await x.ssh.overview(x.f.owner)).hosts.find(item=>item.alias==='aws-box')!;
  assert.equal(host.user,'ubuntu');assert.equal(host.host,aws.instances.get(id)!.publicIp);assert.equal(host.hostKey.fingerprint,x.hostKey.fingerprint);assert.equal(host.auth,'agentos-key');
  assert.deepEqual((await x.service.listVms(x.f.owner,account.id)).vms.find(vm=>vm.id===id)!.connected,{sshHostId:host.id,alias:'aws-box'});
  // The agent uses it through the existing ssh_exec approval path, authenticating with AgentOS's own key.
  const actor={kind:'main' as const,id:'external:'+randomUUID()},authority={actor,binding:actor.id+':'+'c'.repeat(64),assertCurrent:async()=>{}},input={alias:'aws-box',argv:['uname','-a']};
  const pending=await x.ssh.agentExec(authority,input).catch(error=>error);assert.equal(pending.code,'ssh_owner_approval_required');
  await x.f.db.sql`UPDATE agent_host_approvals SET state='approved',resolved_at=now(),resolved_by=${x.f.ownerId} WHERE id=${pending.details.approvalId}`;
  await x.ssh.agentExec(authority,input);
  const exec=x.calls.filter(call=>call.program===SSH_BINARY).pop()!;
  assert.ok(exec.args.includes('IdentitiesOnly=yes')&&exec.args.some(arg=>arg.startsWith('IdentityFile=')&&arg.includes('ssh-identity')),'agent run uses the AgentOS key');
  assert.ok(exec.args.includes('StrictHostKeyChecking=yes'));
  // Delete needs the exact name, terminates, removes the security group and the SSH host.
  await assert.rejects(()=>x.service.deleteVm(x.f.owner,account.id,id,{confirm:'agent'}),code('invalid_input'));
  assert.equal(aws.instances.get(id)!.state,'running');
  const deleted=await x.service.deleteVm(x.f.owner,account.id,id,{confirm:'agent-box'});
  assert.equal(deleted.sshHostRemoved,true);assert.equal(aws.instances.get(id)!.state,'terminated');assert.equal(aws.groups.size,0);
  assert.equal((await x.ssh.overview(x.f.owner)).hosts.some(item=>item.alias==='aws-box'),false);
  assert.equal((await x.service.accounts(x.f.owner)).accounts.find(item=>item.id===account.id)!.created,0,'a deleted VM frees the limit');
  // Secrets never leave the private store: not in views, events, or errors; the store file is 0600.
  const views=JSON.stringify(await x.service.accounts(x.f.owner)),events=await x.events();
  for(const value of [secret,sessionToken,accessKeyId,'wrong-secret'])for(const text of [views,events,failed.detail])assert.equal(text.includes(value),false,'leaked '+value.slice(0,6));
  assert.match(events,/remote_vm\.created/);assert.match(events,/"userData":"제공됨"/);assert.equal(events.includes('htop'),false,'user-data is not audited');
  assert.equal((await stat(join(x.f.config.privateDir,'remote-vm.json'))).mode&0o777,0o600);
 }finally{await aws.close();await x.f.close();}
});

test('GCP: service-account JWT, aggregated list, create with firewall + ssh-keys metadata, console pin, owner-confirmed pin, key install, delete',async()=>{
 const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048}),clientEmail='agentos@demo-project-1.iam.gserviceaccount.com';
 const gcp=await startFakeGcp({project:'demo-project-1',clientEmail,publicKey});
 const x=await harness({endpoints:{gcpToken:gcp.tokenUrl,gcpCompute:gcp.computeUrl}});
 try{
  const pem=String(privateKey.export({type:'pkcs8',format:'pem'})),key=JSON.stringify({type:'service_account',project_id:'demo-project-1',private_key_id:'abc123',private_key:pem,client_email:clientEmail});
  await assert.rejects(()=>x.service.addAccount(x.f.owner,{provider:'gcp',label:'bad',zone:'asia-northeast3-a',serviceAccountKey:'{"type":"service_account"}'}),code('invalid_input'));
  const account=await x.service.addAccount(x.f.owner,{provider:'gcp',label:'gcp-lab',zone:'asia-northeast3-a',serviceAccountKey:key});
  assert.deepEqual(account.settings,{project:'demo-project-1',zone:'asia-northeast3-a',clientEmail});assert.deepEqual(account.secrets,{serviceAccountKey:{set:true,ref:null}});
  assert.equal((await x.service.testAccount(x.f.owner,account.id)).ok,true);
  assert.deepEqual(gcp.assertions[0],{iss:clientEmail,aud:'https://oauth2.googleapis.com/token',scope:'https://www.googleapis.com/auth/compute'});
  const listed=await x.service.listVms(x.f.owner,account.id);
  assert.deepEqual(listed.vms.map(vm=>[vm.id,vm.state,vm.rawState,vm.size,vm.location,vm.image]),[['asia-northeast3-b:old-db','stopped','TERMINATED','e2-medium','asia-northeast3-b','debian-12-bookworm']]);
  const options=await x.service.createOptions(x.f.owner,account.id);
  assert.deepEqual(options.images.map(item=>item.id),['projects/ubuntu-os-cloud/global/images/ubuntu-2404-lts-v20261201','projects/ubuntu-os-cloud/global/images/ubuntu-2404-lts-v20261201-arm64','projects/ubuntu-os-cloud/global/images/ubuntu-2204-lts-v20261201','projects/debian-cloud/global/images/debian-12-v20261201']);
  assert.deepEqual(options.networks.map(item=>item.id),['default','lab-net']);
  const spec={name:'gce-box',image:options.images[0]!.id,size:'e2-small',sshCidr:'198.51.100.0/24',userData:'#cloud-config\n'};
  await assert.rejects(()=>x.service.createVm(x.f.owner,account.id,spec),code('confirmation_required'));
  const created=await x.service.createVm(x.f.owner,account.id,{...spec,confirm:true});
  assert.equal(created.vm.id,'asia-northeast3-a:gce-box');assert.equal(created.vm.loginUser,'agentos');
  const firewall=[...gcp.firewalls.values()][0]!;assert.deepEqual(firewall.sourceRanges,['198.51.100.0/24']);assert.deepEqual(firewall.allowed,[{IPProtocol:'tcp',ports:['22']}]);
  const vm=gcp.instances.get('asia-northeast3-a/gce-box')!;
  assert.deepEqual(vm.tags,firewall.targetTags,'the rule applies only to this VM');
  const [plan]=await x.f.db.sql`SELECT * FROM cloud_resources WHERE name='gce-box' AND kind='instance'`;
  const parts=await x.f.db.sql`SELECT kind,description FROM cloud_resources WHERE parent_id=${plan!.id}`;
  assert.deepEqual(vm.metadata.items,[{key:'ssh-keys',value:'agentos:'+x.identityStatus.publicKey},{key:'user-data',value:'#cloud-config\n'},...Object.entries({ledger:plan!.id,creator:'AgentOS (Tarsus)',environment:'production',purpose:'Owner VM',created:plan!.created_at,removal:'not planned',classification:'production'}).map(([key,value])=>({key,value})),{key:'agentos-public-ip',value:parts.find(r=>r.kind==='floating_ip')!.description},{key:'agentos-nic',value:parts.find(r=>r.kind==='port')!.description}]);
  vm.status='RUNNING';vm.console=cloudInitConsole('[  22.1] cloud-init[640]: ',[x.hostKey]);
  const connected=await x.service.connect(x.f.owner,account.id,created.vm.id,{alias:'gce-box'});
  assert.equal(connected.state,'connected');if(connected.state==='connected'){assert.equal(connected.pinnedFrom,'console');assert.equal(connected.user,'agentos');assert.equal(connected.address,vm.natIP);}
  // A console that shows a different key than the live server is refused (no pin, no registration).
  await x.service.power(x.f.owner,account.id,'asia-northeast3-b:old-db',{action:'start'});
  const old=gcp.instances.get('asia-northeast3-b/old-db')!;old.natIP='34.64.9.9';old.console=cloudInitConsole('',[ed25519()]);
  await assert.rejects(()=>x.service.connect(x.f.owner,account.id,'asia-northeast3-b:old-db',{alias:'old-db',user:'admin'}),code('ssh_host_key_mismatch'));
  // No host keys on the console: the owner is shown the live fingerprints and must confirm one.
  old.console='booting...\n';
  const needs=await x.service.connect(x.f.owner,account.id,'asia-northeast3-b:old-db',{alias:'old-db',user:'admin'});
  assert.equal(needs.state,'needs_confirmation');if(needs.state!=='needs_confirmation')return;
  assert.deepEqual(needs.keys,[{type:'ssh-ed25519',fingerprint:x.hostKey.fingerprint}]);
  assert.equal((await x.ssh.overview(x.f.owner)).hosts.some(item=>item.alias==='old-db'),false,'nothing registered before the owner confirms');
  await assert.rejects(()=>x.service.connect(x.f.owner,account.id,'asia-northeast3-b:old-db',{alias:'old-db',user:'admin',confirmFingerprint:ed25519().fingerprint}),code('ssh_host_key_mismatch'));
  const confirmed=await x.service.connect(x.f.owner,account.id,'asia-northeast3-b:old-db',{alias:'old-db',user:'admin',confirmFingerprint:x.hostKey.fingerprint});
  assert.equal(confirmed.state,'connected');if(confirmed.state==='connected')assert.equal(confirmed.pinnedFrom,'owner');
  const oldHost=(await x.ssh.overview(x.f.owner)).hosts.find(item=>item.alias==='old-db')!;assert.equal(oldHost.auth,'host-user','an existing VM uses the host user\'s keys by default');
  // GCP can add AgentOS's key to an existing VM's metadata.
  await x.service.installKey(x.f.owner,account.id,'asia-northeast3-b:old-db',{user:'admin'});
  assert.deepEqual(old.metadata.items,[{key:'ssh-keys',value:'admin:'+x.identityStatus.publicKey}]);
  const removed=await x.service.deleteVm(x.f.owner,account.id,created.vm.id,{confirm:'gce-box'});
  assert.equal(removed.deleted,true);assert.equal(gcp.instances.has('asia-northeast3-a/gce-box'),false);assert.equal(gcp.firewalls.size,0);
  const text=JSON.stringify(await x.service.accounts(x.f.owner))+await x.events();
  assert.equal(text.includes('PRIVATE KEY'),false);assert.equal(text.includes(pem.slice(40,80)),false);
 }finally{await gcp.close();await x.f.close();}
});

test('OpenStack: Keystone password and application credential, catalog endpoints, flavors/images/networks, boot volume create, floating-IP connect, power, delete',async()=>{
 const creds={username:'demo',password:'os-pass-'+randomUUID(),project:'lab',appId:'app1',appSecret:'app-secret-'+randomUUID(),region:'RegionOne'};
 const os=await startFakeOpenStack(creds);
 const x=await harness();
 try{
  await assert.rejects(()=>x.service.addAccount(x.f.owner,{provider:'openstack',label:'plain',authUrl:'http://keystone.example:5000/v3',method:'password',username:'a',password:'b',projectName:'c'}),(error:Error)=>/https/.test(error.message));
  const account=await x.service.addAccount(x.f.owner,{provider:'openstack',label:'os-lab',authUrl:os.authUrl,region:'RegionOne',method:'password',username:creds.username,password:creds.password,projectName:creds.project});
  assert.deepEqual(account.secrets,{password:{set:true,ref:null},applicationCredentialSecret:{set:false,ref:null}});
  assert.equal((await x.service.testAccount(x.f.owner,account.id)).ok,true);
  const app=await x.service.addAccount(x.f.owner,{provider:'openstack',label:'os-app',authUrl:os.authUrl,method:'application_credential',applicationCredentialId:creds.appId,applicationCredentialSecret:creds.appSecret});
  assert.equal((await x.service.testAccount(x.f.owner,app.id)).ok,true);
  assert.deepEqual((os.authBodies.at(-1) as {auth:{identity:{methods:string[]}}}).auth.identity.methods,['application_credential']);
  const badPassword=await x.service.addAccount(x.f.owner,{provider:'openstack',label:'os-bad',authUrl:os.authUrl,method:'password',username:creds.username,password:'nope',projectName:creds.project});
  const bad=await x.service.testAccount(x.f.owner,badPassword.id);assert.equal(bad.ok,false);assert.match(bad.detail,/인증 실패/);
  const listed=await x.service.listVms(x.f.owner,account.id);
  assert.deepEqual(listed.vms.map(vm=>[vm.name,vm.state,vm.size,vm.privateIp,vm.publicIp]),[['build-runner','stopped','m1.medium','10.0.0.7',null]]);
  const options=await x.service.createOptions(x.f.owner,account.id);
  assert.equal(options.images[0]!.id,OS_IMAGE,'Ubuntu images first');assert.equal(options.images[0]!.defaultUser,'ubuntu');
  assert.deepEqual(options.sizes.map(item=>item.id),['f1','f2']);assert.deepEqual(options.networks,[{id:OS_NETWORK,name:'private'}]);
  const spec={name:'os-box',image:OS_IMAGE,size:'f1',diskGb:40,network:OS_NETWORK,sshCidr:'192.0.2.0/28'};
  await assert.rejects(()=>x.service.createVm(x.f.owner,account.id,spec),code('confirmation_required'));
  const created=await x.service.createVm(x.f.owner,account.id,{...spec,confirm:true});
  const server=os.servers.get(created.vm.id)!;
  assert.equal(server.bootVolume,40);assert.equal(server.keyName.startsWith('agentos-'),true);const [keyRow]=await x.f.db.sql`SELECT description FROM cloud_resources WHERE kind='key_pair' AND name=${server.keyName}`;assert.equal(os.keypairs.get(server.keyName),x.identityStatus.publicKey+' '+keyRow!.description);
  const group=[...os.groups.values()][0]!;assert.deepEqual(group.rules,[{cidr:'192.0.2.0/28',min:22,max:22,protocol:'tcp',direction:'ingress'}]);assert.deepEqual(server.securityGroups,[group.name]);
  await x.service.power(x.f.owner,account.id,created.vm.id,{action:'start'});assert.equal(server.status,'ACTIVE');
  server.floating='192.0.2.50';server.console=cloudInitConsole('',[x.hostKey],false);
  const connected=await x.service.connect(x.f.owner,account.id,created.vm.id,{alias:'os-box'});
  assert.equal(connected.state,'connected');if(connected.state==='connected'){assert.equal(connected.address,'192.0.2.50');assert.equal(connected.user,'ubuntu');}
  await x.service.power(x.f.owner,account.id,created.vm.id,{action:'stop'});assert.equal(server.status,'SHUTOFF');
  await x.service.deleteVm(x.f.owner,account.id,created.vm.id,{confirm:created.vm.id});
  assert.equal(os.servers.has(created.vm.id),false);assert.equal(os.groups.size,0);
  const text=JSON.stringify(await x.service.accounts(x.f.owner))+await x.events()+bad.detail;
  for(const value of [creds.password,creds.appSecret])assert.equal(text.includes(value),false);
 }finally{await os.close();await x.f.close();}
});

test('an answer that is not from the cloud API names the host and the proxy, not a format',()=>{
 const headers=new Headers({'content-type':'text/html'}),url='https://nova.example.test/v2.1/servers?limit=1';
 const said=(status:number,text:string)=>{try{responseJson({status,headers,text},url,'OpenStack compute',['hidden-value']);return null;}catch(error){return error as AppError;}};
 const blocked=said(403,'<html><body><h1>403 Forbidden</h1>\nRequest forbidden by administrative rules. hidden-value\n</body></html>')!;
 assert.equal(blocked.code,'remote_vm_blocked');assert.match(blocked.message,/nova\.example\.test, HTTP 403: 403 Forbidden Request forbidden by administrative rules/);
 assert.match(blocked.message,/비밀번호 문제가 아닙니다/);assert.equal(/hidden-value|<h1>|limit=1/.test(blocked.message),false);
 assert.equal(said(200,'<html>login</html>')!.code,'remote_vm_bad_response');
 assert.deepEqual(responseJson({status:200,headers,text:'{"a":1}'},url,'x'),{a:1});assert.deepEqual(responseJson({status:204,headers,text:''},url,'x'),{});
});

test('agent tool: list/status and start/stop of AgentOS VMs only; without a run context create and delete are refused',async()=>{
 const secret='secret-'+randomUUID(),aws=await startFakeAws({accessKeyId:'AKIATESTTESTTEST',secretAccessKey:secret,region:'us-east-1'});
 const x=await harness({endpoints:{aws:()=>aws.url+'/'}});
 try{
  const tool=remoteVmTool(x.service,{kind:'main',id:'native-main'}),call=async(args:Record<string,unknown>)=>(await tool.execute('t',args as never,undefined as never)).content.map(item=>'text' in item?item.text:'').join('');
  assert.match(await call({action:'list'}),/연결된 클라우드 계정이 없습니다/);
  const account=await x.service.addAccount(x.f.owner,{provider:'aws',label:'aws-agent',region:'us-east-1',accessKeyId:'AKIATESTTESTTEST',secretAccessKey:secret});
  const created=await x.service.createVm(x.f.owner,account.id,{name:'tool-box',image:'ami-0d111111111111111',size:'t3.micro',sshCidr:'203.0.113.0/24',confirm:true});
  const list=await call({action:'list'});assert.match(list,/legacy-web/);assert.match(list,/tool-box.*AgentOS가 만듦/);
  assert.match(await call({action:'status',vm:'tool-box'}),/pending/);
  assert.match(await call({action:'stop',vm:'tool-box'}),/정지 요청/);assert.equal(aws.instances.get(created.vm.id)!.state,'stopped');
  await assert.rejects(()=>call({action:'stop',vm:'legacy-web'}),code('forbidden'));assert.equal(aws.instances.get('i-0123456789abcdef0')!.state,'running');
  for(const action of ['create','delete'])await assert.rejects(()=>call({action,vm:'tool-box',name:'x',image:'ami-0d111111111111111',size:'t3.micro',reason:'r'}),code('forbidden'));
  await assert.rejects(()=>call({action:'terminate',vm:'tool-box'}));
  assert.equal(aws.calls.filter(call=>call.action==='RunInstances').length,1);
  const events=await x.events();assert.match(events,/"actor":\{[^}]*"native-main"/);assert.equal(events.includes(secret),false);
  assert.match(tool.description,/only VMs you created/);assert.match(tool.description,/에이전트 VM 관리/);
 }finally{await aws.close();await x.f.close();}
});

test('routes: owner session + CSRF only; agents, delegated principals and missing CSRF are refused; every route is classified deny',async()=>{
 const checkIp:FakeServer=await startFake((_request,_body,response)=>{response.end('203.0.113.77\n');});
 const x=await harness({endpoints:{checkIp:checkIp.url+'/'}}),app=Fastify();
 const routes:string[]=[];
 app.addHook('onRoute',route=>{for(const method of Array.isArray(route.method)?route.method:[route.method])if(method!=='HEAD'){routes.push(method+' '+route.url);assert.equal(agentRoutePolicy(method,route.url),'deny',method+' '+route.url);}});
 try{
  const password='fixture-'+randomUUID();await x.f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${randomUUID()},${x.f.ownerId},${x.f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
  const principals=new AgentPrincipalService(x.f.db,x.f.config.origin),auth=principals.wrapAuth(await createAuth(x.f.config,x.f.db));principals.install(app);
  registerRemoteVmRoutes(app,{remoteVms:x.service,auth});
  app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});return reply.code(422).send({error:{code:'invalid_input'}});});
  await app.ready();
  assert.deepEqual(routes.sort(),remoteVmRoutePolicies.map(([method,path])=>method+' '+path).sort());
  const login=await auth.handler(new Request(x.f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(x.f.config.origin).host,origin:x.f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:x.f.ownerId+'@example.invalid',password})}));assert.equal(login.status,200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),base={cookie,host:new URL(x.f.config.origin).host,origin:x.f.config.origin};
  // Same CSRF proof the web client gets from /api/owner/session: derived from the owner session.
  const csrf=await ownerCsrf(app,auth,base);const owner={...base,'x-agent-os-csrf':csrf};
  const body={provider:'aws',label:'route-aws',region:'us-east-1',accessKeyId:'AKIAROUTEROUTE',secretAccessKey:'route-secret-value'};
  assert.equal((await app.inject({method:'POST',url:'/api/remote-vm/accounts',headers:base,payload:body})).statusCode,403,'mutations need the CSRF token');
  const added=await app.inject({method:'POST',url:'/api/remote-vm/accounts',headers:owner,payload:body});assert.equal(added.statusCode,200,added.body);
  assert.equal(added.body.includes('route-secret-value'),false);assert.equal(added.headers['cache-control'],'no-store');
  const listed=await app.inject({url:'/api/remote-vm/accounts',headers:base});assert.equal(listed.statusCode,200);assert.equal(listed.json().accounts[0].secrets.secretAccessKey.set,true);assert.equal(listed.body.includes('route-secret-value'),false);
  assert.deepEqual((await app.inject({url:'/api/remote-vm/public-ip',headers:base})).json(),{cidr:'203.0.113.77/32',source:'checkip.amazonaws.com (이 AgentOS 호스트의 공인 IP)'});
  const accountId=listed.json().accounts[0].id as string;
  // Agent VM management rides on the same owner-only PATCH (CSRF required).
  assert.equal((await app.inject({method:'PATCH',url:'/api/remote-vm/accounts/'+accountId,headers:base,payload:{agentManage:{enabled:true}}})).statusCode,403);
  const switched=await app.inject({method:'PATCH',url:'/api/remote-vm/accounts/'+accountId,headers:owner,payload:{agentManage:{enabled:true,maxVms:2,autoDeleteHours:12}}});
  assert.equal(switched.statusCode,200,switched.body);assert.deepEqual(switched.json().agentManage,{enabled:true,maxVms:2,allowedSizes:[],autoDeleteHours:12,allowFloatingIp:true});
  assert.equal((await app.inject({method:'PATCH',url:'/api/remote-vm/accounts/'+accountId,headers:owner,payload:{agentManage:{maxVms:99}}})).statusCode,422);
  // Floating IP and SSH source routes: owner + CSRF; a body that fails validation never reaches the cloud.
  for(const path of ['floating-ip','ssh-access']){
   const url='/api/remote-vm/accounts/'+accountId+'/vms/i-0123456789abcdef0/'+path;
   assert.equal((await app.inject({method:'POST',url,headers:base,payload:{action:'attach',cidr:'10.0.0.1/32',mode:'add'}})).statusCode,403,path+' needs the CSRF token');
   assert.equal((await app.inject({method:'POST',url,headers:owner,payload:{action:'bogus',cidr:'0.0.0.0/0',mode:'add'}})).statusCode,422,path+' validates the body');
  }
  const credential=await principals.mint({actor:{kind:'main',id:'external:'+randomUUID()},purpose:'tools'});
  for(const [method,url] of [['GET','/api/cloud-resources'],['GET','/api/cloud-resources/export'],['POST','/api/cloud-resources/import'],['DELETE','/api/cloud-resources/'+randomUUID()],['GET','/api/remote-vm/accounts'],['POST','/api/remote-vm/accounts'],['GET','/api/remote-vm/accounts/'+accountId+'/vms'],['POST','/api/remote-vm/accounts/'+accountId+'/vms'],['DELETE','/api/remote-vm/accounts/'+accountId+'/vms/i-0123456789abcdef0'],['POST','/api/remote-vm/accounts/'+accountId+'/vms/i-0123456789abcdef0/connect'],['POST','/api/remote-vm/accounts/'+accountId+'/vms/i-0123456789abcdef0/floating-ip'],['POST','/api/remote-vm/accounts/'+accountId+'/vms/i-0123456789abcdef0/ssh-access'],['POST','/api/remote-vm/accounts/'+accountId+'/credential'],['PATCH','/api/remote-vm/accounts/'+accountId]] as const){
   const response=await app.inject({method,url,headers:{authorization:'Bearer '+credential.token,host:new URL(x.f.config.origin).host},...method==='GET'?{}:{payload:method==='PATCH'?{agentManage:{enabled:true}}:{confirm:true}}});
   assert.equal(response.statusCode,403,method+' '+url);
  }
 }finally{await app.close();await checkIp.close();await x.f.close();}
 // Delegated owners are refused too.
 const delegated:Principal={id:'owner:delegated',kind:'owner',delegated:true,permissions:['*'],prefixes:[]};
 const other=Fastify();other.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({}));
 registerRemoteVmRoutes(other,{remoteVms:{} as RemoteVmService,auth:{ownerPrincipal:async()=>delegated,requireOwnerMutation:async()=>delegated} as unknown as AuthService});
 try{for(const [method,url] of [['GET','/api/remote-vm/accounts'],['POST','/api/remote-vm/accounts'],['GET','/api/remote-vm/public-ip']] as const){const response=await other.inject({method,url,...method==='POST'?{payload:{}}:{}});assert.equal(response.statusCode,403,url);assert.equal(response.headers['cache-control'],'no-store');}}
 finally{await other.close();}
});

/** The owner's CSRF token, read the way the web client does: GET /api/owner/session (served by the auth handler). */
async function ownerCsrf(_app:ReturnType<typeof Fastify>,auth:AuthService,headers:Record<string,string>):Promise<string>{
 const response=await auth.handler(new Request(headers.origin+'/api/owner/session',{headers}));
 assert.equal(response.status,200);
 return (await response.json() as {csrfToken:string}).csrfToken;
}

test('tracked partial OpenStack create: plans precede requests, named attachments survive lost Nova response, monitor never deletes',async()=>{
 const creds={username:'tarsus-user',password:randomUUID(),project:'tarsus-project',appId:'app',appSecret:randomUUID(),region:'RegionOne'},os=await startFakeOpenStack(creds);
 let checked=false;const x=await harness({fetch:async(url,init)=>{
  assert.equal(new URL(String(url)).origin,new URL(os.url).origin);
  if(init?.method==='POST'&&String(url).endsWith('/servers')){
   const rows=await x.service.ledger.list();assert.equal(rows.find(r=>r.kind==='instance')!.state,'planned');
   for(const kind of ['key_pair','security_group','port','volume']){const r=rows.find(r=>r.kind===kind)!;assert.equal(r.state,'active');assert.ok(r.provider_id);assert.match(r.name,/^tarsus-/);assert.match(r.description,/for testing/);}
   checked=true;await fetch(url,init);throw new Error('lost response');
  }return fetch(url,init);
 }});
 try{const a=await x.service.addAccount(x.f.owner,{provider:'openstack',label:'tarsus-test',authUrl:os.authUrl,method:'password',username:creds.username,password:creds.password,projectName:creds.project,region:creds.region});
  await assert.rejects(()=>x.service.createVm(x.f.owner,a.id,{name:'private',environment:'test',purpose:'for testing '+creds.password,image:OS_IMAGE,size:'f1',sshCidr:'192.0.2.0/28',confirm:true}),code('invalid_input'));assert.equal((await x.service.ledger.list()).length,0);
  await assert.rejects(()=>x.service.createVm(x.f.owner,a.id,{name:'partial',environment:'test',purpose:'for testing',image:OS_IMAGE,size:'f1',diskGb:20,network:OS_NETWORK,sshCidr:'192.0.2.0/28',confirm:true}));assert.equal(checked,true);
  const before=os.calls.length;await x.service.monitorResources();assert.equal(os.calls.slice(before).some(c=>c.startsWith('DELETE ')),false);
  const rows=await x.service.ledger.list(),vm=rows.find(r=>r.kind==='instance')!;assert.equal(vm.state,'active');assert.ok(rows.every(r=>r.state==='active'),JSON.stringify(rows.map(r=>[r.kind,r.state])));assert.ok(rows.some(r=>r.subkind==='security_group_rule'&&r.parent_id===rows.find(r=>r.kind==='security_group')!.id));assert.equal(vm.project,os.projectId);assert.equal(vm.provider_id,[...os.servers.values()].find(i=>i.name==='tarsus-partial')!.id);
  assert.ok(!JSON.stringify(rows).includes(creds.password));await assert.rejects(()=>x.service.deleteLedgerVm(x.f.owner,vm.id,{confirm:'wrong'}),code('invalid_input'));
  os.servers.get(vm.provider_id)!.metadata!.ledger=randomUUID();await assert.rejects(()=>x.service.deleteLedgerVm(x.f.owner,vm.id,{confirm:vm.name}),code('revision_conflict'));assert.ok(os.servers.has(vm.provider_id));
 }finally{await os.close();await x.f.close();}
});
