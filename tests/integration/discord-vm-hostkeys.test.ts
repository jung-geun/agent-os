import {test} from 'vitest';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {SSH_BINARY,SSH_KEYGEN,SSH_KEYSCAN,sshFingerprint,type runProcess,type SshConfigSource} from '../../apps/host-bridge/src/ssh.ts';
import {SshHostService} from '../../apps/control/src/ssh-hosts.ts';
import type {AgentSshIdentity} from '../../apps/control/src/ssh-identity.ts';
import {SecretRefResolver} from '../../apps/control/src/secret-ref.ts';
import {RemoteVmService} from '../../apps/control/src/remote-vm.ts';
import {installRemoteVm,type remoteVmTool} from '../../apps/control/src/remote-vm-tool.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {DiscordVmHostKeys,hostKeyCode} from '../../apps/control/src/discord-vm-hostkeys.ts';
import {AgentOSSettings,managerOnly} from '../../apps/control/src/agentos-settings.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {integrationFixture} from './fixtures.ts';
import {OS_IMAGE,OS_NETWORK,startFakeOpenStack} from './fake-cloud-openstack.ts';
import {cloudInitConsole} from './fake-cloud-common.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

/*
 * SSH host key confirmations of agent VMs as Discord cards (discord-vm-hostkeys.ts, remote-vm.ts confirmHostKey/rejectHostKey) against
 * the fake OpenStack and FakeDiscord, and the agent VM management switch as an agentos_settings row for Discord managers
 * (remote-vm-settings.ts). Only the OpenSSH binaries are doubles: every address presents `hostKey`.
 */

function ed25519(){
 const {publicKey}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
 const key=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),publicKey.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
 return {type:'ssh-ed25519',key,fingerprint:sshFingerprint(key)};
}
const outcome=(code:number|null,output:string)=>({code,output,truncated:false,timedOut:false,aborted:false});
const noConfig:SshConfigSource={read:async()=>undefined,list:async()=>[]};
const code=(value:string)=>(error:unknown)=>{assert.ok(error instanceof AppError,String(error));assert.equal(error.code,value,error.message);return true;};
const MEMBER='666666666',STRANGER='555555555';
const gateway:NativeChannelGateway={submitExternal:async()=>{throw new Error('not used');},completion:async()=>({state:'succeeded',finalText:null,errorMessage:null,question:null})};
const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=400)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
type Embed={title:string;description:string;fields:{name:string;value:string}[]};

async function harness(){
 const f=await integrationFixture(),hostKey=ed25519(),agentKey=ed25519();
 const run:typeof runProcess=async(program,args)=>{
  if(program===SSH_KEYSCAN){const host=args[args.length-1]!,port=args[args.indexOf('-p')+1];return outcome(0,(port==='22'?host:'['+host+']:'+port)+' '+hostKey.type+' '+hostKey.key+'\n');}
  if(program===SSH_KEYGEN)return outcome(1,'');
  if(program===SSH_BINARY)return outcome(0,'Linux x86_64\n');
  return outcome(1,'');
 };
 const identityStatus={publicKey:'ssh-ed25519 '+agentKey.key+' agent-os@test',fingerprint:agentKey.fingerprint,type:'ssh-ed25519' as const,comment:'agent-os@test',publicKeyPath:join(f.config.privateDir,'ssh-identity','id_ed25519.pub'),createdAt:new Date().toISOString()};
 const identity={ensure:async()=>({identity:identityStatus,created:false}),status:async()=>identityStatus,identityFile:async()=>join(f.config.privateDir,'ssh-identity','id_ed25519')} as unknown as AgentSshIdentity;
 const ssh=new SshHostService(f.db,{privateDir:f.config.privateDir,home:'/h',env:{HOME:'/h'},run,config:noConfig,identity,agent:{locate:async()=>({socket:'/private/tmp/agent.sock',source:'env' as const,rejected:[]}),invalidate:()=>{}}});
 const resolver=new SecretRefResolver({env:{}});
 const service=new RemoteVmService({store:f.store,db:f.db,ssh,resolve:value=>resolver.resolve(value),allowInsecureLoopback:true,pollMs:5,waitMs:2000,endpoints:{checkIp:null}});
 const events=async()=>(await f.db.sql`SELECT type,payload FROM events WHERE type LIKE 'remote_vm.%' OR type LIKE 'ssh.%' ORDER BY seq`) as unknown as {type:string;payload:Record<string,unknown>}[];
 const sessionId=randomUUID();
 const ctx=(requester:NativeRequester|null,taintedBy?:NativeRequester|null):NativeRunContext=>({runId:'run-'+randomUUID().slice(0,8),sessionId,role:'main',authority:()=>({requester,taintedBy}),afterRun:()=>{}});
 const tool=(runContext:NativeRunContext)=>{
  const host={runTools:(_run:NativeRunContext)=>[] as ReturnType<typeof remoteVmTool>[]};installRemoteVm(host,service);
  const instance=host.runTools(runContext)[0]!;
  return async(args:Record<string,unknown>)=>(await instance.execute('t',args as never,undefined as never)).content.map(item=>'text' in item?item.text:'').join('');
 };
 return {f,ssh,service,hostKey,events,sessionId,ctx,tool};
}

