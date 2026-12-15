import {test} from 'vitest';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {z} from 'zod';
import {trustedProxy} from '../../apps/control/src/request-limits.ts';
import {hashPassword} from 'better-auth/crypto';
import {AppError} from '@agent-os/contracts';
import {hostScopeAllowed,shellScopeAllowed} from '@agent-os/contracts/host-approvals';
import {payloadHash} from '@agent-os/contracts/security';
import {hostPolicy,updateHostPolicy} from '../../apps/control/src/host-approval-policy.ts';
import {HostService,registerHostRoutes} from '../../apps/control/src/host.ts';
import {ShellService,registerShellRoutes} from '../../apps/control/src/shell.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {registerSystemMemoryRoutes,type SystemMemoryService} from '../../apps/control/src/system-memory.ts';
import {integrationFixture,seedAgent,seedRun,profile} from './fixtures.ts';
import {Tools} from '../../apps/host-bridge/src/registry.ts';
import {sshFingerprint} from '../../apps/host-bridge/src/ssh.ts';

test('manual/security/automatic have distinct conservative host authority, never arbitrary risk overrides',()=>{
 for(const mode of ['manual','security','automatic'] as const)for(const tool of ['xcode_build','xcode_test','applescript_run','browser_click','browser_fill','ssh_exec'])assert.equal(hostScopeAllowed(mode,tool),false);
 assert.equal(hostScopeAllowed('manual','browser_snapshot'),false);assert.equal(hostScopeAllowed('security','browser_snapshot'),true);assert.equal(hostScopeAllowed('security','browser_navigate'),false);assert.equal(hostScopeAllowed('automatic','browser_navigate'),true);
 assert.equal(shellScopeAllowed('POST','/api/system/memory',{action:'sync',confirmation:'SYNC_MAC_HOST'}),true);
 for(const body of [{action:'purge',confirmation:'PURGE_MAC_HOST'},{action:'sync',confirmation:'SYNC_MAC_HOST',auto:true},{}])assert.equal(shellScopeAllowed('POST','/api/system/memory',body),false);
});

