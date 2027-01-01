import {test} from 'vitest';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
import WebSocket from 'ws';
import Fastify from 'fastify';
import type {FastifyInstance} from 'fastify';
import websocket from '@fastify/websocket';
import {hashPassword} from 'better-auth/crypto';
import {AppError} from '@agent-os/contracts';
import {AgentPrincipalService,currentAgentAuthority} from '../../apps/control/src/agent-principal.ts';
import {agentRoutePolicies,agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {TerminalService,registerTerminalRoutes} from '../../apps/control/src/terminals.ts';
import type {SandboxRuntime,SandboxRef,ExecEvent,TerminalTransport} from '@agent-os/contracts/runtime';
import {ShellService,registerShellRoutes} from '../../apps/control/src/shell.ts';
import type {TrustedMainInvocation} from '../../apps/control/src/host-invocation.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {registerRequestLimits} from '../../apps/control/src/request-limits.ts';
import {integrationFixture,seedAgent} from './fixtures.ts';

function errors(app:FastifyInstance){app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});throw error;});}

test('central inventory rejects every unclassified registered route, including non-API routes',async()=>{
 const f=await integrationFixture();try{
  const keys=agentRoutePolicies.map(([method,path])=>method+' '+path);assert.equal(new Set(keys).size,keys.length,'duplicate policy entry');
  for(const path of ['/api/new-route','/new-native-proxy','/oauth/new-callback']){const app=Fastify();new AgentPrincipalService(f.db,f.config.origin).install(app);assert.throws(()=>app.get(path,async()=>({})),/Unclassified agent route/);await app.close();}
  assert.equal(agentRoutePolicy('GET','/api/standalone-control'),'deny');assert.equal(agentRoutePolicy('POST','/internal/external/control'),'deny');
 }finally{await f.close();}
});

