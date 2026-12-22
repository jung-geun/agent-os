import {spawn,spawnSync} from 'node:child_process';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {hashPassword} from 'better-auth/crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {SSH_BINARY,SSH_KEYGEN,SSH_KEYSCAN,sshFingerprint,type ProcessResult,type SshConfigSource} from '../../apps/host-bridge/src/ssh.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {AutomationService} from '../../apps/control/src/automation.ts';
import {CONNECTIONS_FILE,DEV_HOSTS_FILE,DevHostService} from '../../apps/control/src/dev-hosts.ts';
import {devHostsForRun,installDevHosts,type DevHostsHook} from '../../apps/control/src/dev-hosts-tool.ts';
import {devHostGitRemote} from '../../apps/control/src/git-repos-routes.ts';
import {gitForRun} from '../../apps/control/src/git-sources-tool.ts';
import {HostService} from '../../apps/control/src/host.ts';
import {workspaceTools} from '../../apps/control/src/native-agent-tools.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {SshRemoteShell} from '../../apps/control/src/remote-agents-ssh.ts';
import type {LaunchMaster} from '../../apps/control/src/sandbox-connection.ts';
import {ShellService,registerShellRoutes} from '../../apps/control/src/shell.ts';
import {SshCommandGuard,sshDestinations} from '../../apps/control/src/ssh-command-guard.ts';
import {SshConnectionService,registerSshConnectionRoutes} from '../../apps/control/src/ssh-connections.ts';
import {SSH_SWITCHES_FILE,SshHostService} from '../../apps/control/src/ssh-hosts.ts';
import {parsePrivateKey} from '../../apps/control/src/ssh-private-key.ts';
import {integrationFixture} from './fixtures.ts';

/* No real ssh: the OpenSSH programs are a fake `run`, long commands are local /bin/sh processes, files are in temporary directories. */
const home='/Users/fake-owner',detect=['agentos-detect=1','os=Linux','arch=x86_64','home=/home/builder','user=builder','shell=/bin/bash','osVersion=Ubuntu 24.04','cpus=8','memKb=8388608','memAvailKb=4194304','load=0.1 0.1 0.1','diskFreeKb=1048576','tool.bash=GNU bash, version 5.2'].join('\n');
const result=(code:number|null,output:string):ProcessResult=>({code,output,truncated:false,timedOut:false,aborted:false});
function hostKey(){
 const {publicKey}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
 const key=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),publicKey.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
 return {type:'ssh-ed25519',key,fingerprint:sshFingerprint(key)};
}
const agent={locate:async()=>({socket:null,source:null,rejected:[]}),invalidate:()=>{}};
const ownerRun=():NativeRunContext=>({runId:'run-fake',sessionId:randomUUID(),role:'main',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{},runRole:()=>'owner'}) as NativeRunContext;
const config:SshConfigSource={read:async path=>path===home+'/.ssh/config'?'Host neo\n  HostName 192.0.2.10\nHost jump\n  HostName 192.0.2.20\nHost neo-again\n  HostName 192.0.2.10\nHost other\n  HostName 192.0.2.99\n':undefined,list:async()=>[]};
/** The sample as v0.1.48 wrote it: no field this version added. */
const oldEntry=(key:ReturnType<typeof hostKey>,change:Record<string,unknown>={})=>({sandboxFull:true,label:'Neo',enabled:true,workRoot:'~/agentos-work',hostKey:key,facts:{os:'Linux',osVersion:'Ubuntu',arch:'x86_64',cpus:8,memoryMb:8192,home:'/home/builder',user:'builder',shell:'/bin/bash',diskFreeMb:1024,tools:{bash:'5.2'}},status:{online:true,load:[0.1],memAvailableMb:4096,checkedAt:'2026-12-20T00:00:00.000Z',error:null},blocked:null,addedAt:'2026-12-20T00:00:00.000Z',updatedAt:'2026-12-20T00:00:00.000Z',...change});