test('owner modes, exact sync scope, revoke/expiry/count and risky action decisions are enforced by the central gate',async()=>{
 const f=await integrationFixture(),app=Fastify();try{
  const password='fixture-'+randomUUID();await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db)),shell=new ShellService(f.db);principals.install(app);registerShellRoutes(app,{shell,auth,origin:f.config.origin});app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});throw error;});
  let executed=0;
  // Real production HTTP/CSRF/header guards; only the native command boundary is controlled.
  const service={start:async()=>{executed++;return {accepted:true};},status:async()=>({operation:null}),close:async()=>({operation:null})} as unknown as SystemMemoryService;
  registerSystemMemoryRoutes(app,{auth,db:f.db,origin:f.config.origin,privateDir:f.config.privateDir,service});
  registerHostRoutes(app,{auth,host:new HostService(f.db,{socketPath:f.config.hostSocket,credential:'controlled-private-bridge'})});
  const refunded=Promise.withResolvers<void>();app.addHook('onResponse',async request=>{if(request.headers.host==='wrong.invalid')refunded.resolve();});
  const actor={kind:'main' as const,id:randomUUID()},credential=await principals.mint({actor,purpose:'tools'}),agent={authorization:'Bearer '+credential.token,host:new URL(f.config.origin).host},body={action:'sync',confirmation:'SYNC_MAC_HOST'};
  const login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));assert.equal(login.status,200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),base={cookie,host:new URL(f.config.origin).host,origin:f.config.origin},session=await app.inject({url:'/api/shell/session',headers:base}),owner={...base,'x-agent-os-csrf':session.json().csrfToken};
  for(const headers of [agent,{cookie:'agent-os-agent='+credential.token,host:new URL(f.config.origin).host,origin:f.config.origin}])for(const [method,url]of [['GET','/api/host/approval-policy'],['PUT','/api/host/approval-policy'],['GET','/api/host/approval-scopes'],['DELETE','/api/host/approval-scopes/'+randomUUID()],['GET','/api/approvals'],['GET','/api/host/grants'],['GET','/api/host/resources'],['GET','/api/host/operations']]as const){
   const response=await app.inject({method,url,headers,...method==='PUT'?{payload:{mode:'automatic',revision:1}}:{}});assert.equal(response.statusCode,403);assert.equal(response.json().error.code,'agent_forbidden_account_scope');
  }
  assert.equal((await app.inject({method:'PUT',url:'/api/host/approval-policy',headers:base,payload:{mode:'automatic',revision:1}})).statusCode,403);
  assert.equal((await app.inject({method:'PUT',url:'/api/host/approval-policy',headers:owner,payload:{mode:'automatic',revision:1}})).statusCode,200);
  assert.equal((await app.inject({method:'PUT',url:'/api/host/approval-policy',headers:owner,payload:{mode:'manual',revision:1}})).statusCode,409);
  const queued=await app.inject({method:'POST',url:'/api/system/memory',headers:agent,payload:body}),id=queued.json().approvalId;assert.equal(queued.statusCode,202);
  const decisions=await Promise.all([1,2].map(()=>app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:owner,payload:{decision:'scope'}})));assert.deepEqual(decisions.map(result=>result.statusCode).sort(),[202,409]);assert.equal(executed,1);
  const [scope]=await f.db.sql`SELECT * FROM agent_host_scopes`;assert.equal(scope!.remaining,10);assert.equal(scope!.input_hash,payloadHash(body));assert.ok(new Date(scope!.expires_at).getTime()-new Date(scope!.created_at).getTime()<=900000);
  const unchanged=await app.inject({method:'PUT',url:'/api/host/approval-policy',headers:owner,payload:{mode:'automatic',revision:2}});assert.equal(unchanged.statusCode,200);assert.equal(unchanged.json().revision,2);assert.equal((await f.db.sql`SELECT revoked_at FROM agent_host_scopes WHERE id=${scope!.id}`)[0]!.revoked_at,null);
  assert.equal((await app.inject({method:'POST',url:'/api/system/memory',headers:agent,payload:body})).statusCode,202);assert.equal(executed,2);
  const before=(await f.db.sql`SELECT remaining FROM agent_host_scopes WHERE id=${scope!.id}`)[0]!.remaining;
  assert.equal((await app.inject({method:'POST',url:'/api/system/memory',headers:{...agent,host:'wrong.invalid'},payload:body})).statusCode,403);await refunded.promise;
  assert.equal((await f.db.sql`SELECT remaining FROM agent_host_scopes WHERE id=${scope!.id}`)[0]!.remaining,before);assert.equal(executed,2);
  const other=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'});assert.equal((await app.inject({method:'POST',url:'/api/system/memory',headers:{authorization:'Bearer '+other.token},payload:body})).statusCode,202);
  const risky=await app.inject({method:'POST',url:'/api/system/memory',headers:agent,payload:{action:'purge',confirmation:'PURGE_MAC_HOST'}});assert.equal(risky.statusCode,202);assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+risky.json().approvalId,headers:owner,payload:{decision:'scope'}})).statusCode,403);assert.equal(executed,2);
  await f.db.sql`UPDATE agent_host_scopes SET remaining=0 WHERE id=${scope!.id}`;assert.equal((await app.inject({method:'POST',url:'/api/system/memory',headers:agent,payload:body})).statusCode,202);
  await f.db.sql`UPDATE agent_host_scopes SET remaining=10,expires_at=now()-interval '1 second' WHERE id=${scope!.id}`;assert.equal((await app.inject({method:'POST',url:'/api/system/memory',headers:agent,payload:body})).statusCode,202);
  assert.equal((await app.inject({method:'DELETE',url:'/api/host/approval-scopes/'+scope!.id,headers:owner})).statusCode,200);
  assert.equal((await app.inject({method:'PUT',url:'/api/host/approval-policy',headers:owner,payload:{mode:'manual',revision:2}})).statusCode,200);assert.equal((await app.inject({method:'POST',url:'/api/system/memory',headers:agent,payload:body})).statusCode,202);
  assert.equal(executed,2);
 }finally{await app.close();await f.close();}
});

