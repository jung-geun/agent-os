import {EventEmitter} from 'node:events';
import {execFile} from 'node:child_process';
import {chmod,mkdtemp,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough,Readable} from 'node:stream';
import {promisify} from 'node:util';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {DockerEndpointInput} from '@agent-os/contracts/docker-host';
import {DockerEndpointRegistry,ownedSocket} from '../../apps/control/src/docker-endpoints.ts';
import {SshDockerEngine,TcpDockerEngine,sshDialArgs,sshEnvironment} from '../../apps/control/src/docker-engine.ts';
import {DockerHostService} from '../../apps/control/src/docker-host.ts';
import {AgentSshIdentity} from '../../apps/control/src/ssh-identity.ts';
import {sshExecArgv} from '../../apps/host-bridge/src/ssh.ts';
import type {DockerSshHosts} from '../../apps/control/src/docker-endpoints.ts';

const exec=promisify(execFile);
let directory:string;
beforeEach(async()=>{directory=await realpath(await mkdtemp(join(tmpdir(),'aos-dep-')));});
afterEach(async()=>{await rm(directory,{recursive:true,force:true});});

/** Fake host ssh: answers one HTTP exchange over stdio, or fails with ssh's stderr and exit status. */
function fakeSsh(reply:(request:string)=>{stdout?:string;stderr?:string;code:number}){
 const calls:{command:string;args:string[];options:{env:NodeJS.ProcessEnv;shell:boolean}}[]=[];
 const spawnProcess=(command:string,args:string[],options:{env:NodeJS.ProcessEnv;shell:false})=>{
  calls.push({command,args,options});
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null as number|null,signalCode:null,kill:vi.fn(()=>true)});
  let received='';child.stdin.on('data',chunk=>{
   received+=chunk;if(!received.includes('\r\n\r\n'))return;const result=reply(received);
   if(result.stderr)child.stderr.write(result.stderr);
   if(result.stdout)child.stdout.write(result.stdout);
   setImmediate(()=>{child.stdout.end();child.stderr.end();child.exitCode=result.code;child.emit('close',result.code,null);});
  });
  return child;
 };
 return {calls,spawnProcess:spawnProcess as never};
}
const http=(body:string)=>`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
async function text(stream:AsyncIterable<Uint8Array>){const chunks:Buffer[]=[];for await(const chunk of stream)chunks.push(Buffer.from(chunk));return Buffer.concat(chunks).toString();}

describe('external Docker endpoint registry',()=>{
 it('keeps TLS material in a private 0600 secret entry and never returns PEM, keys or file paths',async()=>{
  // Synthetic throwaway certificate for this test only.
  const keyPath=join(directory,'client-key.pem'),certPath=join(directory,'client-cert.pem');
  await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',certPath,'-days','1','-subj','/CN=agent-os-synthetic-docker-test']);await chmod(keyPath,0o600);
  const pemKey=await readFile(keyPath,'utf8'),pemCert=await readFile(certPath,'utf8'),registry=new DockerEndpointRegistry(join(directory,'private'));
  const inline=await registry.add({kind:'tcp',name:'remote-tls',host:'10.20.30.40',port:2376,tls:{ca:{source:'pem',pem:pemCert},cert:{source:'pem',pem:pemCert},key:{source:'pem',pem:pemKey}}});
  const paths=await registry.add({kind:'tcp',name:'remote-paths',host:'docker.example.internal',port:2376,tls:{ca:{source:'path',path:certPath},cert:{source:'path',path:certPath},key:{source:'path',path:keyPath}}});
  expect(inline).toMatchObject({kind:'tcp',tls:true,isDefault:false,target:'tcp+tls://10.20.30.40:2376'});
  const projected=JSON.stringify([inline,paths,await registry.list(),await registry.resolve(paths.id).then(value=>value.ref)]);
  const registryFile=await readFile(join(directory,'private','docker-endpoints.json'),'utf8');
  for(const secret of ['PRIVATE KEY','BEGIN CERTIFICATE',keyPath,certPath,pemKey.slice(64,128)]){expect(projected).not.toContain(secret);expect(registryFile).not.toContain(secret);}
  const secretFile=join(directory,'private','docker-endpoint-'+inline.id+'-tls');expect((await stat(secretFile)).mode&0o777).toBe(0o600);
  await chmod(keyPath,0o644);
  await expect(registry.add({kind:'tcp',name:'loose-key',host:'docker.example.internal',port:2376,tls:{ca:{source:'path',path:certPath},cert:{source:'path',path:certPath},key:{source:'path',path:keyPath}}})).rejects.toMatchObject({code:'forbidden'});
  const undecodableKey=['-----BEGIN','PRIVATE','KEY-----'].join(' ')+'\nnot-base64\n'+['-----END','PRIVATE','KEY-----'].join(' ');
  await expect(registry.add({kind:'tcp',name:'garbage',host:'10.20.30.41',port:2376,tls:{ca:{source:'pem',pem:pemCert},cert:{source:'pem',pem:pemCert},key:{source:'pem',pem:undecodableKey}}})).rejects.toMatchObject({code:'invalid_input'});
  await registry.remove(inline.id);await expect(stat(secretFile)).rejects.toMatchObject({code:'ENOENT'});
  expect((await registry.list()).endpoints.map(endpoint=>endpoint.name)).toEqual(['local','remote-paths']);
 });
 it('refuses plaintext TCP unless the host is a loopback literal and plaintext is explicitly approved',async()=>{
  const registry=new DockerEndpointRegistry(join(directory,'private'));
  for(const input of [{host:'10.0.0.5',allowPlaintextLoopback:true},{host:'127.0.0.1',allowPlaintextLoopback:false},{host:'localhost',allowPlaintextLoopback:true},{host:'docker.example.internal',allowPlaintextLoopback:true}])
   await expect(registry.add({kind:'tcp',name:'plain-'+input.host.replaceAll('.','-'),port:2375,tls:null,...input})).rejects.toMatchObject({code:'docker_endpoint_plaintext_refused',status:422});
  expect(await registry.add({kind:'tcp',name:'loopback',host:'127.0.0.1',port:2375,tls:null,allowPlaintextLoopback:true})).toMatchObject({tls:false,target:'tcp://127.0.0.1:2375'});
  expect(await registry.add({kind:'tcp',name:'loopback6',host:'::1',port:2375,tls:null,allowPlaintextLoopback:true})).toMatchObject({target:'tcp://[::1]:2375'});
  expect(()=>new TcpDockerEngine({host:'192.168.1.10',port:2375},null)).toThrow(expect.objectContaining({code:'docker_endpoint_plaintext_refused'}));
 });
 it('accepts only absolute paths that resolve to host-user-owned Unix sockets',async()=>{
  const file=join(directory,'not-a-socket');await writeFile(file,'');
  await expect(ownedSocket(file)).rejects.toMatchObject({code:'invalid_input'});await expect(ownedSocket('relative/docker.sock')).rejects.toMatchObject({code:'invalid_input'});
  await expect(ownedSocket(join(directory,'missing.sock'))).rejects.toMatchObject({code:'docker_endpoint_unreachable'});
  const socketPath=join(directory,'d.sock'),server:Server=createServer(),listening=Promise.withResolvers<void>();server.listen(socketPath,()=>listening.resolve());await listening.promise;
  try{expect(await ownedSocket(socketPath)).toBe(socketPath);expect(await new DockerEndpointRegistry(join(directory,'private')).add({kind:'unix',name:'other-engine',socketPath})).toMatchObject({kind:'unix',target:'unix://'+socketPath});}
  finally{const closed=Promise.withResolvers<void>();server.close(()=>closed.resolve());await closed.promise;}
 });
 it('rejects reserved names and option-shaped hosts at the contract boundary',()=>{
  for(const input of [{kind:'ssh',name:'local',host:'build.example.internal'},{kind:'ssh',name:'ok',host:'-oProxyCommand=sh'},{kind:'ssh',name:'has space',host:'h'},{kind:'ssh',name:'ok',user:'-l',host:'h'},{kind:'tcp',name:'ok',host:'h',port:2376,tls:null,extra:true}])
   expect(DockerEndpointInput.safeParse(input).success,JSON.stringify(input)).toBe(false);
 });
});

describe('ssh:// Docker transport',()=>{
 const target={user:'deploy',host:'build.example.internal',port:2222};
 it('uses BatchMode, strict known hosts and no forwarding, TTY, password or askpass path',()=>{
  const args=sshDialArgs(target);
  for(const option of ['BatchMode=yes','StrictHostKeyChecking=yes','PasswordAuthentication=no','KbdInteractiveAuthentication=no','ForwardAgent=no','ForwardX11=no','ClearAllForwardings=yes','PermitLocalCommand=no'])expect(args[args.indexOf(option)-1],option).toBe('-o');
  for(const forbidden of ['-A','-L','-R','-D','-X','-Y','-t','-tt','-F','-W'])expect(args).not.toContain(forbidden);
  expect(args.some(arg=>/StrictHostKeyChecking=(?:no|accept-new|ask)|askpass|ProxyCommand|LocalForward|RemoteForward|DynamicForward/i.test(arg))).toBe(false);
  expect(args.slice(args.indexOf('--'))).toEqual(['--','build.example.internal','docker','system','dial-stdio']);
  expect(args.slice(0,args.indexOf('--'))).toEqual(expect.arrayContaining(['-p','2222','-l','deploy','-T']));
  expect(()=>sshDialArgs({user:null,host:'-oProxyCommand=sh',port:null})).toThrow();
  const env=sshEnvironment({SSH_ASKPASS:'/tmp/askpass',SSH_ASKPASS_REQUIRE:'force',DISPLAY:':0',SSH_AUTH_SOCK:'/tmp/agent.sock',HOME:'/Users/owner',USER:'owner',PATH:'/tmp/evil',DOCKER_HOST:'tcp://elsewhere'});
  expect(Object.keys(env).filter(key=>/ASKPASS|DISPLAY|DOCKER_/.test(key))).toEqual([]);expect(env).toMatchObject({PATH:'/usr/bin:/bin:/usr/sbin:/sbin',SSH_AUTH_SOCK:'/tmp/agent.sock',HOME:'/Users/owner'});
 });
 it('spawns the host /usr/bin/ssh with exactly the hardened argv and environment for each connection',async()=>{
  const body=JSON.stringify({Version:'29.9.2',ApiVersion:'1.52',Os:'linux',Arch:'amd64'}),ssh=fakeSsh(request=>{expect(request.startsWith('GET /version HTTP/1.1')).toBe(true);return {stdout:http(body),code:0};});
  const response=await new SshDockerEngine(target,ssh.spawnProcess).request('GET','/version');
  expect(response.statusCode).toBe(200);expect(JSON.parse(await text(response.body))).toMatchObject({Version:'29.9.2'});
  expect(ssh.calls).toHaveLength(1);expect(ssh.calls[0]).toMatchObject({command:'/usr/bin/ssh',args:sshDialArgs(target),options:{shell:false}});
  expect(Object.keys(ssh.calls[0]!.options.env).some(key=>/ASKPASS|DISPLAY/.test(key))).toBe(false);
 });
 it('surfaces ssh failures as classified errors without echoing remote output',async()=>{
  for(const [stderr,phrase] of [['Host key verification failed.\r\n','known_hosts'],['deploy@build.example.internal: Permission denied (publickey).\r\n','암호 입력은 지원하지 않습니다']] as const){
   const ssh=fakeSsh(()=>({stderr,code:255}));
   const failure=await new SshDockerEngine(target,ssh.spawnProcess).request('GET','/version').then(()=>null,(error:unknown)=>error);
   expect(failure).toMatchObject({code:'docker_endpoint_unreachable',message:expect.stringContaining(phrase)});expect(failure instanceof Error&&failure.message).not.toContain('build.example.internal');
  }
 });
});

describe('registered SSH servers as Docker engines',()=>{
 const hostId='0b6c3d84-7c3b-4c55-9b1e-5d6f0e7a1c20';
 const config={kind:'ssh' as const,alias:'build',label:'Build',user:'deploy',host:'192.0.2.10',port:2222,source:'manual' as const,hostKey:{type:'ssh-ed25519' as const,key:'A'.repeat(68),fingerprint:'SHA256:'+'B'.repeat(43)}};
 function fakeHosts(stages:Awaited<ReturnType<DockerSshHosts['dockerProbe']>>=[{id:'ssh',state:'ok',detail:'ok'},{id:'docker',state:'ok',detail:'원격 Docker 서버 29.1.0'}]){
  return {describe:vi.fn(async(id:string)=>{if(id!==hostId)throw Object.assign(new Error('gone'),{code:'ssh_host_not_found'});return {alias:'build',user:'deploy',host:'192.0.2.10',port:2222};}),dockerDial:vi.fn(async()=>({args:['-T'],env:{}})),dockerProbe:vi.fn(async()=>stages)} satisfies DockerSshHosts;
 }
 it('dials docker system dial-stdio with stdin open, the pinned key and only the AgentOS identity',()=>{
  const args=sshExecArgv(config,'/private/pinned/build.known_hosts',['docker','system','dial-stdio'],10,{identityFile:'/private/ssh-identity/id_ed25519',stdin:true});
  expect(args).not.toContain('-n');
  for(const option of ['BatchMode=yes','StrictHostKeyChecking=yes','IdentitiesOnly=yes','IdentityFile="/private/ssh-identity/id_ed25519"','IdentityAgent=none','UserKnownHostsFile="/private/pinned/build.known_hosts"','PasswordAuthentication=no','ProxyCommand=none'])expect(args[args.indexOf(option)-1],option).toBe('-o');
  expect(args.at(-1)).toBe("'docker' 'system' 'dial-stdio'");
  // Plain agent executions keep stdin closed and use no identity override.
  const plain=sshExecArgv(config,'/private/k',['uname']);expect(plain).toContain('-n');expect(plain.some(arg=>arg.startsWith('Identit'))).toBe(false);
  expect(()=>sshExecArgv(config,'/private/k',['uname'],10,{identityFile:'/private/%h/key'})).toThrow();expect(()=>sshExecArgv(config,'/private/k',['uname'],10,{identityFile:'relative/key'})).toThrow();
 });
 it('creates AgentOS\'s own 0600 ed25519 identity once and only ever returns its public half',async()=>{
  const identity=new AgentSshIdentity(join(directory,'private'));
  expect(await identity.status()).toBeNull();await expect(identity.identityFile()).rejects.toMatchObject({code:'ssh_identity_missing'});
  const first=await identity.ensure();expect(first.created).toBe(true);
  expect(first.identity).toMatchObject({type:'ssh-ed25519',publicKey:expect.stringMatching(/^ssh-ed25519 [A-Za-z0-9+/]{68} agent-os@/),fingerprint:expect.stringMatching(/^SHA256:/)});
  const keyFile=await identity.identityFile();expect((await stat(keyFile)).mode&0o777).toBe(0o600);expect((await stat(join(directory,'private','ssh-identity'))).mode&0o777).toBe(0o700);
  expect(JSON.stringify(first)).not.toMatch(/PRIVATE KEY/);expect(await readFile(keyFile,'utf8')).toMatch(/PRIVATE KEY/);
  const again=await identity.ensure();expect(again).toMatchObject({created:false,identity:{fingerprint:first.identity.fingerprint}});
  const fresh=await identity.regenerate();expect(fresh.fingerprint).not.toBe(first.identity.fingerprint);
  await chmod(keyFile,0o644);await expect(identity.status()).rejects.toMatchObject({code:'forbidden'});
  // A private key without its .pub is a broken pair, never "absent": ensure() must not regenerate (and so destroy) it.
  await chmod(keyFile,0o600);await rm(keyFile+'.pub');const before=await readFile(keyFile,'utf8');
  await expect(identity.ensure()).rejects.toMatchObject({code:'ssh_identity_invalid'});expect(await readFile(keyFile,'utf8')).toBe(before);
 });
 it('registers a server-linked endpoint, re-resolves the dial per request and keeps legacy records readable',async()=>{
  const privateDir=join(directory,'private'),hosts=fakeHosts();
  // A registry written before server-linked endpoints existed must still parse.
  await exec('mkdir',['-p',privateDir]);await writeFile(join(privateDir,'docker-endpoints.json'),JSON.stringify({version:1,selectedId:'local',endpoints:[{id:'4f1d1b9e-2c55-4b8a-9d61-0a8f2b3c4d5e',name:'old',createdAt:new Date().toISOString(),kind:'ssh',user:'deploy',host:'old.example.internal',port:null}]}),{mode:0o600});
  const registry=new DockerEndpointRegistry(privateDir,{sshHosts:hosts});
  expect((await registry.list()).endpoints[1]).toMatchObject({name:'old',target:'ssh://deploy@old.example.internal',sshHostId:null,auth:'host-user'});
  const added=await registry.add({kind:'ssh',name:'build',sshHostId:hostId,auth:'agentos-key'});
  expect(added).toMatchObject({kind:'ssh',sshHostId:hostId,auth:'agentos-key',target:'ssh://deploy@192.0.2.10:2222 · SSH 서버 build'});
  await expect(registry.add({kind:'ssh',name:'missing',sshHostId:'9d0f4c7e-1a2b-4c3d-8e9f-0a1b2c3d4e5f'})).rejects.toBeTruthy();
  expect(await registry.probe(added.id)).toEqual([{id:'ssh',state:'ok',detail:'ok'},{id:'docker',state:'ok',detail:'원격 Docker 서버 29.1.0'}]);
  expect(hosts.dockerProbe).toHaveBeenCalledWith(hostId,'agentos-key');expect(await registry.probe('local')).toEqual([]);
  for(const input of [{kind:'ssh',name:'both',sshHostId:hostId,host:'h'},{kind:'ssh',name:'legacy-key',host:'h',auth:'agentos-key'},{kind:'ssh',name:'neither'}])expect(DockerEndpointInput.safeParse(input).success,JSON.stringify(input)).toBe(false);
 });
 it('re-prepares the ssh invocation before every request so a revoked server stops new requests',async()=>{
  const body=JSON.stringify({Version:'29.1.0'}),ssh=fakeSsh(()=>({stdout:http(body),code:0}));
  let revoked=false;const prepare=vi.fn(async()=>{if(revoked)throw Object.assign(new Error('revoked'),{code:'ssh_host_not_found'});return {args:['-T','--','build',"'docker' 'system' 'dial-stdio'"],env:{PATH:'/usr/bin'}};});
  const engine=new SshDockerEngine(prepare,ssh.spawnProcess);
  expect((await engine.request('GET','/version')).statusCode).toBe(200);expect(ssh.calls[0]).toMatchObject({command:'/usr/bin/ssh',args:['-T','--','build',"'docker' 'system' 'dial-stdio'"],options:{env:{PATH:'/usr/bin'}}});
  revoked=true;await expect(engine.request('GET','/version')).rejects.toMatchObject({code:'ssh_host_not_found'});expect(ssh.calls).toHaveLength(1);
  engine.close();
 });
 it('reports staged diagnostics and skips the API stage when the SSH stage fails',async()=>{
  const failing=fakeHosts([{id:'ssh',state:'failed',detail:'AgentOS 공개 키 인증이 거부되었습니다.'},{id:'docker',state:'skipped',detail:'SSH 단계 실패로 건너뜀'}]);
  const request=vi.fn(async()=>({statusCode:200,headers:{},body:Readable.from([Buffer.from(JSON.stringify({Version:'29.1.0',ApiVersion:'1.52',Os:'linux',Arch:'amd64'}))])}));
  const proxy={engine:{request},options:{},diskStatus:vi.fn(),reserveBytes:0} as never;
  const registry=new DockerEndpointRegistry(join(directory,'private'),{sshHosts:failing,connect:()=>({request})});
  const host=new DockerHostService(proxy,{endpoints:registry});
  const added=await host.addEndpoint({kind:'ssh',name:'build',sshHostId:hostId,auth:'agentos-key'});
  const result=await host.testEndpoint(added.id);
  expect(result).toMatchObject({ok:false,error:'AgentOS 공개 키 인증이 거부되었습니다.'});expect(result.stages.map(stage=>stage.id+':'+stage.state)).toEqual(['ssh:failed','docker:skipped','api:skipped']);expect(request).not.toHaveBeenCalled();
  failing.dockerProbe.mockResolvedValue([{id:'ssh',state:'ok',detail:'ok'},{id:'docker',state:'ok',detail:'ok'}]);
  const passed=await host.testEndpoint(added.id);expect(passed).toMatchObject({ok:true,version:'29.1.0'});expect(passed.stages.map(stage=>stage.id+':'+stage.state)).toEqual(['ssh:ok','docker:ok','api:ok']);
 });
});
