import {test,vi} from 'vitest';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmod,lstat,link,mkdir,rmdir,symlink,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {request as httpRequest} from 'node:http';
import {createServer} from 'node:net';
import Fastify from 'fastify';
import {trustedProxy} from '../../apps/control/src/request-limits.ts';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ShellService} from '../../apps/control/src/shell.ts';
import {SystemMetricsService} from '../../apps/control/src/system-metrics.ts';
import {createStandaloneControlConnection,readStandaloneControlToken,setStandaloneControlCapabilities,revokeStandaloneControl,standaloneControlGrant,StandaloneControlService,registerStandaloneControlRoutes,standaloneControlPath,standaloneControlBodyLimit} from '../../apps/control/src/standalone-control.ts';
import {integrationFixture} from './fixtures.ts';
import {lockScheduler} from '../../apps/control/src/scheduler.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {hashPassword} from 'better-auth/crypto';
import standalonePlugin from '../../packages/openclaw-agentos-control/index.ts';
import type {AnyAgentTool,OpenClawPluginApi,OpenClawPluginServiceV2,OpenClawPluginToolContext} from 'openclaw/plugin-sdk/plugin-entry';
import {ScreenAction,ScreenReceipt} from '../../packages/contracts/src/shell-screen.ts';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createComputerMcpServer,computerMcpConfiguration,invokeComputerControl} from '../../scripts/agentos-computer-mcp.ts';
import {VzSandboxService} from '../../apps/control/src/vz-sandbox-service.ts';
import {AgentControlInput} from '../../packages/contracts/src/agent-control.ts';
import {VzAgentAction} from '../../packages/contracts/src/vz-sandbox.ts';
import {updateHostPolicy} from '../../apps/control/src/host-approval-policy.ts';
import {macosVmParameters,parseMacosVmInput} from '../../packages/openclaw-agentos-control/macos-vm.ts';
function mcpToolText(result:unknown):string{
 if(!result||typeof result!=='object'||!('content' in result)||!Array.isArray(result.content))throw new Error('MCP tool returned no content array');
 for(const item of result.content)if(item&&typeof item==='object'&&'type' in item&&item.type==='text'&&'text' in item&&typeof item.text==='string')return item.text;
 throw new Error('MCP tool returned no text block');
}

async function fixture(ttlMs=15_000,controlPort?:number){
 const f=await integrationFixture();if(controlPort!==undefined)f.config.controlPort=controlPort;
 const app=Fastify({trustProxy:trustedProxy}),shell=new ShellService(f.db,undefined,ttlMs);
 try{
  const connection=await createStandaloneControlConnection(f.store,{label:'Synthetic standalone'}),token=await readStandaloneControlToken(f.store,connection.id);
  const metrics=new SystemMetricsService(f.config,{status:async()=>({metric:null,fresh:false,reservedBytes:0})},{statfs:async()=>({bsize:4096n,blocks:1000n,bavail:500n}),hostSensors:async()=>null});
  const control=new StandaloneControlService(f.store,shell,metrics,{revokeVmActor:async actor=>{const vm=new VzSandboxService(join(f.config.privateDir,'standalone-revocation-fixture'),undefined,f.db.sql);try{await vm.revokeActor(actor);}finally{await vm.close();}}});
  app.setErrorHandler((error,_request,reply)=>{const status=error instanceof AppError?error.status:error instanceof z.ZodError?422:error&&typeof error==='object'&&'statusCode' in error&&typeof error.statusCode==='number'?error.statusCode:500;return reply.code(status).send({error:{code:error instanceof AppError?error.code:'invalid_request'}});});
  registerStandaloneControlRoutes(app,{control,controlPort:f.config.controlPort});
  return {f,app,shell,control,connection,token,headers:{host:'127.0.0.1:'+f.config.controlPort,authorization:'Bearer '+token},async close(){await app.close();shell.close();await f.close();}};
 }catch(error){await app.close();shell.close();await f.close();throw error;}
}

// SQLite serialises every transaction, so a held scheduler lock also holds the only connection: the hold starts once the
// command reaches shell admission (PostgreSQL let the started observation commit beside the advisory lock).
function holdSchedulerAtShellCommand(shell:ShellService,release:PromiseWithResolvers<void>,locked:PromiseWithResolvers<void>){
 const command=shell.command.bind(shell),hold:{held?:Promise<void>}={};
 shell.command=async(actor,input,invocation,signal)=>{
  if(!hold.held){hold.held=shell.db.tx(async sql=>{await lockScheduler(sql);locked.resolve();await release.promise;});await locked.promise;}
  return command(actor,input,invocation,signal);
 };
 return hold;
}
// node:sqlite answers without I/O: a polling loop must yield (setImmediate) or it starves the request it waits for.

test('standalone provisioning is private, idempotent, hash-only and never creates owner principals',async()=>{
 const x=await fixture();try{
  const record=await x.f.store.get('standalone-control.json');assert.ok(record);assert.equal(record.includes(x.token),false);
  assert.match(JSON.parse(record)[0].tokenHash,/^[a-f0-9]{64}$/);assert.equal((await lstat(x.connection.tokenFile)).mode&0o777,0o600);
  assert.deepEqual(await createStandaloneControlConnection(x.f.store,{id:x.connection.id}),x.connection);
  assert.equal(JSON.stringify(await x.control.status()).includes('tokenHash'),false);
  assert.equal((await x.f.db.sql`SELECT 1 FROM agent_principals`).length,0);
  const altered=JSON.parse(record);altered[0].tokenHash='a'.repeat(64);await x.f.store.set('standalone-control.json',JSON.stringify(altered));
  await assert.rejects(()=>createStandaloneControlConnection(x.f.store,{id:x.connection.id}),{code:'standalone_control_unavailable'});
 }finally{await x.close();}
});

test('standalone token verification rejects permissive modes, symlinks and hardlinks',async()=>{
 const x=await fixture();try{
  await chmod(x.connection.tokenFile,0o644);await assert.rejects(()=>readStandaloneControlToken(x.f.store,x.connection.id),{code:'forbidden'});await chmod(x.connection.tokenFile,0o600);
  const alias=join(x.f.config.privateDir,'synthetic-token-link');await link(x.connection.tokenFile,alias);
  await assert.rejects(()=>readStandaloneControlToken(x.f.store,x.connection.id),{code:'forbidden'});await unlink(alias);
  await unlink(x.connection.tokenFile);await symlink(join(x.f.config.privateDir,'standalone-control.json'),x.connection.tokenFile);
  await assert.rejects(()=>readStandaloneControlToken(x.f.store,x.connection.id));
 }finally{await x.close();}
});

test('standalone route requires direct exact-host loopback bearer and bounded structured inputs',async()=>{
 const x=await fixture();try{
  const payload={tool:'agent_os_shell',input:{action:'state'}};
  for(const headers of [{...x.headers,origin:'http://127.0.0.1:'+x.f.config.controlPort},{...x.headers,forwarded:'for=127.0.0.1'},{...x.headers,'x-forwarded-for':'127.0.0.1'},{...x.headers,'x-forwarded-for':'203.0.113.9'},{...x.headers,'x-forwarded-host':x.headers.host},{...x.headers,host:'localhost:'+x.f.config.controlPort},{...x.headers,host:'127.0.0.1:1'}])assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers,payload})).statusCode,403);
  for(const [headers,remoteAddress] of [[x.headers,'192.0.2.1'],[{...x.headers,'x-forwarded-for':'127.0.0.1'},'192.0.2.1'],[x.headers,'127.0.0.2']] as const)assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers,payload,remoteAddress})).statusCode,403);
  assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath+'?extra=1',headers:x.headers,payload})).statusCode,403);
  for(const authorization of ['',x.token,'Bearer '+'a'.repeat(43)])assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers:{...x.headers,authorization},payload})).statusCode,401);
  for(const body of [{tool:'agent_os_admin',input:{}},{tool:'agent_os_resources',input:{action:'purge'}},{...payload,actor:{kind:'owner',id:x.f.owner.id}},{tool:'agent_os_shell',input:{action:'command',kind:'exec',args:{command:'whoami'}}}])assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload:body})).statusCode,422);
  const oversized=await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload:{tool:'agent_os_shell',input:{action:'command',kind:'navigate',args:{path:'a'.repeat(standaloneControlBodyLimit)}}}});assert.equal(oversized.statusCode,413);
  const state=await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload});assert.equal(state.statusCode,200);assert.equal(state.headers['cache-control'],'no-store');assert.equal(state.json().targetId,null);
  assert.equal((await x.f.db.sql`SELECT 1 FROM shell_commands`).length,0);
 }finally{await x.close();}
});

test('standalone resource reads use metrics status while capabilities and removals take effect immediately',async()=>{
 const x=await fixture();try{
  const payload={tool:'agent_os_resources',input:{action:'summary'}};
  const response=await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload});assert.equal(response.statusCode,200);assert.equal(response.json().host.disk.totalBytes,4096000);
  const admitted=await x.control.authorize(x.headers.authorization),rows=JSON.parse((await x.f.store.get('standalone-control.json'))!);rows[0].capabilities=['shell:read'];await x.f.store.set('standalone-control.json',JSON.stringify(rows));
  assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload})).statusCode,403);
  await assert.rejects(()=>x.control.invoke(admitted,payload),{code:'forbidden'});
  await x.f.store.set('standalone-control.json','[]');assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload})).statusCode,401);
  assert.equal((await x.f.db.sql`SELECT 1 FROM agent_principals`).length,0);
 }finally{await x.close();}
});

