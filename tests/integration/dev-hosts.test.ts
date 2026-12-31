import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {AppError,type Principal} from '@agent-os/contracts';
import {resolveRolePolicies} from '@agent-os/contracts/run-policy';
import type {ToolRule} from '@agent-os/contracts/tool-permissions';
import {SSH_BINARY,SSH_KEYGEN,SSH_KEYSCAN,sshFingerprint,type ProcessResult,type SshConfigSource} from '../../apps/host-bridge/src/ssh.ts';
import {DETECT_SCRIPT,DevHostService,devRsyncArgs,devRsyncShell,devSshArgv,looksInfra,outsideWorkRoot,parseDetect,remoteExecArgv,resolveRemoteCwd} from '../../apps/control/src/dev-hosts.ts';
import {devHostsForRun,devHostsPromptLine,installDevHosts,type DevHostsHook} from '../../apps/control/src/dev-hosts-tool.ts';
import {registerDevHostRoutes} from '../../apps/control/src/dev-hosts-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {allowTool,visibleTools} from '../../apps/control/src/run-policy.ts';
import {modeCall} from '../../apps/control/src/native-permission-mode.ts';
import {taintRiskOf} from '../../apps/control/src/native-safety.ts';
import {judgeCall} from '../../apps/control/src/tool-permissions.ts';
import {optionalTools} from '../../apps/control/src/native-prompt.ts';
import {workspaceTools,type DevHostExec} from '../../apps/control/src/native-agent-tools.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';

const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:[]};
const policies=resolveRolePolicies();
const result=(code:number|null,output:string):ProcessResult=>({code,output,truncated:false,timedOut:false,aborted:false});
function hostKey(){
 const {publicKey}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
 const key=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),publicKey.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
 return {key,fingerprint:sshFingerprint(key)};
}
const home='/Users/fake-owner';
const config=`Include extra.conf
Host devmac
  HostName 192.0.2.10
  User builder
Host bigbox alias-two
  HostName 192.0.2.20
  Port 2222
Host node7
  HostName 198.51.100.7
  ProxyJump bigbox
Host *.example.test 192.0.2.*
  User nobody
Host !negated
`;
function source(files:Record<string,string>):SshConfigSource{return {read:async path=>files[path],list:async()=>[]};}
const linuxDetect=['agentos-detect=1','os=Linux','arch=x86_64','home=/home/builder','user=builder','shell=/usr/bin/zsh','osVersion=Ubuntu 24.04.1 LTS','cpus=32','memKb=131072000','memAvailKb=120000000','load=0.52 0.40 0.31','diskFreeKb=104857600','tool.bash=GNU bash, version 5.2.21(1)-release','tool.git=git version 2.43.0','tool.node=v22.3.0','tool.python3=Python 3.12.3','tool.docker=Docker version 27.1.1','tool.rsync=rsync  version 3.2.7  protocol version 31'].join('\n');
const macDetect=['agentos-detect=1','os=Darwin','arch=arm64','home=/Users/builder','user=builder','shell=/bin/zsh','osVersion=macOS 27.3','cpus=8','memBytes=8589934592','load= 2.10 1.80 1.50 ','memAvailBytes=2147483648','diskFreeKb=52428800','tool.bash=GNU bash, version 3.2.57(1)-release','tool.git=git version 2.50.1','tool.rsync=openrsync: protocol version 29'].join('\n');

