import {test} from 'vitest';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify from 'fastify';
import {hashPassword} from 'better-auth/crypto';
import {AppError,type Principal} from '@agent-os/contracts';
import {SshAlias,parseSshTarget} from '@agent-os/contracts/remote-hosts';
import {SSH_ADD,SSH_BINARY,SSH_KEYGEN,SSH_KEYSCAN,parseSshConfig,remoteCommand,runProcess,sshEnvironment,sshExecArgv,sshFailure,sshFingerprint,type ProcessResult,type SshConfigSource} from '../../apps/host-bridge/src/ssh.ts';
import {SshHostService,registerSshHostRoutes} from '../../apps/control/src/ssh-hosts.ts';
import {registerRemoteProposalRoutes,type RemoteProposalService} from '../../apps/control/src/external-agents-proposals.ts';
import {HostService} from '../../apps/control/src/host.ts';
import {ShellService,registerShellRoutes} from '../../apps/control/src/shell.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth,type AuthService} from '../../apps/control/src/auth.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {updateHostPolicy} from '../../apps/control/src/host-approval-policy.ts';
import {integrationFixture} from './fixtures.ts';

function memorySource(files:Record<string,string>,reads:string[]=[]):SshConfigSource{
 return {read:async path=>{reads.push(path);return files[path];},list:async directory=>Object.keys(files).filter(path=>path.startsWith(directory+'/')&&!path.slice(directory.length+1).includes('/')).map(path=>path.slice(directory.length+1))};
}
function publicKey(){
 const {publicKey:key}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
 return Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),key.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
}
const outcome=(code:number|null,output:string)=>({code,output,truncated:false,timedOut:false,aborted:false});
interface Call {program:string;args:string[];env:Record<string,string>;maxOutput:number;knownHosts?:string}
/** Boundary double for the OpenSSH binaries only; parsing, pinning, approval and audit logic are the real implementation. */
function fakeSsh(state:{keyscan:string;known:{code:number;output:string};g:string;exec:{code:number;output:string};hold:boolean;held?:()=>void;calls:Call[]}):typeof runProcess{
 return async(program,args,options)=>{
  const call:Call={program,args:[...args],env:options.env,maxOutput:options.maxOutput};state.calls.push(call);
  if(program===SSH_ADD)return outcome(0,'256 SHA256:'+'A'.repeat(43)+' owner@laptop (ED25519)\n');
  if(program===SSH_KEYSCAN)return outcome(0,state.keyscan);
  if(program===SSH_KEYGEN)return outcome(state.known.code,state.known.output);
  if(program===SSH_BINARY&&args[0]==='-G')return outcome(0,state.g);
  const option=args.find(value=>value.startsWith('UserKnownHostsFile='))!;call.knownHosts=await readFile(option.slice('UserKnownHostsFile='.length).replaceAll('"',''),'utf8');
  // A held run ends only through the caller's abort signal, like a long remote command killed at shutdown.
  if(state.hold){const ended=Promise.withResolvers<ProcessResult>();options.signal!.addEventListener('abort',()=>ended.resolve({...outcome(null,''),aborted:true}),{once:true});state.held?.();return ended.promise;}
  return outcome(state.exec.code,state.exec.output);
 };
}
async function sshFixture(){
 const f=await integrationFixture(),keyA=publicKey(),keyB=publicKey();
 const state={keyscan:'[192.0.2.10]:2222 ssh-ed25519 '+keyA+'\n',known:{code:1,output:''},g:'hostname 192.0.2.10\nuser deploy\nport 2222\nproxycommand none\nproxyjump none\n',exec:{code:0,output:'Linux x86_64\n'},hold:false,held:undefined as (()=>void)|undefined,calls:[] as Call[]};
 const service=new SshHostService(f.db,{privateDir:f.config.privateDir,home:'/h',env:{HOME:'/h',SSH_AUTH_SOCK:'/private/tmp/agent.sock',SSH_ASKPASS:'/usr/bin/askpass',DISPLAY:':0'},run:fakeSsh(state),config:memorySource({'/h/.ssh/config':'Host prod\n  HostName 192.0.2.10\nHost bastioned\n'}),
  // Hermetic: the fake SSH_AUTH_SOCK path does not exist, so the real locator would treat it as stale and search this machine's agents.
  agent:{locate:async()=>({socket:'/private/tmp/agent.sock',source:'env' as const,rejected:[]}),invalidate:()=>{}}});
 return {f,service,state,keyA,keyB,execCalls:()=>state.calls.filter(call=>call.program===SSH_BINARY&&call.args[0]!=='-G')};
}

