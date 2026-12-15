import {test} from 'vitest';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {createServer,type Server} from 'node:net';
import {chmod,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify from 'fastify';
import {hashPassword} from 'better-auth/crypto';
import {AppError} from '@agent-os/contracts';
import {SSH_ADD,SSH_BINARY,SSH_KEYGEN,SSH_KEYSCAN,sshFingerprint,type runProcess,type SshConfigSource} from '../../apps/host-bridge/src/ssh.ts';
import {SshAgentLocator} from '../../apps/control/src/ssh-agent-socket.ts';
import {SshAgentLocator as BridgeLocator,KNOWN_AGENT_SOCKETS,sshAdapterEnvironment,describeAgentSource} from '../../apps/host-bridge/src/ssh-agent-socket.ts';
import {SshHostService,registerSshHostRoutes} from '../../apps/control/src/ssh-hosts.ts';
import {AgentSshIdentity} from '../../apps/control/src/ssh-identity.ts';
import {registerShellRoutes,ShellService} from '../../apps/control/src/shell.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {integrationFixture} from './fixtures.ts';

const outcome=(code:number|null,output='',timedOut=false)=>({code,output,truncated:false,timedOut,aborted:false});
async function listen(path:string){const server=createServer(),ready=Promise.withResolvers<void>();server.once('error',ready.reject);server.listen(path,ready.resolve);await ready.promise;return server;}
const close=(server:Server)=>new Promise<void>(resolve=>server.close(()=>resolve()));
function publicKey(){
 const {publicKey:key}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
 return Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),key.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
}
/** Short real directory (macOS caps unix socket paths at 104 bytes). */
async function scratch(){const root=await realpath(await mkdtemp('/tmp/aos-agent-'));const home=join(root,'h'),tmp=join(root,'t');await mkdir(join(home,'.ssh','agent'),{recursive:true,mode:0o700});await chmod(join(home,'.ssh','agent'),0o700);await mkdir(tmp,{recursive:true});return {root,home,tmp};}