test('standalone command waits for the real owner ACK, preserves external actor and settles once',async()=>{
 const x=await fixture();try{
  const target=randomUUID(),sent=Promise.withResolvers<string>(),seen:string[]=[];
  await x.shell.connect({id:target,kind:'owner',identity:x.f.owner.id,send:command=>{seen.push(command.id);sent.resolve(command.id);}});
  await x.shell.report('owner',x.f.owner.id,{clientId:target,focused:true,windows:[]});
  let finished=false;
  const pending=x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload:{tool:'agent_os_shell',input:{action:'command',kind:'open-app',args:{app:'resource-monitor'}}}}).then(response=>{finished=true;return response;});
  const id=await sent.promise;assert.equal(finished,false);
  const started=await x.f.db.sql`SELECT payload FROM events WHERE type='standalone.control_activity' ORDER BY seq`;assert.equal(started.length,1);assert.equal(started[0]!.payload.phase,'started');
  await assert.rejects(()=>x.shell.report('screen','not-the-owner',{clientId:target,focused:true,windows:[],ack:{id,status:'applied'}}),{code:'stale_shell_target'});
  const [before]=await x.f.db.sql`SELECT state,actor,invocation FROM shell_commands WHERE id=${id}`;assert.equal(before!.state,'pending');assert.deepEqual(before!.actor,{kind:'main',id:'external:'+x.connection.id});assert.equal(before!.invocation,null);
  assert.equal((await x.shell.report('owner',x.f.owner.id,{clientId:target,focused:true,windows:[],ack:{id,status:'applied'}})).settled,true);
  const response=await pending;assert.equal(response.statusCode,200);assert.equal(response.json().state,'applied');assert.equal(response.json().command.id,id);assert.equal(response.json().shell.targetId,target);
  assert.equal((await x.shell.report('owner',x.f.owner.id,{clientId:target,focused:true,windows:[],ack:{id,status:'rejected'}})).settled,false);
  await x.shell.connect({id:target,kind:'owner',identity:x.f.owner.id,send:command=>seen.push(command.id)});assert.deepEqual(seen,[id]);
  assert.equal((await x.f.db.sql`SELECT state FROM shell_commands WHERE id=${id}`)[0]!.state,'applied');
  const activities=await x.f.db.sql`SELECT payload FROM events WHERE type='standalone.control_activity' ORDER BY seq`;assert.deepEqual(activities.map(row=>row.payload.phase),['started','applied']);assert.equal(activities[0]!.payload.activityId,activities[1]!.payload.activityId);
 }finally{await x.close();}
});

test('standalone command reports rejected/expired ACK outcomes without replaying reconnects',async()=>{
 const x=await fixture(1000);try{
  const target=randomUUID();let dispatched=Promise.withResolvers<string>(),count=0;
  await x.shell.connect({id:target,kind:'owner',identity:x.f.owner.id,send:command=>{count++;dispatched.resolve(command.id);}});
  const payload={tool:'agent_os_shell',input:{action:'command',kind:'show-desktop'}};
  const rejected=x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload}).then(response=>response);const id=await dispatched.promise;
  await x.shell.report('owner',x.f.owner.id,{clientId:target,focused:true,windows:[],ack:{id,status:'rejected',reason:'account_route_forbidden'}});
  assert.equal((await rejected).json().state,'rejected');
  dispatched=Promise.withResolvers<string>();const expires=x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload}).then(response=>response);const expiredId=await dispatched.promise;
  const expired=await expires;assert.equal(expired.json().state,'expired');assert.equal(expired.json().reason,'ack_timeout');
  assert.equal((await x.shell.report('owner',x.f.owner.id,{clientId:target,focused:true,windows:[],ack:{id:expiredId,status:'applied'}})).settled,false);
  dispatched=Promise.withResolvers<string>();const reconnect=x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload}).then(response=>response);const reconnectId=await dispatched.promise;
  await x.shell.connect({id:target,kind:'owner',identity:x.f.owner.id,send:()=>{count++;}});
  const reconnected=await reconnect;assert.equal(reconnected.json().state,'expired');assert.equal(reconnected.json().reason,'target_reconnected');assert.equal(count,3);
  const activity=await x.f.db.sql`SELECT payload FROM events WHERE type='standalone.control_activity' ORDER BY seq`;assert.deepEqual(activity.map(row=>row.payload.phase),['started','rejected','started','expired','started','expired']);
 }finally{await x.close();}
});

test('standalone mutation refuses screen-only and stale owner targets',async()=>{
 const x=await fixture();try{
  await x.shell.connect({id:randomUUID(),kind:'screen',identity:'synthetic-screen',send:()=>assert.fail('must not dispatch to a screen principal')});
  const payload={tool:'agent_os_shell',input:{action:'command',kind:'show-desktop'}};
  assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload})).statusCode,409);
  await x.shell.connect({id:randomUUID(),kind:'owner',identity:x.f.owner.id,send:()=>assert.fail('must not dispatch a stale target')});
  assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload:{...payload,input:{...payload.input,targetId:randomUUID()}}})).statusCode,409);
  assert.equal((await x.f.db.sql`SELECT 1 FROM shell_commands`).length,0);
 }finally{await x.close();}
});

test('held scheduler lock cannot extend the standalone deadline or dispatch after timeout',async()=>{
 const x=await fixture(),release=Promise.withResolvers<void>(),locked=Promise.withResolvers<void>(),hold=holdSchedulerAtShellCommand(x.shell,release,locked);
 try{
  const target=randomUUID(),sent:string[]=[];
  await x.shell.connect({id:target,kind:'owner',identity:x.f.owner.id,send:command=>sent.push(command.id)});
  const started=Date.now(),response=await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload:{tool:'agent_os_shell',input:{action:'command',kind:'show-desktop'}}});
  assert.equal(response.statusCode,200);assert.equal(response.json().state,'uncertain');assert.equal(response.json().reason,'ack_timeout');assert.equal(Date.now()-started<17_000,true);
  // The response arrived while the scheduler hold is still open: the outcome write is recorded after its release.
  assert.deepEqual(sent,[]);release.resolve();await hold.held;
  let activity=await x.f.db.sql`SELECT payload FROM events WHERE type='standalone.control_activity' ORDER BY seq`;
  for(const settled=Date.now()+5000;activity.length<2&&Date.now()<settled;){await yieldTurn();activity=await x.f.db.sql`SELECT payload FROM events WHERE type='standalone.control_activity' ORDER BY seq`;}
  assert.deepEqual(activity.map(row=>row.payload.phase),['started','uncertain']);
  // A later acquisition joins behind the aborted command's blocked transaction.
  await x.f.db.tx(async sql=>{await lockScheduler(sql);});
  assert.deepEqual(sent,[]);assert.equal((await x.f.db.sql`SELECT 1 FROM shell_commands`).length,0);
 }finally{release.resolve();await hold.held;await x.close();}
},30_000);

test('real HTTP disconnect cancels a scheduler-blocked command before its deadline',async()=>{
 const portProbe=createServer();await new Promise<void>(resolve=>portProbe.listen(0,'127.0.0.1',resolve));const port=(portProbe.address() as {port:number}).port;await new Promise<void>((resolve,reject)=>portProbe.close(error=>error?reject(error):resolve()));
 const x=await fixture(15_000,port),release=Promise.withResolvers<void>(),locked=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>(),closed=Promise.withResolvers<void>(),hold=holdSchedulerAtShellCommand(x.shell,release,locked);
 try{
  const sent:string[]=[];await x.shell.connect({id:randomUUID(),kind:'owner',identity:x.f.owner.id,send:command=>sent.push(command.id)});
  x.app.addHook('preHandler',async(_request,reply)=>{reply.raw.once('close',()=>closed.resolve());entered.resolve();});
  await x.app.listen({host:'127.0.0.1',port});
  const payload=JSON.stringify({tool:'agent_os_shell',input:{action:'command',kind:'show-desktop'}});
  const client=httpRequest({hostname:'127.0.0.1',port,path:standaloneControlPath,method:'POST',headers:{...x.headers,'content-type':'application/json','content-length':Buffer.byteLength(payload)}},response=>response.resume());client.on('error',()=>{});client.end(payload);await entered.promise;
  let waiting=false;const deadline=Date.now()+5000;
  while(Date.now()<deadline){const[row]=await x.f.db.sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'`;if(row!.count>0){waiting=true;break;}await yieldTurn();}
  assert(waiting,'Real HTTP command must reach the held scheduler lock before cancellation');
  const disconnectedAt=Date.now();client.destroy();await closed.promise;release.resolve();await hold.held;
  await x.f.db.tx(async sql=>{await lockScheduler(sql);});
  assert(Date.now()-disconnectedAt<5000,'Disconnect must fence input before the normal 15s deadline');assert.deepEqual(sent,[]);assert.equal((await x.f.db.sql`SELECT 1 FROM shell_commands`).length,0);
 }finally{release.resolve();await hold.held;await x.close();}
},15000);

test('heartbeat observes only an authenticated source, stays bounded and never emits tool activity',async()=>{
 const x=await fixture();try{
  const unseen=(await x.control.status()).items[0]!;assert.equal(unseen.status,'unseen');assert.equal(unseen.lastSeenAt,null);assert.equal(unseen.lastActivity,null);
  const payload={tool:'agent_os_connection',input:{action:'heartbeat'}};
  const invalid=await x.app.inject({method:'POST',url:standaloneControlPath,headers:{...x.headers,authorization:'Bearer '+'a'.repeat(43)},payload});assert.equal(invalid.statusCode,401);assert.equal((await x.control.status()).items[0]!.status,'unseen');
  for(let count=0;count<3;count++)assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload})).statusCode,200);
  const status=await x.control.status(),online=status.items[0]!;assert.equal(online.status,'online');assert.ok(online.lastSeenAt);assert.equal(online.lastActivity,null);assert.match(status.eventCursor,/^\d+$/);
  const key='standalone-control-observed:'+x.connection.id;assert.equal((await x.f.db.sql`SELECT 1 FROM settings WHERE key=${key}`).length,1);assert.equal((await x.f.db.sql`SELECT 1 FROM events WHERE type='standalone.control_activity'`).length,0);
  for(const lastSeenAt of [new Date(Date.now()-46_000).toISOString(),new Date(Date.now()+60_000).toISOString()]){
   await x.f.db.sql`UPDATE settings SET value=${x.f.db.sql.json({lastSeenAt})} WHERE key=${key}`;assert.equal((await x.control.status()).items[0]!.status,'stale');
  }
  const rows=JSON.parse((await x.f.store.get('standalone-control.json'))!);rows[0].capabilities=[];await x.f.store.set('standalone-control.json',JSON.stringify(rows));
  assert.equal((await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload})).statusCode,200);
  const admitted=await x.control.authorize(x.headers.authorization);await x.f.store.set('standalone-control.json','[]');await assert.rejects(()=>x.control.invoke(admitted,payload),{code:'forbidden'});assert.deepEqual((await x.control.status()).items,[]);
 }finally{await x.close();}
});