test('host key confirmation of an agent VM: a Discord card in the run\'s conversation, managers only, code form, pinned after a fresh scan, rejected keys refused, decided in the web console shown',async()=>{
 const creds={username:'demo',password:'os-pass-'+randomUUID(),project:'lab',appId:'app1',appSecret:'app-secret-'+randomUUID(),region:'RegionOne'};
 const os=await startFakeOpenStack(creds),x=await harness(),discord=new FakeDiscord();await discord.listen();
 const channel=new DiscordChannelService(x.f.store,gateway,{apiBase:discord.apiBase,editGapMs:5});
 let cards=new DiscordVmHostKeys(x.f.store,x.service,{isManager:id=>channel.isManager(id),sessionChannel:async id=>id===x.sessionId?CHANNEL:null,intervalMs:40});
 try{
  channel.connectCards(cards);
  await channel.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,MEMBER],managerUserIds:[OWNER]});
  await until(()=>channel.status().state==='ready','ready');
  const account=await x.service.addAccount(x.f.owner,{provider:'openstack',label:'os-lab',authUrl:os.authUrl,region:'RegionOne',method:'password',username:creds.username,password:creds.password,projectName:creds.project,maxCreated:5});
  await x.service.updateAccount(x.f.owner,account.id,{agentManage:{enabled:true,maxVms:4,autoDeleteHours:24}});
  const call=x.tool(x.ctx({kind:'discord',userId:OWNER,manager:true}));
  const create=async(name:string)=>{await call({action:'create',name,image:OS_IMAGE,size:'f1',network:OS_NETWORK,sshCidr:'192.0.2.0/24',reason:'alex가 빌드 서버를 요청'});const server=[...os.servers.values()].find(item=>item.name==='tarsus-agent-'+name)!;server.status='ACTIVE';return server;};
  const cardOf=async(vmName:string)=>{
   const find=()=>[...discord.messages.entries()].find(([,message])=>(message.body.embeds as Embed[]|undefined)?.[0]?.title.includes(vmName));
   await until(()=>!!find(),'card of '+vmName);
   const [id,message]=find()!;return {id,channel:message.channel,embed:(message.body.embeds as Embed[])[0]!,buttons:(message.body.components as {components:{label:string;custom_id:string}[]}[])[0]!.components};
  };
  const latest=(id:string)=>{const message=discord.messages.get(id)!,edit=discord.edits.filter(item=>item.message===id).at(-1);return {content:message.content,body:edit?.body??message.body};};
  const callback=async(interaction:string)=>{await until(()=>discord.callbacks.some(item=>item.id===interaction),'callback');return discord.callbacks.find(item=>item.id===interaction)!.body;};
  const click=(message:string,customId:string,user=OWNER)=>discord.interact(3,message,{custom_id:customId,component_type:2},user,CHANNEL);
  const modal=(message:string,customId:string,values:Record<string,string>,user=OWNER)=>discord.interact(5,message,{custom_id:customId,components:Object.entries(values).map(([id,value])=>({type:1,components:[{type:4,custom_id:id,value}]}))},user,CHANNEL);

  // The agent's connect finds no keys on the console: needs_confirmation, and a card goes to the conversation the run came from.
  await create('box');
  const needs=await call({action:'connect',vm:'tarsus-agent-box'});
  assert.match(needs,/호스트 키 지문 확인이 필요합니다/);assert.match(needs,/Discord 관리자에게 카드로 보냈습니다/);assert.match(needs,/Discord 확인 카드/);
  const card=await cardOf('tarsus-agent-box');
  assert.equal(card.channel,CHANNEL);
  assert.match(latest(card.id).content,/VM 호스트 키 확인 요청/);
  const fields=Object.fromEntries(card.embed.fields.map(item=>[item.name,item.value]));
  assert.ok(fields['서버가 제시한 호스트 키']!.includes(x.hostKey.fingerprint));assert.ok(fields['서버가 제시한 호스트 키']!.includes('← 고정할 키'));
  assert.match(fields['자동 삭제']!,/^<t:\d+:R>$/,'the auto delete time of the agent VM is shown');
  assert.match(fields['요청자']!,/관리자/);
  assert.deepEqual(card.buttons.map(item=>item.label),['✅ 지문 확인·고정','❌ 거부']);
  // Asking again with the same keys keeps the one request and the one card.
  await call({action:'connect',vm:'tarsus-agent-box'});
  await new Promise(resolve=>setTimeout(resolve,150));
  assert.equal([...discord.messages.values()].filter(item=>(item.body.embeds as Embed[]|undefined)?.[0]?.title.includes('tarsus-agent-box')).length,1);
  // Not a manager: refused, only they see it, also for a forged form.
  const confirm=card.buttons[0]!;
  for(const user of [STRANGER,MEMBER]){
   assert.match(String((await callback(click(card.id,confirm.custom_id,user))).data?.content),/관리자만/);
   assert.match(String((await callback(modal(card.id,confirm.custom_id+'m',{code:hostKeyCode({keys:[x.hostKey]})},user))).data?.content),/관리자만/);
  }
  assert.equal((await x.ssh.overview(x.f.owner)).hosts.length,0);
  // The form asks for six characters of the fingerprint; a wrong answer pins nothing.
  const form=(await callback(click(card.id,confirm.custom_id))).data as {custom_id:string;components:{components:{label:string}[]}[]};
  const six=x.hostKey.fingerprint.replace('SHA256:','').slice(0,6);
  assert.ok(form.components[0]!.components[0]!.label.includes(six));
  assert.match(String((await callback(modal(card.id,form.custom_id,{code:six==='AAAAAA'?'BBBBBB':'AAAAAA'}))).data?.content),/지문과 다릅니다/);
  assert.equal((await x.ssh.overview(x.f.owner)).hosts.length,0);
  assert.equal((await callback(modal(card.id,form.custom_id,{code:six}))).type,6);
  await until(()=>/✅ 확인됨/.test(latest(card.id).content),'confirmed card');
  assert.match(latest(card.id).content,/SSH 서버로 등록 \(tarsus-agent-box\)/);
  assert.deepEqual(latest(card.id).body.components,[]);
  const host=(await x.ssh.overview(x.f.owner)).hosts.find(item=>item.alias==='tarsus-agent-box')!;
  assert.equal(host.hostKey.fingerprint,x.hostKey.fingerprint);assert.equal(host.auth,'agentos-key');
  assert.match(await call({action:'connect',vm:'tarsus-agent-box'}),/이미 등록되어 있습니다/);
  assert.match(String((await callback(click(card.id,confirm.custom_id))).data?.content),/이미 처리된 요청/);
  const events=await x.events();
  assert.equal(events.find(item=>item.type==='remote_vm.host_key_confirmed')!.payload.by,'discord:'+OWNER);
  assert.equal(events.find(item=>item.type==='remote_vm.connected'&&item.payload.alias==='tarsus-agent-box')!.payload.confirmedBy,'discord:'+OWNER);

  // Rejected: nothing registered, and the agent's next try with the same keys is refused (no new card).
  await create('two');
  await call({action:'connect',vm:'tarsus-agent-two'});
  const two=await cardOf('tarsus-agent-two');
  const rejectForm=(await callback(click(two.id,two.buttons[1]!.custom_id))).data as {custom_id:string};
  assert.equal((await callback(modal(two.id,rejectForm.custom_id,{reason:'모르는 키'}))).type,6);
  await until(()=>/❌ 거부됨/.test(latest(two.id).content),'rejected card');
  await assert.rejects(()=>call({action:'connect',vm:'tarsus-agent-two'}),code('remote_vm_host_key_rejected'));
  assert.equal((await x.ssh.overview(x.f.owner)).hosts.some(item=>item.alias==='tarsus-agent-two'),false);

  // Decided elsewhere: the owner connects in the web console (cards follow after a restart too), or the console later shows the keys.
  await create('three');await create('four');
  await call({action:'connect',vm:'tarsus-agent-three'});await call({action:'connect',vm:'tarsus-agent-four'});
  const three=await cardOf('tarsus-agent-three'),four=await cardOf('tarsus-agent-four');
  await cards.close();
  cards=new DiscordVmHostKeys(x.f.store,x.service,{isManager:id=>channel.isManager(id),sessionChannel:async id=>id===x.sessionId?CHANNEL:null,intervalMs:40});
  channel.connectCards(cards);
  const threeServer=[...os.servers.values()].find(item=>item.name==='tarsus-agent-three')!;
  await x.service.connect(x.f.owner,account.id,threeServer.id,{alias:'tarsus-agent-three',confirmFingerprint:x.hostKey.fingerprint});
  await until(()=>/✅ 웹에서 확인됨/.test(latest(three.id).content),'web-confirmed card');
  const fourServer=[...os.servers.values()].find(item=>item.name==='tarsus-agent-four')!;
  fourServer.console=cloudInitConsole('',[x.hostKey],false);
  assert.match(await call({action:'connect',vm:'tarsus-agent-four'}),/SSH 호스트로 등록했습니다/);
  await until(()=>/✅ 콘솔 출력으로 확인됨/.test(latest(four.id).content),'console-confirmed card');
  // Nothing secret on any card.
  assert.equal(JSON.stringify([discord.requests,discord.callbacks,[...discord.messages.values()],discord.edits]).includes(creds.password),false);
 }finally{await cards.close();await channel.close();await discord.close();await os.close();await x.f.close();}
});