test('ssh-agent locator: explicit env wins; otherwise launchctl, launchd listeners and ~/.ssh/agent are verified and stale agents skipped',async()=>{
 const s=await scratch(),servers:Server[]=[];
 try{
  const stale=join(s.home,'.ssh','agent','s.Stale1.agent.Old1'),live=join(s.home,'.ssh','agent','s.Live2.agent.New2');
  servers.push(await listen(stale),await listen(live));
  const probes:string[]=[];
  const run:typeof runProcess=async(program,_args,options)=>{assert.equal(program,SSH_ADD);probes.push(options.env.SSH_AUTH_SOCK!);assert.equal(options.timeoutMs,3000);return options.env.SSH_AUTH_SOCK===stale?outcome(null,'',true):outcome(1,'The agent has no identities.\n');};
  // An explicit SSH_AUTH_SOCK whose socket exists is used unchanged and never probed.
  assert.deepEqual(await new SshAgentLocator({home:s.home,env:{SSH_AUTH_SOCK:live},run,launchctl:async()=>undefined,tmpRoot:s.tmp,platform:'darwin'}).locate(),{socket:live,source:'env',rejected:[]});
  assert.equal(probes.length,0);
  // One left over from an ended login session (path gone) is reported as stale and discovery runs instead.
  const leftover=await new SshAgentLocator({home:s.home,env:{SSH_AUTH_SOCK:'/explicit/gone/agent.sock'},run,launchctl:async()=>undefined,tmpRoot:s.tmp,platform:'darwin'}).locate();
  assert.equal(leftover.source,'openssh');assert.deepEqual(leftover.rejected[0],{source:'env',path:'/explicit/gone/agent.sock',reason:'stale'});
  probes.length=0;
  // Newest ~/.ssh/agent socket first; a hung (stale) agent is reported and skipped.
  const now=Date.now();await import('node:fs/promises').then(fs=>Promise.all([fs.utimes(stale,new Date(now),new Date(now)),fs.utimes(live,new Date(now-60_000),new Date(now-60_000))]));
  const locator=new SshAgentLocator({home:s.home,env:{HOME:s.home},run,launchctl:async()=>undefined,tmpRoot:s.tmp,platform:'darwin'});
  const found=await locator.locate();
  assert.equal(found.socket,live);assert.equal(found.source,'openssh');assert.deepEqual(found.rejected,[{source:'openssh',path:stale,reason:'unresponsive'}]);
  assert.deepEqual(probes,[stale,live]);
  // Cached until invalidated.
  await locator.locate();assert.equal(probes.length,2);locator.invalidate();await locator.locate();assert.equal(probes.length,4);
  // launchd's default listener directory and `launchctl getenv` are preferred, in that order.
  const listenerDir=join(s.tmp,'com.apple.launchd.AbC123');await mkdir(listenerDir,{mode:0o700});await chmod(listenerDir,0o700);
  const listener=join(listenerDir,'Listeners');servers.push(await listen(listener));
  assert.equal((await new SshAgentLocator({home:s.home,env:{},run,launchctl:async()=>undefined,tmpRoot:s.tmp,platform:'darwin'}).locate()).source,'launchd');
  assert.deepEqual(await new SshAgentLocator({home:s.home,env:{},run,launchctl:async()=>live,tmpRoot:s.tmp,platform:'darwin'}).locate(),{socket:live,source:'launchctl',rejected:[]});
  // Non-darwin hosts skip launchd entirely.
  assert.equal((await new SshAgentLocator({home:s.home,env:{},run,launchctl:async()=>listener,tmpRoot:s.tmp,platform:'linux'}).locate()).source,'openssh');
  // A regular file, a socket in a group/world-writable directory, or a socket owned by someone else is never used.
  const fake=join(s.tmp,'com.apple.launchd.Aa0');await mkdir(fake,{mode:0o700});await chmod(fake,0o700);await writeFile(join(fake,'Listeners'),'not a socket');
  const open=join(s.tmp,'com.apple.launchd.Aa1');await mkdir(open);await chmod(open,0o777);servers.push(await listen(join(open,'Listeners')));
  const strict=await new SshAgentLocator({home:join(s.root,'none'),env:{},run,launchctl:async()=>undefined,tmpRoot:s.tmp,platform:'darwin'}).locate();
  assert.equal(strict.socket,listener);
  assert.deepEqual(strict.rejected.map(item=>[item.path,item.reason]),[[join(fake,'Listeners'),'not_socket'],[join(open,'Listeners'),'unsafe_parent']]);
  const other=await new SshAgentLocator({home:join(s.root,'none'),env:{},run,launchctl:async()=>undefined,tmpRoot:s.tmp,platform:'darwin',uid:(process.getuid?.()??0)+1}).locate();
  assert.equal(other.socket,null);assert.ok(other.rejected.some(item=>item.reason==='not_owner'));
  const files=await new SshAgentLocator({home:join(s.root,'none'),env:{},run,launchctl:async()=>join(fake,'Listeners'),tmpRoot:join(s.root,'none'),platform:'darwin'}).locate();
  assert.deepEqual(files,{socket:null,source:null,rejected:[{source:'launchctl',path:join(fake,'Listeners'),reason:'not_socket'}]});
  // Regression: current macOS (27) keeps launchd's listener in /private/var/run/com.apple.launchd.*, not /private/tmp; every root is searched in order.
  const varRun=join(s.root,'var-run'),moved=join(varRun,'com.apple.launchd.9so7p2V8');await mkdir(moved,{recursive:true,mode:0o700});await chmod(moved,0o700);
  servers.push(await listen(join(moved,'Listeners')));
  assert.deepEqual(await new SshAgentLocator({home:join(s.root,'none'),env:{},run,launchctl:async()=>undefined,tmpRoot:[join(s.root,'none'),varRun],platform:'darwin'}).locate(),{socket:join(moved,'Listeners'),source:'launchd',rejected:[]});
 }finally{await Promise.all(servers.map(close));await rm(s.root,{recursive:true,force:true});}
});