test('lists ssh_config aliases through Include with caps, skipping wildcards, negations and key files',async()=>{
 const reads:string[]=[];
 const listing=await parseSshConfig(memorySource({
  '/h/.ssh/config':'Host prod staging *.example !blocked\n  HostName 192.0.2.10\nInclude conf.d/*.conf\nInclude ~/.ssh/id_ed25519\nInclude leaked\nMatch host foo\nHost bad;alias "quoted-one"\nInclude /h/.ssh/config\n',
  '/h/.ssh/conf.d/a.conf':'Host=db-1\n','/h/.ssh/conf.d/b.conf':'Host web? db-1\n# Host commented\n','/h/.ssh/conf.d/c.txt':'Host ignored\n',
  '/h/.ssh/id_ed25519':'-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n','/h/.ssh/leaked':'Host leaked-alias\n-----BEGIN OPENSSH PRIVATE KEY-----\n',
 },reads),'/h');
 assert.deepEqual(listing.aliases.map(item=>item.alias),['prod','staging','db-1','quoted-one']);
 assert.deepEqual(listing.skipped,[{pattern:'*.example',reason:'wildcard'},{pattern:'!blocked',reason:'negation'},{pattern:'web?',reason:'wildcard'},{pattern:'bad;alias',reason:'invalid'}]);
 assert.equal(reads.includes('/h/.ssh/id_ed25519'),false,'key-looking includes are never read');
 assert.equal(listing.truncated,false);assert.ok(listing.warnings.length>=2);
 const chain:Record<string,string>={'/h/.ssh/config':'Host h0\nInclude c1\n'};for(let index=1;index<=12;index++)chain['/h/.ssh/c'+index]='Host h'+index+'\nInclude c'+(index+1)+'\n';
 const deep=await parseSshConfig(memorySource(chain),'/h');
 assert.equal(deep.truncated,true);assert.equal(deep.aliases.some(item=>item.alias==='h12'),false);assert.ok(deep.aliases.length<=9);
});

test('control shutdown aborts and joins in-flight ssh runs, records them uncertain and refuses new runs',async()=>{
 const x=await sshFixture();try{
  await x.service.register(x.f.owner,{alias:'prod',confirmFingerprint:sshFingerprint(x.keyA)});
  const actor={kind:'main' as const,id:'external:'+randomUUID()},authority={actor,binding:actor.id+':'+'e'.repeat(64)+':2',assertCurrent:async()=>{}},input={alias:'prod',argv:['sleep','600']};
  const id=(await x.service.agentExec(authority,input).catch(error=>error)).details.approvalId as string;
  await x.f.db.sql`UPDATE agent_host_approvals SET state='approved',resolved_at=now(),resolved_by=${x.f.owner.id} WHERE id=${id}`;
  const held=Promise.withResolvers<void>();x.state.held=held.resolve;x.state.hold=true;
  const running=x.service.agentExec(authority,input).catch(error=>error);
  await held.promise;assert.equal(x.execCalls().length,1);
  await x.service.close();
  const ended=await running;assert.equal(ended.code,'ssh_exec_uncertain');assert.equal(ended.details.uncertainEffects,true);
  const [result]=await x.f.db.sql`SELECT payload FROM events WHERE type='ssh.exec_result' ORDER BY seq DESC LIMIT 1`;assert.equal(result!.payload.outcome,'uncertain');
  await assert.rejects(()=>x.service.agentExec(authority,input),{code:'runtime_unavailable'});assert.equal(x.execCalls().length,1);
 }finally{await x.f.close();}
});