interface Call {program:string;args:string[]}
function fakeSsh(options:{keys:Record<string,{key:string;fingerprint:string}>;detect?:Record<string,string>;keyChanged?:Set<string>}){
 const calls:Call[]=[];
 const effective:Record<string,string>={devmac:'user builder\nhostname 192.0.2.10\nport 22\n',bigbox:'user builder\nhostname 192.0.2.20\nport 2222\n','alias-two':'user builder\nhostname 192.0.2.20\nport 2222\n',node7:'user builder\nhostname 198.51.100.7\nport 22\nproxyjump bigbox\n'};
 const run=async(program:string,args:readonly string[]):Promise<ProcessResult>=>{
  calls.push({program,args:[...args]});
  if(program===SSH_BINARY&&args[0]==='-G')return effective[args[2]!]?result(0,effective[args[2]!]!):result(255,'no such host');
  if(program===SSH_KEYGEN){const name=args[1]!;const alias=name==='192.0.2.10'?'devmac':name==='[192.0.2.20]:2222'?'bigbox':undefined;return alias&&options.keys[alias]?result(0,'# Host '+name+' found\n'+name+' ssh-ed25519 '+options.keys[alias]!.key+'\n'):result(1,'');}
  if(program===SSH_KEYSCAN){const host=args.at(-1)!;const alias=host==='192.0.2.10'?'devmac':host==='192.0.2.20'?'bigbox':undefined;return alias&&options.keys[alias]?result(0,host+' ssh-ed25519 '+options.keys[alias]!.key+'\n'):result(1,'');}
  if(program===SSH_BINARY){const alias=args[args.indexOf('--')+1]!;if(options.keyChanged?.has(alias))return result(255,'Host key verification failed.\n');return result(0,options.detect?.[alias]??linuxDetect);}
  if(program==='/bin/sh')return result(0,'tool.git=git version 2.50.1\n');
  return result(127,'unexpected '+program);
 };
 return {calls,run};
}
function memoryStore(){const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};}
const agent={locate:async()=>({socket:null,source:null,rejected:[]}),invalidate:()=>{}};
const runOf=(role:'owner'|'manager'|'member'|'guest'):NativeRunContext=>({runId:'run-fake',sessionId:'session-fake',role:'main',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{},runRole:()=>role});

describe('ssh config candidates and detection parsing',()=>{
 it('lists concrete Host aliases only (wildcards and negations left out) and marks infrastructure',async()=>{
  const fake=fakeSsh({keys:{}}),service=new DevHostService({store:memoryStore(),privateDir:'/tmp/unused',home,env:{HOME:home},run:fake.run,config:source({[home+'/.ssh/config']:config}),agent});
  const view=await service.overview(owner);
  expect(view.candidates.map(item=>item.alias)).toEqual(['devmac','bigbox','alias-two','node7']);
  expect(view.candidates.find(item=>item.alias==='node7')).toMatchObject({infra:true,proxied:true});
  expect(view.candidates.find(item=>item.alias==='bigbox')).toMatchObject({infra:false,hostname:'192.0.2.20',port:2222,user:'builder'});
  expect(view.hosts).toEqual([]);
  expect(view.local.alias).toBe('local');
  expect(looksInfra('storage3',false)).toBe(true);expect(looksInfra('neo-tb',false)).toBe(false);
  // ssh -G only (never connects) and no key file is read: the config source saw the config alone.
  expect(fake.calls.every(call=>call.program!==SSH_BINARY||call.args[0]==='-G')).toBe(true);
 });
 it('parses Linux and macOS detection output',()=>{
  const linux=parseDetect(linuxDetect)!;
  expect(linux.facts).toMatchObject({os:'Linux',arch:'x86_64',cpus:32,memoryMb:128000,home:'/home/builder',diskFreeMb:102400});
  expect(Object.keys(linux.facts.tools)).toEqual(['bash','git','node','python3','docker','rsync']);
  expect(linux.status).toMatchObject({online:true,load:[0.52,0.4,0.31],memAvailableMb:117188});
  const mac=parseDetect(macDetect)!;
  expect(mac.facts).toMatchObject({os:'Darwin',osVersion:'macOS 27.3',cpus:8,memoryMb:8192,home:'/Users/builder'});
  expect(mac.status.load).toEqual([2.1,1.8,1.5]);expect(mac.status.memAvailableMb).toBe(2048);
  expect(mac.facts.tools.node).toBeUndefined();
  expect(parseDetect('Welcome!\nos=Linux')).toBeNull();
  expect(DETECT_SCRIPT).not.toMatch(/\.ssh|id_ed25519|cat /);
 });
});