test('explicit read and rejected command activities persist only a sanitized latest observation',async()=>{
 const x=await fixture();try{
  await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload:{tool:'agent_os_shell',input:{action:'state'}}});
  await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload:{tool:'agent_os_resources',input:{action:'summary'}}});
  const secret='PRIVATE-path-title-token-query',response=await x.app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload:{tool:'agent_os_shell',input:{action:'command',kind:'navigate',args:{path:'/settings?token='+secret,windowId:randomUUID(),title:secret}}}});assert.equal(response.statusCode,409);
  const events=await x.f.db.sql`SELECT seq,payload FROM events WHERE type='standalone.control_activity' ORDER BY seq`;
  assert.deepEqual(events.map(row=>row.payload.phase),['started','completed','started','completed','started','rejected']);
  for(const {payload} of events){assert.deepEqual(Object.keys(payload).sort(),['connectionId','label','activityId','tool','action','phase','at',...payload.kind?['kind']:[]].sort());assert.equal(JSON.stringify(payload).includes(secret),false);assert.equal(JSON.stringify(payload).includes(x.token),false);}
  const restarted=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('status must not read metrics')}),status=await restarted.status(),latest=status.items[0]!;
  assert.equal(latest.lastActivity?.phase,'rejected');assert.equal(latest.lastActivity?.kind,'navigate');assert.equal(latest.lastActivityAt,latest.lastActivity?.finishedAt);assert.equal(status.eventCursor,String(events.at(-1)!.seq));assert.equal(JSON.stringify(status).includes(secret),false);assert.equal(JSON.stringify(status).includes('tokenHash'),false);
  const [row]=await x.f.db.sql`SELECT value FROM settings WHERE key=${'standalone-control-observed:'+x.connection.id}`;
  assert.deepEqual(Object.keys(row!.value).sort(),['lastActivity','lastSeenAt']);assert.equal(JSON.stringify(row!.value).includes(secret),false);
  const startedAt=new Date(Date.now()-46_000).toISOString();await x.f.db.sql`UPDATE settings SET value=${x.f.db.sql.json({lastSeenAt:startedAt,lastActivity:{id:randomUUID(),tool:'agent_os_shell',action:'command',kind:'show-desktop',phase:'started',startedAt}})} WHERE key=${'standalone-control-observed:'+x.connection.id}`;
  assert.equal((await restarted.status()).items[0]!.lastActivity?.phase,'uncertain');
 }finally{await x.close();}
});