test('rejects aliases and one-off targets that could become options or shell syntax',()=>{
 for(const alias of ['prod','db-1','web.internal'])assert.equal(SshAlias.safeParse(alias).success,true);
 for(const alias of ['-oProxyCommand=sh','prod;id','a b','$(id)','`id`','user@host','host:22','','.hidden'])assert.equal(SshAlias.safeParse(alias).success,false,alias);
 assert.deepEqual(parseSshTarget('deploy@server.example.com:2222'),{user:'deploy',host:'server.example.com',port:2222});
 assert.deepEqual(parseSshTarget('root@[2001:db8::1]:22'),{user:'root',host:'2001:db8::1',port:22});
 assert.deepEqual(parseSshTarget('ops@192.0.2.7'),{user:'ops',host:'192.0.2.7',port:22});
 for(const target of ['-oProxyCommand=sh@host','user@-oProxyCommand=sh','user@host;id','user@host:99999','user@host:22 -R','us$er@host','user@ho st','user@$(id)','host','user@'])assert.throws(()=>parseSshTarget(target),Error,target);
});

test('builds a hardened ssh argv and quotes each argv element so the remote shell sees it literally',()=>{
 const key=publicKey(),config={kind:'ssh' as const,alias:'prod',label:'Production',user:'deploy',host:'192.0.2.10',port:2222,source:'config' as const,hostKey:{type:'ssh-ed25519' as const,key,fingerprint:sshFingerprint(key)}};
 const argv=['printf','%s','a b; rm -rf /',"it's",'$(id)','`id`','line\nnext','*'],built=sshExecArgv(config,'/Users/me/Library/Application Support/AgentOS/private/ssh/kh',argv);
 assert.equal(built.at(-3),'--');assert.equal(built.at(-2),'prod');assert.equal(built.at(-1),remoteCommand(argv));
 const options=new Set(built.flatMap((value,index)=>built[index-1]==='-o'?[value]:[]));
 for(const required of ['BatchMode=yes','StrictHostKeyChecking=yes','PasswordAuthentication=no','KbdInteractiveAuthentication=no','PreferredAuthentications=publickey','ClearAllForwardings=yes','ForwardAgent=no','ForwardX11=no','ProxyCommand=none','ProxyJump=none','PermitLocalCommand=no','ControlPath=none','RequestTTY=no','UpdateHostKeys=no','GlobalKnownHostsFile=/dev/null','HostKeyAlias=agentos-prod','HostName=192.0.2.10','UserKnownHostsFile="/Users/me/Library/Application Support/AgentOS/private/ssh/kh"'])assert.ok(options.has(required),required);
 assert.equal([...options].some(value=>/accept-new|StrictHostKeyChecking=no|PasswordAuthentication=yes/i.test(value)),false);
 // Only these single-letter flags appear before the destination: no tty, stdin from /dev/null, no agent/X11 forwarding, no GSSAPI delegation.
 const flags=built.slice(0,built.indexOf('--')).filter((value,index,all)=>value.startsWith('-')&&!['-o','-l','-p'].includes(all[index-1]!));
 assert.deepEqual(new Set(flags),new Set(['-T','-n','-a','-x','-k','-o','-l','-p']));
 for(const forbidden of ['-A','-L','-R','-D','-W','-J','-M','-f','-N','-g','-X','-Y','-t'])assert.equal(built.slice(0,built.indexOf('--')).includes(forbidden),false,forbidden);
 assert.deepEqual(built.slice(built.indexOf('-l'),built.indexOf('-l')+4),['-l','deploy','-p','2222']);
 for(const path of ['relative/kh','/tmp/"quoted"','/tmp/%d/kh'])assert.throws(()=>sshExecArgv(config,path,argv));
 const shell=spawnSync('/bin/sh',['-c','printf "%s\\0" '+remoteCommand(argv)],{encoding:'utf8'});
 assert.equal(shell.status,0);assert.deepEqual(shell.stdout.split('\0').slice(0,-1),argv);
});