describe('ssh and rsync argument arrays',()=>{
 it('exec host becomes one hardened ssh argv; the command is a single quoted argument of the wrapper',()=>{
  const argv=devSshArgv('bigbox','ssh-ed25519','/priv/dev-hosts-known/bigbox.known_hosts',remoteExecArgv('/home/builder/agentos-work','/home/builder/agentos-work/app',"echo hi; rm -rf / '$(x)'"),{stdin:true});
  const options=argv.flatMap((value,index)=>argv[index-1]==='-o'?[value]:[]);
  for(const option of ['BatchMode=yes','StrictHostKeyChecking=yes','ConnectTimeout=10','ControlPath=none','ForwardAgent=no','PasswordAuthentication=no','GlobalKnownHostsFile=/dev/null','HostKeyAlias=agentos-dev-bigbox','HostKeyAlgorithms=ssh-ed25519','UserKnownHostsFile="/priv/dev-hosts-known/bigbox.known_hosts"'])expect(options).toContain(option);
  expect(argv).not.toContain('-n');
  const at=argv.indexOf('--');expect(argv[at+1]).toBe('bigbox');expect(argv.length).toBe(at+3);
  const remote=argv.at(-1)!;
  expect(remote.startsWith("'bash' '-c' '")).toBe(true);
  expect(remote.endsWith("'echo hi; rm -rf / '\\''$(x)'\\'''")).toBe(true);
  expect(devSshArgv('bigbox','ssh-rsa','/k',['true'])).toContain('HostKeyAlgorithms=rsa-sha2-512,rsa-sha2-256');
  expect(devSshArgv('bigbox','ssh-ed25519','/k',['true'])).toContain('-n');
  expect(()=>devSshArgv('-oProxyCommand=evil','ssh-ed25519','/k',['true'])).toThrow();
 });
 it('rsync push mirrors into the remote folder without build output and key files; pull never deletes',()=>{
  const shell=devRsyncShell('bigbox','ssh-ed25519','/tmp/agentos-dev-hosts/x.known_hosts');
  expect(shell.split(' ')).toEqual(expect.arrayContaining(['/usr/bin/ssh','BatchMode=yes','UserKnownHostsFile=/tmp/agentos-dev-hosts/x.known_hosts','HostKeyAlias=agentos-dev-bigbox']));
  expect(()=>devRsyncShell('bigbox','ssh-ed25519','/Users/x/Application Support/k')).toThrow();
  const push=devRsyncArgs({direction:'push',alias:'bigbox',local:'/w/My Project',remote:'/home/builder/agentos-work/app',delete:true,excludes:['node_modules','dist','.git']},shell);
  expect(push.slice(0,2)).toEqual(['-a','--delete']);
  const excluded=push.flatMap((value,index)=>push[index-1]==='--exclude'?[value]:[]);
  expect(excluded).toEqual(expect.arrayContaining(['node_modules','dist','.git','.ssh/','id_ed25519*','*.pem']));
  expect(push.slice(-2)).toEqual(['/w/My Project/','bigbox:/home/builder/agentos-work/app/']);
  const pull=devRsyncArgs({direction:'pull',alias:'bigbox',local:'/w/out',remote:'/home/builder/agentos-work/app/dist',delete:true,excludes:[]},shell);
  expect(pull).not.toContain('--delete');expect(pull.slice(-2)).toEqual(['bigbox:/home/builder/agentos-work/app/dist/','/w/out/']);
  expect(()=>devRsyncArgs({direction:'push',alias:'bigbox',local:'/w',remote:'/home/builder/a b',delete:false,excludes:[]},shell)).toThrow();
 });
 it('resolves remote working directories against the work root',()=>{
  expect(resolveRemoteCwd('/home/b/agentos-work','/home/b')).toBe('/home/b/agentos-work');
  expect(resolveRemoteCwd('/home/b/agentos-work','/home/b','app/src')).toBe('/home/b/agentos-work/app/src');
  expect(resolveRemoteCwd('/home/b/agentos-work','/home/b','~/code')).toBe('/home/b/code');
  expect(resolveRemoteCwd('/home/b/agentos-work','/home/b','../x')).toBe('/home/b/x');
 });
});