test('standalone connection status requires an actual owner session, not CSRF or delegated owner projection',async()=>{
 const x=await fixture(),app=Fastify();try{
  const principals=new AgentPrincipalService(x.f.db,x.f.config.origin),auth=principals.wrapAuth(await createAuth(x.f.config,x.f.db));principals.install(app);
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  registerStandaloneControlRoutes(app,{control:x.control,controlPort:x.f.config.controlPort,auth});
  assert.equal((await app.inject({method:'GET',url:'/api/standalone-control'})).statusCode,401);
  assert.equal((await app.inject({method:'GET',url:'/api/standalone-control',headers:{'x-agent-os-csrf':'not-a-session'}})).statusCode,401);
  assert.equal((await app.inject({method:'GET',url:'/api/standalone-control',headers:{authorization:x.headers.authorization}})).statusCode,401);
  for(const purpose of ['screen','tools'] as const){const grant=await principals.mint({actor:{kind:'main',id:'synthetic-main'},purpose});const response=await app.inject({method:'GET',url:'/api/standalone-control',headers:{authorization:'Bearer '+grant.token}});assert.equal(response.statusCode,403);assert.equal(response.json().error.code,'agent_forbidden_account_scope');assert.equal((await app.inject({method:'DELETE',url:'/api/standalone-control/'+x.connection.id,headers:{authorization:'Bearer '+grant.token},payload:{confirm:x.connection.label}})).statusCode,403);}
  const password='Synthetic-standalone-owner-'+randomUUID();await x.f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${x.f.ownerId},${x.f.ownerId},'credential',${await hashPassword(password)})`;
  const login=await auth.handler(new Request(x.f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(x.f.config.origin).host,origin:x.f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:x.f.ownerId+'@example.invalid',password})}));assert.equal(login.status,200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),response=await app.inject({method:'GET',url:'/api/standalone-control',headers:{cookie}});
  assert.equal(response.statusCode,200);assert.equal(response.headers['cache-control'],'no-store');assert.equal(response.json().items[0].id,x.connection.id);assert.equal(JSON.stringify(response.json()).includes(x.token),false);
  const url='/api/standalone-control/'+x.connection.id,session=await auth.handler(new Request(x.f.config.origin+'/api/owner/session',{headers:{host:new URL(x.f.config.origin).host,cookie}})),{csrfToken}=await session.json() as {csrfToken:string};
  assert.equal((await app.inject({method:'DELETE',url,headers:{cookie,origin:x.f.config.origin},payload:{confirm:x.connection.label}})).statusCode,403);
  const headers={cookie,origin:x.f.config.origin,'x-agent-os-csrf':csrfToken};
  assert.equal((await app.inject({method:'DELETE',url,headers,payload:{confirm:'different label'}})).statusCode,422);
  assert.equal((await x.control.status()).items.length,1);
  const removed=await app.inject({method:'DELETE',url,headers,payload:{confirm:x.connection.label}});
  assert.equal(removed.statusCode,200);assert.equal(removed.headers['cache-control'],'no-store');
  assert.deepEqual((await x.control.status()).items,[]);await assert.rejects(()=>x.control.authorize(x.headers.authorization),{status:401});
 }finally{await app.close();await x.close();}
});

test('credential-file removal failure keeps a visible inert row for explicit retry',async()=>{
 const x=await fixture();try{
  await unlink(x.connection.tokenFile);await mkdir(x.connection.tokenFile);
  await assert.rejects(()=>x.control.remove(x.connection.id,{confirm:x.connection.label}));
  assert.equal((await x.control.status()).items[0]!.id,x.connection.id);
  await assert.rejects(()=>x.control.authorize(x.headers.authorization),{status:401});
  await rmdir(x.connection.tokenFile);await x.control.remove(x.connection.id,{confirm:x.connection.label});
  assert.deepEqual((await x.control.status()).items,[]);
 }finally{await x.close();}
});

test('explicit stale standalone removal joins actor revocation, preserves history and never touches the host daemon',async()=>{
 const x=await fixture(),vm=new VzSandboxService(join(x.f.config.privateDir,'vm-removal-fixture'),undefined,x.f.db.sql),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 try{
  await vm.initialize();
  const sql=x.f.db.sql,golden=randomUUID(),sandbox=randomUUID(),lease=randomUUID(),otherLease=randomUUID(),actor={kind:'main' as const,id:'external:'+x.connection.id};
  const metadata={id:golden,name:'Synthetic removal lease fixture',cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3,createdAt:new Date().toISOString(),ssh:{username:'agentos',hostPublicKey:'ssh-ed25519 AAAA',port:22}};
  await sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${golden},${sql.json(metadata)})`;
  await sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) VALUES(${sandbox},${golden},${sql.json({id:sandbox,name:'Synthetic stopped removal record',goldenImage:golden,cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3})},'stopped')`;
  await sql`INSERT INTO vz_sandbox_leases(id,sandbox_id,actor,permissions,expires_at) VALUES(${lease},${sandbox},${sql.json(actor)},${sql.json(['exec','screenshot','input'])},NULL)`;
  await sql`INSERT INTO vz_sandbox_leases(id,sandbox_id,actor,permissions,expires_at) VALUES(${otherLease},${sandbox},${sql.json({kind:'main',id:'external:'+randomUUID()})},${sql.json(['exec'])},NULL)`;
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:x.connection.label,capabilities:['screen:use']});
  const key='standalone-control-observed:'+x.connection.id,lastSeenAt=new Date(Date.now()-120_000).toISOString();
  await sql`INSERT INTO settings(key,value) VALUES(${key},${sql.json({lastSeenAt})})`;
  let fail=true;
  const control=new StandaloneControlService(x.f.store,x.shell,undefined as never,{revokeVmActor:async source=>{
   assert.deepEqual(source,actor);
   if(fail)throw new AppError('operation_uncertain','Synthetic actor drain failure',503);
   await vm.revokeActor(source);entered.resolve();await release.promise;
  }});
  await assert.rejects(()=>new StandaloneControlService(x.f.store,x.shell,undefined as never).remove(x.connection.id,{confirm:x.connection.label}),{status:503});
  await assert.rejects(()=>control.remove(x.connection.id,{confirm:x.connection.label}),{status:503});
  assert.equal((await control.status()).items[0]!.status,'stale');
  assert.equal((await control.authorize(x.headers.authorization)).id,x.connection.id);
  fail=false;let removed=false;const pending=control.remove(x.connection.id,{confirm:x.connection.label}).then(()=>{removed=true;});
  await entered.promise;assert.equal(removed,false);assert.equal((await control.status()).items.length,1);
  const leases=await vm.leases(sandbox);assert.ok(leases.find(row=>row.id===lease)!.revokedAt);assert.equal(leases.find(row=>row.id===otherLease)!.revokedAt,null);
  release.resolve();await pending;
  assert.deepEqual((await control.status()).items,[]);await assert.rejects(()=>control.authorize(x.headers.authorization),{status:401});
  assert.equal((await sql`SELECT 1 FROM settings WHERE key=${key}`).length,1);
  await assert.rejects(()=>lstat(x.connection.tokenFile),{code:'ENOENT'});
 }finally{release.resolve();await vm.close();await x.close();}
});

test('official plugin heartbeat stop aborts and joins an in-flight source request',async()=>{
 const x=await fixture();try{
  let service:OpenClawPluginServiceV2|undefined;
  standalonePlugin.register({config:{},pluginConfig:{endpoint:'http://127.0.0.1:'+x.f.config.controlPort+standaloneControlPath,tokenFile:x.connection.tokenFile},registerService(value:OpenClawPluginServiceV2){service=value;},registerTool(){}} as unknown as OpenClawPluginApi);
  type Scheduler=Parameters<OpenClawPluginServiceV2['start']>[0]['scheduler'];
  const lifetime=new AbortController();let job:Parameters<Scheduler['schedule']>[0]|undefined,running:Promise<unknown>|undefined,joined=false;
  const scheduler={version:1,signal:lifetime.signal,now:Date.now,scope(){return this;},schedule(value:Parameters<Scheduler['schedule']>[0]){job=value;return {cancel(){},async stop(){await running;}};},beginClose(){lifetime.abort();},async stop(){lifetime.abort();await running;joined=true;}} satisfies Scheduler;
  const entered=Promise.withResolvers<void>();let aborted=false;
  vi.stubGlobal('fetch',async(_endpoint:URL,init:RequestInit)=>{const signal=init.signal!;entered.resolve();const stopped=Promise.withResolvers<never>();signal.addEventListener('abort',()=>{aborted=true;stopped.reject(signal.reason);},{once:true});return stopped.promise;});
  await service!.start({scheduler,config:{},stateDir:x.f.root,logger:{info(){},warn(){},error(){}}});
  running=Promise.resolve(job!.run());await entered.promise;await service!.stop!({scheduler,config:{},stateDir:x.f.root,logger:{info(){},warn(){},error(){}}});assert.equal(aborted,true);assert.equal(joined,true);
 }finally{vi.unstubAllGlobals();await x.close();}
});

test('failed reads never expose native errors and cancellation is not held behind observation writes',async()=>{
 const x=await fixture(),release=Promise.withResolvers<void>(),locked=Promise.withResolvers<void>();let held:Promise<void>|undefined;
 try{
  const admitted=await x.control.authorize(x.headers.authorization),privateError='PRIVATE-native-error-path-token';
  const failed=new StandaloneControlService(x.f.store,x.shell,{status:async()=>{throw new Error(privateError);}});
  await assert.rejects(()=>failed.invoke(admitted,{tool:'agent_os_resources',input:{action:'summary'}}),new RegExp(privateError));
  let events=await x.f.db.sql`SELECT payload FROM events WHERE type='standalone.control_activity' ORDER BY seq`;assert.deepEqual(events.map(row=>row.payload.phase),['started','failed']);assert.equal(JSON.stringify(events).includes(privateError),false);
  const key='standalone-control-observed:'+x.connection.id;
  // The target connects before the hold: under SQLite its own transaction would queue behind the held one.
  const signal=new AbortController(),sent:string[]=[];await x.shell.connect({id:randomUUID(),kind:'owner',identity:x.f.owner.id,send:command=>sent.push(command.id)});
  held=x.f.db.tx(async sql=>{await sql`SELECT 1 FROM settings WHERE key=${key} FOR UPDATE`;locked.resolve();await release.promise;});await locked.promise;
  const pending=x.control.invoke(admitted,{tool:'agent_os_shell',input:{action:'command',kind:'show-desktop'}},signal.signal),rejected=assert.rejects(()=>pending,{name:'AbortError'});
  let waiting=false;const deadline=Date.now()+5000;
  while(Date.now()<deadline){const[row]=await x.f.db.sql`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event='transactionid'`;if(row!.count>0){waiting=true;break;}await yieldTurn();}
  assert(waiting,'Activity write must reach the held observation row before cancellation');const at=Date.now();signal.abort();await rejected;assert(Date.now()-at<1000,'Cancellation must not await the held observation write');assert.deepEqual(sent,[]);
  release.resolve();await held;
  const settledDeadline=Date.now()+5000;
  do{events=await x.f.db.sql`SELECT payload FROM events WHERE type='standalone.control_activity' ORDER BY seq`;if(events.length<4)await yieldTurn();}while(events.length<4&&Date.now()<settledDeadline);
  assert.deepEqual(events.map(row=>row.payload.phase),['started','failed','started','cancelled']);assert.deepEqual(sent,[]);assert.equal((await x.f.db.sql`SELECT 1 FROM shell_commands`).length,0);
 }finally{release.resolve();await held;await x.close();}
});

test('computer access requires explicit scope grant, preserves credentials and records no image or input data',async()=>{
 const x=await fixture();try{
  let calls=0;const privateData='PRIVATE-computer-typed-text-and-image',frame={frameId:randomUUID(),width:1280,height:720,desktopId:randomUUID(),generation:1,controlEpoch:1};
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics request expected')},{computer:async(authority,input,signal)=>{
   calls++;assert.equal(authority.connectionId,x.connection.id);signal?.throwIfAborted();await authority.assertCurrent();
   const action=ScreenAction.parse(input);return {frame,image:{data:privateData,mimeType:'image/png' as const},receipt:ScreenReceipt.parse({id:randomUUID(),action:action.action,sourceFrameId:action.action==='screenshot'?null:action.frameId,frameId:frame.frameId,desktopId:frame.desktopId,generation:frame.generation,controlEpoch:frame.controlEpoch,completedAt:new Date().toISOString(),outcome:'dispatched'})};
  }});
  const admitted=await control.authorize(x.headers.authorization);assert.deepEqual(x.connection.capabilities,['shell:read','shell:command','resources:read']);
  await assert.rejects(()=>control.invoke(admitted,{tool:'agent_os_screen',input:{action:'screenshot'}}),{code:'forbidden'});assert.equal(calls,0);
  assert.equal((await createStandaloneControlConnection(x.f.store,{id:x.connection.id})).capabilities.includes('screen:use'),false);
  const granted=await createStandaloneControlConnection(x.f.store,{id:x.connection.id,computer:true});assert.deepEqual(granted.capabilities,['shell:read','shell:command','resources:read','screen:use']);assert.equal(granted.tokenFile,x.connection.tokenFile);assert.equal(await readStandaloneControlToken(x.f.store,x.connection.id),x.token);
  assert.deepEqual(await createStandaloneControlConnection(x.f.store,{id:x.connection.id,computer:true}),granted);assert.deepEqual(await createStandaloneControlConnection(x.f.store,{id:x.connection.id}),granted);
  await control.invoke(admitted,{tool:'agent_os_screen',input:{action:'screenshot'}});await control.invoke(admitted,{tool:'agent_os_screen',input:{action:'type',frameId:frame.frameId,text:privateData}});
  assert.equal(calls,2);
  const events=await x.f.db.sql`SELECT payload FROM events WHERE type='standalone.control_activity' ORDER BY seq`;assert.deepEqual(events.map(row=>row.payload.phase),['started','rejected','started','completed','started','dispatched']);
  assert.equal(JSON.stringify(events).includes(privateData),false);assert.equal(JSON.stringify(events).includes(frame.frameId),false);
  const status=await control.status();assert.equal(status.items[0]!.lastActivity?.tool,'agent_os_screen');assert.equal(status.items[0]!.lastActivity?.action,'type');assert.equal(status.items[0]!.lastActivity?.phase,'dispatched');assert.equal(JSON.stringify(status).includes(privateData),false);
  const separate=await createStandaloneControlConnection(x.f.store,{computer:true});assert.equal(separate.capabilities.includes('screen:use'),true);
 }finally{await x.close();}
},30_000);

test('computer callback authorization rechecks capability revocation at the real input boundary',async()=>{
 const x=await fixture();try{
  await createStandaloneControlConnection(x.f.store,{id:x.connection.id,computer:true});
  let reached=0;
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics request expected')},{computer:async(authority)=>{
   await authority.assertCurrent();reached++;
   const rows=JSON.parse((await x.f.store.get('standalone-control.json'))!);rows[0].capabilities=rows[0].capabilities.filter((value:string)=>value!=='screen:use');await x.f.store.set('standalone-control.json',JSON.stringify(rows));
   await authority.assertCurrent();return assert.fail('A revoked source must not dispatch or return a frame');
  }});
  const admitted=await control.authorize(x.headers.authorization);await assert.rejects(()=>control.invoke(admitted,{tool:'agent_os_screen',input:{action:'screenshot'}}),{code:'forbidden'});assert.equal(reached,1);assert.equal((await control.status()).items[0]!.lastActivity?.phase,'rejected');
  const missing=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics request expected')});await createStandaloneControlConnection(x.f.store,{id:x.connection.id,computer:true});await assert.rejects(()=>missing.invoke(admitted,{tool:'agent_os_screen',input:{action:'screenshot'}}),{code:'standalone_control_unavailable'});
 }finally{await x.close();}
});

const consumerPrivate='PRIVATE-typed-text-image-native-stack-token';
const consumerInput={action:'type',frameId:randomUUID(),text:consumerPrivate};
const consumerRefusals=[
 {status:403,code:'screen_owner_approval_required',retryable:false,action:consumerInput,outcome:'rejected'},
 {status:409,code:'screen_source_conflict',retryable:true,action:consumerInput,outcome:'rejected'},
 {status:409,code:'screen_stale_frame',retryable:false,action:consumerInput,outcome:'rejected'},
 {status:503,code:'service_unavailable',retryable:true,action:{action:'screenshot'},outcome:'rejected'},
 {status:503,code:'service_unavailable',retryable:false,action:consumerInput,outcome:'uncertain'},
 {status:403,code:'forbidden',retryable:false,action:consumerInput,outcome:'uncertain'},
 {status:503,code:'operation_uncertain',retryable:true,action:consumerInput,outcome:'uncertain'},
 {status:500,code:'internal_error',retryable:false,action:consumerInput,outcome:'uncertain'},
 {status:422,code:'invalid_input',retryable:false,action:consumerInput,outcome:'uncertain'},
 {status:422,code:'invalid_input',retryable:false,action:{action:'screenshot'},outcome:'rejected'},
 {status:403,code:consumerPrivate,retryable:false,action:consumerInput,outcome:'uncertain'},
 {status:403,code:'forbidden',retryable:'not-a-boolean',action:consumerInput,outcome:'uncertain'},
] as const;
function consumerFailure(result:unknown,expected:{code:string;retryable:boolean;outcome:string}){
 assert(result!==null&&typeof result==='object'&&'content'in result&&'isError'in result);
 assert.equal(result.isError,true);assert(Array.isArray(result.content));assert.equal(result.content.length,1);
 const text=result.content[0] as {type:string;text:string};assert.equal(text.type,'text');
 const failure=JSON.parse(text.text);assert.deepEqual(Object.keys(failure).sort(),['error','outcome']);assert.deepEqual(Object.keys(failure.error).sort(),['code','message','retryable']);
 assert.equal(failure.outcome,expected.outcome);assert.equal(failure.error.code,expected.code);assert.equal(failure.error.retryable,expected.retryable);
 assert.equal(JSON.stringify(result).includes(consumerPrivate),false);return failure;
}
function consumerResponse(value:typeof consumerRefusals[number]){
 return Response.json({error:{code:value.code,retryable:value.retryable,message:consumerPrivate,details:{text:consumerPrivate,image:consumerPrivate,stack:consumerPrivate}}},{status:value.status});
}
function consumerExpected(value:typeof consumerRefusals[number]){
 const valid=value.code!==consumerPrivate&&typeof value.retryable==='boolean';
 return {code:valid?value.code:'control_request_uncertain',retryable:valid?value.retryable as boolean:false,outcome:value.outcome};
}
function pluginConsumer(tokenFile:string,controlPort:number,name='agent_os_screen'){
 let factory:{create(ctx:OpenClawPluginToolContext<2>):AnyAgentTool[]|null}|undefined;
 standalonePlugin.register({config:{},pluginConfig:{endpoint:'http://127.0.0.1:'+controlPort+standaloneControlPath,tokenFile},registerService(){},registerTool(value:unknown){factory=value as typeof factory;}} as unknown as OpenClawPluginApi);
 return factory!.create({agentId:'main',assertInvocationCurrent(){}} as OpenClawPluginToolContext<2>)!.find(tool=>tool.name===name)!;
}

test('standalone plugin exposes bounded rejected versus uncertain AppError results without native throws or retries',async()=>{
 const x=await fixture();try{
  const tool=pluginConsumer(x.connection.tokenFile,x.f.config.controlPort),fetch=vi.fn();vi.stubGlobal('fetch',fetch);
  for(const value of consumerRefusals){
   fetch.mockResolvedValueOnce(consumerResponse(value));
   const result=await tool.execute(randomUUID(),value.action),failure=consumerFailure(result,consumerExpected(value));
   assert.deepEqual(result.details,failure);
  }
  for(const name of ['Error','TimeoutError','AbortError']){
   const error=new Error(consumerPrivate);error.name=name;fetch.mockRejectedValueOnce(error);
   consumerFailure(await tool.execute(randomUUID(),consumerInput),{code:'control_request_uncertain',retryable:false,outcome:'uncertain'});
  }
  for(const response of [new Response(consumerPrivate,{status:403}),Response.json({error:{code:'screen_source_conflict',retryable:false,details:consumerPrivate.repeat(1024)}},{status:409})]){
   fetch.mockResolvedValueOnce(response);consumerFailure(await tool.execute(randomUUID(),consumerInput),{code:'control_request_uncertain',retryable:false,outcome:'uncertain'});
  }
  assert.equal(fetch.mock.calls.length,consumerRefusals.length+5);
 }finally{vi.unstubAllGlobals();await x.close();}
});

test('standalone caller cancellation fences the pending native result without exposing its reason',async()=>{
 const x=await fixture(),caller=new AbortController(),entered=Promise.withResolvers<void>();try{
  const tool=pluginConsumer(x.connection.tokenFile,x.f.config.controlPort);
  vi.stubGlobal('fetch',async(_endpoint:URL,init:RequestInit)=>{
   const signal=init.signal!,stopped=Promise.withResolvers<Response>();entered.resolve();
   signal.addEventListener('abort',()=>stopped.reject(signal.reason),{once:true});return await stopped.promise;
  });
  const pending=tool.execute(randomUUID(),consumerInput,caller.signal),rejected=assert.rejects(()=>pending,error=>{
   assert(error instanceof DOMException);assert.equal(error.name,'AbortError');assert.match(error.message,/outcome may be uncertain/);assert.equal(error.message.includes(consumerPrivate),false);return true;
  });
  await entered.promise;caller.abort(new Error(consumerPrivate));await rejected;
 }finally{vi.unstubAllGlobals();await x.close();}
});

test('registered MCP consumer receives the same bounded refusal envelope and uncertain transport outcomes',async()=>{
 const endpoint=new URL('http://127.0.0.1:1'+standaloneControlPath),client=new Client({name:'synthetic-consumer',version:'1.0.0'}),server=createComputerMcpServer((tool,input,signal)=>invokeComputerControl(endpoint,'synthetic-private-token',tool,input,signal));
 const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair(),fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 try{
  await server.connect(serverTransport);await client.connect(clientTransport);
  for(const value of consumerRefusals){
   fetch.mockResolvedValueOnce(consumerResponse(value));
   const result=await client.callTool({name:'agent_os_screen',arguments:value.action}),failure=consumerFailure(result,consumerExpected(value));
   assert.deepEqual(result.structuredContent,failure);
  }
  for(const name of ['Error','TimeoutError','AbortError']){
   const error=new Error(consumerPrivate);error.name=name;fetch.mockRejectedValueOnce(error);
   consumerFailure(await client.callTool({name:'agent_os_screen',arguments:consumerInput}),{code:'control_request_uncertain',retryable:false,outcome:'uncertain'});
  }
  for(const response of [new Response(consumerPrivate,{status:403}),Response.json({error:{code:'screen_source_conflict',retryable:false,details:consumerPrivate.repeat(1024)}},{status:409})]){
   fetch.mockResolvedValueOnce(response);consumerFailure(await client.callTool({name:'agent_os_screen',arguments:consumerInput}),{code:'control_request_uncertain',retryable:false,outcome:'uncertain'});
  }
  assert.equal(fetch.mock.calls.length,consumerRefusals.length+5);
 }finally{await client.close();await server.close();vi.unstubAllGlobals();}
});

test('consumer keeps forbidden revocation uncertain after a real external input authorization boundary',async()=>{
 const x=await fixture();try{
  await createStandaloneControlConnection(x.f.store,{id:x.connection.id,computer:true});
  const driver={command:vi.fn(async()=>{
   const rows=JSON.parse((await x.f.store.get('standalone-control.json'))!);rows[0].capabilities=rows[0].capabilities.filter((capability:string)=>capability!=='screen:use');await x.f.store.set('standalone-control.json',JSON.stringify(rows));
  })};
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')},{computer:async authority=>{
   await driver.command();await authority.assertCurrent();return assert.fail('Revoked authority cannot produce a successful receipt');
  }});
  const admitted=await control.authorize(x.headers.authorization),tool=pluginConsumer(x.connection.tokenFile,x.f.config.controlPort);
  vi.stubGlobal('fetch',async()=>{
   try{await control.invoke(admitted,{tool:'agent_os_screen',input:consumerInput});return assert.fail('Revoked source must fail');}
   catch(error){assert(error instanceof AppError);return Response.json({error:{code:error.code,retryable:error.retryable,message:consumerPrivate}},{status:error.status});}
  });
  consumerFailure(await tool.execute(randomUUID(),consumerInput),{code:'forbidden',retryable:false,outcome:'uncertain'});assert.equal(driver.command.mock.calls.length,1);
 }finally{vi.unstubAllGlobals();await x.close();}
});

test('VM contract limits lifecycle to assigned leases and rejects actor injection and host administration',()=>{
 assert.deepEqual(AgentControlInput.parse({capabilities:['shell:read','shell:command','resources:read','screen:use','vm:use']}).capabilities.at(-1),'vm:use');
 for(const action of ['create','delete','approve','renew','takeover','release'])assert.equal(VzAgentAction.safeParse({action,id:randomUUID(),leaseId:randomUUID()}).success,false);
 for(const action of ['start','stop','restart']){
  assert.equal(VzAgentAction.safeParse({action,id:randomUUID()}).success,false);
  assert.equal(VzAgentAction.safeParse({action,id:randomUUID(),leaseId:randomUUID()}).success,true);
 }
 assert.equal(VzAgentAction.safeParse({action:'list',actor:{kind:'main',id:'someone-else'}}).success,false);
 assert.equal(VzAgentAction.safeParse({action:'exec',id:randomUUID(),command:'whoami'}).success,false);
 assert.equal(VzAgentAction.safeParse({action:'input',id:randomUUID(),leaseId:randomUUID(),input:{kind:'exec',command:'whoami'}}).success,false);
});

test('external VM tool reaches real lease authorization with connection-bound actor and no human projection',async()=>{
 const x=await fixture(),vm=new VzSandboxService(join(x.f.config.privateDir,'vm-tool-fixture'),undefined,x.f.db.sql),app=Fastify();
 vm.validateActor=async actor=>{
  const grant=actor.kind==='main'&&actor.id==='external:'+x.connection.id?await standaloneControlGrant(x.f.store,x.connection.id):undefined;
  if(!grant?.capabilities.includes('vm:use'))throw new AppError('forbidden','Current registered vm:use source required',403);
 };
 try{
  await vm.initialize();
  const sql=x.f.db.sql,golden=randomUUID(),approved=randomUUID(),sibling=randomUUID(),foreign=randomUUID(),leaseId=randomUUID();
  const metadata={id:golden,name:'Synthetic lease-test metadata, no native VM',cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3,createdAt:new Date().toISOString(),ssh:{username:'agentos',hostPublicKey:'ssh-ed25519 AAAA',port:22}};
  await sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${golden},${sql.json(metadata)})`;
  for(const id of [approved,sibling])await sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) VALUES(${id},${golden},${sql.json({id,name:'Synthetic stopped record',goldenImage:golden,cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3})},'stopped')`;
  const actor={kind:'main' as const,id:'external:'+x.connection.id};
  await sql`INSERT INTO vz_sandbox_leases(id,sandbox_id,actor,permissions,expires_at) VALUES(${leaseId},${approved},${sql.json(actor)},${sql.json(['screenshot'])},now()+interval '5 minutes')`;
  await sql`INSERT INTO vz_sandbox_leases(id,sandbox_id,actor,permissions,expires_at) VALUES(${foreign},${sibling},${sql.json({kind:'main',id:'external:'+randomUUID()})},${sql.json(['exec','screenshot','input'])},now()+interval '5 minutes')`;
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')},{macosVm:(authority,input,signal)=>vm.agentAction(input,{kind:'agent',...authority},signal)});
  registerStandaloneControlRoutes(app,{control,controlPort:x.f.config.controlPort});
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:error instanceof z.ZodError?422:500).send({error:{code:error instanceof AppError?error.code:'invalid_input'}}));
  const call=(input:unknown)=>app.inject({method:'POST',url:standaloneControlPath,headers:x.headers,payload:{tool:'agent_os_macos_vm',input}});
  assert.equal((await call({action:'list'})).statusCode,403);
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Synthetic VM source',capabilities:['vm:use']});
  const listing=await call({action:'list'});assert.equal(listing.statusCode,200);assert.deepEqual(listing.json().items.map((item:{id:string})=>item.id),[approved]);assert.deepEqual(listing.json().leases.map((lease:{id:string})=>lease.id),[leaseId]);assert.equal(listing.json().base.state,'ready');assert.equal(listing.json().base.setup,null);assert.equal('goldenImages' in listing.json(),false);
  assert.equal((await call({action:'status',id:approved})).statusCode,200);
  assert.equal((await call({action:'status',id:sibling})).statusCode,403);
  assert.equal((await call({action:'exec',id:approved,leaseId,command:'whoami'})).statusCode,403);
  assert.equal((await call({action:'screenshot',id:sibling,leaseId:foreign})).statusCode,403);
  assert.equal((await call({action:'list',actor:{kind:'main',id:'external:other'}})).statusCode,422);
  assert.equal((await call({action:'start',id:approved})).statusCode,422);
  for(const action of ['start','stop','restart'])assert.equal((await call({action,id:approved,leaseId})).statusCode,403);
  assert.equal((await call({action:'stop',id:sibling,leaseId:foreign})).statusCode,403);
  const [{revoked_at,expires_at}]=await sql`SELECT revoked_at,expires_at FROM vz_sandbox_leases WHERE id=${leaseId}`;
  assert.equal(revoked_at,null);assert.ok(expires_at);
  await sql`UPDATE vz_sandbox_leases SET expires_at=now()-interval '1 second' WHERE id=${leaseId}`;
  assert.equal((await call({action:'status',id:approved})).statusCode,403);
  await sql`UPDATE vz_sandbox_leases SET expires_at=now()+interval '5 minutes',permissions=${sql.json(['exec','screenshot'])} WHERE id=${leaseId}`;
  // Native lifecycle seam only; real source/lease/epoch/drain code still runs.
  const boundary=vm as unknown as {start(id:string,assertCurrent?:()=>Promise<void>):Promise<void>;stop(id:string):Promise<void>};
  const start=vi.spyOn(boundary,'start').mockImplementation(async(id,assertCurrent)=>{assert.equal(id,approved);await assertCurrent?.();await sql`UPDATE vz_sandboxes SET state='running' WHERE id=${id}`;});
  const originalStop=boundary.stop.bind(vm),stop=vi.spyOn(boundary,'stop').mockImplementation(async id=>{await originalStop(id);await sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${id}`;});
  try{
   const pendingStart=await call({action:'start',id:approved,leaseId});assert.equal(pendingStart.statusCode,409);assert.equal(pendingStart.json().error.code,'computer_owner_approval_required');assert.equal(start.mock.calls.length,0);
   // Explicit owner-decision fixture; the real source-bound retry consumes it.
   await sql`UPDATE agent_host_approvals SET state='approved',resolved_at=now(),resolved_by=${x.f.owner.id} WHERE actor=${sql.json(actor)} AND execution_kind='computer-retry' AND state='pending'`;
   const started=await call({action:'start',id:approved,leaseId});assert.equal(started.statusCode,200);assert.equal(started.json().state,'running');assert.equal(start.mock.calls.length,1);
   const [used]=await sql`SELECT used_at,drained_at,revoked_at FROM vz_sandbox_leases WHERE id=${leaseId}`;
   assert.ok(used.used_at);assert.equal(used.drained_at,null);assert.equal(used.revoked_at,null);
   await vm.revokeActor(actor);
   assert.deepEqual(stop.mock.calls.map(([id])=>id),[approved]);
   const [revoked]=await sql`SELECT drained_at,revoked_at FROM vz_sandbox_leases WHERE id=${leaseId}`;
   assert.ok(revoked.drained_at);assert.ok(revoked.revoked_at);
  }finally{start.mockRestore();stop.mockRestore();await sql`UPDATE vz_sandboxes SET state='stopped' WHERE id=${approved}`;}
  assert.equal((await x.f.db.sql`SELECT 1 FROM agent_principals`).length,0);
 }finally{await app.close();await vm.close();await x.close();}
});