test('ssh environment can never prompt and only the ssh adapter receives the agent socket',()=>{
 const source={HOME:'/Users/me',SSH_AUTH_SOCK:'/private/tmp/agent.sock',SSH_ASKPASS:'/usr/bin/askpass',DISPLAY:':0',AWS_SECRET_ACCESS_KEY:'never'};
 const withAgent=sshEnvironment(true,source),without=sshEnvironment(false,source);
 assert.equal(withAgent.SSH_AUTH_SOCK,'/private/tmp/agent.sock');assert.equal(without.SSH_AUTH_SOCK,undefined);
 for(const env of [withAgent,without]){assert.equal(env.SSH_ASKPASS,undefined);assert.equal(env.DISPLAY,undefined);assert.equal(env.AWS_SECRET_ACCESS_KEY,undefined);assert.equal(env.SSH_ASKPASS_REQUIRE,'never');}
 assert.equal(sshEnvironment(true,{...source,SSH_AUTH_SOCK:'relative.sock'}).SSH_AUTH_SOCK,undefined);
 assert.equal(sshFailure(0,'anything'),undefined);assert.equal(sshFailure(1,'Permission denied'),undefined,'a remote non-zero exit is a result');
 assert.deepEqual(sshFailure(255,'@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.')?.code,'ssh_host_key_mismatch');
 assert.equal(sshFailure(255,'deploy@192.0.2.10: Permission denied (publickey).')?.code,'ssh_auth_failed');
 assert.equal(sshFailure(255,'ssh: connect to host 192.0.2.10 port 22: Connection refused')?.effects,'none');
 assert.equal(sshFailure(255,'remote script exited 255')?.effects,'unknown');
 // Remote stderr is merged into ssh's stream: a remote line that merely mentions a diagnostic phrase never proves "no effect".
 for(const output of ['deploying...\nssh: connect to host 192.0.2.10 port 22: Connection refused','Connection refused','rsync: Permission denied (13)\nPermission denied (publickey).'])assert.equal(sshFailure(255,output)?.effects,'unknown',output);
});

test('process output is capped and runaway commands are killed at their deadline',async()=>{
 const capped=await runProcess('/bin/sh',['-c','head -c 200000 /dev/zero | tr "\\0" a'],{env:sshEnvironment(false),timeoutMs:10000,maxOutput:1024});
 assert.equal(capped.code,0);assert.equal(capped.output.length,1024);assert.equal(capped.truncated,true);
 const started=Date.now(),slow=await runProcess('/bin/sh',['-c','sleep 10'],{env:sshEnvironment(false),timeoutMs:200,maxOutput:1024});
 assert.equal(slow.timedOut,true);assert.ok(Date.now()-started<5000);
});

test('registration pins only the owner-confirmed public host key and refuses any mismatch',async()=>{
 const x=await sshFixture();try{
  const owner=x.f.owner;
  await assert.rejects(()=>x.service.scan({...owner,kind:'agent'},{alias:'prod'}),{status:403});
  const scan=await x.service.scan(owner,{alias:'prod'});
  assert.deepEqual(scan,{alias:'prod',user:'deploy',host:'192.0.2.10',port:2222,source:'config',knownHosts:'absent',knownHostsName:'[192.0.2.10]:2222',keys:[{type:'ssh-ed25519',fingerprint:sshFingerprint(x.keyA),known:false}]});
  assert.equal(x.execCalls().length,0,'first contact never opens an authenticated session');
  await assert.rejects(()=>x.service.register(owner,{alias:'prod',confirmFingerprint:sshFingerprint(x.keyB)}),{code:'ssh_host_key_mismatch'});
  x.state.known={code:0,output:'[192.0.2.10]:2222 ssh-ed25519 '+x.keyB+'\n'};
  await assert.rejects(()=>x.service.register(owner,{alias:'prod',confirmFingerprint:sshFingerprint(x.keyA)}),{code:'ssh_host_key_mismatch'});
  assert.equal((await x.f.db.sql`SELECT id FROM host_resources WHERE kind='ssh'`).length,0);
  x.state.known={code:0,output:'[192.0.2.10]:2222 ssh-ed25519 '+x.keyA+'\n'};
  const host=await x.service.register(owner,{alias:'prod',label:'Production',confirmFingerprint:sshFingerprint(x.keyA)});
  assert.equal(host.hostKey.fingerprint,sshFingerprint(x.keyA));
  const [row]=await x.f.db.sql`SELECT configuration FROM host_resources WHERE id=${host.id}`;
  assert.deepEqual(Object.keys(row!.configuration).sort(),['alias','host','hostKey','kind','label','port','source','user']);
  assert.equal(JSON.stringify(row!.configuration).includes('PRIVATE'),false);
  await assert.rejects(()=>x.service.register(owner,{alias:'prod',confirmFingerprint:sshFingerprint(x.keyA)}),{code:'revision_conflict'});
  await assert.rejects(()=>x.service.scan(owner,{alias:'bastioned',target:'deploy@192.0.2.11'}),{code:'revision_conflict'});
  x.state.g='hostname 192.0.2.12\nuser deploy\nport 22\nproxyjump jump.example\n';
  await assert.rejects(()=>x.service.scan(owner,{alias:'bastioned'}),{code:'invalid_input'});
  await assert.rejects(()=>x.service.scan(owner,{alias:'not-in-config'}),{code:'not_found'});
  await assert.rejects(()=>new HostService(x.f.db,{socketPath:x.f.config.hostSocket,credential:'fixture'}).putResource(owner,undefined,{name:'smuggled',configuration:{...row!.configuration,alias:'other'}}),{code:'forbidden'});
  const overview=await x.service.overview(owner);
  assert.deepEqual(overview.agent.identities,[{bits:256,fingerprint:'SHA256:'+'A'.repeat(43),type:'ED25519'}]);
  assert.equal(JSON.stringify(overview.agent).includes('laptop'),false,'identity comments are not returned');
  assert.deepEqual(overview.config.aliases,[{alias:'prod',registered:true},{alias:'bastioned',registered:false}]);
 }finally{await x.f.close();}
});