async function fixture(options:{launchMaster?:LaunchMaster;hosts?:Record<string,unknown>}={}){
 const f=await integrationFixture(),keys={neo:hostKey(),jump:hostKey(),server:hostKey()},calls:{program:string;args:string[];env:Record<string,string>}[]=[];
 const state={presented:{'192.0.2.10':keys.neo,'192.0.2.20':keys.jump,'192.0.2.50':keys.server} as Record<string,ReturnType<typeof hostKey>|undefined>,login:result(0,detect),hold:null as null|(()=>void)};
 const run=async(program:string,args:readonly string[],opts:{env:Record<string,string>;signal?:AbortSignal}):Promise<ProcessResult>=>{
  opts.signal?.throwIfAborted();calls.push({program,args:[...args],env:opts.env});
  if(program===SSH_BINARY&&args[0]==='-G'){const address=({neo:'192.0.2.10','neo-again':'192.0.2.10',jump:'192.0.2.20',other:'192.0.2.99'} as Record<string,string>)[args[2]!]??args[2]!;return result(0,'user builder\nhostname '+address+'\nport 22\n');}
  if(program===SSH_KEYGEN)return result(1,'');
  if(program===SSH_KEYSCAN){const key=state.presented[args.at(-1)!];return key?result(0,args.at(-1)+' '+key.type+' '+key.key+'\n'):result(1,'');}
  if(state.hold){const ended=Promise.withResolvers<ProcessResult>();opts.signal!.addEventListener('abort',()=>ended.resolve({...result(null,''),aborted:true}),{once:true});state.hold();return ended.promise;}
  return state.login;
 };
 const store=f.store;await store.set(DEV_HOSTS_FILE,JSON.stringify({version:1,hosts:options.hosts??{neo:oldEntry(keys.neo),jump:oldEntry(keys.jump,{label:'jump',enabled:false,sandboxFull:false})}}));
 const make=async()=>{
  const dev=await new DevHostService({store,privateDir:f.config.privateDir,home,env:{HOME:home},run:run as never,config,agent:agent as never,...options.launchMaster?{launchMaster:options.launchMaster}:{}}).load();
  const ssh=new SshHostService(f.db,{store,privateDir:f.config.privateDir,home,env:{HOME:home},run:run as never,config,agent:agent as never});
  return {dev,ssh,connections:new SshConnectionService(dev,ssh)};
 };
 return {f,keys,state,calls,store,make,...await make(),owner:f.owner,privateDir:f.config.privateDir};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
let x:Fixture,dir:string;
beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'ssh-connections-'));});
afterEach(async()=>{x?.dev.connections.closeAll();await x?.f.close();await rm(dir,{recursive:true,force:true});});
/** A key made for this test in its temporary directory. */
async function makeKey(args:string[]=['-t','ed25519'],passphrase=''){
 const file=join(dir,randomUUID());expect(spawnSync('/usr/bin/ssh-keygen',['-q',...args,'-N',passphrase,'-C','test','-f',file]).status).toBe(0);
 return {text:await readFile(file,'utf8'),fingerprint:sshFingerprint((await readFile(file+'.pub','utf8')).split(' ')[1]!)};
}
const addServer=(change:Record<string,unknown>={})=>x.connections.add(x.owner,{name:'빌드 서버',host:'deploy@192.0.2.50',auth:'default',confirmFingerprint:x.keys.server.fingerprint,...change});
const off=(alias:string)=>x.connections.setSwitch(x.owner,alias,{enabled:false});

describe('private keys',()=>{
 it('accepts the usual formats and reports the fingerprint ssh-keygen reports',async()=>{
  for(const args of [['-t','ed25519'],['-t','ecdsa','-b','256'],['-t','ecdsa','-b','521'],['-t','rsa','-b','2048'],['-t','rsa','-b','2048','-m','PEM'],['-t','ecdsa','-b','384','-m','PEM'],['-t','rsa','-b','2048','-m','PKCS8']]){
   const key=await makeKey(args),parsed=parsePrivateKey(key.text.replaceAll('\n','\r\n'));
   expect(parsed.info.fingerprint,args.join(' ')).toBe(key.fingerprint);expect(parsed.text).toBe(key.text.trim()+'\n');
  }
 });
 it('refuses a passphrase with a hint to ssh-agent, and other files without repeating them',async()=>{
  for(const args of [['-t','ed25519'],['-t','rsa','-b','2048','-m','PEM'],['-t','rsa','-b','2048','-m','PKCS8']]){
   const locked=await makeKey(args,'fake-pass');expect(()=>parsePrivateKey(locked.text),args.join(' ')).toThrow(/ssh-add.*ssh-agent/);
  }
  const good=(await makeKey()).text,body=good.split('\n')[1]!;
  for(const bad of ['','hello','ssh-ed25519 '+x_public,'PuTTY-User-Key-File-3: ssh-ed25519',good.replace(body,body.slice(0,20)),good+good,good+'\nProxyCommand sh',good.replace('OPENSSH','DSA'),'a'.repeat(20_000)]){
   let message='';try{parsePrivateKey(bad);}catch(error){message=(error as Error).message;expect(error).toBeInstanceOf(AppError);}
   expect(message).not.toBe('');expect(message).not.toContain(body.slice(0,16));
  }
 });
});
const x_public=hostKey().key;