test('SSH allowlist over HTTP: discovered agent socket, known_hosts guidance, register, list, test and AgentOS key creation',async()=>{
 const s=await scratch(),f=await integrationFixture(),app=Fastify(),servers:Server[]=[];
 try{
  const socket=join(s.home,'.ssh','agent','s.Live3.agent.Abc3');servers.push(await listen(socket));
  const keyA=publicKey(),keyB=publicKey(),stale=publicKey(),calls:{program:string;args:string[];env:Record<string,string>}[]=[];
  let known={code:1,output:''};
  const run:typeof runProcess=async(program,args,options)=>{
   calls.push({program,args:[...args],env:options.env});
   if(program===SSH_ADD)return options.env.SSH_AUTH_SOCK===socket?outcome(0,'256 SHA256:'+'B'.repeat(43)+' owner@mac (ED25519)\n'):outcome(2,'Could not open a connection to your authentication agent.\n');
   if(program===SSH_KEYSCAN)return outcome(0,'192.0.2.7 ssh-ed25519 '+keyA+'\n192.0.2.7 ecdsa-sha2-nistp256 '+keyB+'\n');
   if(program===SSH_KEYGEN)return outcome(known.code,known.output);
   if(program===SSH_BINARY&&args[0]==='-G')return outcome(0,'hostname 192.0.2.7\nuser deploy\nport 22\nproxycommand none\nproxyjump none\n');
   if(program===SSH_BINARY)return outcome(0,'Linux x86_64\n');
   throw new Error('unexpected program '+program);
  };
  const source:SshConfigSource={read:async path=>path===join(s.home,'.ssh','config')?'Host node7\n  HostName 192.0.2.7\n':undefined,list:async()=>[]};
  const service=new SshHostService(f.db,{privateDir:f.config.privateDir,home:s.home,env:{HOME:s.home},run,config:source,identity:new AgentSshIdentity(f.config.privateDir),
   agent:new SshAgentLocator({home:s.home,env:{HOME:s.home},run,launchctl:async()=>undefined,tmpRoot:s.tmp,platform:'darwin'})});
  const password='fixture-'+randomUUID();await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));principals.install(app);
  registerShellRoutes(app,{shell:new ShellService(f.db),auth,origin:f.config.origin});registerSshHostRoutes(app,{ssh:service,auth});
  app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});throw error;});
  const login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));assert.equal(login.status,200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),base={cookie,host:new URL(f.config.origin).host,origin:f.config.origin};
  const csrf=(await app.inject({url:'/api/shell/session',headers:base})).json().csrfToken,owner={...base,'x-agent-os-csrf':csrf};
  const post=(url:string,payload:unknown)=>app.inject({method:'POST',url,headers:owner,payload:payload as object});

  // Control has no SSH_AUTH_SOCK: the socket under ~/.ssh/agent is found, verified and used.
  const overview=(await app.inject({url:'/api/ssh/hosts',headers:base})).json();
  assert.equal(overview.agent.state,'available');assert.equal(overview.agent.source,'openssh');assert.equal(overview.agent.socket,socket);assert.match(overview.agent.message,/SSH_AUTH_SOCK이 없어/);
  assert.deepEqual(overview.config.aliases,[{alias:'node7',registered:false}]);

  // Stale known_hosts entry: the scan explains exactly which fingerprints differ and how to remove them; registration stays refused.
  known={code:0,output:'192.0.2.7 ssh-ed25519 '+stale+'\n'};
  const mismatch=(await post('/api/ssh/hosts/scan',{alias:'node7'})).json();
  assert.equal(mismatch.knownHosts,'mismatch');assert.equal(mismatch.resolve,'ssh-keygen -R 192.0.2.7');assert.deepEqual(mismatch.knownKeys,[{type:'ssh-ed25519',fingerprint:sshFingerprint(stale)}]);
  const refused=await post('/api/ssh/hosts',{alias:'node7',confirmFingerprint:sshFingerprint(keyA)});
  assert.equal(refused.statusCode,409);assert.equal(refused.json().error.code,'ssh_host_key_mismatch');assert.match(refused.json().error.message,/ssh-keygen -R 192\.0\.2\.7/);

  // Matching known_hosts: the matching key is flagged so the form can preselect it, then register → list → test.
  known={code:0,output:'192.0.2.7 ssh-ed25519 '+keyA+'\n'};
  const scan=(await post('/api/ssh/hosts/scan',{alias:'node7'})).json();
  assert.equal(scan.knownHosts,'match');assert.deepEqual(scan.keys.map((item:{known:boolean})=>item.known),[true,false]);assert.equal(scan.resolve,undefined);
  const registered=await post('/api/ssh/hosts',{alias:'node7',label:'Node 7',confirmFingerprint:sshFingerprint(keyA)});
  assert.equal(registered.statusCode,200,registered.body);const host=registered.json();assert.equal(host.label,'Node 7');assert.equal(host.hostKey.fingerprint,sshFingerprint(keyA));
  const listed=(await app.inject({url:'/api/ssh/hosts',headers:base})).json();assert.deepEqual(listed.hosts.map((item:{alias:string})=>item.alias),['node7']);assert.equal(listed.config.aliases[0].registered,true);
  const tested=(await post('/api/ssh/hosts/'+host.id+'/test',{})).json();
  assert.equal(tested.ok,true);assert.equal(tested.uname,'Linux x86_64');assert.equal(tested.agent,'socket');
  const exec=calls.findLast(call=>call.program===SSH_BINARY&&call.args[0]!=='-G')!;assert.equal(exec.env.SSH_AUTH_SOCK,socket,'host-user runs get the discovered socket');
  assert.ok(exec.args.includes('BatchMode=yes'));

  // "AgentOS SSH 키 만들기": real ssh-keygen in the private dir, public half returned and re-readable, idempotent.
  assert.equal((await app.inject({url:'/api/ssh/identity',headers:base})).json().identity,null);
  const created=await post('/api/ssh/identity',{});assert.equal(created.statusCode,200,created.body);
  const identity=created.json().identity;assert.equal(created.json().created,true);assert.match(identity.publicKey,/^ssh-ed25519 [A-Za-z0-9+/]{68} agent-os@/);assert.match(identity.fingerprint,/^SHA256:/);
  assert.equal(JSON.stringify(created.json()).includes('PRIVATE'),false);
  assert.equal((await app.inject({url:'/api/ssh/identity',headers:base})).json().identity.publicKey,identity.publicKey);
  const again=(await post('/api/ssh/identity',{})).json();assert.equal(again.created,false);assert.equal(again.identity.fingerprint,identity.fingerprint);
  assert.equal((await readFile(identity.publicKeyPath,'utf8')).trim(),identity.publicKey);

  // Removal clears it from the list.
  assert.equal((await app.inject({method:'DELETE',url:'/api/ssh/hosts/'+host.id,headers:owner,payload:{confirm:'node7'}})).statusCode,200);
  assert.deepEqual((await app.inject({url:'/api/ssh/hosts?refresh=1',headers:base})).json().hosts,[]);
 }finally{await app.close();await Promise.all(servers.map(close));await f.close();await rm(s.root,{recursive:true,force:true});}
});