test('agent VM management as an agentos_settings row: a Discord manager may ask for it, every change needs an owner approval card, others are refused',async()=>{
 const creds={username:'demo',password:'os-pass-'+randomUUID(),project:'lab',appId:'app1',appSecret:'app-secret-'+randomUUID(),region:'RegionOne'};
 const os=await startFakeOpenStack(creds),x=await harness();
 try{
  const account=await x.service.addAccount(x.f.owner,{provider:'openstack',label:'os-lab',authUrl:os.authUrl,region:'RegionOne',method:'password',username:creds.username,password:creds.password,projectName:creds.project,maxCreated:5});
  const audits:{type:string;payload:Record<string,unknown>}[]=[];
  const agent={status:async()=>({config:{}}),updateConfig:async()=>{},turnLimit:()=>({turns:100,unlimited:false}),setTurnLimit:async()=>{},getSession:async()=>({channel:'discord',externalRef:CHANNEL}),options:{models:{connections:async()=>({items:[]}),models:async()=>({items:[]})}}};
  const settings=new AgentOSSettings({agent:agent as never,discord:{status:()=>({}) as never,update:async()=>({}) as never,isManager:id=>id===OWNER,check:()=>null,idle:async()=>{}},remoteVms:x.service,store:x.f.store,audit:async(type,payload)=>{audits.push({type,payload});}});
  const key='remoteVm.'+account.id+'.agentManage';
  const cards:{key:string;diff:string;ownerOnly:boolean}[]=[],call={toolCallId:'tarsus-vm'};let approve=false;
  const manager:NativeRunContext={...x.ctx({kind:'discord',userId:OWNER,manager:true}),approveSetting:async card=>{cards.push(card);return approve;}};
  assert.match(await settings.list(manager),new RegExp(key.replace(/\./g,'\\.')+' = \\{"enabled":false'));
  assert.match(await settings.get(key),/os-lab/);
  // Switching on is a billing risk: the model's confirm:true is no approval, without a card nothing changes, and a refused card changes nothing.
  const on={key,value:'{"enabled":true,"maxVms":2,"allowedSizes":["f1"],"autoDeleteHours":24}',reason:'alex 요청',confirm:true};
  await assert.rejects(()=>settings.set(manager,on),code('confirmation_required'));
  assert.equal(cards.length,0);
  await assert.rejects(()=>settings.set(manager,on,call),code('forbidden'));
  assert.equal(cards[0]!.ownerOnly,true);assert.match(cards[0]!.diff,/과금/);
  assert.equal((await x.service.accounts(x.f.owner)).accounts[0]!.agentManage.enabled,false);
  approve=true;
  assert.match(await settings.set(manager,on,call),/변경했습니다/);
  assert.deepEqual((await x.service.accounts(x.f.owner)).accounts[0]!.agentManage,{enabled:true,maxVms:2,allowedSizes:['f1'],autoDeleteHours:24,allowFloatingIp:true});
  // Loosening names its risk on the card; tightening and switching off ask the owner as well.
  approve=false;
  await assert.rejects(()=>settings.set(manager,{key,value:{maxVms:5},reason:'더 많이'},call),code('forbidden'));
  await assert.rejects(()=>settings.set(manager,{key,value:{autoDeleteHours:null},reason:'자동 삭제 끄기'},call),code('forbidden'));
  approve=true;
  assert.match(await settings.set(manager,{key,value:{maxVms:1,autoDeleteHours:12},reason:'줄이기'},call),/변경했습니다/);
  assert.match(await settings.set(manager,{key,value:false,reason:'끄기'},call),/변경했습니다/);
  assert.equal(cards.length,6);
  assert.equal((await x.service.accounts(x.f.owner)).accounts[0]!.agentManage.enabled,false);
  // Values are validated; non-managers, members and runs with someone else's message steered in are refused.
  await assert.rejects(()=>settings.set(manager,{key,value:{maxVms:99},reason:'x'}),code('invalid_input'));
  await assert.rejects(()=>settings.set(manager,{key,value:{bogus:1},reason:'x'}),code('invalid_input'));
  for(const run of [x.ctx({kind:'discord',userId:MEMBER,manager:false}),x.ctx({kind:'discord',userId:OWNER,manager:true},{kind:'discord',userId:STRANGER,manager:false}),x.ctx({kind:'automation',id:'a1'})])
   await assert.rejects(()=>settings.set(run,{key,value:{enabled:true},reason:'x',confirm:true}),(error:unknown)=>error instanceof AppError&&error.code==='forbidden'&&error.message.includes(managerOnly));
  assert.equal((await x.service.accounts(x.f.owner)).accounts[0]!.agentManage.enabled,false);
  // Audited both ways: the settings audit names the manager, the VM audit the change; no secret anywhere.
  const sets=audits.filter(item=>item.type==='agentos_settings.set'&&item.payload.status==='applied');
  assert.equal(sets.length,3);assert.match(String(sets[0]!.payload.actor),/123456789/);
  const changes=(await x.events()).filter(item=>item.type==='remote_vm.agent_manage_changed');
  assert.equal(changes.length,3);assert.equal(changes[0]!.payload.owner,'agentos-settings');
  assert.equal(JSON.stringify([audits,changes,await settings.list(manager)]).includes(creds.password),false);
 }finally{await os.close();await x.f.close();}
});
