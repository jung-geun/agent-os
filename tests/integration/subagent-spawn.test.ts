import Fastify from 'fastify';
import {randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AgentCreate,AppError,type Principal} from '@agent-os/contracts';
import {buildSandboxPolicy,libraryVolumeName,workVolumeName} from '@agent-os/runtime';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {LibraryService,registerLibraryRoutes,type LibraryVolumes} from '../../apps/control/src/library.ts';
import {registerAgentRoutes} from '../../apps/control/src/agents.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {claimNext,lockScheduler} from '../../apps/control/src/scheduler.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import type {ShellService} from '../../apps/control/src/shell.ts';
import {StandaloneControlService,readStandaloneControlToken,setStandaloneControlCapabilities} from '../../apps/control/src/standalone-control.ts';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createComputerMcpServer} from '../../scripts/agentos-computer-mcp.ts';
import {parseSubagentsInput} from '../../packages/openclaw-agentos-control/subagents.ts';
import {agentServices} from './services.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
function mcpToolText(result:unknown):string{
 if(!result||typeof result!=='object'||!('content' in result)||!Array.isArray(result.content))throw new Error('MCP tool returned no content array');
 for(const item of result.content)if(item&&typeof item==='object'&&'type' in item&&item.type==='text'&&'text' in item&&typeof item.text==='string')return item.text;
 throw new Error('MCP tool returned no text block');
}