describe('the command check',()=>{
 it('finds the ssh destinations a command shows',()=>{
  const hosts=(command:string)=>sshDestinations(command).map(item=>item.host+(item.port?':'+item.port:''));
  expect(hosts('ssh neo uptime')).toEqual(['neo']);expect(hosts('/usr/bin/ssh -o BatchMode=yes -p 2222 me@neo "ls -l"')).toEqual(['neo:2222']);
  expect(hosts('cd x && scp -P 22 a.txt me@neo:/tmp/ ; echo done')).toEqual(['neo:22']);expect(hosts('sftp neo')).toEqual(['neo']);
  expect(hosts("rsync -a -e 'ssh -p 2200' ./ neo:work/")).toEqual(['neo:2200']);expect(hosts('git clone ssh://git@neo:22/x.git')).toEqual(['neo:22']);
  expect(hosts('git push git@neo:x.git main')).toEqual(['neo']);expect(hosts('ssh -J neo,jump:2222 far')).toEqual(['neo','jump:2222','far']);
  expect(hosts('ssh -oHostName=192.0.2.10 far')).toEqual(['192.0.2.10','far']);expect(hosts('h=neo; ssh $h')).toEqual(['neo']);
  expect(hosts('bash -lc "ssh neo id"')).toEqual(['neo']);expect(hosts('x=$(ssh neo id)')).toEqual(['neo']);expect(hosts('timeout 5 ssh neo')).toEqual(['neo']);
  expect(hosts('GIT_SSH_COMMAND="ssh -J neo" git fetch')).toContain('neo');
  for(const plain of ['git commit -m "fix: neo:22 bug"','echo neo','ls neo','git status','rsync -a a/ b/','cat ~/.ssh/config','# ssh neo'])expect(hosts(plain),plain).toEqual([]);
 });
 it('refuses by name, other alias, address and resolved name, leaves other hosts alone, and fails closed',async()=>{
  const options={off:async()=>[{alias:'neo',host:'192.0.2.10',port:22}],on:async()=>[{alias:'jump',host:'192.0.2.20',port:22}],
   effective:async(alias:string)=>alias==='neo-again'?{hostname:'192.0.2.10',port:22}:null,resolve:async(host:string)=>host==='neo.local'?['192.0.2.10']:[]};
  const guard=new SshCommandGuard(options);
  for(const command of ['ssh neo','ssh neo-again','ssh root@192.0.2.10','ssh neo.local','scp f neo:/tmp','git fetch ssh://git@192.0.2.10/x'])expect(await guard.refuse(command),command).toMatch(/neo.*껐습니다/);
  for(const command of ['ssh jump','ssh github.com','git clone git@github.com:a/b.git','ssh -p 2222 192.0.2.10','npm test'])expect(await guard.refuse(command),command).toBeNull();
  expect(await new SshCommandGuard({...options,on:async()=>[{alias:'neo-again',host:'192.0.2.10',port:22}]}).refuse('ssh 192.0.2.10')).toBeNull();
  const blind=new SshCommandGuard({...options,off:async()=>null});expect(await blind.refuse('ssh jump')).toMatch(/읽을 수 없어/);expect(await blind.refuse('npm test')).toBeNull();
 });
});