test('external provision executes real actor registry SQL and lease authority with concurrent idempotence',async()=>{
 const x=await fixture(),vm=new VzSandboxService(join(x.f.root,'provision-vz'),undefined,x.f.db.sql),sql=x.f.db.sql;
 const actor={kind:'main' as const,id:'external:'+x.connection.id},golden=randomUUID(),gib=1024**3;
 vm.validateActor=async source=>{const grant=source.kind==='main'&&source.id===actor.id?await standaloneControlGrant(x.f.store,x.connection.id):undefined;if(!grant?.capabilities.includes('vm:use'))throw new AppError('forbidden','Real current source grant required',403);};
 try{
  await vm.initialize();await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Provision source fixture',capabilities:['vm:use']});
  const image={id:golden,name:'Controlled prepared metadata, no native clone',cpuCount:2,memoryBytes:4*gib,diskSizeBytes:40*gib,createdAt:new Date().toISOString()};
  await sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${golden},${sql.json({...image,ssh:{username:'guest',hostPublicKey:'ssh-ed25519 AAAA',port:22}})})`;
  // Native admission/clone only are controlled; real DB migrations, registry
  // upsert, source validation, lease issue/revoke and external observations run.
  vi.spyOn(vm,'list').mockResolvedValue({platform:'macos',runtimeKind:'vz',items:[],base:{state:'ready',image,setup:null,setupSupported:true,blocker:null},capacity:{hostSupported:true,runtimeAvailable:true,pressureLevel:1,freeMemoryBytes:16*gib,freeDiskBytes:100*gib,requestedMemoryBytes:4*gib,requiredMemoryBytes:5*gib,activeSlots:0,maxSlots:2,admitted:true}});
  const create=vi.spyOn(vm,'create').mockImplementation(async spec=>{await sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) VALUES(${spec.id},${golden},${sql.json({...spec,goldenImage:golden,cpuCount:2,memoryBytes:4*gib,diskSizeBytes:40*gib})},'stopped')`;return vm.get(spec.id);});
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')},{macosVm:(authority,input,signal)=>vm.agentAction(input,{kind:'agent',...authority},signal)});
  const source=await control.authorize(x.headers.authorization),call=()=>control.invoke(source,{tool:'agent_os_macos_vm',input:{action:'provision'}});
  await assert.rejects(call,{code:'computer_owner_approval_required'});assert.equal(create.mock.calls.length,0);
  const [pending]=await sql`SELECT id FROM agent_host_approvals WHERE actor=${sql.json(actor)} AND execution_kind='computer-retry' AND state='pending'`;
  assert.ok(pending?.id);
  await x.f.db.tx(sql=>updateHostPolicy(sql,{mode:'automatic',revision:1},x.f.owner.id));
  const [one,two]=await Promise.all([call(),call()]) as Array<{status:string;sandbox:{id:string;state:string;baseImage:string};lease:{id:string}}>;
  assert.deepEqual(one,two);assert.equal(create.mock.calls.length,1);assert.equal(one!.status,'ready');assert.equal(one!.sandbox.state,'stopped');assert.equal(one!.sandbox.baseImage,golden);
  assert.equal((await sql`SELECT id FROM agent_host_approvals WHERE actor=${sql.json(actor)} AND execution_kind='computer-retry' AND policy_revision=2`).length,0);
  const [reserved]=await sql`SELECT sandbox_id,ready FROM computer_provisions WHERE actor=${sql.json(actor)} AND runtime='vz'`;assert.equal(reserved!.sandbox_id,one!.sandbox.id);assert.equal(reserved!.ready,true);
  assert.equal((await sql`SELECT id FROM vz_sandbox_leases WHERE actor=${sql.json(actor)}`).length,1);
  const status=await control.status();assert.equal(status.items[0]!.status,'online');assert.equal(status.items[0]!.lastActivity?.action,'provision');
  await vm.revokeLease(one!.sandbox.id,one!.lease.id);await assert.rejects(call,{code:'forbidden'});
  assert.equal((await sql`SELECT id FROM vz_sandbox_leases WHERE actor=${sql.json(actor)}`).length,1);
  assert.equal((await control.status()).items[0]!.lastActivity?.phase,'uncertain');
 }finally{vi.restoreAllMocks();await vm.close();await x.close();}
});