test('all production registrars are classified, including dynamic and inline routes, without stale policy rows',async()=>{
 const f=await integrationFixture(),app=Fastify();try{
  await app.register(websocket);new AgentPrincipalService(f.db,f.config.origin).install(app);
  const found=new Set<string>();app.addHook('onRoute',route=>{for(const method of Array.isArray(route.method)?route.method:[route.method])found.add((method==='HEAD'?'GET':method)+' '+route.url);});
  // Business services are never invoked: collect the actual production registration functions, including scoped/dynamic routes.
  const unused:any=new Proxy(function(){},{get:(_target,name)=>name==='then'?undefined:unused,apply:()=>unused});
  // The task OAuth routes register only for a real resource URL (mcp-agent.ts), so their policy rows are checked too.
  const clients=new Proxy({oauthResource:'https://agentos.example/mcp/agent',configuredOAuthResource:'https://agentos.example/mcp/agent'} as Record<string,unknown>,{get:(target,name)=>typeof name==='string'&&Object.hasOwn(target,name)?target[name]:unused});
  const services=new Proxy({clients,handler:async()=>{},sharedToken:false,origin:f.config.origin,config:f.config,db:f.db,port:f.config.controlPort,token:'route-inventory'} as Record<string,unknown>,{get:(target,name)=>typeof name==='string'&&Object.hasOwn(target,name)?target[name]:unused});
  const mainUrl=new URL('../../apps/control/src/main.ts',import.meta.url),source=await readFile(mainUrl,'utf8');let registrarCount=0;
  // Specifiers are selected from the composition import registry at runtime, so newly added registrars cannot escape this guard.
  for(const declaration of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)){
   const names=declaration[1]!.split(',').map(name=>name.trim()).filter(name=>/^register\w+Routes$/.test(name));if(!names.length)continue;
   const module=await import(new URL(declaration[2]!,mainUrl).href);
   for(const name of names){const register=module[name] as (...args:any[])=>unknown;assert.equal(typeof register,'function',name);await(name==='registerArtifactRoutes'?register(app,unused,unused):name==='registerDevPipelineRoutes'?register(app,f.db,unused,unused):register(app,services));registrarCount++;}
  }
  assert.ok(found.has('GET /api/dev-hosts/connections'));
  assert.ok(found.has('GET /api/git-sources')&&found.has('POST /api/git-sources/:id/test')&&found.has('GET /api/cli/git-sources'),'Git 소스 routes must be registered and classified');
  assert.ok(found.has('POST /api/dev-hosts/:alias/connection'),'development sandbox connections must use the registered owner route');
  assert.ok(registrarCount>0,'The production registration import scan must not silently become empty');
  // Registrars that main.ts calls through an installer (startAutomations, installMcpServers) rather than importing them directly.
  for(const [path,name] of [['../../apps/control/src/automation-routes.ts','registerAutomationRoutes'],['../../apps/control/src/mcp-servers.ts','registerMcpServerRoutes'],['../../apps/control/src/mcp-connectors.ts','registerMcpConnectorRoutes'],['../../apps/control/src/mcp-registry.ts','registerMcpRegistryRoutes'],['../../apps/control/src/native-tools-openclaw/policy.ts','registerToolProfileRoutes'],['../../apps/control/src/automation-hooks.ts','registerWebhookInbox'],['../../apps/control/src/cli-agents.ts','registerCliAgentRoutes'],['../../apps/control/src/agent-tools.ts','registerAgentToolRoutes']] as const){
   const register=(await import(new URL(path,import.meta.url).href))[name] as (...args:any[])=>unknown;assert.equal(typeof register,'function',name);
   await(name==='registerWebhookInbox'?register(app,unused):name==='registerCliAgentRoutes'?register(app,{service:unused,auth:unused}):register(app,services));
  }
  // Routes the first-party plugins serve (apps/control/src/plugins/<id>/plugin.json routes and legacyRoutes: Docker, Agent Vault,
  // agent-update, agent-upgrade), registered by the plugin host exactly as main.ts does (every valid plugin, on or off, behind its gate).
  const {PluginHost}=await import('../../apps/control/src/plugin-host.ts');
  const pluginFiles=new Map<string,string>();
  const plugins=new PluginHost({privateStore:{get:async name=>pluginFiles.get(name),set:async(name,value)=>{pluginFiles.set(name,value);}},dataRoot:'/tmp/shell-bus-plugin-data',environment:{agentosVersion:'0.1.0',installMethod:'source',edition:'macos',devEnvironment:true}});
  await plugins.load();plugins.register(app);
  // Composition-only routes must use literal URLs; new dynamic composition routes must move to a registrar above.
  for(const call of source.matchAll(/\bapp\.(get|post|put|patch|delete|route)(?:<[^]*?>)?\(/g)){
   const rest=source.slice(call.index!+call[0].length),method=call[1]!;
   if(method==='route'){
    const declaration=/^\s*\{method:\s*(\[[^\]]+\]|['"][A-Z]+['"]),url:\s*['"]([^'"]+)['"]/.exec(rest);assert.ok(declaration,'Unextractable inline route must become a registrar');
    for(const verb of declaration[1]!.matchAll(/['"]([A-Z]+)['"]/g)){assert.ok(agentRoutePolicy(verb[1]!,declaration[2]!));found.add(verb[1]!+' '+declaration[2]!);}
   }else{const declaration=/^\s*['"]([^'"]+)['"]/.exec(rest);assert.ok(declaration,'Unextractable inline route must become a registrar');assert.ok(agentRoutePolicy(method.toUpperCase(),declaration[1]!));found.add(method.toUpperCase()+' '+declaration[1]!);}
  }
  await app.ready();
  for(const key of ['GET /api/runs/:id','GET /api/tasks/:id','POST /api/agents/:id/subscription/start','POST /api/agents/:id/subscription/logout','GET /api/vm/sandboxes','GET /api/standalone-control','POST /internal/external/control'])assert.ok(found.has(key),key);
  for(const [method,path]of agentRoutePolicies)assert.ok(found.has((method==='HEAD'?'GET':method)+' '+path),'Stale policy row: '+method+' '+path);
 }finally{await app.close();await f.close();}
},20_000);

test('agent credential denies account/external-control scope, intercepts purge, allows normal APIs and records actor',async()=>{
 const f=await integrationFixture(),app=Fastify();try{
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));principals.install(app);errors(app);
  await registerRequestLimits(app);
  const outcome=Promise.withResolvers<void>();app.addHook('onResponse',async request=>{if(request.url==='/api/knowledge/reindex')outcome.resolve();});
  let purgeExecuted=0,accountExecuted=0;
  app.get('/api/owner/*',async()=>{accountExecuted++;return {};});app.get('/api/standalone-control',async()=>{accountExecuted++;return {};});app.post('/internal/external/control',async()=>{accountExecuted++;return {};});
  app.post('/api/system/memory',async()=>{purgeExecuted++;return {};});
  app.post('/api/housekeeping/apply',async()=>{accountExecuted++;return {};});
  app.post('/api/vm/base-setup',async()=>{accountExecuted++;return {};});
  app.get('/api/shell/screen',async request=>({nativeBearer:request.headers.authorization==='Bearer fixture-device-proof'}));
  app.get('/api/system/metrics',async request=>({principal:await auth.ownerPrincipal(new Headers(request.headers as Record<string,string>)),actor:currentAgentAuthority()?.actor}));
  // Exercise the production limiter with a small route budget so this fixture can prove it is enforced.
  app.post('/api/knowledge/reindex',{config:{rateLimit:{max:1,timeWindow:'1 minute'}}},async request=>({principal:await auth.requireOwnerMutation(new Headers(request.headers as Record<string,string>))}));
  const actor={kind:'main' as const,id:randomUUID()},credential=await principals.mint({actor,purpose:'tools'}),headers={authorization:'Bearer '+credential.token};
  const [stored]=await f.db.sql`SELECT token_hash FROM agent_principals`;assert.notEqual(stored!.token_hash,credential.token);assert.match(stored!.token_hash,/^[0-9a-f]{64}$/);
  for(const [method,url]of [['POST','/api/housekeeping/apply'],['GET','/api/owner/profile'],['GET','/api/standalone-control'],['POST','/internal/external/control'],['POST','/api/vm/base-setup']]as const){const response=await app.inject({method,url,headers});assert.equal(response.statusCode,403);assert.equal(response.json().error.code,'agent_forbidden_account_scope');}assert.equal(accountExecuted,0);
  const blocked=await app.inject({method:'POST',url:'/api/system/memory',headers,payload:{action:'purge',confirmation:'PURGE_MAC_HOST'}});assert.equal(blocked.statusCode,202);assert.equal(blocked.json().error.code,'agent_requires_owner_approval');assert.equal(purgeExecuted,0);
  const allowed=await app.inject({url:'/api/system/metrics',headers});assert.equal(allowed.statusCode,200);assert.deepEqual(allowed.json().actor,actor);
  assert.equal((await app.inject({method:'POST',url:'/api/knowledge/reindex',headers,payload:{}})).statusCode,200);
  const [journal]=await f.db.sql`SELECT payload FROM events WHERE type='agent.request_admitted' ORDER BY seq DESC LIMIT 1`;assert.deepEqual(journal!.payload.actor,actor);
  await outcome.promise;const [settled]=await f.db.sql`SELECT payload FROM events WHERE type='agent.request_settled' AND payload->>'path'='/api/knowledge/reindex' ORDER BY seq DESC LIMIT 1`;assert.deepEqual(settled!.payload.actor,actor);assert.equal(settled!.payload.status,200);
  assert.equal((await app.inject({method:'POST',url:'/api/knowledge/reindex',headers,payload:{}})).statusCode,429);
  const native=await app.inject({url:'/api/shell/screen',headers:{authorization:'Bearer fixture-device-proof'}});assert.equal(native.statusCode,200);assert.equal(native.json().nativeBearer,true);
  await principals.revoke(credential.token);assert.equal((await app.inject({url:'/api/system/metrics',headers})).statusCode,401);
 }finally{await app.close();await f.close();}
});

test('shell selects most recently focused owner, falls back to screen, settles once and never replays reconnects',async()=>{
 const f=await integrationFixture(),shell=new ShellService(f.db);try{
  const actor={kind:'main' as const,id:randomUUID()},screen=randomUUID(),a=randomUUID(),b=randomUUID(),received:string[]=[];
  await assert.rejects(()=>shell.command(actor,{kind:'show-desktop'}),{code:'no_shell_target'});
  const stopScreen=await shell.connect({id:screen,kind:'screen',identity:'screen',send:c=>received.push(c.id)});
  assert.equal((await shell.command(actor,{kind:'show-desktop'})).command.targetId,screen);
  const stopA=await shell.connect({id:a,kind:'owner',identity:'owner',send:c=>received.push(c.id)}),stopB=await shell.connect({id:b,kind:'owner',identity:'owner',send:c=>received.push(c.id)});
  await shell.report('owner','owner',{clientId:a,focused:true,windows:[]});await shell.report('owner','owner',{clientId:b,focused:true,windows:[]});await shell.report('owner','owner',{clientId:a,focused:true,windows:[]});
  const issued=await shell.command(actor,{kind:'open-app',args:{app:'resource-monitor'}});assert.equal(issued.command.targetId,b);
  const ack={clientId:b,focused:true,windows:[],ack:{id:issued.command.id,status:'applied'}};
  assert.equal((await shell.report('owner','owner',ack)).settled,true);assert.equal((await shell.report('owner','owner',{...ack,ack:{...ack.ack,status:'rejected'}})).settled,false);
  const pending=await shell.command(actor,{kind:'show-desktop'}),before=received.length;
  await shell.connect({id:b,kind:'owner',identity:'owner',send:c=>received.push(c.id)});assert.equal(received.length,before);
  const [row]=await f.db.sql`SELECT state FROM shell_commands WHERE id=${pending.command.id}`;assert.equal(row!.state,'expired');
  assert.equal((await shell.report('owner','owner',{...ack,ack:{...ack.ack,id:pending.command.id}})).settled,false);
  stopA();stopB();stopScreen();
 }finally{shell.close();await f.close();}
});

test('host approval requires a real owner CSRF button and executes captured request at most once',async()=>{
 const f=await integrationFixture(),app=Fastify();try{
  const password='fixture-'+randomUUID(),account=randomUUID();await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${account},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db)),shell=new ShellService(f.db);principals.install(app);errors(app);registerShellRoutes(app,{shell,auth,origin:f.config.origin});
  let executed=0;app.post('/api/system/memory',async request=>{await auth.requireOwnerMutation(new Headers(request.headers as Record<string,string>));executed++;return {accepted:true};});
  const credential=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'}),blocked=await app.inject({method:'POST',url:'/api/system/memory',headers:{authorization:'Bearer '+credential.token},payload:{action:'sync',confirmation:'SYNC_MAC_HOST'}}),id=blocked.json().approvalId;
  const denied=await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:{authorization:'Bearer '+credential.token},payload:{decision:'approve'}});assert.equal(denied.statusCode,403);assert.equal(executed,0);
  const login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));assert.equal(login.status,200);
  const cookie=login.headers.getSetCookie().map(v=>v.split(';')[0]).join('; '),headers={cookie,host:new URL(f.config.origin).host,origin:f.config.origin};
  const session=await app.inject({url:'/api/shell/session',headers});assert.equal(session.statusCode,200);const csrf=session.json().csrfToken;assert.equal(typeof csrf,'string');
  assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers,payload:{decision:'approve'}})).statusCode,403);
  const approved=await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:{...headers,'x-agent-os-csrf':csrf},payload:{decision:'approve'}});assert.equal(approved.statusCode,200);assert.equal(executed,1);
  assert.equal((await app.inject({method:'POST',url:'/api/shell/approvals/'+id,headers:{...headers,'x-agent-os-csrf':csrf},payload:{decision:'approve'}})).statusCode,409);assert.equal(executed,1);
 }finally{await app.close();await f.close();}
});