describe('connections',()=>{
 it('keeps earlier registrations, their switches, sandbox permission and pins; the old file stays as v0.1.48 reads it',async()=>{
  x=await fixture();const before=await x.store.get(DEV_HOSTS_FILE);
  const server=await x.ssh.register(x.owner,{alias:'neo',confirmFingerprint:x.keys.neo.fingerprint},{byOwner:true}),only=await x.ssh.register(x.owner,{alias:'legacy',target:'deploy@192.0.2.50:22',confirmFingerprint:x.keys.server.fingerprint},{byOwner:true});
  const {items,problem}=await x.connections.list(x.owner);expect(problem).toBeNull();
  expect(items.map(item=>[item.alias,item.enabled,item.state,item.kind])).toEqual([['neo',true,'connected','config'],['jump',false,'off','config'],['legacy',true,'unchecked','server']]);
  expect(items[0]!.dev).toMatchObject({sandboxFull:true,fingerprint:x.keys.neo.fingerprint});expect(items[0]!.server?.id).toBe(server.id);
  expect(await x.store.get(DEV_HOSTS_FILE)).toBe(before);expect(await x.store.get(CONNECTIONS_FILE)).toBeUndefined();expect(await x.store.get(SSH_SWITCHES_FILE)).toBeUndefined();
  // A server without a switch entry keeps the access it had.
  await expect(x.ssh.commandContext(only.id)).resolves.toMatchObject({config:{alias:'legacy'}});
  await addServer();await off('neo');
  const old=JSON.parse((await x.store.get(DEV_HOSTS_FILE))!);expect(Object.keys(old.hosts)).toEqual(['neo','jump']);
  expect(old.hosts.neo).toMatchObject({enabled:false,sandboxFull:true,hostKey:x.keys.neo});expect(Object.keys(old.hosts.neo).sort()).toEqual(Object.keys(oldEntry(x.keys.neo)).sort());
  const again=await x.make();expect((await again.connections.list(x.owner)).items.map(item=>[item.alias,item.enabled])).toEqual([['neo',false],['jump',false],['192.0.2.50',true],['legacy',true]]);
 });
 it('adds a typed connection only with the confirmed key the server presents now, pins it, and never reads ~/.ssh/config for it',async()=>{
  x=await fixture();
  const scan=await x.connections.scan(x.owner,{host:'deploy@192.0.2.50'});expect(scan).toMatchObject({user:'deploy',host:'192.0.2.50',port:22,knownHosts:'absent',keys:[{fingerprint:x.keys.server.fingerprint}]});
  expect(x.calls.filter(call=>call.program===SSH_BINARY)).toEqual([]);
  await expect(addServer({confirmFingerprint:hostKey().fingerprint})).rejects.toMatchObject({code:'ssh_host_key_mismatch'});
  await expect(addServer({confirmFingerprint:undefined})).rejects.toThrow();
  expect((await x.connections.list(x.owner)).items).toHaveLength(2);
  const {item,error}=await addServer();expect(error).toBeNull();expect(item).toMatchObject({name:'빌드 서버',enabled:true,state:'connected',kind:'manual',auth:'default',fingerprint:x.keys.server.fingerprint,target:{user:'deploy',host:'192.0.2.50',port:22}});
  const plan=await x.dev.execPlan(item.alias,{command:'true'}),args=plan.args;
  expect(args.slice(args.indexOf('-F'),args.indexOf('-F')+2)).toEqual(['-F','/dev/null']);expect(args).toEqual(expect.arrayContaining(['HostName=192.0.2.50','User=deploy','Port=22','StrictHostKeyChecking=yes','BatchMode=yes']));
  // Later the server presents another key: blocked, off everywhere, and only a fresh confirmation turns it on again.
  const next=hostKey();x.state.presented['192.0.2.50']=next;const test=await x.connections.test(x.owner,item.alias);
  expect(test.item).toMatchObject({state:'hostkey',enabled:false,partial:null});await expect(x.ssh.commandContext(item.server!.id)).rejects.toMatchObject({code:'ssh_host_key_mismatch'});await expect(x.dev.execPlan(item.alias,{command:'true'})).rejects.toMatchObject({code:'ssh_host_key_mismatch'});
  expect((await x.connections.setSwitch(x.owner,item.alias,{enabled:true})).error).not.toBeNull();
  expect((await x.connections.setSwitch(x.owner,item.alias,{enabled:true,confirmFingerprint:next.fingerprint})).item).toMatchObject({enabled:true,partial:null,fingerprint:next.fingerprint,server:{hostKey:{fingerprint:next.fingerprint}}});
 });
 it('refuses injected hosts, users, ports and names before anything runs',async()=>{
  x=await fixture();const calls=x.calls.length;
  for(const host of ['-oProxyCommand=sh','user@-oProxyCommand=sh','a b','a\nb','a\tb',' host','host;id','$(id)','u$er@host','user@@host','host\u0000','a@b@c','-u@host','host:22',''])await expect(x.connections.scan(x.owner,{host}),host).rejects.toThrow();
  for(const port of [0,65536,-1,1.5,'22'])await expect(x.connections.scan(x.owner,{host:'192.0.2.50',port}),String(port)).rejects.toThrow();
  await expect(x.connections.scan(x.owner,{host:'192.0.2.50',user:'-l root'})).rejects.toThrow();
  for(const name of ['a\nb',' lead',''])await expect(addServer({name}),name).rejects.toThrow();
  await expect(x.connections.scan(x.owner,{host:'192.0.2.50',extra:1})).rejects.toThrow();
  expect(x.calls.length).toBe(calls);
 });
 it('stores a private key 0600 in the private directory only, never returns it, uses it alone, and deletes it with the connection',async()=>{
  x=await fixture();const key=await makeKey(),marker=key.text.split('\n')[2]!.slice(0,24),keyDir=join(x.privateDir,'ssh-connection-keys');
  expect(x.connections.checkKey(x.owner,{privateKey:key.text})).toEqual({type:'ssh-ed25519',fingerprint:key.fingerprint});
  await expect(addServer({auth:'key',privateKey:(await makeKey(undefined,'fake-pass')).text})).rejects.toMatchObject({code:'ssh_key_passphrase'});await expect(readdir(keyDir)).rejects.toThrow();
  const added=await addServer({auth:'key',privateKey:key.text}),alias=added.item.alias;expect(added.item).toMatchObject({auth:'key',key:{type:'ssh-ed25519',fingerprint:key.fingerprint}});
  const [file]=await readdir(keyDir);expect((await readdir(keyDir))).toHaveLength(1);
  expect((await stat(join(keyDir,file!))).mode&0o777).toBe(0o600);expect((await stat(keyDir)).mode&0o777).toBe(0o700);expect(await readFile(join(keyDir,file!),'utf8')).toBe(key.text);
  const events=await x.f.db.sql`SELECT payload FROM events`,rows=await x.f.db.sql`SELECT configuration FROM host_resources`;
  for(const seen of [added,await x.connections.list(x.owner),await x.store.get(CONNECTIONS_FILE),x.calls,events,rows]){expect(JSON.stringify(seen)).not.toContain(marker);expect(JSON.stringify(seen)).not.toContain('PRIVATE KEY');}
  const args=(await x.dev.execPlan(alias,{command:'true'})).args;expect(args).toEqual(expect.arrayContaining(['IdentityFile="'+join(keyDir,file!)+'"','IdentitiesOnly=yes','IdentityAgent=none']));
  // rsync gets a link without spaces, gone after the call; remote agents sign in with the same key.
  await x.dev.sync(alias,{direction:'push',local:dir,remote:'app',delete:false,excludes:[],timeoutMs:5000});const shell=x.calls.at(-1)!.args[x.calls.at(-1)!.args.indexOf('-e')+1]!;
  const link=/IdentityFile=(\S+)/.exec(shell)![1]!;expect(link).toMatch(/\.identity$/);await expect(stat(link)).rejects.toThrow();
  expect((await x.ssh.commandContext(added.item.server!.id)).extra).toEqual({identityFile:join(keyDir,file!)});
  const other=await makeKey();const edited=await x.connections.edit(x.owner,alias,{privateKey:other.text});expect(edited.item.key?.fingerprint).toBe(other.fingerprint);expect(edited.item.enabled).toBe(true);
  expect(await readdir(keyDir)).toHaveLength(1);expect(await readdir(keyDir)).not.toContain(file);
  await x.connections.remove(x.owner,alias);expect(await readdir(keyDir)).toEqual([]);expect(await readdir(join(x.privateDir,'dev-hosts-known'))).not.toContain(alias+'.known_hosts');
  expect(await readdir(join(x.privateDir,'ssh-pinned-hosts'))).toEqual([]);expect((await x.connections.list(x.owner)).items.map(item=>item.alias)).toEqual(['neo','jump']);
 });
 it('keeps a connection it could not sign in to, switched off, and says why',async()=>{
  x=await fixture();x.state.login=result(255,'deploy@192.0.2.50: Permission denied (publickey).\n');
  const {item,error}=await addServer();expect(error?.code).toBe('ssh_auth_failed');expect(item).toMatchObject({enabled:false,state:'auth'});
  await expect(x.ssh.commandContext(item.server!.id)).rejects.toMatchObject({code:'ssh_connection_off'});
  x.state.login=result(0,detect);expect((await x.connections.setSwitch(x.owner,item.alias,{enabled:true})).item).toMatchObject({enabled:true,state:'connected'});
 });
});