describe('registry, pinning and key changes',()=>{
 let dir:string;
 beforeEach(async()=>{dir=await realpath(await mkdtemp(join(tmpdir(),'dev-hosts-')));});
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
 it('needs the owner to confirm the fingerprint, pins it, detects the host and stops it when the key changes',async()=>{
  const keys={bigbox:hostKey()},notes:string[]=[],store=memoryStore();
  const fake=fakeSsh({keys}),service=new DevHostService({store,privateDir:dir,home,env:{HOME:home},run:fake.run,config:source({[home+'/.ssh/config']:config}),agent,notifyOwner:async text=>{notes.push(text);}});
  const probe=await service.probe(owner,'bigbox');
  expect(probe.hostKey.state).toBe('known');expect(probe.hostKey.suggested).toBe(keys.bigbox.fingerprint);expect(probe.facts?.cpus).toBe(32);
  expect(service.usableCount()).toBe(0);
  await expect(service.save(owner,'bigbox',{enabled:true})).rejects.toThrow(/confirmFingerprint/);
  await expect(service.save(owner,'bigbox',{enabled:true,confirmFingerprint:hostKey().fingerprint})).rejects.toThrow(/지문/);
  const saved=await service.save(owner,'bigbox',{enabled:true,confirmFingerprint:keys.bigbox.fingerprint,label:'Build server'});
  expect(saved).toMatchObject({enabled:true,usable:true,workRootPath:'/home/builder/agentos-work',fingerprint:keys.bigbox.fingerprint});
  expect(await readFile(join(dir,'dev-hosts-known','bigbox.known_hosts'),'utf8')).toBe('agentos-dev-bigbox ssh-ed25519 '+keys.bigbox.key+'\n');
  expect(JSON.parse(store.files.get('dev-hosts.json')!).hosts.bigbox.enabled).toBe(true);
  // A fresh service reads the registry back.
  const again=await new DevHostService({store,privateDir:dir,home,env:{HOME:home},run:fake.run,config:source({}),agent}).load();
  expect(again.usableCount()).toBe(1);
  const plan=await service.execPlan('bigbox',{command:'npm test',cwd:'app'});
  expect(plan.cwd).toBe('/home/builder/agentos-work/app');expect(plan.args).toContain('BatchMode=yes');
  expect(Object.keys(plan.env).sort()).toEqual(['HOME','LANG','PATH','SSH_ASKPASS_REQUIRE','TMPDIR']);
  // Host key changed: the host is switched off and the owner is told.
  const run=devHostsForRun(service,runOf('owner'));
  expect(await run.settle('bigbox',0,'ok')).toBeNull();
  expect(await run.settle('bigbox',255,'Host key verification failed.\n')).toMatch(/호스트 키/);
  expect(service.usableCount()).toBe(0);expect(service.entry('bigbox')?.blocked).toMatch(/호스트 키/);
  expect(notes.length).toBe(1);expect(notes[0]).toMatch(/bigbox/);
  await expect(service.execPlan('bigbox',{command:'true'})).rejects.toThrow(/호스트 키/);
  expect(()=>service.require('devmac')).toThrow(/없습니다/);
  await service.remove(owner,'bigbox');expect(service.entry('bigbox')).toBeUndefined();
 });
 it('tarsus-lists and pins only enabled registered SSH hosts without granting sandbox full mode',async()=>{
  const keys={bigbox:hostKey()},store=memoryStore(),fake=fakeSsh({keys});
  const service=new DevHostService({store,privateDir:dir,home,env:{HOME:home},run:fake.run,config:source({[home+'/.ssh/config']:config}),agent});
  await service.save(owner,'bigbox',{enabled:true,confirmFingerprint:keys.bigbox.fingerprint});
  const target:{devHosts:DevHostsHook|undefined;extraGuide:()=>string}={devHosts:undefined,extraGuide:()=>''};installDevHosts(target,service);
  const hook=target.devHosts!,open=vi.spyOn(service.connections,'open').mockResolvedValue({state:'connected',openMs:10});
  expect(await hook.locations()).toMatchObject([{alias:'bigbox',online:true}]);
  await expect(hook.pin('typo')).rejects.toMatchObject({status:404});expect(open).not.toHaveBeenCalled();
  await expect(hook.pin('bigbox','old-key')).rejects.toMatchObject({code:'ssh_host_key_mismatch'});expect(open).not.toHaveBeenCalled();
  const pin=await hook.pin('bigbox');expect(pin).toBe(keys.bigbox.fingerprint);
  const box=hook.sandbox(runOf('owner'),'bigbox',undefined,pin);expect(box.full).toBe(false);
  await service.save(owner,'bigbox',{sandboxFull:true});expect(box.full).toBe(false);
  open.mockRejectedValueOnce(new Error('no route to host'));
  await expect(hook.pin('bigbox',pin)).rejects.toMatchObject({code:'sandbox_disconnected',status:503,message:expect.stringContaining('bigbox')});
  await service.save(owner,'bigbox',{enabled:false});expect(await hook.locations()).toEqual([]);
  await expect(box.exec('printf hello',undefined,2000)).rejects.toMatchObject({status:403});
 });
 it('only binds a sandbox explicitly granted by the owner and fails closed after revocation',async()=>{
  const keys={bigbox:hostKey()},store=memoryStore(),fake=fakeSsh({keys});
  const service=new DevHostService({store,privateDir:dir,home,env:{HOME:home},run:fake.run,config:source({[home+'/.ssh/config']:config}),agent});
  await service.save(owner,'bigbox',{enabled:true,confirmFingerprint:keys.bigbox.fingerprint});
  const target:{devHosts:DevHostsHook|undefined;extraGuide:()=>string}={devHosts:undefined,extraGuide:()=>''};installDevHosts(target,service);
  const hook=target.devHosts!,id=randomUUID(),open=vi.spyOn(service.connections,'open').mockResolvedValue({state:'connected',openMs:10});
  expect(hook.legacyHost?.('bigbox')).toBe(true);
  await expect(hook.select(id,'bigbox')).rejects.toThrow(/소유자/);expect(open).not.toHaveBeenCalled();
  await service.save(owner,'bigbox',{sandboxFull:true});await hook.select(id,'bigbox');expect(await hook.selected(id)).toBe('bigbox');
  expect(hook.legacyHost?.('bigbox')).toBe(false);expect(()=>hook.sandbox(runOf('guest'),'bigbox')).toThrow(/소유자·관리자/);
  const box=hook.sandbox({...runOf('manager'),sessionId:id},'bigbox');expect(box.full).toBe(true);
  await service.save(owner,'bigbox',{sandboxFull:false});await expect(box.exec('true',undefined,2000)).rejects.toThrow(/소유자/);
  await expect(hook.selected(id)).rejects.toThrow(/소유자/);await hook.select(id,'local');expect(await hook.selected(id)).toBeUndefined();
 });
 it('refuses a host whose known_hosts key differs from what it presents now',async()=>{
  const known=hostKey(),now=hostKey();
  const fake=fakeSsh({keys:{bigbox:known}}),run=async(program:string,args:readonly string[])=>program===SSH_KEYSCAN?result(0,'192.0.2.20 ssh-ed25519 '+now.key+'\n'):fake.run(program,args);
  const service=new DevHostService({store:memoryStore(),privateDir:dir,home,env:{HOME:home},run,config:source({[home+'/.ssh/config']:config}),agent});
  expect((await service.probe(owner,'bigbox')).hostKey.state).toBe('mismatch');
  await expect(service.save(owner,'bigbox',{enabled:true,confirmFingerprint:now.fingerprint})).rejects.toThrow(/중간자/);
  await expect(service.overview({...owner,kind:'agent'})).rejects.toThrow();
 });
});