// Real database, scheduler, library, orchestration and cleanup. Only the provider descriptor is a local
// synthetic file and snapshot volumes are recorded in memory: no Docker, OpenShell sandbox, login or inference.
const spec={id:'fixture-spawn-model',name:'Synthetic spawn fixture',api:'openai-responses',provider:'openai',contextWindow:4096,maxTokens:100,reasoning:false,input:['text'] as ('text'|'image')[],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
interface Spawned {agent_id:string;session_id:string;run_id:string;permissions:string[];retention:string}
const authority=(capabilities:string[],options:{id?:string;assertCurrent?:()=>Promise<void>}={})=>({actor:{kind:'main' as const,id:'external:'+(options.id??randomUUID())},capabilities,assertCurrent:options.assertCurrent??(async()=>{})});
describe('main-agent and Pi sub-agent spawn, per-child removal and bundles',()=>{
 let f:IntegrationFixture,models:ModelConnectionService;
 beforeEach(async()=>{f=await integrationFixture();models=new ModelConnectionService(join(f.root,'central-providers'));},60000);
 afterEach(async()=>{await models?.close();await f?.close();},60000);
 async function setup(){
  const connectionId=randomUUID(),directory=join(f.root,'central-providers',connectionId),secret='SYNTHETIC-SPAWN-NOT-A-CREDENTIAL';
  await mkdir(directory,{recursive:true,mode:0o700});
  await writeFile(join(directory,'connection.json'),JSON.stringify({id:connectionId,providerId:'openai',label:'Synthetic spawn connection',methodId:'fixture-protocol',status:'configured',verification:'unverified',createdAt:new Date().toISOString(),environment:{OPENAI_API_KEY:secret},profiles:[],config:{},models:[{...spec,baseUrl:'https://fixture.invalid/v1'}]}),{mode:0o600});
  const volumes:LibraryVolumes={async ensure(id){return {workVolume:workVolumeName(id),libraryVolume:libraryVolumeName(id)};},async appendSnapshot(_id,snapshot){return '/sandbox/library/profiles/'+snapshot.profileHash;}};
  const library=new LibraryService(f.db,f.config,volumes,models),agents=await agentServices(f);agents.dependencies.library=library;agents.dependencies.models=models;
  await library.seedDefaults(f.owner);
  const model={authMode:'connection',model:spec.id,provider:spec.provider,modelConnectionId:connectionId};
  const networkPolicy=buildSandboxPolicy([{name:'approved_docs',host:'docs.example.com',binaries:['/usr/local/bin/node'],readOnly:true}]);
  const worker=await library.publish(f.owner,{kind:'agent_template',name:'spawn-worker',expectedHash:null,content:'Synthetic spawned worker instructions.',manifest:{harness:'pi',description:'Spawn worker fixture',...model,permissions:['agent:status','knowledge:read','sandbox:exec','vm:use'],delegablePermissions:['knowledge:read','vm:use'],networkPolicy,limits:{maxTurns:5,maxTokens:5000,timeoutMs:600000}}});
  const create=async(name:string,templateId:string,templateHash:string,retention:'persistent'|'ephemeral'='persistent')=>{
   const prepared=await agents.prepareCreation(randomUUID(),AgentCreate.parse({name,templateId,templateHash,retention}));
   await f.db.tx(async sql=>{await lockScheduler(sql);await agents.insertPrepared(sql,f.owner,prepared);});
   return prepared.id;
  };
  await f.db.sql`INSERT INTO settings(key,value) VALUES('admission',${f.db.sql.json({accepting:true})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  await f.db.sql`UPDATE scheduler_limits SET max_runs=8,max_sandboxes=8 WHERE singleton`;
  return {agents,library,worker,model,secret,create};
 }
 const lifecycle=async(id:string)=>String((await f.db.sql`SELECT lifecycle FROM agents WHERE id=${id}`)[0]!.lifecycle);

 it('lets an authorized main agent spawn a pinned ephemeral child without a run and reaps it on its own completion',async()=>{
  const {agents,worker}=await setup(),main=authority(['agent:spawn']),other=authority(['agent:spawn']);
  const request={action:'spawn',template_id:worker.id,template_hash:worker.hash,task:'Synthetic delegated task',idempotency_key:'child-1'};
  const child=await agents.orchestration.main(main,request) as Spawned;
  expect(child).toMatchObject({retention:'ephemeral',template_id:worker.id,template_hash:worker.hash});
  // Template ∩ main ceiling ∩ current connection grant: vm:use needs the source's own vm:use.
  expect([...child.permissions].sort()).toEqual(['agent:status','knowledge:read','sandbox:exec']);
  expect((await f.db.sql`SELECT permissions FROM agent_access WHERE agent_id=${child.agent_id}`)[0]!.permissions.sort()).toEqual([...child.permissions].sort());
  const [delegation]=await f.db.sql`SELECT caller_run_id,caller_session_id,created_by_actor,created_agent FROM delegations WHERE target_run_id=${child.run_id}`;
  expect(delegation).toEqual({caller_run_id:null,caller_session_id:null,created_by_actor:'main:'+main.actor.id,created_agent:true});
  expect((await agents.detail(f.owner,child.agent_id)).spawned).toBe(true);
  expect((await f.db.sql`SELECT retention,owner_root_run_id,lifecycle FROM agents WHERE id=${child.agent_id}`)[0]).toEqual({retention:'ephemeral',owner_root_run_id:child.run_id,lifecycle:'active'});
  expect((await f.db.sql`SELECT parent_run_id,root_run_id,principal_id,state FROM runs WHERE id=${child.run_id}`)[0]).toEqual({parent_run_id:null,root_run_id:child.run_id,principal_id:'main:'+main.actor.id,state:'queued'});
  // A delegation names exactly one creator.
  await expect(f.db.sql`INSERT INTO delegations(target_run_id,target_session_id,permissions,created_agent) VALUES(${child.run_id},${child.session_id},${[]},true)`).rejects.toThrow();
  // Idempotent replay; reusing the key for another payload is refused.
  expect(await agents.orchestration.main(main,request)).toEqual(child);
  await expect(agents.orchestration.main(main,{...request,task:'Different task'})).rejects.toMatchObject({code:'idempotency_conflict'});
  // Another main source can neither observe nor control this child.
  for(const input of [{action:'status',run_id:child.run_id},{action:'status',agent_id:child.agent_id},{action:'wait',run_id:child.run_id,timeout_ms:1},{action:'cancel',run_id:child.run_id},{action:'close',session_id:child.session_id},{action:'bundle',agent_id:child.agent_id,name:'stolen-bundle',expected_hash:null}])await expect(agents.orchestration.main(other,input)).rejects.toMatchObject({code:'not_found'});
  expect((await agents.orchestration.main(other,{action:'list'}) as {children:unknown[]}).children).toEqual([]);
  const listed=await agents.orchestration.main(main,{action:'list'}) as {children:{agent_id:string}[];templates:{id:string;hash:string}[]};
  expect(listed.children.map(row=>row.agent_id)).toEqual([child.agent_id]);expect(listed.templates).toContainEqual(expect.objectContaining({id:worker.id,hash:worker.hash,bundle:false}));
  await expect(agents.action(f.owner,child.agent_id,{action:'promote'})).rejects.toMatchObject({code:'forbidden'});
  // Live child limit and revoked source authority refuse before any agent row exists.
  await f.db.sql`UPDATE scheduler_limits SET max_root_children=1 WHERE singleton`;
  await expect(agents.orchestration.main(main,{...request,idempotency_key:'child-2'})).rejects.toMatchObject({code:'capacity_exceeded'});
  await f.db.sql`UPDATE scheduler_limits SET max_root_children=8 WHERE singleton`;
  await expect(agents.orchestration.main(authority(['agent:spawn'],{id:main.actor.id.slice(9),assertCurrent:async()=>{throw new AppError('forbidden','Synthetic revoked source',403);}}),{...request,idempotency_key:'child-3'})).rejects.toMatchObject({code:'forbidden'});
  expect(await f.db.sql`SELECT id FROM agents`).toEqual([{id:child.agent_id}]);
  // Per-child completion: the main-created child is removed as soon as its own run is terminal.
  expect(await agents.orchestration.main(main,{action:'cancel',run_id:child.run_id})).toEqual({state:'cancelled'});
  expect(await lifecycle(child.agent_id)).toBe('archived');
  expect(await f.db.sql`SELECT state FROM sessions WHERE agent_id=${child.agent_id}`).toEqual([{state:'closed'}]);
  expect(await f.db.sql`SELECT 1 FROM queue_reservations WHERE agent_id=${child.agent_id} AND state='held'`).toHaveLength(0);
  // Durable history stays readable by its creator after removal.
  expect(await agents.orchestration.main(main,{action:'status',run_id:child.run_id})).toMatchObject({state:'cancelled'});
  expect(await agents.orchestration.main(main,{action:'wait',run_id:child.run_id,timeout_ms:1000})).toMatchObject({state:'cancelled',wait_timed_out:false});
 },30000);

 it('removes a Pi-spawned child on its own completion while the caller tree keeps running',async()=>{
  const {agents,library,worker,model,create}=await setup();
  const parentTemplate=await library.publish(f.owner,{kind:'agent_template',name:'spawn-parent',expectedHash:null,content:'Synthetic parent.',manifest:{harness:'pi',description:'Parent fixture',...model,permissions:['agent:spawn','agent:send','agent:status','agent:close','knowledge:read','sandbox:exec'],delegablePermissions:['agent:status','knowledge:read']}});
  const parentId=await create('Pi parent fixture',parentTemplate.id,parentTemplate.hash);
  const session=await agents.createSession(f.owner,parentId),parentRun=await agents.submit(f.owner,session.id,{prompt:'Parent task',idempotencyKey:randomUUID()});
  const claimed=await claimNext(f.db);expect(claimed?.id).toBe(parentRun.runId);await f.db.sql`UPDATE runs SET state='running' WHERE id=${parentRun.runId}`;
  const parent:Principal={id:'agent:'+parentId,kind:'agent',agentId:parentId,runId:parentRun.runId,sessionId:session.id,leaseEpoch:Number(claimed!.lease_epoch),permissions:[],prefixes:[]};
  await expect(agents.invokeTool('agent_spawn',{template_id:worker.id,task:'Unpinned',idempotency_key:'unpinned'},parent)).rejects.toThrow();
  await expect(agents.invokeTool('agent_spawn',{template_id:worker.id,template_hash:worker.hash,task:'Persistent',retention:'persistent',idempotency_key:'persistent'},parent)).rejects.toThrow();
  await expect(agents.invokeTool('agent_spawn',{template_id:worker.id,template_hash:'d'.repeat(64),task:'Unknown version',idempotency_key:'unknown'},parent)).rejects.toMatchObject({code:'not_found'});
  const child=await agents.invokeTool('agent_spawn',{template_id:worker.id,template_hash:worker.hash,task:'Child task',idempotency_key:'pi-child'},parent) as Spawned;
  expect(child.retention).toBe('ephemeral');
  // Template ∩ caller grant ∩ caller delegable permissions.
  expect([...(await agents.detail(f.owner,child.agent_id)).profile.permissions].sort()).toEqual(['agent:status','knowledge:read']);
  expect((await f.db.sql`SELECT caller_run_id,created_by_actor,created_agent FROM delegations WHERE target_run_id=${child.run_id}`)[0]).toEqual({caller_run_id:parentRun.runId,created_by_actor:null,created_agent:true});
  await expect(agents.action(f.owner,child.agent_id,{action:'promote'})).rejects.toMatchObject({code:'forbidden'});
  await agents.cancel(f.owner,child.run_id);
  // A parent follow-up window remains while the child session is open and recently finished.
  expect(await lifecycle(child.agent_id)).toBe('active');
  await agents.cleanupEphemeral();expect(await lifecycle(child.agent_id)).toBe('active');
  // A live explicit waiter keeps the finished child even after the parent releases it by closing its session.
  await f.db.sql`INSERT INTO wait_edges(caller_run_id,target_run_id,kind,expires_at) VALUES(${parentRun.runId},${child.run_id},'explicit',now()+interval '1 minute')`;
  expect(await agents.invokeTool('agent_close',{session_id:child.session_id},parent)).toEqual({state:'closed'});
  await agents.cleanupEphemeral();expect(await lifecycle(child.agent_id)).toBe('active');
  await f.db.sql`DELETE FROM wait_edges WHERE caller_run_id=${parentRun.runId} AND target_run_id=${child.run_id}`;
  await agents.cleanupEphemeral();expect(await lifecycle(child.agent_id)).toBe('archived');
  // Removal followed the child's own runs; the caller root is still executing.
  expect((await f.db.sql`SELECT state FROM runs WHERE id=${parentRun.runId}`)[0]!.state).toBe('running');
  expect(await lifecycle(parentId)).toBe('active');
 },30000);

 it('reaps a run-less ephemeral agent without an owner root only after the bounded idle window',async()=>{
  const {agents,worker,create}=await setup();
  const ephemeral=await create('Run-less ephemeral fixture',worker.id,worker.hash,'ephemeral'),persistent=await create('Run-less persistent fixture',worker.id,worker.hash);
  await agents.cleanupEphemeral();
  expect(await lifecycle(ephemeral)).toBe('active');
  await f.db.sql`UPDATE agents SET created_at=now()-interval '11 minutes' WHERE id IN (${ephemeral},${persistent})`;
  await agents.cleanupEphemeral();
  expect(await lifecycle(ephemeral)).toBe('archived');expect(await lifecycle(persistent)).toBe('active');
 },30000);

 it('bundles a spawned child with full fidelity and relaunches it pinned without widening authority',async()=>{
  const {agents,library,worker,model,secret}=await setup(),source=randomUUID(),main=authority(['agent:spawn','vm:use'],{id:source});
  const first=await agents.orchestration.main(main,{action:'spawn',template_id:worker.id,template_hash:worker.hash,task:'Original task',idempotency_key:'original'}) as Spawned;
  expect(first.permissions).toContain('vm:use');
  const original=(await agents.detail(f.owner,first.agent_id)).profile;
  // Owner allowances applied after creation live in settings and override the profile baseline. An allowance name containing
  // "token" is an owner label, not a credential, and must not block bundling.
  const allowed=buildSandboxPolicy([{name:'github_token_api',host:'api.github.com',binaries:['/usr/local/bin/node'],readOnly:true}]);
  await f.db.sql`INSERT INTO settings(key,value) VALUES(${'network:'+first.agent_id},${f.db.sql.json({policy:allowed,allowances:[{name:'github_token_api',host:'api.github.com',port:443,binaries:['/usr/local/bin/node'],readOnly:true}],applying:false})})`;
  expect((await agents.network(f.owner,first.agent_id)).policy).toEqual(allowed);
  const effective={...original,networkPolicy:allowed};
  // A finished (already removed) child can still be bundled by its creator from its immutable profile.
  await agents.orchestration.main(main,{action:'cancel',run_id:first.run_id});expect(await lifecycle(first.agent_id)).toBe('archived');
  const bundle=await agents.orchestration.main(main,{action:'bundle',agent_id:first.agent_id,name:'reusable-worker',description:'Reusable synthetic worker',expected_hash:null}) as {bundle_id:string;bundle_hash:string;version:number;unchanged:boolean};
  expect(bundle).toMatchObject({version:1,unchanged:false});
  const [stored]=await f.db.sql`SELECT v.metadata,v.content,v.created_by FROM resource_versions v WHERE v.resource_id=${bundle.bundle_id} AND v.content_hash=${bundle.bundle_hash}`;
  expect(stored!.created_by).toBe('main:'+main.actor.id);expect(stored!.content).toBe(original.systemPrompt);
  expect(stored!.metadata).toMatchObject({bundledFrom:{agentId:first.agent_id,profileVersion:1},networkPolicy:allowed,limits:original.limits,permissions:original.permissions,delegablePermissions:original.delegablePermissions,modelConnectionId:original.modelConnectionId,delegateTargets:[]});
  expect(JSON.stringify(stored)).not.toContain(secret);
  // Same name with a stale expected hash is a CAS conflict; versions stay immutable.
  await expect(agents.orchestration.main(main,{action:'bundle',agent_id:first.agent_id,name:'reusable-worker',expected_hash:null})).rejects.toMatchObject({code:'revision_conflict'});
  // Relaunch reproduces the bundled effective configuration exactly under the same authority.
  const relaunched=await agents.orchestration.main(main,{action:'relaunch',bundle_id:bundle.bundle_id,bundle_hash:bundle.bundle_hash,task:'Again',idempotency_key:'again'}) as Spawned;
  expect((await agents.detail(f.owner,relaunched.agent_id)).profile).toEqual(effective);
  expect((await agents.network(f.owner,relaunched.agent_id)).policy).toEqual(allowed);
  const listed=await agents.orchestration.main(main,{action:'list'}) as {templates:{id:string;bundle:boolean}[]};
  expect(listed.templates).toContainEqual(expect.objectContaining({id:bundle.bundle_id,bundle:true}));
  // After the connection loses vm:use, relaunching the same bundle intersects it away.
  const narrowed=await agents.orchestration.main(authority(['agent:spawn'],{id:source}),{action:'relaunch',bundle_id:bundle.bundle_id,bundle_hash:bundle.bundle_hash,task:'Narrowed',idempotency_key:'narrowed'}) as Spawned;
  const without=(permissions:string[])=>permissions.filter(permission=>permission!=='vm:use');
  expect((await agents.detail(f.owner,narrowed.agent_id)).profile).toEqual({...effective,permissions:without(original.permissions),delegablePermissions:without(original.delegablePermissions)});
  // Relaunch accepts only bundles; reviewed templates use spawn.
  await expect(agents.orchestration.main(main,{action:'relaunch',bundle_id:worker.id,bundle_hash:worker.hash,task:'Not a bundle',idempotency_key:'not-bundle'})).rejects.toMatchObject({code:'invalid_input'});
  // Credential-like network fields are never bundled.
  const leaky=await library.publish(f.owner,{kind:'agent_template',name:'leaky-worker',expectedHash:null,content:'Synthetic leaky worker.',manifest:{harness:'pi',description:'Credential-shaped policy fixture',...model,permissions:['agent:status'],networkPolicy:{headers:{authorization:'Bearer synthetic-not-real'}}}});
  const leakyChild=await agents.orchestration.main(main,{action:'spawn',template_id:leaky.id,template_hash:leaky.hash,task:'Leaky',idempotency_key:'leaky'}) as Spawned;
  await expect(agents.orchestration.main(main,{action:'bundle',agent_id:leakyChild.agent_id,name:'leaky-bundle',expected_hash:null})).rejects.toMatchObject({code:'invalid_input'});
  expect(await f.db.sql`SELECT 1 FROM resources WHERE name='leaky-bundle'`).toHaveLength(0);
 },30000);

 it('denies agent credentials the owner create, publish, lifecycle, binding, network and grant handlers',async()=>{
  const {agents,library,worker,create}=await setup(),app=Fastify();
  try{
   const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));principals.install(app);
   app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
   registerAgentRoutes(app,{agents,auth});registerLibraryRoutes(app,{library,auth});await app.ready();
   const target=await create('Owner-managed ephemeral fixture',worker.id,worker.hash,'ephemeral'),grant=await agents.grants(f.owner,target);
   const snapshot=async()=>({agent:(await f.db.sql`SELECT lifecycle,retention,profile_version FROM agents WHERE id=${target}`)[0],grant:(await agents.grants(f.owner,target)).permissions,versions:(await f.db.sql`SELECT count(*)::int AS value FROM resource_versions`)[0]});
   const before=await snapshot();
   for(const actor of [{kind:'main' as const,id:randomUUID()},{kind:'subagent' as const,id:randomUUID()}]){
    const {token}=await principals.mint({actor,purpose:'tools'}),headers={authorization:'Bearer '+token,'content-type':'application/json'};
    const created=await app.inject({method:'POST',url:'/api/agents',headers,payload:{name:'agent-created',templateId:randomUUID(),retention:'persistent'}});
    expect([403,404]).toContain(created.statusCode);
    for(const [method,url,payload] of [['POST','/api/library',{kind:'prompt',name:'agent-published',expectedHash:null,content:'Agent supplied text',manifest:{description:'Delegated publication fixture'}}],['POST','/api/agents/'+target+'/actions',{action:'promote'}],['POST','/api/agents/'+target+'/bindings',{expectedProfileVersion:1,bindings:[],profile:{permissions:['host:invoke','vm:use']}}],['POST','/api/agents/'+target+'/network',{allowances:[]}],['PUT','/api/agents/'+target+'/grants',{permissions:['agent:status','knowledge:read','sandbox:exec','vm:use'],expectedHash:grant.hash}]] as const){
     const response=await app.inject({method,url,headers,payload});
     expect(response.statusCode,method+' '+url).toBe(403);expect(response.json().error.code).toBe('agent_forbidden_account_scope');
    }
    // Ordinary agent-facing session use remains available.
    expect((await app.inject({method:'POST',url:'/api/agents/'+target+'/sessions',headers,payload:{}})).statusCode).toBe(201);
   }
   // Handlers refuse a delegated principal even if a route policy row is ever widened again.
   const delegated={...f.owner,delegated:true as const};
   await expect(agents.action(delegated,target,{action:'promote'})).rejects.toMatchObject({code:'forbidden'});
   await expect(agents.grants(delegated,target,{permissions:[],expectedHash:grant.hash})).rejects.toMatchObject({code:'forbidden'});
   await expect(agents.network(delegated,target,{allowances:[]})).rejects.toMatchObject({code:'forbidden'});
   await expect(library.bind(delegated,target,{expectedProfileVersion:1,bindings:[]})).rejects.toMatchObject({code:'forbidden'});
   expect((await agents.grants(delegated,target)).permissions).toEqual(before.grant);
   expect(await snapshot()).toEqual(before);
   expect(await f.db.sql`SELECT id FROM agents`).toEqual([{id:target}]);
  }finally{await app.close();}
 },30000);

 it('runs unpinned templates such as general-worker only on an explicitly selected central connection',async()=>{
  const {agents,worker,model,secret}=await setup(),main=authority(['agent:spawn']);
  const [general]=await f.db.sql`SELECT r.id,v.content_hash FROM resources r JOIN resource_versions v ON v.resource_id=r.id WHERE r.kind='agent_template' AND r.name='general-worker' ORDER BY v.version DESC LIMIT 1`;
  const listed=await agents.orchestration.main(main,{action:'list'}) as {connections:{id:string;providerId:string;models:string[]}[]|null;templates:{id:string;requiresModelSelection:boolean}[]};
  // The connection's own model comes first; the provider manifest adds the current catalogue after it (manifest-merge.ts).
  expect(listed.connections).toEqual([expect.objectContaining({id:model.modelConnectionId,providerId:'openai',models:expect.arrayContaining([spec.id])})]);
  expect(listed.connections![0]!.models[0]).toBe(spec.id);
  expect(listed.templates.find(item=>item.id===String(general!.id))?.requiresModelSelection).toBe(true);
  expect(listed.templates.find(item=>item.id===worker.id)?.requiresModelSelection).toBe(false);
  expect(JSON.stringify(listed)).not.toContain(secret);
  const base={action:'spawn',template_id:String(general!.id),template_hash:String(general!.content_hash),task:'General task'};
  await expect(agents.orchestration.main(main,{...base,idempotency_key:'no-model'})).rejects.toMatchObject({code:'provider_not_configured'});
  await expect(agents.orchestration.main(main,{...base,idempotency_key:'unknown-connection',model_connection_id:randomUUID(),model:spec.id})).rejects.toMatchObject({code:'provider_not_configured'});
  await expect(agents.orchestration.main(main,{...base,idempotency_key:'absent-model',model_connection_id:model.modelConnectionId,model:'absent-model'})).rejects.toMatchObject({code:'model_unavailable'});
  await expect(agents.orchestration.main(main,{action:'spawn',template_id:worker.id,template_hash:worker.hash,task:'Pinned',idempotency_key:'pinned',model_connection_id:model.modelConnectionId,model:spec.id})).rejects.toMatchObject({code:'invalid_input'});
  expect(await f.db.sql`SELECT 1 FROM agents`).toHaveLength(0);
  const child=await agents.orchestration.main(main,{...base,idempotency_key:'selected',model_connection_id:model.modelConnectionId,model:spec.id}) as Spawned;
  expect((await agents.detail(f.owner,child.agent_id)).profile).toMatchObject({authMode:'connection',modelConnectionId:model.modelConnectionId,provider:'openai',model:spec.id});
  // Seeded worker authority is still intersected with the main ceiling: no vm:use without the connection grant.
  expect(child.permissions).not.toContain('vm:use');expect(child.permissions).not.toContain('agent:spawn');
 },30000);

 it('gates main-agent sub-agent control behind an explicit agent:spawn grant on the standalone path',async()=>{
  const {agents,worker}=await setup(),store=new PrivateStore(join(f.root,'standalone-private'));await store.initialize();
  const id=randomUUID(),label='Synthetic spawn source';
  await setStandaloneControlCapabilities(store,{id,label,capabilities:['resources:read']});
  const authorization='Bearer '+await readStandaloneControlToken(store,id);
  const control=new StandaloneControlService(store,{db:f.db} as unknown as ShellService,{status:async()=>{throw new Error('No metrics expected');}},{subagents:(authority,input,signal)=>agents.orchestration.main(authority,input,signal)});
  const spawn={tool:'agent_os_subagents',input:{action:'spawn',template_id:worker.id,template_hash:worker.hash,task:'Gated task',idempotency_key:'gated'}};
  await expect(control.invoke(await control.authorize(authorization),spawn)).rejects.toMatchObject({code:'forbidden'});
  expect(await f.db.sql`SELECT 1 FROM agents`).toHaveLength(0);
  await setStandaloneControlCapabilities(store,{id,label,capabilities:['agent:spawn']});
  const child=await control.invoke(await control.authorize(authorization),spawn) as Spawned;
  await setStandaloneControlCapabilities(store,{id,label,capabilities:['agent:spawn','vm:use']});
  const server=createComputerMcpServer(async(tool,input,signal)=>{
   const source=await control.authorize(authorization);
   return control.invoke(source,{tool,input},signal);
  }),client=new Client({name:'hermes-main-subagent',version:'1.0.0'}),[clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  try{
   await server.connect(serverTransport);await client.connect(clientTransport);
   expect((await client.listTools()).tools.find(tool=>tool.name==='agent_os_subagents')?.inputSchema).toBeDefined();
   const result=await client.callTool({name:'agent_os_subagents',arguments:{action:'spawn',template_id:worker.id,template_hash:worker.hash,task:'Hermes MCP child task',idempotency_key:'hermes-child'}});
   expect(result.isError).not.toBe(true);
   const child=JSON.parse(mcpToolText(result)) as Spawned;
   expect(child.permissions).toContain('vm:use');
   const wait=await client.callTool({name:'agent_os_subagents',arguments:{action:'wait',run_id:child.run_id,timeout_ms:1}});
   expect(JSON.parse(mcpToolText(wait))).toMatchObject({run_id:child.run_id,wait_timed_out:true});
   await client.callTool({name:'agent_os_subagents',arguments:{action:'cancel',run_id:child.run_id}});
   const settled=await client.callTool({name:'agent_os_subagents',arguments:{action:'wait',run_id:child.run_id,timeout_ms:1000}});
   expect(JSON.parse(mcpToolText(settled))).toMatchObject({run_id:child.run_id,state:'cancelled'});
  }finally{await client.close();await server.close();}
  expect((await f.db.sql`SELECT created_by_actor FROM delegations WHERE target_run_id=${child.run_id}`)[0]!.created_by_actor).toBe('main:external:'+id);
  expect([...child.permissions].sort()).toEqual(['agent:status','knowledge:read','sandbox:exec']);
  // Neither the server contract nor the dependency-free plugin parser accepts actor injection, unpinned templates or caller retention.
  await expect(control.invoke(await control.authorize(authorization),{tool:'agent_os_subagents',input:{action:'list',actor:{kind:'main',id:'forged'}}})).rejects.toThrow();
  for(const input of [{action:'spawn',template_id:worker.id,task:'x',idempotency_key:'k'},{...spawn.input,retention:'persistent'},{action:'list',actor:{kind:'main',id:'forged'}},{action:'bundle',agent_id:randomUUID(),name:'Bad Name',expected_hash:null},{action:'status'}])expect(()=>parseSubagentsInput(input)).toThrow();
  expect(parseSubagentsInput(spawn.input)).toEqual(spawn.input);
 },30000);
});