describe('off',()=>{
 it('refuses every agent path',async()=>{
  x=await fixture();const server=await x.ssh.register(x.owner,{alias:'neo',confirmFingerprint:x.keys.neo.fingerprint},{byOwner:true});
  const target:{devHosts:DevHostsHook|undefined;extraGuide:()=>string}={devHosts:undefined,extraGuide:()=>''};installDevHosts(target,x.dev,x.connections.guard);
  const hook=target.devHosts!,run=ownerRun(),session=randomUUID(),open=vi.spyOn(x.dev.connections,'open').mockResolvedValue({state:'connected',openMs:1});
  await hook.select(session,'neo');open.mockRestore();const box=hook.sandbox({...run,sessionId:session},'neo'),dev=devHostsForRun(x.dev,run,undefined,x.connections.guard);
  const context={scope:'host' as const,root:dir,protectedRoots:[],audit:async()=>{},devHosts:dev,execIsolation:'none' as const};
  const local=dev.tools({resolve:async path=>path,root:dir,audit:async()=>{},limitMs:5000}),tool=(name:string)=>[...workspaceTools(context),...local].find(item=>item.name===name)!;
  await off('neo');const spawned=x.calls.filter(call=>call.program===SSH_BINARY&&call.args[0]!=='-G').length,refused=/꺼져 있습니다/;
  await expect(tool('exec').execute('1',{command:'true',host:'neo'},undefined)).rejects.toThrow(refused);
  await expect(tool('dev_sync').execute('2',{host:'neo',direction:'push',local:dir},undefined)).rejects.toThrow(refused);
  await expect(tool('sandbox').execute('3',{action:'open',host:'neo'},undefined)).rejects.toThrow(refused);
  expect(JSON.stringify((await tool('dev_hosts').execute('4',{refresh:true},undefined)).content)).not.toContain('- neo');
  await expect(hook.selected(session)).rejects.toThrow(refused);await expect(hook.select(session,'neo')).rejects.toThrow(refused);expect(()=>hook.check('neo')).toThrow(refused);
  await expect(box.exec('true',undefined,1000)).rejects.toThrow(refused);await expect(box.file('read_file','a',{})).rejects.toThrow(refused);await expect(box.bytes('a',10)).rejects.toThrow(refused);
  await expect(x.dev.connections.open('neo')).rejects.toThrow();
  const git=gitForRun({session:async()=>({httpPort:1,sshPort:2,cap:'c',sources:[],events:[],revoke:()=>{}})} as never,x.dev,run)!;await expect(git.open('neo')).rejects.toThrow(refused);
  expect(await devHostGitRemote(x.dev,{run:async()=>{throw new Error('must not run');},agent:agent as never}).run('neo',['git'],{timeoutMs:1000,maxBytes:10})).toMatchObject({code:1});
  const shell=new SshRemoteShell(x.ssh,async()=>{throw new Error('must not run');});await expect(shell.run(server.id,{shell:'sh',script:'true',timeoutMs:1000,maxOutput:10})).rejects.toMatchObject({code:'ssh_connection_off'});
  await expect(x.ssh.agentExec({actor:{kind:'main',id:'external:'+randomUUID()},binding:'b',assertCurrent:async()=>{}},{alias:'neo',argv:['id']})).rejects.toMatchObject({code:'ssh_connection_off'});
  await expect(x.ssh.dockerDial(server.id,undefined as never)).rejects.toMatchObject({code:'ssh_connection_off'});
  expect((await x.ssh.agentHosts()).items).toEqual([{alias:'neo',label:'neo',off:true}]);
  // An agent (remote_vm) cannot register the same address under a new name either.
  await expect(x.ssh.register(x.owner,{alias:'fresh',target:'root@192.0.2.10:22',confirmFingerprint:x.keys.neo.fingerprint})).rejects.toMatchObject({code:'ssh_connection_off'});
  // Its own ssh on this computer, as far as the command shows it; other tools that leave a command running; automations.
  for(const command of ['ssh neo id','scp a 192.0.2.10:/tmp','ssh neo-again'])await expect(tool('exec').execute('5',{command},undefined)).rejects.toThrow(/껐습니다/);
  expect(await hook.refuseCall!('terminal',{action:'create',command:'ssh neo'})).toMatch(/껐습니다/);expect(await hook.refuseCall!('terminal',{action:'send',text:'ssh neo'})).toMatch(/껐습니다/);
  expect(await hook.refuseCall!('automation_save',{command:'rsync -a x neo:y'})).toMatch(/껐습니다/);expect(await hook.refuseCall!('pane',{action:'send',pane:'t3',text:'ssh neo'})).toMatch(/껐습니다/);expect(await hook.refuseCall!('code_execution',{language:'bash',code:'ssh neo'})).toMatch(/껐습니다/);
  expect(await hook.refuseCall!('pane',{action:'send',pane:'s:abc',text:'ssh neo'})).toBeNull();expect(await hook.refuseCall!('terminal',{command:'ssh other'})).toBeNull();
  const engine={refuseCommand:(command:string)=>x.connections.guard.refuse(command)} as unknown as AutomationService,runCommand=(AutomationService.prototype as unknown as {runCommand(action:unknown,item:unknown):Promise<{status:string;excerpt:string}>}).runCommand;
  expect(await runCommand.call(Object.assign(Object.create(AutomationService.prototype),{options:{},controllers:new Set(),refuseCommand:engine.refuseCommand}),{type:'command',command:'ssh neo id',timeoutSec:5},{id:'a',name:'a'})).toMatchObject({status:'failed',excerpt:expect.stringMatching(/껐습니다/)});
  expect(x.calls.filter(call=>call.program===SSH_BINARY&&call.args[0]!=='-G').length).toBe(spawned);
  // On again: the same calls are allowed.
  expect((await x.connections.setSwitch(x.owner,'neo',{enabled:true})).item).toMatchObject({enabled:true,partial:null});await expect(hook.selected(session)).resolves.toBe('neo');await expect(shell.argv(server.id,{shell:'sh',script:'true'})).resolves.toContain('neo');
 });
 it('ends what is running: the shared master, a remote command, a shell, a copy and a remote agent command',async()=>{
  const masters:ReturnType<LaunchMaster>[]=[];
  const launchMaster:LaunchMaster=plan=>{const marker=plan.args.at(-1)!.match(/ready-[\da-f-]+/)![0],socket=plan.args[plan.args.indexOf('-S')+1]!,child=spawn('/bin/sh',['-c','touch "$1" && echo "$2" && exec cat','fake',socket,marker],{cwd:plan.localCwd,env:{PATH:'/usr/bin:/bin'},stdio:'pipe'});masters.push(child);return child;};
  x=await fixture({launchMaster});const server=await x.ssh.register(x.owner,{alias:'neo',confirmFingerprint:x.keys.neo.fingerprint},{byOwner:true});
  const target:{devHosts:DevHostsHook|undefined;extraGuide:()=>string}={devHosts:undefined,extraGuide:()=>''};installDevHosts(target,x.dev,x.connections.guard);const hook=target.devHosts!,session=randomUUID();
  await hook.select(session,'neo');expect(x.dev.connections.status('neo').state).toBe('connected');expect(masters).toHaveLength(1);
  // The mux client is replaced by a local shell; everything around it is real.
  vi.spyOn(x.dev.connections,'channel').mockImplementation(async(_alias,argv)=>({file:'/bin/bash',args:['-c','echo "$1";exec /bin/bash --noprofile --norc','fake',argv.at(-1)!],env:{PATH:'/usr/bin:/bin'},localCwd:dir}));
  const box=hook.sandbox({...ownerRun(),sessionId:session},'neo');expect((await box.exec('printf ok',undefined,5000)).output).toBe('ok');
  const dev=devHostsForRun(x.dev,ownerRun()),slow={...dev,prepare:async(host:string,input:{command:string})=>({...await dev.prepare(host,input),file:'/bin/sh',args:['-c','echo started; exec sleep 60'],env:{PATH:'/usr/bin:/bin'}})};
  const exec=workspaceTools({scope:'host',root:dir,protectedRoots:[],audit:async()=>{},devHosts:slow}).find(item=>item.name==='exec')!,started=Date.now();
  const held=Promise.withResolvers<void>();let waiting=1;x.state.hold=()=>{if(--waiting===0)held.resolve();};
  const shell=new SshRemoteShell(x.ssh,async(_program,_args,options)=>{const end=Promise.withResolvers<never>();options.signal!.addEventListener('abort',()=>end.reject(options.signal!.reason),{once:true});return end.promise;});
  const running=[box.exec('sleep 60',undefined,60_000),exec.execute('1',{command:'sleep 60',host:'neo'},undefined),x.dev.sync('neo',{direction:'pull',local:dir,remote:'app',delete:false,excludes:[],timeoutMs:60_000}),shell.run(server.id,{shell:'sh',script:'sleep 60',timeoutMs:60_000,maxOutput:10})].map(work=>work.then(()=>null,error=>error as Error));
  await held.promise;await new Promise(done=>setTimeout(done,300));const closed=new Promise(done=>masters[0]!.once('close',done));
  await off('neo');
  for(const error of await Promise.all(running))expect(error?.message).toMatch(/꺼져 있습니다/);
  await closed;expect(Date.now()-started).toBeLessThan(15_000);expect(x.dev.connections.status('neo').state).toBe('disconnected');expect(masters).toHaveLength(1);
 });
 it('a switch-off in another AgentOS generation ends this one\'s work, and this one never writes it back on',async()=>{
  x=await fixture();const other=await x.make(),signal=x.dev.signal('neo');x.dev.require('neo');
  await other.connections.setSwitch(x.owner,'neo',{enabled:false});
  await x.dev.refresh(0);expect(signal.aborted).toBe(true);expect(()=>x.dev.require('neo')).toThrow(/꺼져/);expect(JSON.parse((await x.store.get(DEV_HOSTS_FILE))!).hosts.neo.enabled).toBe(false);
  const server=await x.ssh.register(x.owner,{alias:'legacy',target:'deploy@192.0.2.50:22',confirmFingerprint:x.keys.server.fingerprint},{byOwner:true}),granted=await x.ssh.allowed(server.id,'legacy');
  await other.connections.setSwitch(x.owner,'legacy',{enabled:false});await x.ssh.reconcile();expect(granted.aborted).toBe(true);await expect(x.ssh.allowed(server.id,'legacy')).rejects.toMatchObject({code:'ssh_connection_off'});
 });
 it('a switch-off while it is still being switched on wins, and works after the alias left ~/.ssh/config',async()=>{
  x=await fixture();const server=await x.ssh.register(x.owner,{alias:'jump',confirmFingerprint:x.keys.jump.fingerprint},{byOwner:true}),held=Promise.withResolvers<void>();x.state.hold=held.resolve;
  const turning=x.connections.setSwitch(x.owner,'jump',{enabled:true});await held.promise;x.state.hold=null;
  expect((await off('jump')).item).toMatchObject({enabled:false,state:'off'});expect((await turning).error?.code).toBe('revision_conflict');
  expect(x.dev.usable().map(([alias])=>alias)).toEqual(['neo']);expect(JSON.parse((await x.store.get(DEV_HOSTS_FILE))!).hosts.jump.enabled).toBe(false);await expect(x.ssh.commandContext(server.id)).rejects.toMatchObject({code:'ssh_connection_off'});
  const gone=await new DevHostService({store:x.store,privateDir:x.privateDir,home,env:{HOME:home},config:{read:async()=>undefined,list:async()=>[]},agent:agent as never}).load();
  await gone.save(x.owner,'neo',{enabled:false});expect(gone.usableCount()).toBe(0);
 });
 it('unreadable, broken or vanished state closes everything and is not overwritten',async()=>{
  x=await fixture();const server=await x.ssh.register(x.owner,{alias:'legacy',target:'deploy@192.0.2.50:22',confirmFingerprint:x.keys.server.fingerprint},{byOwner:true}),good=(await x.store.get(DEV_HOSTS_FILE))!,file=join(x.privateDir,DEV_HOSTS_FILE);
  for(const damage of [()=>writeFile(file,'{broken',{mode:0o600}),()=>writeFile(file,'{"version":9,"hosts":{}}',{mode:0o600}),()=>rm(file)]){
   const signal=x.dev.signal('neo');await damage();await expect(x.dev.execPlan('neo',{command:'true'})).rejects.toMatchObject({code:'ssh_connection_state_unreadable'});expect(signal.aborted).toBe(true);
   expect(x.dev.usableCount()).toBe(0);await expect(x.ssh.commandContext(server.id)).rejects.toMatchObject({code:'ssh_connection_state_unreadable'});
   const list=await x.connections.list(x.owner);expect(list.problem).not.toBeNull();expect(list.items.every(item=>!item.enabled&&item.state==='unreadable')).toBe(true);
   await expect(x.connections.setSwitch(x.owner,'neo',{enabled:true})).rejects.toMatchObject({code:'ssh_connection_state_unreadable'});expect(await x.connections.guard.refuse('ssh anything')).toMatch(/읽을 수 없어/);
   expect(await x.store.get(DEV_HOSTS_FILE)).not.toBe(good);await x.store.set(DEV_HOSTS_FILE,good);await x.dev.execPlan('neo',{command:'true'});
  }
  await x.store.set(SSH_SWITCHES_FILE,'nope');await expect(x.ssh.commandContext(server.id)).rejects.toMatchObject({code:'ssh_connection_state_unreadable'});expect(await x.connections.guard.refuse('ssh anything')).toMatch(/읽을 수 없어/);
  // Broken from the start: nothing is on.
  await x.store.set(DEV_HOSTS_FILE,'nope');expect((await x.make()).dev.usableCount()).toBe(0);
 });
 it('the Pi host bridge is refused at authorization and told to cancel',async()=>{
  x=await fixture();const server=await x.ssh.register(x.owner,{alias:'legacy',target:'deploy@192.0.2.50:22',confirmFingerprint:x.keys.server.fingerprint},{byOwner:true}),stopped:string[]=[];
  const host=new HostService(x.f.db,{socketPath:join(dir,'none.sock'),credential:'c'.repeat(40)});host.sshAllowed=(id,label,alias)=>x.ssh.allowed(id,label,alias);x.ssh.onOff(id=>{stopped.push(id);void host.stopResource(id);});
  await expect(host.sshAllowed(server.id,'legacy','legacy')).resolves.toBeDefined();await off('legacy');expect(stopped).toContain(server.id);await expect(host.sshAllowed(server.id,'legacy','legacy')).rejects.toMatchObject({code:'ssh_connection_off'});
 });
});