test('bridge authorization callback accepts only direct loopback peers without forwarding headers behind the trusted proxy hop',async()=>{
 const f=await integrationFixture(),app=Fastify({trustProxy:trustedProxy}),credential='controlled-private-bridge';try{
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:error instanceof z.ZodError?422:500).send({error:{code:error instanceof AppError?error.code:'other'}}));
  const auth={ownerPrincipal:async()=>f.owner,requireOwnerMutation:async()=>f.owner};
  registerHostRoutes(app,{auth,host:new HostService(f.db,{socketPath:f.config.hostSocket,credential})});
  const call=(headers:Record<string,string>,remoteAddress?:string)=>app.inject({method:'POST',url:'/api/internal/bridge/authorize',headers:{authorization:'Bearer '+credential,...headers},payload:{},...remoteAddress?{remoteAddress}:{}});
  // A direct loopback call passes the gate and reaches input validation.
  assert.equal((await call({})).statusCode,422);
  for(const [headers,remoteAddress] of [
   [{'x-forwarded-for':'203.0.113.9','x-real-ip':'203.0.113.9'},undefined],[{'x-forwarded-for':'127.0.0.1'},undefined],[{'x-real-ip':'127.0.0.1'},undefined],[{forwarded:'for=127.0.0.1'},undefined],
   [{'x-forwarded-for':'127.0.0.1'},'192.0.2.1'],[{},'192.0.2.1'],[{},'127.0.0.2'],[{authorization:'Bearer wrong'},undefined],
  ] as Array<[Record<string,string>,string|undefined]>){const response=await call(headers,remoteAddress);assert.equal(response.statusCode,401);assert.equal(response.json().error.code,'unauthorized');}
 }finally{await app.close();await f.close();}
});

test('host bridge scopes bind exact input and revision, expire and cannot bypass manual/security modes at execution',async()=>{
 const f=await integrationFixture();try{
  const host=new HostService(f.db,{socketPath:f.config.hostSocket,credential:'fixture'});await host.initialize();
  const agent=await seedAgent(f,{profile:{...profile,permissions:['host:invoke']}}),run=await seedRun(f,agent,{state:'running'}),resource=await host.putResource(f.owner,undefined,{name:'fixture browser',configuration:{kind:'browser',endpoint:'http://127.0.0.1:1',origins:['https://example.invalid'],connectionMode:'qa-profile'}}),input={browser_id:resource!.id,target_id:'fixture'},scope={agent_id:agent.id,resource_id:resource!.id,tool_id:'browser_snapshot',input,origins:['https://example.invalid']};
  const grant=await host.createGrant(f.owner,scope);assert.equal(grant!.scope.input_hash,payloadHash(input));assert.ok(grant!.expires_at);
  await assert.rejects(()=>host.createGrant(f.owner,{...scope,tool_id:'browser_click',input:{...input,selector:'#submit'}}),{code:'forbidden'});
  await assert.rejects(()=>host.createGrant(f.owner,{...scope,expires_at:new Date(Date.now()+3600000).toISOString()}),{code:'invalid_input'});
  const id=randomUUID();await f.db.sql`INSERT INTO host_operations(id,agent_id,run_id,lease_epoch,principal_id,idempotency_key,tool_id,tool_version,input,input_hash,resource_id,grant_id,grant_revision) VALUES(${id},${agent.id},${run},1,${'agent:'+agent.id},${randomUUID()},${grant!.tool_id},${grant!.tool_version},${f.db.sql.json(input)},${payloadHash(input)},${resource!.id},${grant!.id},${grant!.revision})`;
  const invocation={operation_id:id,run_id:run,lease_epoch:1,tool_id:'browser_snapshot',input,input_hash:payloadHash(input),grant_revision:Number(grant!.revision)};assert.equal((await host.authorize(invocation)).operation_id,id);
  await assert.rejects(()=>host.authorize({...invocation,input:{...input,target_id:'different'}}),{code:'forbidden'});
  await f.db.sql`UPDATE host_grants SET expires_at=now()-interval '1 second' WHERE id=${grant!.id}`;await assert.rejects(()=>host.authorize(invocation),{code:'forbidden'});
  await f.db.sql`UPDATE host_grants SET expires_at=now()+interval '1 minute' WHERE id=${grant!.id}`;
  await f.db.tx(sql=>updateHostPolicy(sql,{mode:'manual',revision:1},f.owner.id));await assert.rejects(()=>host.authorize(invocation),{code:'forbidden'});
  await assert.rejects(()=>host.createGrant(f.owner,scope),{code:'forbidden'});
  const [retained]=await f.db.sql`SELECT revoked_at,revision FROM host_grants WHERE id=${grant!.id}`;assert.equal(retained!.revoked_at,null);assert.equal(Number(retained!.revision),Number(grant!.revision));
  assert.deepEqual(await f.db.tx(hostPolicy),{mode:'manual',revision:2});
 }finally{await f.close();}
});