test('connection test runs the fixed probe against the pinned key and reports a changed host key as a hard failure',async()=>{
 const x=await sshFixture();try{
  const host=await x.service.register(x.f.owner,{alias:'prod',confirmFingerprint:sshFingerprint(x.keyA)});
  const ok=await x.service.test(x.f.owner,host.id);
  assert.deepEqual({ok:ok.ok,uname:'uname' in ok?ok.uname:null},{ok:true,uname:'Linux x86_64'});
  const call=x.execCalls().at(-1)!;
  assert.equal(call.knownHosts,'agentos-prod ssh-ed25519 '+x.keyA+'\n');assert.deepEqual(call.args.slice(-3),['--','prod',remoteCommand(['uname','-sm'])]);
  assert.equal(call.env.SSH_AUTH_SOCK,'/private/tmp/agent.sock');assert.equal(call.env.SSH_ASKPASS,undefined);assert.equal(call.env.DISPLAY,undefined);
  assert.deepEqual(await readdir(join(x.f.config.privateDir,'ssh-known-hosts')),[],'single-use pin files are removed');
  x.state.exec={code:255,output:'@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.\n'};
  const changed=await x.service.test(x.f.owner,host.id);assert.equal(changed.ok,false);assert.equal('error' in changed&&changed.error.code,'ssh_host_key_mismatch');
  x.state.exec={code:255,output:'deploy@192.0.2.10: Permission denied (publickey).\n'};
  const denied=await x.service.test(x.f.owner,host.id);assert.equal('error' in denied&&denied.error?.code,'ssh_auth_failed');
 }finally{await x.f.close();}
});