test('screen principals cannot replace connected or durably bound owner target IDs, even concurrently',async()=>{
 const f=await integrationFixture(),shell=new ShellService(f.db);try{
  const id=randomUUID(),actor={kind:'main' as const,id:randomUUID()},received:string[]=[];
  const owner=await shell.connect({id,kind:'owner',identity:f.owner.id,send:command=>received.push(command.id)});await shell.report('owner',f.owner.id,{clientId:id,focused:true,windows:[]});
  const pending=await shell.command(actor,{kind:'show-desktop'});
  for(const identity of ['screen-a','screen-b'])await assert.rejects(()=>shell.connect({id,kind:'screen',identity,send:()=>assert.fail('screen must not receive owner commands')}),{code:'shell_target_conflict'});
  assert.equal(shell.targets.selected()?.kind,'owner');assert.equal(shell.targets.selected()?.identity,f.owner.id);assert.deepEqual(received,[pending.command.id]);
  const [row]=await f.db.sql`SELECT state FROM shell_commands WHERE id=${pending.command.id}`;assert.equal(row!.state,'pending');
  assert.equal((await shell.report('owner',f.owner.id,{clientId:id,focused:true,windows:[]})).accepted,true);
  owner();await assert.rejects(()=>shell.connect({id,kind:'screen',identity:'screen-a',send:()=>{}}),{code:'shell_target_conflict'});
  const racing=randomUUID(),results=await Promise.allSettled([shell.connect({id:racing,kind:'owner',identity:f.owner.id,send:()=>{}}),shell.connect({id:racing,kind:'screen',identity:'racing-screen',send:()=>{}})]);
  assert.equal(results[0]!.status,'fulfilled');assert.equal(results[1]!.status,'rejected');assert.equal(shell.targets.targets.get(racing)?.kind,'owner');
 }finally{shell.close();await f.close();}
});