describe('routes',()=>{
 it('only the owner with CSRF; agents are denied on every route, and a large key body is refused',async()=>{
  x=await fixture();const routes=[['GET','/api/ssh-connections'],['POST','/api/ssh-connections/scan'],['POST','/api/ssh-connections/check-key'],['POST','/api/ssh-connections'],['PATCH','/api/ssh-connections/:alias'],['POST','/api/ssh-connections/:alias/switch'],['POST','/api/ssh-connections/:alias/test'],['POST','/api/ssh-connections/:alias/server'],['DELETE','/api/ssh-connections/:alias']] as const;
  for(const [method,path] of routes)expect(agentRoutePolicy(method,path),method+path).toBe('deny');
  const app=Fastify(),password='fake-'+randomUUID();await x.f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${randomUUID()},${x.f.ownerId},${x.f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
  const principals=new AgentPrincipalService(x.f.db,x.f.config.origin),auth=principals.wrapAuth(await createAuth(x.f.config,x.f.db));principals.install(app);
  registerShellRoutes(app,{shell:new ShellService(x.f.db),auth,origin:x.f.config.origin});registerSshConnectionRoutes(app,{connections:x.connections,auth});
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:(error as {statusCode?:number}).statusCode??500).send({error:{code:error instanceof AppError?error.code:'other',message:(error as Error).message}}));
  try{
   const login=await auth.handler(new Request(x.f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(x.f.config.origin).host,origin:x.f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:x.f.ownerId+'@example.invalid',password})}));
   const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),base={cookie,host:new URL(x.f.config.origin).host,origin:x.f.config.origin},csrf=(await app.inject({url:'/api/shell/session',headers:base})).json().csrfToken as string,owner={...base,'x-agent-os-csrf':csrf};
   for(const [method,path] of routes){const url=path.replace(':alias','neo');expect((await app.inject({method,url,...method==='GET'?{}:{payload:{enabled:true}}})).statusCode,method+path).toBeGreaterThanOrEqual(401);if(method!=='GET')expect((await app.inject({method,url,headers:base,payload:{enabled:true}})).statusCode,'no CSRF '+path).toBe(403);}
   expect((await app.inject({method:'POST',url:'/api/ssh-connections/neo/switch',headers:owner,payload:{enabled:false}})).json()).toMatchObject({item:{enabled:false,state:'off'}});
   const key=await makeKey(),checked=await app.inject({method:'POST',url:'/api/ssh-connections/check-key',headers:owner,payload:{privateKey:key.text}});expect(checked.json()).toEqual({type:'ssh-ed25519',fingerprint:key.fingerprint});expect(checked.headers['cache-control']).toBe('no-store');
   const broken=key.text.replace(/\n/,'\nAAAA'),bad=await app.inject({method:'POST',url:'/api/ssh-connections/check-key',headers:owner,payload:{privateKey:broken}});expect(bad.statusCode).toBe(422);expect(bad.body).not.toContain(key.text.split('\n')[2]!.slice(0,20));
   expect((await app.inject({method:'POST',url:'/api/ssh-connections/check-key',headers:owner,payload:{privateKey:'a'.repeat(50_000)}})).statusCode).toBe(413);
  }finally{await app.close();}
  await expect(x.connections.setSwitch({...x.owner,kind:'agent'},'neo',{enabled:true})).rejects.toMatchObject({status:403});
 });
});