describe('who may use development computers',()=>{
 it('guests and members get neither dev_hosts nor dev_sync; owner and manager do',()=>{
  for(const role of ['guest','member'] as const)for(const tool of ['dev_hosts','dev_sync','sandbox'])expect(allowTool(policies[role],role,tool,{guestChatOnly:false}).allow).toBe(false);
  for(const role of ['owner','manager'] as const)for(const tool of ['dev_hosts','dev_sync','sandbox'])expect(allowTool(policies[role],role,tool).allow).toBe(true);
  expect(visibleTools(policies.member,'member',['dev_hosts','dev_sync','read_file'])).toEqual(['read_file']);
 });
 it('a member run cannot start a remote command even when the tool is reached',async()=>{
  const service=new DevHostService({store:memoryStore(),privateDir:'/tmp/unused',home,env:{HOME:home},run:fakeSsh({keys:{}}).run,config:source({}),agent});
  await expect(devHostsForRun(service,runOf('member')).prepare('bigbox',{command:'true'})).rejects.toThrow(/소유자·관리자/);
  await expect(devHostsForRun(service,runOf('guest')).prepare('bigbox',{command:'true'})).rejects.toBeInstanceOf(AppError);
 });
 it('the routes are the real owner\'s: agents are refused by the route policy, other principals by the owner check',async()=>{
  for(const [method,path] of [['GET','/api/dev-hosts'],['GET','/api/dev-hosts/connections'],['POST','/api/dev-hosts/:alias/probe'],['POST','/api/dev-hosts/:alias/connection'],['POST','/api/dev-hosts/:alias'],['DELETE','/api/dev-hosts/:alias']] as const)expect(agentRoutePolicy(method,path)).toBe('deny');
  const app=Fastify();app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({code:error instanceof AppError?error.code:'error'}));
  const guest:Principal={id:'guest:x',kind:'channel',permissions:[],prefixes:[]};
  const service=new DevHostService({store:memoryStore(),privateDir:'/tmp/unused',home,env:{HOME:home},run:fakeSsh({keys:{}}).run,config:source({}),agent});
  registerDevHostRoutes(app,{devHosts:service,auth:{ownerPrincipal:async()=>guest,requireOwnerMutation:async()=>guest} as never});
  expect((await app.inject({url:'/api/dev-hosts'})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:'/api/dev-hosts/bigbox/probe',payload:{}})).statusCode).toBe(403);
  await app.close();
 });
});