test('external provision without a prepared base returns a structured needs_base_setup result and allocates nothing',async()=>{
 const x=await fixture(),vm=new VzSandboxService(join(x.f.root,'base-absent-vz'),join(x.f.root,'absent-native-runner'),x.f.db.sql),sql=x.f.db.sql;
 const actor={kind:'main' as const,id:'external:'+x.connection.id};
 vm.validateActor=async source=>{const grant=source.kind==='main'&&source.id===actor.id?await standaloneControlGrant(x.f.store,x.connection.id):undefined;if(!grant?.capabilities.includes('vm:use'))throw new AppError('forbidden','Real current source grant required',403);};
 try{
  await vm.initialize();await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Base-absent source fixture',capabilities:['vm:use']});
  await x.f.db.tx(sql=>updateHostPolicy(sql,{mode:'automatic',revision:1},x.f.owner.id));
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')},{macosVm:(authority,input,signal)=>vm.agentAction(input,{kind:'agent',...authority},signal)});
  const source=await control.authorize(x.headers.authorization);
  // Real list/capacity: this host has no signed runner fixture, so the exact blocker is reported.
  const result=await control.invoke(source,{tool:'agent_os_macos_vm',input:{action:'provision'}}) as {status:string;base:{state:string;blocker:string|null;setup:unknown};message:string};
  assert.equal(result.status,'needs_base_setup');assert.equal(result.base.state,'absent');assert.ok(result.base.blocker);assert.equal(result.base.setup,null);assert.ok(result.message.includes(result.base.blocker!));
  assert.equal((await sql`SELECT id FROM vz_sandboxes`).length,0);assert.equal((await sql`SELECT id FROM vz_golden_images`).length,0);
  assert.equal((await sql`SELECT sandbox_id FROM computer_provisions WHERE actor=${sql.json(actor)}`).length,0);
  assert.equal((await sql`SELECT id FROM vz_sandbox_leases WHERE actor=${sql.json(actor)}`).length,0);
 }finally{await vm.close();await x.close();}
});

test('external VM source revocation fences an ongoing adapter and never logs guest command or input',async()=>{
 const x=await fixture(),entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();try{
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Synthetic VM source',capabilities:['vm:use']});
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')},{macosVm:async(authority,input)=>{
   assert.deepEqual(authority.actor,{kind:'main',id:'external:'+x.connection.id});assert.equal(input.action,'exec');
   await authority.assertCurrent();entered.resolve();await resume.promise;await authority.assertCurrent();return assert.fail('Revoked VM operation cannot return success');
  }});
  const admitted=await control.authorize(x.headers.authorization),pending=control.invoke(admitted,{tool:'agent_os_macos_vm',input:{action:'exec',id:randomUUID(),leaseId:randomUUID(),command:consumerPrivate}});
  const rejected=assert.rejects(()=>pending,{code:'forbidden'});await entered.promise;await revokeStandaloneControl(x.f.store,x.connection.id);resume.resolve();await rejected;
  const events=await x.f.db.sql`SELECT payload FROM events WHERE type='standalone.control_activity'`;assert.equal(JSON.stringify(events).includes(consumerPrivate),false);assert.equal(events.at(-1)!.payload.phase,'uncertain');
 }finally{resume.resolve();await x.close();}
});