test('ssh_exec stays per-request in automatic mode: no scope grant, no scope decision, exact approval only',async()=>{
 const f=await integrationFixture();try{
  const host=new HostService(f.db,{socketPath:f.config.hostSocket,credential:'fixture'});await host.initialize();
  const {publicKey}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
  const key=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),publicKey.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64');
  const configuration={kind:'ssh',alias:'prod',label:'Production',user:'deploy',host:'192.0.2.10',port:22,source:'manual',hostKey:{type:'ssh-ed25519',key,fingerprint:sshFingerprint(key)}};
  await assert.rejects(()=>host.putResource(f.owner,undefined,{name:'smuggled',configuration}),{code:'forbidden'});
  const [resource]=await f.db.sql`INSERT INTO host_resources(name,kind,configuration,content_hash,created_by) VALUES('SSH prod','ssh',${f.db.sql.json(configuration)},${payloadHash(configuration)},${f.owner.id}) RETURNING *`;
  const agent=await seedAgent(f,{profile:{...profile,permissions:['host:invoke']}}),run=await seedRun(f,agent,{state:'running'}),input={alias:'prod',argv:['systemctl','restart','app'],timeoutMs:30000,maxOutput:65536};
  await f.db.tx(sql=>updateHostPolicy(sql,{mode:'automatic',revision:1},f.owner.id));
  await assert.rejects(()=>host.createGrant(f.owner,{agent_id:agent.id,tool_id:'ssh_exec',resource_id:resource!.id,input}),{code:'forbidden'});
  const tool=Tools.find(item=>item.id==='ssh_exec')!,approvalId=randomUUID();
  await f.db.sql`INSERT INTO approvals(id,agent_id,run_id,lease_epoch,tool_id,tool_version,tool_hash,input,input_hash,resource_id,resource_revision,policy_version,expires_at) VALUES(${approvalId},${agent.id},${run},1,${tool.id},${tool.version},${tool.contentHash},${f.db.sql.json(input)},${payloadHash(input)},${resource!.id},${resource!.revision},1,now()+interval '15 minutes')`;
  await assert.rejects(()=>host.resolve(f.owner,approvalId,{decision:'scope'}),{code:'forbidden'});
  assert.equal((await f.db.sql`SELECT count(*)::int AS count FROM host_grants WHERE tool_id='ssh_exec'`)[0]!.count,0);
  assert.equal((await host.resolve(f.owner,approvalId,{decision:'once'}))!.state,'approved');
  assert.equal((await f.db.sql`SELECT count(*)::int AS count FROM host_grants WHERE tool_id='ssh_exec'`)[0]!.count,0);
  await host.revokeResource(f.owner,resource!.id);
  assert.equal((await f.db.sql`SELECT state FROM approvals WHERE id=${approvalId}`)[0]!.state,'revoked');
 }finally{await f.close();}
});