describe('safety rules on remote commands',()=>{
 const service=new DevHostService({store:memoryStore(),privateDir:'/tmp/unused',home,env:{HOME:home},run:fakeSsh({keys:{}}).run,config:source({}),agent});
 it('asks before a command that may write outside the work root',()=>{
  const root='/home/b/agentos-work',h='/home/b';
  expect(outsideWorkRoot('npm test',root+'/app',root,h)).toBeNull();
  expect(outsideWorkRoot('cat /etc/os-release',root,root,h)).toBeNull();
  expect(outsideWorkRoot('rm -rf build && echo done > /tmp/x',root,root,h)).toBeNull();
  expect(outsideWorkRoot('ls','/home/b',root,h)).toMatch(/밖의 폴더/);
  expect(outsideWorkRoot('rm -rf ~/code',root,root,h)).toMatch(/~\/code/);
  expect(outsideWorkRoot('echo x > /etc/hosts',root,root,h)).toMatch(/\/etc\/hosts/);
  expect(outsideWorkRoot('cp a ../../elsewhere/',root+'/app',root,h)).toMatch(/elsewhere/);
  expect(outsideWorkRoot('sudo ls',root,root,h)).toMatch(/sudo/);
 });
 it('judge names the host (default host of a child included) and only remote calls',()=>{
  const run=devHostsForRun(service,runOf('owner'));
  expect(run.judge('exec',{command:'ls'})).toBeUndefined();
  expect(run.judge('exec',{command:'ls',host:'local'})).toBeUndefined();
  expect(run.judge('exec',{command:'ls',host:'bigbox'})).toEqual({host:'bigbox'});
  expect(devHostsForRun(service,runOf('owner'),'bigbox').judge('exec',{command:'ls'})).toEqual({host:'bigbox'});
  expect(run.judge('dev_sync',{host:'bigbox',direction:'push'})).toEqual({host:'bigbox'});
  expect(run.judge('read_file',{path:'x'})).toBeUndefined();
 });
 it('deny rules, permission modes and cards see a remote exec like a local one, with the host in the summary',()=>{
  const rule:ToolRule={id:'tr-0001',tool:'exec',pattern:'rm -rf',effect:'deny',scope:'global',scopeId:null,createdAt:new Date().toISOString(),createdBy:'test',lastUsedAt:null,uses:0};
  expect(judgeCall([rule],{tool:'exec',args:{command:'rm -rf build',host:'bigbox'},root:'/w'},{readOnly:false,exfil:false}).effect).toBe('deny');
  const manual=modeCall('manual','exec',{command:'npm test',host:'bigbox'},{root:'/w'});
  expect(manual.decision).toBe('confirm');expect(manual.summary).toBe('[bigbox] npm test');
  expect(modeCall('plan','exec',{command:'ls',host:'bigbox'},{root:'/w'}).decision).toBe('hide');
  expect(taintRiskOf('exec',{command:'ls',host:'bigbox'},{root:'/w',readSecret:false})).toEqual({risk:'exec',summary:'[bigbox] ls'});
  expect(modeCall('manual','dev_sync',{host:'bigbox',direction:'push'},{root:'/w'}).decision).toBe('confirm');
 });
});