test('agent revocation and expiration close already-upgraded websocket transports',async()=>{
 const f=await integrationFixture(),app=Fastify(),sockets:WebSocket[]=[];try{
  await app.register(websocket);const principals=new AgentPrincipalService(f.db,f.config.origin,1000);principals.install(app);errors(app);
  // Controlled upgrade fixture on an allowed route exercises the generic lifetime fence; production shell events remain SSE.
  app.get('/api/shell/events',{websocket:true},socket=>socket.send('connected'));await app.listen({host:'127.0.0.1',port:0});const address=app.server.address();assert.ok(address&&typeof address!=='string');
  for(const mode of ['revoke','expire']){
   const credential=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'});
   const socket:WebSocket=new WebSocket('ws://127.0.0.1:'+address.port+'/api/shell/events',{headers:{authorization:'Bearer '+credential.token}});sockets.push(socket);
   await once(socket,'open');const closed=once(socket,'close');if(mode==='revoke')await principals.revoke(credential.token);await closed;assert.equal(socket.readyState,WebSocket.CLOSED);
  }
 }finally{for(const socket of sockets)socket.terminate();await app.close();await f.close();}
});

test('agent credentials cannot cross terminal tenants; owner paths remain usable',async()=>{
 const f=await integrationFixture(),app=Fastify(),sockets:WebSocket[]=[];try{
  await app.register(websocket);const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));principals.install(app);errors(app);
  const shell=new ShellService(f.db);registerShellRoutes(app,{shell,auth,origin:f.config.origin});
  const a=await seedAgent(f),b=await seedAgent(f),refs=new Map<string,SandboxRef>(),live=new Set<string>();let runtimeCalls=0;
  for(const agent of [a,b]){const ref:SandboxRef={agentId:agent.id,id:randomUUID(),generation:1,name:'aos'+randomUUID().replaceAll('-','').slice(0,16),workspace:'default'};refs.set(agent.id,ref);await f.db.sql`UPDATE sandboxes SET upstream_id=${ref.id},generation=1 WHERE id=${agent.sandboxId}`;}
  // Real TerminalService/routes, controlled Linux/tmux boundary: no native credential is installed or read.
  const linux={inspect:async(ref:SandboxRef)=>{runtimeCalls++;return {ref,state:'running'};},exec:async function*(_ref:SandboxRef,argv:string[]):AsyncGenerator<ExecEvent>{runtimeCalls++;const action=argv[3],name=argv[argv.indexOf('-t')+1];let code=0;if(action==='new-session')live.add(argv[argv.indexOf('-s')+1]!);if(action==='has-session')code=live.has(name!)?0:1;if(action==='kill-session')live.delete(name!);if(argv[0]==='/usr/local/bin/node'&&argv[2]?.includes('output_truncated'))yield {stream:'stdout',data:Buffer.from(JSON.stringify({output:'controlled owner transcript',output_truncated:false}))};yield {type:'exit',exitCode:code};},openTerminal:async():Promise<TerminalTransport>=>{runtimeCalls++;return {output:(async function*():AsyncGenerator<ExecEvent>{yield {type:'exit',exitCode:0};})(),done:Promise.resolve(0),write(){},resize(){},closeInput(){},cancel(){}};}};
  const terminals=new TerminalService(f.db,linux as unknown as SandboxRuntime,{getSandboxRef:async id=>{const ref=refs.get(id);assert.ok(ref);return ref;}});registerTerminalRoutes(app,{terminals,auth,origin:f.config.origin});
  const ownedA=await terminals.create(f.owner,a.id,{}),ownedB=await terminals.create(f.owner,b.id,{}),before=runtimeCalls;
  await app.listen({host:'127.0.0.1',port:0});const address=app.server.address();assert.ok(address&&typeof address!=='string');
  for(const actor of [{kind:'main' as const,id:randomUUID()},{kind:'subagent' as const,id:a.id}]){
   const credential=await principals.mint({actor,purpose:'tools'});
   for(const credentials of [{authorization:'Bearer '+credential.token},{cookie:'agent-os-agent='+credential.token}]){
    const headers={...credentials,host:new URL(f.config.origin).host,origin:f.config.origin};
    for(const [agent,terminal]of [[a,ownedA],[b,ownedB]]as const)for(const [method,url]of [['GET','/api/agents/'+agent.id+'/terminals'],['POST','/api/agents/'+agent.id+'/terminals'],['GET','/api/terminals/'+terminal.id+'/transcript'],['POST','/api/terminals/'+terminal.id+'/close'],['GET','/terminals/'+terminal.id+'/stream']]as const){const response=await app.inject({method,url,headers,...method==='POST'?{payload:{}}:{}});assert.equal(response.statusCode,403,url);assert.equal(response.json().error.code,'agent_forbidden_account_scope');}
    for(const terminal of [ownedA,ownedB]){const refused=Promise.withResolvers<number>(),attempt:WebSocket=new WebSocket('ws://127.0.0.1:'+address.port+'/terminals/'+terminal.id+'/stream',{headers});sockets.push(attempt);attempt.once('unexpected-response',(_request,response)=>{refused.resolve(response.statusCode??0);response.resume();attempt.terminate();});attempt.once('open',()=>refused.reject(new Error('Agent terminal upgrade unexpectedly opened')));attempt.on('error',refused.reject);assert.equal(await refused.promise,403);}
   }
  }
  assert.equal(runtimeCalls,before);
  const password='fixture-'+randomUUID();await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password,created_at,updated_at) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)},now(),now())`;
  const login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));assert.equal(login.status,200);const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),base={cookie,host:new URL(f.config.origin).host,origin:f.config.origin},session=await app.inject({url:'/api/shell/session',headers:base}),headers={...base,'x-agent-os-csrf':session.json().csrfToken};
  const listed=await app.inject({url:'/api/agents/'+b.id+'/terminals',headers});assert.equal(listed.statusCode,200);assert.equal(listed.json().terminals[0].id,ownedB.id);
  const created=await app.inject({method:'POST',url:'/api/agents/'+b.id+'/terminals',headers,payload:{}});assert.equal(created.statusCode,201);const id=created.json().id;
  const transcript=await app.inject({url:'/api/terminals/'+id+'/transcript',headers});assert.equal(transcript.statusCode,200);assert.equal(transcript.json().output,'controlled owner transcript');
  const attached=Promise.withResolvers<void>(),socket:WebSocket=new WebSocket('ws://127.0.0.1:'+address.port+'/terminals/'+id+'/stream',{headers});sockets.push(socket);socket.on('message',bytes=>{if(JSON.parse(bytes.toString()).type==='attached')attached.resolve();});socket.once('error',attached.reject);await attached.promise;
  assert.equal((await app.inject({method:'POST',url:'/api/terminals/'+id+'/close',headers,payload:{}})).statusCode,200);
 }finally{for(const socket of sockets)socket.terminate();await app.close();await f.close();}
});

test('structured shell target constraints survive an owner connection during asynchronous principal admission',async()=>{
 const f=await integrationFixture(),app=Fastify();try{
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db)),shell=new ShellService(f.db);principals.install(app);errors(app);registerShellRoutes(app,{shell,auth,origin:f.config.origin});
  const actor={kind:'main' as const,id:randomUUID()},screen=randomUUID(),owner=randomUUID(),received:string[]=[];await shell.connect({id:screen,kind:'screen',identity:'screen',send:()=>received.push('screen')});
  let connectOwner=false,sourceChecks=0;const credential=await principals.mint({actor,purpose:'tools',assertCurrent:async()=>{sourceChecks++;if(connectOwner){connectOwner=false;await shell.connect({id:owner,kind:'owner',identity:f.owner.id,send:()=>received.push('owner')});}}}),headers={authorization:'Bearer '+credential.token};
  assert.equal(sourceChecks,2);connectOwner=true;
  const stale=await app.inject({method:'POST',url:'/api/shell/commands',headers,payload:{kind:'show-desktop',targetId:screen}});assert.equal(stale.statusCode,409);assert.equal(stale.json().error.code,'stale_shell_target');assert.ok(sourceChecks>2);assert.deepEqual(received,[]);assert.equal((await f.db.sql`SELECT 1 FROM shell_commands`).length,0);
  const issued=await app.inject({method:'POST',url:'/api/shell/commands',headers,payload:{kind:'show-desktop'}});assert.equal(issued.statusCode,200);assert.equal(issued.json().command.targetId,owner);assert.deepEqual(issued.json().command.actor,actor);assert.deepEqual(received,['owner']);
 }finally{await app.close();await f.close();}
});

test('revocation during an in-flight principal lookup cannot register a late shell event target',async()=>{
 const f=await integrationFixture(),app=Fastify();try{
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db)),shell=new ShellService(f.db);principals.install(app);errors(app);registerShellRoutes(app,{shell,auth,origin:f.config.origin});
  const credential=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'screen'}),selected=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),resolve=principals.resolve.bind(principals);
  principals.resolve=async headers=>{const identity=await resolve(headers);selected.resolve();await release.promise;return identity;};
  const response=app.inject({url:'/api/shell/events?clientId='+randomUUID(),headers:{authorization:'Bearer '+credential.token}}).then(value=>value);await selected.promise;await principals.revoke(credential.token);release.resolve();
  assert.equal((await response).statusCode,401);assert.equal(shell.targets.targets.size,0);
 }finally{await app.close();await f.close();}
});

test('structured mutations fenced after credential mint never enqueue, while owner commands remain independent',async()=>{
 const f=await integrationFixture(),app=Fastify();try{
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db)),shell=new ShellService(f.db);principals.install(app);errors(app);registerShellRoutes(app,{shell,auth,origin:f.config.origin});
  const target=randomUUID(),received:string[]=[];await shell.connect({id:target,kind:'owner',identity:f.owner.id,send:command=>received.push(command.id)});
  const invocation:TrustedMainInvocation={requestId:randomUUID(),sessionKey:'agent:main:cancel-after-mint',sessionId:randomUUID(),nativeExecutionRunId:randomUUID(),toolCallId:randomUUID()},credential=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools',invocation});
  await f.db.sql`INSERT INTO main_execution_fences(native_session_key,native_session_id,native_execution_run_id,reason) VALUES(${invocation.sessionKey},${invocation.sessionId},${invocation.nativeExecutionRunId},'controlled-cancel')`;
  // Admission must reach the shell transaction: the credential itself remains valid after its execution is fenced.
  const cancelled=await app.inject({method:'POST',url:'/api/shell/commands',headers:{authorization:'Bearer '+credential.token},payload:{kind:'show-desktop'}});assert.equal(cancelled.statusCode,409);assert.equal(cancelled.json().error.code,'main_execution_cancelled');assert.equal((await f.db.sql`SELECT 1 FROM shell_commands`).length,0);assert.deepEqual(received,[]);
  await shell.command({kind:'owner',id:f.owner.id},{kind:'show-desktop'});assert.equal(received.length,1);
 }finally{await app.close();await f.close();}
});

test('cancellation after durable enqueue rejects once, notifies pending queue and never replays on reconnect',async()=>{
 const f=await integrationFixture(),shell=new ShellService(f.db);try{
  const target=randomUUID(),received:string[]=[],cancelled:string[]=[],invocation={requestId:randomUUID(),sessionKey:'agent:main:cancel-after-enqueue',sessionId:randomUUID(),nativeExecutionRunId:randomUUID(),toolCallId:randomUUID()},actor={kind:'main' as const,id:randomUUID()};
  await shell.connect({id:target,kind:'owner',identity:f.owner.id,send:command=>received.push(command.id),cancel:id=>cancelled.push(id)});
  const transact=f.db.tx.bind(f.db);let injected=false;f.db.tx=async operation=>{const result=await transact(operation);if(!injected){injected=true;await f.db.sql`INSERT INTO main_execution_fences(native_session_key,native_session_id,native_execution_run_id,reason) VALUES(${invocation.sessionKey},${invocation.sessionId},${invocation.nativeExecutionRunId},'controlled-cancel')`;await shell.fenceSession(invocation);}return result;};
  await assert.rejects(()=>shell.command(actor,{kind:'show-desktop'},invocation),{code:'main_execution_cancelled'});const [pending]=await f.db.sql`SELECT id,state,reason FROM shell_commands`;assert.equal(pending!.state,'rejected');assert.equal(pending!.reason,'main_execution_cancelled');assert.equal(received.length,0);assert.deepEqual(cancelled,[pending!.id]);
  await shell.connect({id:target,kind:'owner',identity:f.owner.id,send:command=>received.push(command.id)});assert.equal(received.length,0);assert.equal((await shell.report('owner',f.owner.id,{clientId:target,focused:true,windows:[],ack:{id:pending!.id,status:'applied'}})).settled,false);
 }finally{shell.close();await f.close();}
});

test('same-principal reconnect during final admission cannot dispatch through the old still-open transport',async()=>{
 const f=await integrationFixture(),shell=new ShellService(f.db);try{
  const id=randomUUID(),oldReceived:string[]=[],newReceived:string[]=[];await shell.connect({id,kind:'owner',identity:f.owner.id,send:command=>oldReceived.push(command.id)});
  // SQLite serialises transactions: a reconnect on another chain cannot commit inside final admission (it would join
  // that transaction), so the reconnect commits and re-registers immediately before the final admission transaction.
  const transact=f.db.tx.bind(f.db);let admissions=0,intercepted=false;
  f.db.tx=async operation=>{if(++admissions===2&&!intercepted){intercepted=true;await shell.connect({id,kind:'owner',identity:f.owner.id,send:command=>newReceived.push(command.id)});}return transact(operation);};
  await assert.rejects(()=>shell.command({kind:'owner',id:f.owner.id},{kind:'show-desktop',targetId:id}),{code:'main_execution_cancelled'});assert.equal(intercepted,true);assert.equal(oldReceived.length,0);assert.equal(newReceived.length,0);
  const [row]=await f.db.sql`SELECT state,reason FROM shell_commands`;assert.equal(row!.state,'expired');assert.equal(row!.reason,'target_reconnected');
  await shell.command({kind:'owner',id:f.owner.id},{kind:'show-desktop',targetId:id});assert.equal(oldReceived.length,0);assert.equal(newReceived.length,1);
 }finally{shell.close();await f.close();}
});