test('main-agent ssh_exec needs a fresh owner approval for every exact command, even in automatic mode',async()=>{
 const x=await sshFixture();try{
  const host=await x.service.register(x.f.owner,{alias:'prod',confirmFingerprint:sshFingerprint(x.keyA)});
  await x.f.db.tx(sql=>updateHostPolicy(sql,{mode:'automatic',revision:1},x.f.owner.id));
  const actor={kind:'main' as const,id:'external:'+randomUUID()},binding=actor.id+':'+'b'.repeat(64),authority={actor,binding,assertCurrent:async()=>{}};
  const input={alias:'prod',argv:['systemctl','restart','app'],maxOutput:1024};
  const required=await x.service.agentExec(authority,input).catch(error=>error);
  assert.equal(required.code,'ssh_owner_approval_required');const approvalId=required.details.approvalId as string;assert.equal(x.execCalls().length,0);
  const [row]=await x.f.db.sql`SELECT * FROM agent_host_approvals WHERE id=${approvalId}`;
  assert.equal(row!.execution_kind,'ssh-retry');assert.equal(row!.state,'pending');assert.deepEqual(row!.body.argv,input.argv);assert.equal(row!.body.alias,'prod');assert.equal(row!.body.fingerprint,sshFingerprint(x.keyA));
  assert.equal(JSON.stringify(row!.body).includes(binding),false);assert.match(row!.binding_hash,/^[a-f0-9]{64}$/);
  assert.equal((await x.service.agentExec(authority,input).catch(error=>error)).details.approvalId,approvalId,'a repeated request reuses the pending approval');
  const approve=(id:string)=>x.f.db.sql`UPDATE agent_host_approvals SET state='approved',resolved_at=now(),resolved_by=${x.f.owner.id},policy_revision=2 WHERE id=${id}`;
  await approve(approvalId);
  // Another source credential cannot consume this approval.
  assert.equal((await x.service.agentExec({...authority,binding:actor.id+':'+'c'.repeat(64)},input).catch(error=>error)).code,'ssh_owner_approval_required');
  const result=await x.service.agentExec(authority,input);
  assert.deepEqual({exitCode:result.exitCode,output:result.output,approvalId:result.approvalId},{exitCode:0,output:'Linux x86_64\n',approvalId});
  assert.equal(x.execCalls().length,1);assert.equal(x.execCalls()[0]!.maxOutput,1024);assert.deepEqual(x.execCalls()[0]!.args.at(-1),remoteCommand(input.argv));
  assert.ok((await x.f.db.sql`SELECT consumed_at FROM agent_host_approvals WHERE id=${approvalId}`)[0]!.consumed_at);
  const events=await x.f.db.sql`SELECT type,payload FROM events WHERE type IN ('ssh.exec_started','ssh.exec_result') ORDER BY seq`;
  assert.deepEqual(events.map(event=>event.type),['ssh.exec_started','ssh.exec_result']);assert.equal(JSON.stringify(events[1]!.payload).includes('Linux'),false,'audit stores output identity, not remote output');
  const again=await x.service.agentExec(authority,input).catch(error=>error);assert.equal(again.code,'ssh_owner_approval_required');assert.notEqual(again.details.approvalId,approvalId);assert.equal(x.execCalls().length,1);
  const other=await x.service.agentExec(authority,{...input,argv:['rm','-rf','/srv/app']}).catch(error=>error);assert.notEqual(other.details.approvalId,again.details.approvalId);
  await x.f.db.sql`UPDATE agent_host_approvals SET state='denied',resolved_at=now(),resolved_by=${x.f.owner.id} WHERE id=${other.details.approvalId}`;
  assert.equal((await x.service.agentExec(authority,{...input,argv:['rm','-rf','/srv/app']}).catch(error=>error)).code,'ssh_owner_approval_denied');
  await approve(again.details.approvalId);
  await assert.rejects(()=>x.service.agentExec({...authority,assertCurrent:async()=>{throw new AppError('forbidden','source revoked',403);}},input),{code:'forbidden'});assert.equal(x.execCalls().length,1);
  const pending=await x.service.agentExec(authority,{...input,argv:['true']}).catch(error=>error);
  await x.service.remove(x.f.owner,host.id,{confirm:'prod'});
  assert.equal((await x.f.db.sql`SELECT state FROM agent_host_approvals WHERE id=${pending.details.approvalId}`)[0]!.state,'expired');
  await assert.rejects(()=>x.service.agentExec(authority,{...input,argv:['true']}),{code:'ssh_host_not_found'});
  assert.deepEqual((await x.service.agentHosts()).items,[]);
 }finally{await x.f.close();}
});