describe('prompt and tool wiring',()=>{
 it('the prompt gets one line with the number of hosts and no list; the tools wait behind tool_search',()=>{
  expect(devHostsPromptLine(0)).toBe('');
  const line=devHostsPromptLine(2);
  expect(line).toMatch(/Development computers: 2 connected — see dev_hosts/);expect(line.trim().split('\n')).toHaveLength(1);
  expect(Object.keys(optionalTools)).toEqual(expect.arrayContaining(['dev_hosts','dev_sync']));
  const service=new DevHostService({store:memoryStore(),privateDir:'/tmp/unused',home,env:{HOME:home},run:fakeSsh({keys:{}}).run,config:source({}),agent});
  (service as unknown as {registry:unknown}).registry={version:1,hosts:{bigbox:{label:'Secret Lab Box',enabled:true,workRoot:'~/agentos-work',hostKey:{type:'ssh-ed25519',key:hostKey().key,fingerprint:hostKey().fingerprint},facts:null,status:null,blocked:null,addedAt:'x',updatedAt:'x'}}};
  const target={devHosts:undefined as never,extraGuide:(_role:string)=>'base'};installDevHosts(target,service);
  const guide=target.extraGuide('main' as never);
  expect(guide).toContain('Development computers: 1 connected');expect(guide).not.toMatch(/bigbox|Secret Lab Box/);
 });
 it('exec with host runs through the dev host plan (no local shell), and keeps its schema without hosts',async()=>{
  let base='';
  try{
   base=await realpath(await mkdtemp(join(tmpdir(),'dev-hosts-exec-')));
   const audits:Record<string,unknown>[]=[];
   const dev:DevHostExec={available:true,prepare:async(host,input)=>({file:'/bin/echo',args:['remote',host,input.cwd??'(root)',input.command],env:{PATH:'/usr/bin:/bin'},cwd:'/home/b/agentos-work/'+(input.cwd??''),label:'Build server ('+host+')'}),settle:async()=>null,judge:()=>undefined,tools:()=>[]};
   const context={scope:'host' as const,root:base,protectedRoots:[],audit:async(_type:string,payload:Record<string,unknown>)=>{audits.push(payload);},devHosts:dev};
   const exec=workspaceTools(context).find(tool=>tool.name==='exec') as AgentTool;
   expect(JSON.stringify(exec.parameters)).toContain('"host"');
   const out=await exec.execute('call-1',{command:'npm test; echo $HOME',host:'bigbox',cwd:'app'},undefined);
   const textOut=(out.content[0] as {text:string}).text;
   expect(textOut).toContain('remote bigbox app npm test; echo $HOME');expect(textOut).toContain('ran on Build server (bigbox)');
   expect(out.details).toMatchObject({host:'bigbox',exitCode:0});expect(audits[0]).toMatchObject({host:'bigbox',command:'npm test; echo $HOME'});
   const plain=workspaceTools({scope:'host',root:base,protectedRoots:[],audit:async()=>{}}).find(tool=>tool.name==='exec') as AgentTool;
   expect(JSON.stringify(plain.parameters)).not.toContain('"host"');
   expect(workspaceTools(context).map(tool=>tool.name)).not.toContain('dev_sync');
  }finally{if(base)await rm(base,{recursive:true,force:true});}
 });
});