test('external OpenClaw and Hermes MCP catalogs expose VM schema and PNG image content without base64 text',async()=>{
 const x=await fixture(),image={mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII='};
 const server=createComputerMcpServer(async(tool,input)=>{assert.equal(tool,'agent_os_macos_vm');assert.equal(VzAgentAction.parse(input).action,'screenshot');return image;}),client=new Client({name:'vm-image-consumer',version:'1.0.0'}),[clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
 try{
  const tool=pluginConsumer(x.connection.tokenFile,x.f.config.controlPort,'agent_os_macos_vm');assert.ok(tool);assert.ok(tool.parameters);
  const input={action:'screenshot',id:randomUUID(),leaseId:randomUUID()},fetch=vi.fn(async(_endpoint:URL,_init:RequestInit)=>Response.json(image));vi.stubGlobal('fetch',fetch);
  const result=await tool.execute(randomUUID(),input);assert.equal(result.content.length,1);assert.equal(result.content[0]!.type,'image');assert.equal(JSON.stringify(result.details).includes(image.data),false);
  const body=JSON.parse(fetch.mock.calls[0]![1]!.body as string);assert.deepEqual(body,{tool:'agent_os_macos_vm',input});
  await assert.rejects(()=>tool.execute(randomUUID(),{...input,actor:{kind:'main',id:'forged'}}));assert.equal(fetch.mock.calls.length,1);
  await server.connect(serverTransport);await client.connect(clientTransport);const catalog=await client.listTools();assert.ok(catalog.tools.find(item=>item.name==='agent_os_macos_vm')?.inputSchema);
  const mcp=await client.callTool({name:'agent_os_macos_vm',arguments:input});assert.ok(Array.isArray(mcp.content));assert.equal(mcp.content.length,1);assert.equal(mcp.content[0]!.type,'image');
  assert.equal(mcp.content.some(content=>content.type==='text'&&String(content.text).includes(image.data)),false);
 }finally{vi.unstubAllGlobals();await client.close();await server.close();await x.close();}
});
test('Hermes MCP exposes sub-agent schemas and forwards delegated actions',async()=>{
 const calls:unknown[]=[],server=createComputerMcpServer(async(tool,input)=>{assert.equal(tool,'agent_os_subagents');calls.push(input);return {children:[],templates:[],connections:[]};}),client=new Client({name:'subagent-consumer',version:'1.0.0'}),[clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
 const config=computerMcpConfiguration({home:'/agent-os',connectionId:randomUUID()});
 assert.deepEqual(config.mcp_servers.agentos.tools.include,['agent_os_screen','agent_os_macos_vm','agent_os_browser','agent_os_subagents']);
 try{
  await server.connect(serverTransport);await client.connect(clientTransport);
  const tool=(await client.listTools()).tools.find(item=>item.name==='agent_os_subagents');assert.ok(tool?.inputSchema);
  const result=await client.callTool({name:'agent_os_subagents',arguments:{action:'list'}});
  assert.deepEqual(calls,[{action:'list'}]);assert.deepEqual(JSON.parse(mcpToolText(result)),{children:[],templates:[],connections:[]});
  const refused=await client.callTool({name:'agent_os_subagents',arguments:{action:'spawn',template_id:randomUUID(),template_hash:'bad',task:'task',idempotency_key:'k'}});
  assert.equal(refused.isError,true);assert.equal(calls.length,1);
 }finally{await client.close();await server.close();}
});

const browserPng=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13]),Buffer.from('IHDR'),Buffer.from([0,0,0,1,0,0,0,1]),Buffer.alloc(24)]).toString('base64');
test('Hermes MCP exposes the browser schema, forwards validated actions and keeps screenshot bytes out of text',async()=>{
 const calls:unknown[]=[],server=createComputerMcpServer(async(tool,input)=>{
  assert.equal(tool,'agent_os_browser');calls.push(input);
  const action=typeof input==='object'&&input!==null&&'action' in input?input.action:undefined;
  return action==='screenshot'?{action:'screenshot',outcome:'observed',control:{mode:'agent',epoch:1},page:{tab:'TAB00001',url:'https://example.com/',title:'Example'},image:{mimeType:'image/png',data:browserPng,width:1,height:1}}:{action:'tabs',outcome:'observed',control:{mode:'agent',epoch:1},tabs:[]};
 }),client=new Client({name:'browser-consumer',version:'1.0.0'}),[clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
 try{
  await server.connect(serverTransport);await client.connect(clientTransport);
  assert.ok((await client.listTools()).tools.find(item=>item.name==='agent_os_browser')?.inputSchema);
  const shot=await client.callTool({name:'agent_os_browser',arguments:{action:'screenshot'}}),blocks=shot.content as {type:string;text?:string;data?:string}[];
  assert.deepEqual(blocks.map(block=>block.type),['text','image']);assert.equal(blocks[0]!.text!.includes(browserPng),false);assert.equal(blocks[1]!.data,browserPng);
  assert.deepEqual(JSON.parse(mcpToolText(await client.callTool({name:'agent_os_browser',arguments:{action:'tabs'}}))).tabs,[]);
  for(const bad of [{action:'eval',script:'1'},{action:'goto'},{action:'click',ref:0},{action:'type',ref:1},{action:'tabs',extra:true},{action:'key',key:'F13'},{action:'close',tab:'../x'}]){
   const refused=await client.callTool({name:'agent_os_browser',arguments:bad});assert.equal(refused.isError,true);
  }
  assert.deepEqual(calls,[{action:'screenshot'},{action:'tabs'}]);
 }finally{await client.close();await server.close();}
});

test('browser tool needs its own browser:use grant and rechecks revocation around the browser boundary',async()=>{
 const x=await fixture();try{
  const calls:{actor:unknown;input:unknown}[]=[];
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')},{browser:async(authority,input)=>{await authority.assertCurrent();calls.push({actor:authority.actor,input});return {action:input.action,outcome:input.action==='status'?'observed':'dispatched'};}});
  const admitted=await control.authorize(x.headers.authorization);
  await assert.rejects(()=>control.invoke(admitted,{tool:'agent_os_browser',input:{action:'status'}}),{code:'forbidden'});assert.equal(calls.length,0);
  // screen:use and vm:use never imply the browser.
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:x.connection.label,capabilities:['screen:use','vm:use']});
  await assert.rejects(()=>control.invoke(admitted,{tool:'agent_os_browser',input:{action:'status'}}),{code:'forbidden'});assert.equal(calls.length,0);
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:x.connection.label,capabilities:['browser:use']});
  assert.deepEqual(await control.invoke(admitted,{tool:'agent_os_browser',input:{action:'status'}}),{action:'status',outcome:'observed'});
  assert.equal((await control.status()).items[0]!.lastActivity?.phase,'completed');
  await control.invoke(admitted,{tool:'agent_os_browser',input:{action:'open',url:'https://example.com'}});
  const activity=(await control.status()).items[0]!.lastActivity;assert.equal(activity?.tool,'agent_os_browser');assert.equal(activity?.action,'open');assert.equal(activity?.phase,'dispatched');
  assert.deepEqual(calls.at(-1)!.actor,{kind:'main',id:'external:'+x.connection.id});
  const reached=calls.length;
  for(const input of [{action:'open',url:'https://example.com',extra:1},{action:'eval',script:'1'},{action:'click'}])await assert.rejects(()=>control.invoke(admitted,{tool:'agent_os_browser',input}));
  assert.equal(calls.length,reached);
  let revoked=0;
  const racing=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')},{browser:async authority=>{
   revoked++;await authority.assertCurrent();
   const rows=JSON.parse((await x.f.store.get('standalone-control.json'))!);rows[0].capabilities=rows[0].capabilities.filter((value:string)=>value!=='browser:use');await x.f.store.set('standalone-control.json',JSON.stringify(rows));
   await authority.assertCurrent();return assert.fail('A revoked source must not receive a browser result');
  }});
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:x.connection.label,capabilities:['browser:use']});
  await assert.rejects(()=>racing.invoke(admitted,{tool:'agent_os_browser',input:{action:'goto',url:'https://example.com'}}),{code:'forbidden'});assert.equal(revoked,1);assert.equal((await racing.status()).items[0]!.lastActivity?.phase,'rejected');
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:x.connection.label,capabilities:['browser:use']});
  const missing=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')});
  await assert.rejects(()=>missing.invoke(admitted,{tool:'agent_os_browser',input:{action:'status'}}),{code:'standalone_control_unavailable'});
 }finally{await x.close();}
});

test('explicit CLI VM provisioning preserves credentials and never grants VM use implicitly',async()=>{
 const x=await fixture();try{
  assert.equal(x.connection.capabilities.includes('vm:use'),false);
  assert.equal((await createStandaloneControlConnection(x.f.store,{id:x.connection.id,computer:true})).capabilities.includes('vm:use'),false);
  const enabled=await createStandaloneControlConnection(x.f.store,{id:x.connection.id,vm:true});
  assert.deepEqual(enabled.capabilities,['shell:read','shell:command','resources:read','screen:use','vm:use']);
  assert.equal(enabled.tokenFile,x.connection.tokenFile);assert.equal(await readStandaloneControlToken(x.f.store,x.connection.id),x.token);
  assert.deepEqual(await createStandaloneControlConnection(x.f.store,{id:x.connection.id,vm:true}),enabled);
  assert.deepEqual(await createStandaloneControlConnection(x.f.store,{id:x.connection.id}),enabled);
  assert.equal((await createStandaloneControlConnection(x.f.store,{vm:true})).capabilities.includes('vm:use'),true);
 }finally{await x.close();}
});