test('owner buttons approve one exact ssh retry: never scope-eligible and never replayed with owner credentials',async()=>{
 const x=await sshFixture(),app=Fastify();try{
  const password='fixture-'+randomUUID();await x.f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${randomUUID()},${x.f.ownerId},${x.f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
  const principals=new AgentPrincipalService(x.f.db,x.f.config.origin),auth=principals.wrapAuth(await createAuth(x.f.config,x.f.db));principals.install(app);
  registerShellRoutes(app,{shell:new ShellService(x.f.db),auth,origin:x.f.config.origin});registerSshHostRoutes(app,{ssh:x.service,auth});
  app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});throw error;});
  const login=await auth.handler(new Request(x.f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(x.f.config.origin).host,origin:x.f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:x.f.ownerId+'@example.invalid',password})}));assert.equal(login.status,200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),base={cookie,host:new URL(x.f.config.origin).host,origin:x.f.config.origin},session=await app.inject({url:'/api/shell/session',headers:base}),owner={...base,'x-agent-os-csrf':session.json().csrfToken};
  const host=await x.service.register(x.f.owner,{alias:'prod',confirmFingerprint:sshFingerprint(x.keyA)});
  await x.f.db.tx(sql=>updateHostPolicy(sql,{mode:'automatic',revision:1},x.f.owner.id));
  const actor={kind:'main' as const,id:'external:'+randomUUID()},authority={actor,binding:actor.id+':'+'d'.repeat(64),assertCurrent:async()=>{}},input={alias:'prod',argv:['uptime']};
  const id=(await x.service.agentExec(authority,input).catch(error=>error)).details.approvalId as string;
  const listed=(await app.inject({url:'/api/shell/approvals',headers:base})).json().items.find((item:{id:string})=>item.id===id);
  assert.equal(listed.executionKind,'ssh-retry');assert.equal(listed.scopeEligible,false);assert.deepEqual(listed.body.argv,['uptime']);
  assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:owner,payload:{decision:'scope'}})).statusCode,403);
  const credential=await principals.mint({actor,purpose:'tools'});
  assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:{authorization:'Bearer '+credential.token},payload:{decision:'approve'}})).statusCode,403);
  const approved=await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:owner,payload:{decision:'approve'}});
  assert.equal(approved.statusCode,200);assert.equal(approved.json().execution,'awaiting_agent_retry');assert.equal(x.execCalls().length,0,'approval itself never executes');
  for(const [method,url] of [['GET','/api/ssh/hosts'],['POST','/api/ssh/hosts/'+host.id+'/test'],['DELETE','/api/ssh/hosts/'+host.id]] as const){
   const response=await app.inject({method,url,headers:{authorization:'Bearer '+credential.token,host:new URL(x.f.config.origin).host},...method==='GET'?{}:{payload:{confirm:'prod'}}});
   assert.equal(response.statusCode,403,url);
  }
  assert.equal((await app.inject({method:'POST',url:'/api/ssh/hosts/'+host.id+'/test',headers:base,payload:{}})).statusCode,403,'mutations need the owner CSRF proof');
  await x.service.agentExec(authority,input);assert.equal(x.execCalls().length,1);
 }finally{await app.close();await x.f.close();}
});

test('every SSH and proposal owner route is denied to agents and refuses delegated principals',async()=>{
 const app=Fastify();const routes:string[]=[];
 app.addHook('onRoute',route=>{for(const method of Array.isArray(route.method)?route.method:[route.method])if(method!=='HEAD'){routes.push(method+' '+route.url);assert.equal(agentRoutePolicy(method,route.url),'deny',method+' '+route.url);}});
 const delegated:Principal={id:'owner:delegated',kind:'owner',delegated:true,permissions:['*'],prefixes:[]};
 const auth={ownerPrincipal:async()=>delegated,requireOwnerMutation:async()=>delegated} as unknown as AuthService;
 app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal'}}));
 registerSshHostRoutes(app,{ssh:{} as SshHostService,auth});registerRemoteProposalRoutes(app,{proposals:{} as RemoteProposalService,auth});
 try{
  await app.ready();assert.equal(routes.length,12);
  for(const [method,url] of [['GET','/api/ssh/hosts'],['POST','/api/ssh/hosts/scan'],['POST','/api/ssh/hosts'],['GET','/api/ssh/operations'],['GET','/api/ssh/identity'],['POST','/api/ssh/identity'],['POST','/api/ssh/identity/regenerate'],['POST','/api/ssh/hosts/'+randomUUID()+'/install-key'],['GET','/api/external-agents/proposals'],['POST','/api/external-agents/proposals/'+randomUUID()]] as const){
   const response=await app.inject({method,url,...method==='POST'?{payload:{}}:{}});assert.equal(response.statusCode,403,url);assert.equal(response.headers['cache-control'],'no-store');
  }
 }finally{await app.close();}
});