test('host bridge: the ssh adapter finds 1Password/Secretive agents and is the only child that receives SSH_AUTH_SOCK',async()=>{
 const s=await scratch(),servers:Server[]=[];
 try{
  // The control re-export and the bridge module are one implementation.
  assert.equal(SshAgentLocator,BridgeLocator);
  const run:typeof runProcess=async()=>outcome(1,'The agent has no identities.\n');
  const secretive=join(s.home,KNOWN_AGENT_SOCKETS[2]);await mkdir(join(secretive,'..'),{recursive:true,mode:0o700});await chmod(join(secretive,'..'),0o700);
  servers.push(await listen(secretive));
  const locator=new BridgeLocator({home:s.home,env:{},run,launchctl:async()=>undefined,tmpRoot:s.tmp,platform:'darwin'});
  const found=await locator.locate();
  assert.deepEqual(found,{socket:secretive,source:'known',rejected:[]});assert.match(describeAgentSource('known'),/1Password/);
  // A system agent (~/.ssh/agent) still wins over the password managers.
  const system=join(s.home,'.ssh','agent','s.Sys1.agent.Sys1');servers.push(await listen(system));
  assert.equal((await new BridgeLocator({home:s.home,env:{},run,launchctl:async()=>undefined,tmpRoot:s.tmp,platform:'darwin'}).locate()).socket,system);
  // Environment of the ssh child: minimal, with the discovered socket; bridge secrets and other variables never pass.
  const env=await sshAdapterEnvironment(locator,{HOME:s.home,AGENT_OS_TOKEN:'secret-token',OPENAI_API_KEY:'sk-secret',SSH_AUTH_SOCK:'/stale/gone.sock'});
  assert.equal(env.SSH_AUTH_SOCK,secretive);
  assert.deepEqual(Object.keys(env).sort(),['HOME','LANG','PATH','SSH_ASKPASS_REQUIRE','SSH_AUTH_SOCK','TMPDIR']);
  assert.ok(!JSON.stringify(env).includes('secret'));
  // No agent anywhere: no SSH_AUTH_SOCK at all (ssh then fails with the usual agent guidance), and a failing locator never throws.
  const none=await sshAdapterEnvironment({locate:async()=>{throw new Error('boom');}},{HOME:s.home});
  assert.ok(!('SSH_AUTH_SOCK' in none));
  // The other adapters' environment (daemon.ts) is built without the helper: assert the source keeps that split.
  const daemon=await readFile(new URL('../../apps/host-bridge/src/daemon.ts',import.meta.url),'utf8');
  assert.ok(!/SSH_AUTH_SOCK\s*:/.test(daemon));assert.match(daemon,/options\.ssh\?await sshAdapterEnvironment\(sshAgent,process\.env\):\{PATH:/);
 }finally{await Promise.all(servers.map(close));await rm(s.root,{recursive:true,force:true});}
});