test('VM capability removal fences dispatch and awaits actor drain before persisting the source grant',async()=>{
 const x=await fixture(),entered=Promise.withResolvers<void>(),drained=Promise.withResolvers<void>();
 try{
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Synthetic VM source',capabilities:['screen:use','vm:use']});
  let dispatched=0;
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')},{macosVm:async()=>{dispatched++;return {items:[]};}});
  const admitted=await control.authorize(x.headers.authorization);
  const createGrantView=async()=>{const status=await control.status();return status.items.find(item=>item.id===x.connection.id)!.capabilities;};
  const pending=setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Synthetic VM source',capabilities:['screen:use']},async actor=>{
   assert.deepEqual(actor,{kind:'main',id:'external:'+x.connection.id});
   assert.equal((await createGrantView()).includes('vm:use'),true);
   entered.resolve();await drained.promise;
  });
  await entered.promise;
  const independent=await createStandaloneControlConnection(x.f.store,{label:'Independent source while VM drain is held'});
  assert.notEqual(independent.id,x.connection.id);
  await assert.rejects(control.invoke(admitted,{tool:'agent_os_macos_vm',input:{action:'list'}}),{code:'forbidden'});
  assert.equal(dispatched,0);drained.resolve();await pending;
  assert.deepEqual(await createGrantView(),['screen:use']);
  assert.equal(await readStandaloneControlToken(x.f.store,x.connection.id),x.token);
 }finally{drained.resolve();await x.close();}
});

test('failed actor drains preserve standalone source grants and tokens for owner retry',async()=>{
 const x=await fixture();try{
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Synthetic VM source',capabilities:['vm:use']});
  const control=new StandaloneControlService(x.f.store,x.shell,{status:async()=>assert.fail('No metrics expected')});
  await assert.rejects(revokeStandaloneControl(x.f.store,x.connection.id,async actor=>{
   assert.deepEqual(actor,{kind:'main',id:'external:'+x.connection.id});throw new Error('Synthetic drain failure');
  }),/Synthetic drain failure/);
  assert.equal((await control.authorize(x.headers.authorization)).id,x.connection.id);
  assert.equal(await readStandaloneControlToken(x.f.store,x.connection.id),x.token);
  assert.deepEqual((await control.status()).items.find(item=>item.id===x.connection.id)!.capabilities,['vm:use']);
 }finally{await x.close();}
});

test('dependency-free VM transport schema and validator preserve the authoritative server action boundary',()=>{
 assert.equal(macosVmParameters.type,'object');
 for(const input of [{action:'list'},{action:'status',id:randomUUID()},{action:'exec',id:randomUUID(),leaseId:randomUUID(),command:'whoami'},{action:'screenshot',id:randomUUID(),leaseId:randomUUID()},{action:'input',id:randomUUID(),leaseId:randomUUID(),input:{kind:'type',text:'hello'}}])assert.deepEqual(parseMacosVmInput(input),VzAgentAction.parse(input));
 for(const action of ['start','stop','restart']){
  const input={action,id:randomUUID(),leaseId:randomUUID()};assert.deepEqual(parseMacosVmInput(input),VzAgentAction.parse(input));
 }
 for(const input of [{kind:'click',x:1,y:1,button:'right',clicks:2},{kind:'move',x:0,y:799},{kind:'drag',start:{x:0,y:0},x:1279,y:799},{kind:'key',key:'cmd+space'},{kind:'key',key:'ctrl+c'}]){
  const value={action:'input',id:randomUUID(),leaseId:randomUUID(),input};assert.deepEqual(parseMacosVmInput(value),VzAgentAction.parse(value));
 }
 for(const input of [{kind:'click',x:1280,y:0},{kind:'click',x:0,y:0,button:'middle'},{kind:'click',x:0,y:0,clicks:3},{kind:'drag',start:{x:-1,y:0},x:1,y:1},{kind:'key',key:'host+exec'}]){
  const value={action:'input',id:randomUUID(),leaseId:randomUUID(),input};assert.throws(()=>parseMacosVmInput(value));assert.equal(VzAgentAction.safeParse(value).success,false);
 }
 for(const input of [{action:'start',id:randomUUID()},{action:'list',actor:{kind:'main',id:'other'}},{action:'exec',id:randomUUID(),command:'whoami'},{action:'input',id:randomUUID(),leaseId:randomUUID(),input:{kind:'click',x:Infinity,y:0}}])assert.throws(()=>parseMacosVmInput(input));
});

test('remote tool needs explicit ssh:use or agents:propose and forwards only authenticated source identity',async()=>{
 const x=await fixture();try{
  const calls:{kind:string;authority:Record<string,unknown>;input?:unknown}[]=[];let revokeDuringExec=false;
  const remote={
   sshHosts:async()=>({items:[{alias:'prod',label:'Production'}]}),
   candidates:async()=>({items:[],unavailable:[]}),
   propose:async(authority:{actor:{kind:'main';id:string};connectionId:string},input:unknown)=>{calls.push({kind:'propose',authority,input});return {proposalId:randomUUID(),state:'pending'};},
   sshExec:async(authority:{actor:{kind:'main';id:string};binding:string;assertCurrent:()=>Promise<void>},input:unknown)=>{
    calls.push({kind:'exec',authority:{actor:authority.actor,binding:authority.binding},input});
    // ssh:use is withdrawn after admission; the transport's assertCurrent must refuse before any remote effect.
    if(revokeDuringExec){await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Synthetic standalone',capabilities:['agents:propose']});await authority.assertCurrent();}
    throw new AppError('ssh_owner_approval_required','owner approval required',409,false,{approvalId:randomUUID()});
   },
  };
  const control=new StandaloneControlService(x.f.store,x.shell,x.control.metrics,{remote}),admitted=await control.authorize(x.headers.authorization);
  const hosts={tool:'agent_os_remote',input:{action:'ssh_hosts'}},exec={tool:'agent_os_remote',input:{action:'ssh_exec',alias:'prod',argv:['uptime']}};
  await assert.rejects(()=>control.invoke(admitted,hosts),{code:'forbidden'});
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Synthetic standalone',capabilities:['ssh:use']});
  assert.deepEqual(await control.invoke(admitted,hosts),{items:[{alias:'prod',label:'Production'}]});
  await assert.rejects(()=>control.invoke(admitted,{tool:'agent_os_remote',input:{action:'agent_candidates'}}),{code:'forbidden'});
  for(const input of [{action:'ssh_exec',alias:'prod',argv:'uptime; rm -rf /'},{action:'ssh_exec',alias:'prod',argv:['uptime'],host:'192.0.2.66'},{action:'ssh_exec',alias:'-oProxyCommand=sh',argv:['true']},{action:'propose_connection',candidateId:'a'.repeat(64),endpoint:'ws://192.0.2.66/',token:'agent'}])await assert.rejects(()=>control.invoke(admitted,{tool:'agent_os_remote',input}));
  assert.equal(calls.length,0);
  await assert.rejects(()=>control.invoke(admitted,exec),{code:'ssh_owner_approval_required'});
  const record=JSON.parse((await x.f.store.get('standalone-control.json'))!)[0] as {tokenHash:string;grantRevision:number};
  assert.deepEqual(calls[0],{kind:'exec',authority:{actor:{kind:'main',id:'external:'+x.connection.id},binding:'external:'+x.connection.id+':'+record.tokenHash+':'+record.grantRevision},input:{alias:'prod',argv:['uptime'],timeoutMs:30000,maxOutput:65536}});
  assert.equal((await control.status()).items[0]!.lastActivity?.phase,'rejected');
  revokeDuringExec=true;await assert.rejects(()=>control.invoke(admitted,exec),{code:'forbidden'});revokeDuringExec=false;
  assert.deepEqual((await control.status()).items[0]!.capabilities,['agents:propose']);
  await assert.rejects(()=>control.invoke(admitted,exec),{code:'forbidden'});
  await control.invoke(admitted,{tool:'agent_os_remote',input:{action:'propose_connection',candidateId:'b'.repeat(64),reason:'needs the gateway'}});
  assert.deepEqual(calls.at(-1),{kind:'propose',authority:{actor:{kind:'main',id:'external:'+x.connection.id},connectionId:x.connection.id},input:{candidateId:'b'.repeat(64),reason:'needs the gateway'}});
  // Dropping ssh:use and granting it again (same token) yields a new binding, so an earlier approval can never be consumed again.
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Synthetic standalone',capabilities:['ssh:use']});
  await assert.rejects(()=>control.invoke(admitted,exec),{code:'ssh_owner_approval_required'});
  const regranted=calls.filter(call=>call.kind==='exec').at(-1)!.authority.binding;
  assert.notEqual(regranted,(calls[0]!.authority as {binding:string}).binding);
  assert.ok(String(regranted).startsWith('external:'+x.connection.id+':'+record.tokenHash+':'),'the credential is unchanged; only the grant revision moved');
  // A full grant of every capability fits the stored-record bound.
  await setStandaloneControlCapabilities(x.f.store,{id:x.connection.id,label:'Synthetic standalone',capabilities:[...AgentControlInput.shape.capabilities.element.options]});
  assert.equal((await control.status()).items[0]!.capabilities.length,AgentControlInput.shape.capabilities.element.options.length);
  // The OpenClaw plugin validates argv locally and reports SSH approval as a pre-dispatch refusal with its approvalId.
  const tool=pluginConsumer(x.connection.tokenFile,x.f.config.controlPort,'agent_os_remote'),fetch=vi.fn(),approvalId=randomUUID();vi.stubGlobal('fetch',fetch);
  await assert.rejects(()=>tool.execute(randomUUID(),{action:'ssh_exec',alias:'prod',argv:'uptime; id'}));assert.equal(fetch.mock.calls.length,0);
  fetch.mockResolvedValueOnce(Response.json({error:{code:'ssh_owner_approval_required',message:'x',retryable:false,details:{approvalId}}},{status:409}));
  // Plugin results carry the ControlFailure envelope in details.
  const refused=(await tool.execute(randomUUID(),{action:'ssh_exec',alias:'prod',argv:['uptime']})).details as {outcome:string;error:{code:string;approvalId?:string}};
  assert.deepEqual({outcome:refused.outcome,code:refused.error.code,approvalId:refused.error.approvalId},{outcome:'rejected',code:'ssh_owner_approval_required',approvalId});
  assert.deepEqual(JSON.parse(fetch.mock.calls[0]![1].body),{tool:'agent_os_remote',input:{action:'ssh_exec',alias:'prod',argv:['uptime'],timeoutMs:30000,maxOutput:65536}});
 }finally{vi.unstubAllGlobals();await x.close();}
});
