import {randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AgentCreate,AgentProfile,type AgentEvent,type RunContext,type ModelStreamRequest,type Principal} from '@agent-os/contracts';
import {libraryVolumeName,workVolumeName} from '@agent-os/runtime';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {LibraryService,type LibraryVolumes} from '../../apps/control/src/library.ts';
import {dispatchModel} from '../../apps/control/src/model-dispatch.ts';
import {claimNext,lockAgent,lockScheduler} from '../../apps/control/src/scheduler.ts';
import {LinuxComputerService} from '../../apps/control/src/linux-computer-service.ts';
import {registerAgentRoutes} from '../../apps/control/src/agents.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {VzSandboxService,type VzSandboxAccess} from '../../apps/control/src/vz-sandbox-service.ts';
import {PiDriver} from '../../packages/runner/src/harness/pi.ts';
import type {RunnerToolRequest} from '../../apps/control/src/runner-client.ts';
import {ShellService} from '../../apps/control/src/shell.ts';
import {StandaloneControlService,setStandaloneControlCapabilities,readStandaloneControlToken} from '../../apps/control/src/standalone-control.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {finishRun} from '../../apps/control/src/run-events.ts';
import type {SystemMetricsService} from '../../apps/control/src/system-metrics.ts';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createComputerMcpServer} from '../../scripts/agentos-computer-mcp.ts';
import {parseModelRequest} from '../../apps/control/src/model-auth-validation.ts';
import {agentServices} from './services.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
function mcpToolText(result:unknown):string{
 if(!result||typeof result!=='object'||!('content' in result)||!Array.isArray(result.content))throw new Error('MCP tool returned no content array');
 for(const item of result.content)if(item&&typeof item==='object'&&'type' in item&&item.type==='text'&&'text' in item&&typeof item.text==='string')return item.text;
 throw new Error('MCP tool returned no text block');
}

// No external account or inference: replace only the provider transport with labelled
// protocol events. Pi, central connection revocation, SQL admission/leases/usage,
// pinned template creation (the spawn path's prepareCreation/insertPrepared), immutable snapshots and isolated workload enqueue execute their actual services.
const spec={id:'fixture-central-model',name:'Synthetic central transport fixture',api:'openai-responses',provider:'openai',contextWindow:4096,maxTokens:100,reasoning:false,input:['text'] as ('text'|'image')[],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
describe('Pi subagents reuse central model authority',()=>{
 let f:IntegrationFixture,models:ModelConnectionService;
 beforeEach(async()=>{f=await integrationFixture();models=new ModelConnectionService(join(f.root,'central-providers'));},60000);
 afterEach(async()=>{await models?.close();vi.restoreAllMocks();await f?.close();},60000);
 async function setup(){
  const connectionId=randomUUID(),directory=join(f.root,'central-providers',connectionId),secret='SYNTHETIC-NOT-A-REAL-CREDENTIAL';
  await mkdir(directory,{recursive:true,mode:0o700});
  await writeFile(join(directory,'connection.json'),JSON.stringify({id:connectionId,providerId:'openai',label:'Synthetic central fixture',methodId:'fixture-protocol',status:'configured',verification:'unverified',createdAt:new Date().toISOString(),environment:{OPENAI_API_KEY:secret},profiles:[],config:{},models:[{...spec,baseUrl:'https://fixture.invalid/v1'}]}),{mode:0o600});
  const snapshots:string[]=[],volumes:LibraryVolumes={async ensure(id){return {workVolume:workVolumeName(id),libraryVolume:libraryVolumeName(id)};},async appendSnapshot(_id,snapshot){snapshots.push(JSON.stringify(snapshot));return '/sandbox/library/profiles/'+snapshot.profileHash;}};
  const library=new LibraryService(f.db,f.config,volumes,models),agents=await agentServices(f);agents.dependencies.library=library;agents.dependencies.models=models;
  await library.seedDefaults(f.owner);
  const template=await library.publish(f.owner,{kind:'agent_template',name:'central-pi-worker',expectedHash:null,content:'Use only the reviewed synthetic transport fixture.',manifest:{harness:'pi',description:'Pi central-auth fixture',authMode:'connection',model:spec.id,provider:spec.provider,modelConnectionId:connectionId}});
  // The owner no longer creates sub-agents over HTTP; fixtures use the same pinned creation path as spawn.
  const create=async(name:string,templateId:string,templateHash?:string)=>{
   const [latest]=await f.db.sql`SELECT content_hash FROM resource_versions WHERE resource_id=${templateId} ORDER BY version DESC LIMIT 1`;
   const prepared=await agents.prepareCreation(randomUUID(),AgentCreate.parse({name,templateId,templateHash:templateHash??latest!.content_hash,retention:'persistent'}));
   await f.db.tx(async sql=>{await lockScheduler(sql);await agents.insertPrepared(sql,f.owner,prepared);});
   return prepared.id;
  };
  const enqueue=async(name:string,prompt:string)=>{
   const agentId=await create(name,template.id),session=await agents.createSession(f.owner,agentId);
   const run=await agents.submit(f.owner,session.id,{prompt,idempotencyKey:randomUUID()});
   return {agentId,sessionId:session.id,runId:run.runId};
  };
  await f.db.sql`INSERT INTO settings(key,value) VALUES('admission',${f.db.sql.json({accepting:true})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  return {connectionId,directory,secret,snapshots,library,agents,template,enqueue,create};
 }
 it('honors connection-pinned Pi templates for isolated owner workloads without exposing central secrets',async()=>{
  const {agents,template,connectionId,enqueue,snapshots,secret,library,create}=await setup();
  const owner=await agents.detail(f.owner,await create('Owner Pi fixture',template.id));
  const ownerSession=await agents.createSession(f.owner,owner.id),ownerSnapshot=await library.prepareProfile(owner.id,1);
  expect(owner.profile).toMatchObject({harness:'pi',authMode:'connection',modelConnectionId:connectionId,model:spec.id});
  const old=await library.publish(f.owner,{kind:'agent_template',name:'historical-native-worker',expectedHash:null,content:'Historical native template',manifest:{harness:'pi',description:'Historical template fixture'}});
  const [previous]=await f.db.sql`SELECT * FROM resource_versions WHERE resource_id=${old.id}`;
  await f.db.sql`INSERT INTO resource_versions(resource_id,content_hash,kind,version,path,content,required_permissions,metadata,created_by) VALUES(${old.id},${'b'.repeat(64)},'agent_template',2,${'historical-native/'+old.id},${previous.content},${previous.required_permissions},${f.db.sql.json({...previous.metadata,harness:'claude',authMode:'subscription'})},${f.owner.id})`;
  const listed=await library.list(f.owner,{limit:100});expect(listed.nextCursor).toBeNull();
  expect(listed.items.find(item=>item.id===old.id)?.metadata).toMatchObject({harness:'claude',authMode:'subscription'});
  expect(listed.items.find(item=>item.id===template.id)?.metadata).toMatchObject({harness:'pi',authMode:'connection'});
  const before=snapshots.length;
  await expect(create('Rejected native fixture',old.id)).rejects.toMatchObject({code:'model_unavailable'});
  expect(snapshots).toHaveLength(before);
  const templateDetail=await library.get(f.owner,template.id),updatedPrompt='Updated owner-reviewed synthetic Pi instructions.';
  await library.publish(f.owner,{id:template.id,kind:'agent_template',name:'central-pi-worker',expectedHash:template.hash,content:updatedPrompt,manifest:templateDetail.versions[0]!.metadata});
  const workload=await enqueue('Separate owner Pi fixture','Synthetic Pi execution');
  const detail=await agents.detail(f.owner,workload.agentId);expect(detail.profile).toMatchObject({harness:'pi',authMode:'connection',modelConnectionId:connectionId,systemPrompt:updatedPrompt});expect(detail.sessions).toMatchObject([{id:workload.sessionId,harness:'pi',native_session_id:null}]);
  expect(detail.id).not.toBe(owner.id);expect(detail.sandbox.workspace_id).not.toBe(owner.sandbox.workspace_id);expect(detail.sandbox.id).not.toBe(owner.sandbox.id);expect(workload.sessionId).not.toBe(ownerSession.id);
  expect(await agents.getRun(f.owner,workload.runId)).toMatchObject({agent_id:detail.id,session_id:workload.sessionId,principal_id:f.owner.id,parent_run_id:null,root_run_id:workload.runId,state:'queued'});
  const retained=await library.prepareProfile(owner.id,1);expect(retained.profileHash).toBe(ownerSnapshot.profileHash);expect(retained.profile).toEqual(owner.profile);expect(retained.profile.systemPrompt).not.toBe(updatedPrompt);
  // Template hash pinning: the prior immutable version still resolves exactly, and an unknown version is refused.
  const pinned=await agents.detail(f.owner,await create('Pinned prior template fixture',template.id,template.hash));expect(pinned.profile.systemPrompt).toBe(owner.profile.systemPrompt);
  await expect(create('Unknown version fixture',template.id,'f'.repeat(64))).rejects.toMatchObject({code:'not_found'});
  expect(snapshots.join('\n')).not.toContain(secret);expect(JSON.stringify({owner,detail,retained})).not.toContain(secret);
 });
 it('runs actual Pi through the central stream and durably denies further requests after connection revocation',async()=>{
  const {agents,connectionId,enqueue,directory,secret}=await setup();
  const workload=await enqueue('Owner central stream fixture','Synthetic Pi response');
  const claimed=await claimNext(f.db);expect(claimed?.id).toBe(workload.runId);
  const upstream=randomUUID();await f.db.sql`UPDATE sandboxes SET upstream_id=${upstream},observed_state='running' WHERE agent_id=${workload.agentId}`;await f.db.sql`UPDATE runs SET state='running' WHERE id=${workload.runId}`;
  const detail=await agents.detail(f.owner,workload.agentId),profile=AgentProfile.parse(detail.profile),entered=Promise.withResolvers<void>();let requests=0,aborted=false,hold=false;
  vi.spyOn(models.runtime,'stream').mockImplementation(async function*(_connection,_model,_context,_options,authority){
   requests++;expect(_connection).toBe(connectionId);await authority.assertCurrent();
   if(hold){entered.resolve();const stopped=Promise.withResolvers<void>(),stop=()=>{aborted=true;stopped.resolve();};if(authority.signal?.aborted)stop();else authority.signal?.addEventListener('abort',stop,{once:true});await stopped.promise;await authority.assertCurrent();}
   const message={role:'assistant' as const,api:spec.api,provider:spec.provider,model:spec.id,content:[{type:'text' as const,text:'Synthetic central Pi response.'}],stopReason:'stop' as const,endTurn:true,usage:{input:2,output:3,cacheRead:0,cacheWrite:0,totalTokens:5,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},timestamp:Date.now()};
   yield {type:'start',partial:{...message,content:[]}};yield {type:'done',reason:'stop',message};
  });
  const events:AgentEvent[]=[],stateDir=join(f.root,'pi-sandbox-state');
  const context:RunContext={cwd:f.root,stateDir,profile,tools:[],credentialRef:'CENTRAL_CONNECTION',credentialEnv:{},mcpUrl:'http://127.0.0.1:8081/mcp',mcpToken:randomUUID(),signal:new AbortController().signal,invokeTool:async()=>{throw new Error('No fixture tools');},streamModel:(request,signal)=>dispatchModel(f.db,models,{...JSON.parse(JSON.stringify(request)) as ModelStreamRequest,agentId:workload.agentId,sandboxId:upstream,generation:1,runId:workload.runId,leaseEpoch:Number(claimed!.lease_epoch),requestId:randomUUID()},signal??new AbortController().signal)};
  const input={runId:workload.runId,sessionId:workload.sessionId,profileVersion:1,prompt:'Synthetic central response only',limits:profile.limits};
  for await(const event of new PiDriver().run(input,context))events.push(event);
  expect(events.some(event=>event.type==='message.final'&&event.payload.text==='Synthetic central Pi response.')).toBe(true);expect(requests).toBe(1);
  hold=true;const resumed=events.filter(event=>event.type==='native.session').at(-1)!,failure=(async()=>{for await(const _event of new PiDriver().run({...input,prompt:'Revocation fixture',nativeSessionId:workload.sessionId,checkpoint:resumed.payload.checkpoint},context)){} })();
  const rejected=expect(failure).rejects.toMatchObject({code:'provider_not_configured'});await entered.promise;
  await models.disconnect(connectionId,{assertCurrent:async()=>{}});await rejected;expect(aborted).toBe(true);expect(requests).toBe(2);
  await expect(models.resolveProfile(profile)).rejects.toMatchObject({code:'provider_not_configured'});
  const restarted=new ModelConnectionService(join(f.root,'central-providers'));
  try{
   await expect(restarted.resolveProfile(profile)).rejects.toMatchObject({code:'provider_not_configured'});
   const retry=async()=>{for await(const _event of restarted.stream(profile,{context:{messages:[]},options:{}},{signal:new AbortController().signal,assertCurrent:async()=>{}})){};};
   await expect(retry()).rejects.toMatchObject({code:'provider_not_configured'});
   expect(requests).toBe(2);
  }finally{await restarted.close();}
  const rows=await f.db.sql`SELECT state FROM model_requests WHERE run_id=${workload.runId} ORDER BY started_at`;
  expect(rows.map(row=>row.state)).toEqual(['completed','interrupted']);
  expect(await readFile(join(directory,'connection.json'),'utf8')).not.toContain(secret);
  const transcript=await readFile(String(resumed.payload.nativeStatePath),'utf8');expect(transcript).not.toContain(secret);expect(transcript).toContain('Synthetic central Pi response.');
 },30000);
 it('keeps VM owner assignments after Pi completion and drains them before explicit vm capability revocation',async()=>{
  const {agents,library,template,enqueue}=await setup(),saved=await library.get(f.owner,template.id);
  await library.publish(f.owner,{id:template.id,kind:'agent_template',name:'central-pi-worker',expectedHash:template.hash,content:saved.versions[0]!.content,manifest:{...saved.versions[0]!.metadata,permissions:['vm:use']}});
  const workload=await enqueue('Persistent VM assignment fixture','Finish normally'),claimed=await claimNext(f.db);
  expect(claimed?.id).toBe(workload.runId);await f.db.sql`UPDATE runs SET state='running' WHERE id=${workload.runId}`;
  const goldenId=randomUUID(),vmId=randomUUID(),leaseId=randomUUID(),actor={kind:'subagent' as const,id:workload.agentId},now=new Date().toISOString();
  await f.db.sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${goldenId},${f.db.sql.json({id:goldenId,name:'Synthetic persistent assignment fixture',cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3,createdAt:now,ssh:{username:'guest',hostPublicKey:'ssh-ed25519 AAAA',port:22}})})`;
  await f.db.sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) VALUES(${vmId},${goldenId},${f.db.sql.json({id:vmId,name:'Persistent assignment fixture',goldenImage:goldenId,cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3})},'stopped')`;
  await f.db.sql`INSERT INTO vz_sandbox_leases(id,sandbox_id,actor,permissions,expires_at) VALUES(${leaseId},${vmId},${f.db.sql.json(actor)},${f.db.sql.json(['exec','screenshot','input'])},now()+interval '5 minutes')`;
  const vz=new VzSandboxService(join(f.root,'vz-persistent-fixture'),undefined,f.db.sql);agents.dependencies.vz=vz;await vz.initialize();
  try{
   const revoke=vi.spyOn(vz,'revokeActor');
   const lifecycle=agents as unknown as {completeQuiescent(id:string,state:'succeeded'):Promise<void>};
   await lifecycle.completeQuiescent(workload.runId,'succeeded');
   expect(revoke).not.toHaveBeenCalled();expect((await vz.leases(vmId))[0]?.revokedAt).toBeNull();
   const grant=await agents.grants(f.owner,workload.agentId);
   revoke.mockImplementationOnce(async()=>{
    await f.db.tx(async sql=>{await lockScheduler(sql);await lockAgent(sql,workload.agentId);});
    throw new Error('Synthetic drain failure');
   });
   await expect(agents.grants(f.owner,workload.agentId,{permissions:[],expectedHash:grant.hash})).rejects.toThrow('Synthetic drain failure');
   expect((await agents.grants(f.owner,workload.agentId)).permissions).toEqual(['vm:use']);
   await agents.grants(f.owner,workload.agentId,{permissions:[],expectedHash:grant.hash});
   expect(revoke).toHaveBeenLastCalledWith(actor);expect((await vz.leases(vmId))[0]?.revokedAt).not.toBeNull();
   expect((await agents.grants(f.owner,workload.agentId)).permissions).toEqual([]);
  }finally{await vz.close();}
 });
 it('dispatches owner-leased VM tools from a real Pi exchange and sends screenshots as model images',async()=>{
  const {agents,library,template,enqueue}=await setup();
  const tools=await f.db.sql`SELECT r.id,v.content_hash FROM resources r JOIN LATERAL (SELECT content_hash FROM resource_versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true WHERE r.kind='tool' AND r.name IN ('vm-list','vm-provision','vm-exec','vm-screenshot','vm-input','vm-lifecycle')`;
  expect(tools).toHaveLength(6);
  const saved=await library.get(f.owner,template.id);
  await library.publish(f.owner,{id:template.id,kind:'agent_template',name:'central-pi-worker',expectedHash:template.hash,content:saved.versions[0]!.content,manifest:{...saved.versions[0]!.metadata,permissions:['vm:use'],tools:tools.map(tool=>({id:tool.id,hash:tool.content_hash}))}});
  const workload=await enqueue('VM-approved Pi fixture','Use the approved VM'),sibling=await enqueue('Sibling Pi fixture','No VM grant');
  const claimed=await claimNext(f.db);expect(claimed?.id).toBe(workload.runId);
  const upstream=randomUUID();
  await f.db.sql`UPDATE sandboxes SET upstream_id=${upstream},observed_state='running' WHERE agent_id=${workload.agentId}`;
  await f.db.sql`UPDATE runs SET state='running' WHERE id=${workload.runId}`;
  const goldenId=randomUUID(),vmId=randomUUID(),leaseId=randomUUID(),actor={kind:'subagent',id:workload.agentId},now=new Date().toISOString();
  const golden={id:goldenId,name:'Synthetic VM metadata fixture',cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3,createdAt:now,ssh:{username:'guest',hostPublicKey:'ssh-ed25519 AAAA',port:22}};
  await f.db.sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${goldenId},${f.db.sql.json(golden)})`;
  await f.db.sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) VALUES(${vmId},${goldenId},${f.db.sql.json({id:vmId,name:'Approved VM fixture',goldenImage:goldenId,cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3})},'stopped')`;
  await f.db.sql`INSERT INTO vz_sandbox_leases(id,sandbox_id,actor,permissions,expires_at) VALUES(${leaseId},${vmId},${f.db.sql.json(actor)},${f.db.sql.json(['exec','screenshot','input'])},now()+interval '5 minutes')`;
  await f.db.sql`INSERT INTO computer_provisions(actor,runtime,sandbox_id,ready) VALUES(${f.db.sql.json(actor)},'vz',${vmId},true)`;
  const vz=new VzSandboxService(join(f.root,'vz-fixture'),undefined,f.db.sql);agents.dependencies.vz=vz;
  await vz.initialize();
  try{
   const principal:Principal={id:'agent:'+workload.agentId,kind:'agent',agentId:workload.agentId,runId:workload.runId,leaseEpoch:Number(claimed!.lease_epoch),permissions:[],prefixes:[]};
   const siblingClaim=await claimNext(f.db);expect(siblingClaim?.id).toBe(sibling.runId);
   await f.db.sql`UPDATE runs SET state='running' WHERE id=${sibling.runId}`;
   const siblingPrincipal:Principal={...principal,id:'agent:'+sibling.agentId,agentId:sibling.agentId,runId:sibling.runId,leaseEpoch:Number(siblingClaim!.lease_epoch)};
   expect(await agents.invokeTool('vm_list',{},siblingPrincipal)).toEqual({items:[]});
   await expect(agents.invokeTool('vm_exec',{sandboxId:vmId,leaseId,command:'uname -s'},siblingPrincipal)).rejects.toMatchObject({code:'forbidden'});
   await expect(agents.invokeTool('vm_exec',{sandboxId:vmId,leaseId:randomUUID(),command:'uname -s'},principal)).rejects.toMatchObject({code:'forbidden'});
   await expect(agents.invokeTool('vm_list',{actor:{kind:'subagent',id:sibling.agentId}},principal)).rejects.toThrow();
   await expect(agents.invokeTool('vm_list',{},f.owner)).rejects.toMatchObject({code:'forbidden'});
   // An existing lease never widens a delegated run's narrowed profile authority.
   await f.db.sql`INSERT INTO delegations(caller_run_id,caller_session_id,target_run_id,target_session_id,permissions) VALUES(${sibling.runId},${sibling.sessionId},${workload.runId},${workload.sessionId},${[]})`;
   await expect(agents.invokeTool('vm_list',{},principal)).rejects.toMatchObject({code:'forbidden'});
   await expect(agents.invokeTool('vm_exec',{sandboxId:vmId,leaseId,command:'uname -s'},principal)).rejects.toMatchObject({code:'forbidden'});
   await expect(agents.invokeTool('vm_provision',{},principal)).rejects.toMatchObject({code:'forbidden'});
   await f.db.sql`DELETE FROM delegations WHERE caller_run_id=${sibling.runId} AND target_run_id=${workload.runId}`;
   // Only native guest I/O is replaced. Pi, SQL run/epoch checks, catalog binding,
   // durable dispatch and per-instance lease discovery all execute production code.
   const validate=async(access:VzSandboxAccess,signal?:AbortSignal)=>{expect(access).toMatchObject({kind:'agent',actor});expect(signal).toBeInstanceOf(AbortSignal);await access.assertCurrent();};
   const exec=vi.spyOn(vz,'exec').mockImplementation(async(id,input,access,signal)=>{expect(id).toBe(vmId);expect(input).toMatchObject({leaseId,command:'uname -s'});await validate(access,signal);return {operationId:randomUUID(),stdout:'Darwin\n',stderr:'',exitCode:0,signal:null};});
   const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jv2sAAAAASUVORK5CYII=';
   const screenshot=vi.spyOn(vz,'screenshot').mockImplementation(async(id,lease,access,signal)=>{expect(id).toBe(vmId);expect(lease).toBe(leaseId);await validate(access,signal);return {mimeType:'image/png',data:png};});
   const input=vi.spyOn(vz,'input').mockImplementation(async(id,request,access,signal)=>{expect(id).toBe(vmId);expect(request).toEqual({leaseId,input:{kind:'key',key:'enter'}});await validate(access,signal);return {delivered:true};});
   const prepared=await library.prepareProfile(workload.agentId,1),events:AgentEvent[]=[];
   const calls=[{name:'vm_list',args:{}},{name:'vm_exec',args:{sandboxId:vmId,leaseId,command:'uname -s'}},{name:'vm_screenshot',args:{sandboxId:vmId,leaseId}},{name:'vm_input',args:{sandboxId:vmId,leaseId,input:{kind:'key',key:'enter'}}},{name:'vm_lifecycle',args:{sandboxId:vmId,leaseId,action:'stop'}},{name:'vm_provision',args:{}}];
   // The dispatcher is a private transport boundary; expose only its typed test seam.
   const transport=agents as unknown as {dispatchTool(request:RunnerToolRequest):Promise<unknown>};
   const dispatch=transport.dispatchTool.bind(agents);
   let turns=0,pendingComputerObserved=false;
   const context:RunContext={cwd:f.root,stateDir:join(f.root,'pi-vm-state'),profile:prepared.profile,tools:prepared.tools,credentialRef:'CENTRAL_CONNECTION',credentialEnv:{},mcpUrl:'http://127.0.0.1:8081/mcp',mcpToken:randomUUID(),signal:new AbortController().signal,
    invokeTool:async(name,args)=>{
     const result=dispatch({requestId:randomUUID(),agentId:workload.agentId,sandboxId:upstream,generation:1,runId:workload.runId,leaseEpoch:principal.leaseEpoch!,name,args,phase:'execute',state:'pending'});
     void result.catch(()=>{});
     if(name==='vm_lifecycle'){
      let approvalId:string|undefined;
      await vi.waitFor(async()=>{const [pending]=await f.db.sql`SELECT id FROM agent_host_approvals WHERE actor=${f.db.sql.json(actor)} AND execution_kind='computer-retry' AND state='pending'`;expect(pending?.id).toBeTruthy();approvalId=String(pending!.id);},{timeout:5000,interval:20});
      expect((await f.db.sql`SELECT state FROM runs WHERE id=${workload.runId}`)[0]!.state).toBe('running');
      expect((await f.db.sql`SELECT state FROM tool_calls WHERE run_id=${workload.runId} AND name='vm_lifecycle'`)[0]!.state).toBe('running');
      pendingComputerObserved=true;
      // Explicit synthetic owner decision while the original Pi tool is still awaiting.
      await f.db.sql`UPDATE agent_host_approvals SET state='approved',resolved_at=now(),resolved_by=${f.owner.id} WHERE id=${approvalId!}`;
     }
     return result;
    },
    streamModel:async function*(request){
     const parsed=parseModelRequest(JSON.parse(JSON.stringify(request)),100),previous=parsed.context.messages.filter(message=>message.role==='toolResult').at(-1);
     if(turns===1)expect(previous?.content).toEqual([{type:'text',text:expect.stringContaining(leaseId)}]);
     if(turns===3)expect(previous?.content).toEqual([{type:'image',mimeType:'image/png',data:png}]);
     const call=calls[turns++],message={role:'assistant' as const,api:spec.api,provider:spec.provider,model:spec.id,content:call?[{type:'toolCall' as const,id:'vm-tool-'+turns,name:call.name,arguments:call.args}]:[{type:'text' as const,text:'VM tools completed.'}],stopReason:call?'toolUse' as const:'stop' as const,endTurn:!call,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},timestamp:Date.now()};
     yield {type:'start',partial:{...message,content:[]}};yield {type:'done',reason:message.stopReason,message};
    },
   };
   for await(const event of new PiDriver().run({runId:workload.runId,sessionId:workload.sessionId,profileVersion:1,prompt:'Use only the approved VM tools',limits:prepared.profile.limits},context))events.push(event);
   expect(turns).toBe(7);expect(exec).toHaveBeenCalledTimes(1);expect(screenshot).toHaveBeenCalledTimes(1);expect(input).toHaveBeenCalledTimes(1);
   expect(pendingComputerObserved).toBe(true);
   expect(events.some(event=>event.type==='message.final'&&event.payload.text==='VM tools completed.')).toBe(true);
   const results=await f.db.sql`SELECT name,state,result,native_call_id FROM tool_calls WHERE run_id=${workload.runId} ORDER BY event_seq`;
   expect(results.map(result=>({name:result.name,state:result.state}))).toEqual(calls.map(call=>({name:call.name,state:'succeeded'})));
   const toolEvents=await f.db.sql`SELECT payload FROM events WHERE run_id=${workload.runId} AND type='tool.result'`;
   expect(JSON.stringify(results)).not.toContain(png);expect(JSON.stringify(toolEvents)).not.toContain(png);
   expect(results.find(result=>result.name==='vm_screenshot')?.result).toMatchObject({content:[{type:'image',mimeType:'image/png',sha256:expect.any(String)}]});
   const screenshotRequest=results.find(result=>result.name==='vm_screenshot')!;
   expect(await dispatch({requestId:screenshotRequest.native_call_id,agentId:workload.agentId,sandboxId:upstream,generation:1,runId:workload.runId,leaseEpoch:principal.leaseEpoch!,name:'vm_screenshot',args:{sandboxId:vmId,leaseId},phase:'execute',state:'dispatched'})).toEqual({content:[{type:'image',mimeType:'image/png',data:png}]});
   expect(screenshot).toHaveBeenCalledTimes(2);
   await expect(dispatch({requestId:randomUUID(),agentId:workload.agentId,sandboxId:upstream,generation:1,runId:workload.runId,leaseEpoch:principal.leaseEpoch!,name:'vm_start',args:{sandboxId:vmId},phase:'execute',state:'pending'})).rejects.toMatchObject({code:'forbidden'});
   await f.db.sql`UPDATE vz_sandbox_leases SET revoked_at=now() WHERE id=${leaseId}`;
   expect(await agents.invokeTool('vm_list',{},principal)).toEqual({items:[]});
   let heldAccess:VzSandboxAccess|undefined,heldSignal:AbortSignal|undefined;
   const entered=Promise.withResolvers<void>();
   await f.db.sql`UPDATE vz_sandbox_leases SET revoked_at=NULL WHERE id=${leaseId}`;
   const modeWait=agents.invokeTool('vm_lifecycle',{sandboxId:vmId,leaseId,action:'start'},principal);
   void modeWait.catch(()=>{});
   let modeApprovalId:string|undefined;
   await vi.waitFor(async()=>{const [pending]=await f.db.sql`SELECT id FROM agent_host_approvals WHERE actor=${f.db.sql.json(actor)} AND execution_kind='computer-retry' AND body->>'action'='start' AND state='pending'`;expect(pending?.id).toBeTruthy();modeApprovalId=String(pending!.id);},{timeout:5000,interval:20});
   await f.db.sql`UPDATE host_operation_policy SET revision=revision+1 WHERE singleton`;
   expect(await modeWait).toMatchObject({isError:true,details:{outcome:'rejected',error:{code:'computer_approval_stale',approvalId:modeApprovalId}}});
   expect((await f.db.sql`SELECT state FROM agent_host_approvals WHERE id=${modeApprovalId!}`)[0]!.state).toBe('expired');
   expect((await vz.get(vmId)).state).toBe('stopped');
   const waiting=agents.invokeTool('vm_lifecycle',{sandboxId:vmId,leaseId,action:'restart'},principal),cancelledApproval=expect(waiting).rejects.toThrow();
   let waitingApprovalId:string|undefined;
   await vi.waitFor(async()=>{const [pending]=await f.db.sql`SELECT id FROM agent_host_approvals WHERE actor=${f.db.sql.json(actor)} AND execution_kind='computer-retry' AND body->>'action'='restart' AND state='pending'`;expect(pending?.id).toBeTruthy();waitingApprovalId=String(pending!.id);},{timeout:5000,interval:20});
   exec.mockImplementation(async(_id,_request,access,signal)=>{heldAccess=access;heldSignal=signal;const stopped=Promise.withResolvers<never>();signal!.addEventListener('abort',()=>stopped.reject(signal!.reason),{once:true});entered.resolve();return stopped.promise;});
   const held=agents.invokeTool('vm_exec',{sandboxId:vmId,leaseId,command:'held boundary'},principal),rejected=expect(held).rejects.toMatchObject({code:'stale_execution_epoch'});
   await entered.promise;
   await f.db.sql`UPDATE agents SET lease_epoch=lease_epoch+1 WHERE id=${workload.agentId}`;
   await expect(heldAccess!.assertCurrent()).rejects.toMatchObject({code:'stale_execution_epoch'});
   await agents.shutdown();await rejected;expect(heldSignal!.aborted).toBe(true);
   await cancelledApproval;
   expect((await f.db.sql`SELECT state FROM agent_host_approvals WHERE id=${waitingApprovalId!}`)[0]!.state).toBe('expired');
  }finally{await vz.close();}
 },30000);
 it('runs Hermes MCP main→spawn→computer tools→wait→result through Pi and the delegated VM authority',async()=>{
  const {agents,library,template,connectionId}=await setup(),toolRows=await f.db.sql`SELECT r.id,v.content_hash FROM resources r JOIN LATERAL (SELECT content_hash FROM resource_versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true WHERE r.kind='tool' AND r.name IN ('vm-list','vm-exec','vm-screenshot','vm-input')`;
  expect(toolRows).toHaveLength(4);const saved=await library.get(f.owner,template.id);
  const reviewed=await library.publish(f.owner,{id:template.id,kind:'agent_template',name:'central-pi-worker',expectedHash:template.hash,content:saved.versions[0]!.content,manifest:{...saved.versions[0]!.metadata,permissions:['vm:use'],tools:toolRows.map(tool=>({id:tool.id,hash:tool.content_hash}))}});
  const store=new PrivateStore(join(f.root,'hermes-main-private'));await store.initialize();const sourceId=randomUUID(),label='Synthetic Hermes main';
  await setStandaloneControlCapabilities(store,{id:sourceId,label,capabilities:['agent:spawn','vm:use']});
  const token=await readStandaloneControlToken(store,sourceId),shell=new ShellService(f.db),control=new StandaloneControlService(store,shell,{status:async()=>({})} as unknown as Pick<SystemMetricsService,'status'>,{subagents:(authority,input,signal)=>agents.orchestration.main(authority,input,signal)});
  const server=createComputerMcpServer(async(tool,input,signal)=>control.invoke(await control.authorize('Bearer '+token),{tool,input},signal)),client=new Client({name:'hermes-main-computer-e2e',version:'1.0.0'}),[clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  const vz=new VzSandboxService(join(f.root,'hermes-main-vz'),undefined,f.db.sql);
  try{
   await server.connect(serverTransport);await client.connect(clientTransport);
   expect((await client.listTools()).tools.map(tool=>tool.name)).toContain('agent_os_subagents');
   const spawned=await client.callTool({name:'agent_os_subagents',arguments:{action:'spawn',template_id:reviewed.id,template_hash:reviewed.hash,task:'Inspect the assigned computer and report verified result.',idempotency_key:'hermes-computer-run'}});
   expect(spawned.isError).not.toBe(true);
   const child=JSON.parse(mcpToolText(spawned)) as {agent_id:string;session_id:string;run_id:string;permissions:string[]};
   expect(child.permissions).toContain('vm:use');
   const claimed=await claimNext(f.db);expect(claimed?.id).toBe(child.run_id);
   const upstream=randomUUID();await f.db.sql`UPDATE sandboxes SET upstream_id=${upstream},observed_state='running' WHERE agent_id=${child.agent_id}`;await f.db.sql`UPDATE runs SET state='running' WHERE id=${child.run_id}`;
   const goldenId=randomUUID(),vmId=randomUUID(),leaseId=randomUUID(),actor={kind:'subagent' as const,id:child.agent_id},now=new Date().toISOString(),png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jv2sAAAAASUVORK5CYII=';
   await f.db.sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${goldenId},${f.db.sql.json({id:goldenId,name:'MCP computer workflow fixture',cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3,createdAt:now,ssh:{username:'guest',hostPublicKey:'ssh-ed25519 AAAA',port:22}})})`;
   await f.db.sql`INSERT INTO vz_sandboxes(id,golden_id,spec,state) VALUES(${vmId},${goldenId},${f.db.sql.json({id:vmId,name:'MCP computer workflow fixture',goldenImage:goldenId,cpuCount:2,memoryBytes:4*1024**3,diskSizeBytes:64*1024**3})},'running')`;
   await f.db.sql`INSERT INTO vz_sandbox_leases(id,sandbox_id,actor,permissions,expires_at) VALUES(${leaseId},${vmId},${f.db.sql.json(actor)},${f.db.sql.json(['exec','screenshot','input'])},now()+interval '5 minutes')`;
   await f.db.sql`INSERT INTO computer_provisions(actor,runtime,sandbox_id,ready) VALUES(${f.db.sql.json(actor)},'vz',${vmId},true)`;
   agents.dependencies.vz=vz;await vz.initialize();
   const validate=async(access:VzSandboxAccess,signal?:AbortSignal)=>{expect(access).toMatchObject({kind:'agent',actor});expect(signal).toBeInstanceOf(AbortSignal);await access.assertCurrent();};
   const exec=vi.spyOn(vz,'exec').mockImplementation(async(id,input,access,signal)=>{expect(id).toBe(vmId);expect(input).toMatchObject({leaseId,command:'uname -a'});await validate(access,signal);return {operationId:randomUUID(),stdout:'Darwin guest fixture\n',stderr:'',exitCode:0,signal:null};});
   const screenshot=vi.spyOn(vz,'screenshot').mockImplementation(async(id,lease,access,signal)=>{expect(id).toBe(vmId);expect(lease).toBe(leaseId);await validate(access,signal);return {mimeType:'image/png',data:png};});
   const input=vi.spyOn(vz,'input').mockImplementation(async(id,request,access,signal)=>{expect(id).toBe(vmId);expect(request).toEqual({leaseId,input:{kind:'key',key:'enter'}});await validate(access,signal);return {delivered:true};});
   const profile=await library.prepareProfile(child.agent_id,1),principal:Principal={id:'agent:'+child.agent_id,kind:'agent',agentId:child.agent_id,runId:child.run_id,leaseEpoch:Number(claimed!.lease_epoch),permissions:[],prefixes:[]},dispatch= (agents as unknown as {dispatchTool(request:RunnerToolRequest):Promise<unknown>}).dispatchTool.bind(agents),events:AgentEvent[]=[];
   const calls=[{name:'vm_list',args:{}},{name:'vm_exec',args:{sandboxId:vmId,leaseId,command:'uname -a'}},{name:'vm_screenshot',args:{sandboxId:vmId,leaseId}},{name:'vm_input',args:{sandboxId:vmId,leaseId,input:{kind:'key',key:'enter'}}}];
   let nextTurn=0;
   const context:RunContext={cwd:f.root,stateDir:join(f.root,'hermes-computer-state'),profile:profile.profile,tools:profile.tools,credentialRef:'CENTRAL_CONNECTION',credentialEnv:{},mcpUrl:'http://127.0.0.1:8081/mcp',mcpToken:randomUUID(),signal:new AbortController().signal,invokeTool:(name,args)=>dispatch({requestId:randomUUID(),agentId:child.agent_id,sandboxId:upstream,generation:1,runId:child.run_id,leaseEpoch:principal.leaseEpoch!,name,args,phase:'execute',state:'pending'}),streamModel:async function*(request){
    const parsed=parseModelRequest(JSON.parse(JSON.stringify(request)),100),previous=parsed.context.messages.filter(message=>message.role==='toolResult').at(-1);
    if(nextTurn===2)expect(previous?.content).toEqual([{type:'text',text:expect.stringContaining('Darwin guest fixture')}]);
    if(nextTurn===3)expect(previous?.content).toEqual([{type:'image',mimeType:'image/png',data:png}]);
    const call=calls[nextTurn],message={role:'assistant' as const,api:spec.api,provider:spec.provider,model:spec.id,content:call?[{type:'toolCall' as const,id:'hermes-computer-'+nextTurn,name:call.name,arguments:call.args}]:[{type:'text' as const,text:'Computer verified: command, screenshot, and keyboard action completed.'}],stopReason:call?'toolUse' as const:'stop' as const,endTurn:!call,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},timestamp:Date.now()};
    nextTurn++;yield {type:'start',partial:{...message,content:[]}};yield {type:'done',reason:message.stopReason,message};
   }};
   for await(const event of new PiDriver().run({runId:child.run_id,sessionId:child.session_id,profileVersion:1,prompt:'Inspect the assigned computer.',limits:profile.profile.limits},context))events.push(event);
   const result=events.find(event=>event.type==='message.final'&&event.payload.text==='Computer verified: command, screenshot, and keyboard action completed.');
   expect(result).toBeDefined();expect(nextTurn).toBe(5);expect(exec).toHaveBeenCalledTimes(1);expect(screenshot).toHaveBeenCalledTimes(1);expect(input).toHaveBeenCalledTimes(1);
   await f.db.tx(async sql=>{await lockScheduler(sql);await lockAgent(sql,child.agent_id);await finishRun(sql,child.run_id,'succeeded',{text:result!.payload.text});await sql`UPDATE agents SET active_run_id=NULL,updated_at=now() WHERE id=${child.agent_id} AND active_run_id=${child.run_id}`;});
   const waited=await client.callTool({name:'agent_os_subagents',arguments:{action:'wait',run_id:child.run_id,timeout_ms:1000}});
   expect(JSON.parse(mcpToolText(waited))).toMatchObject({run_id:child.run_id,state:'succeeded',result:{text:'Computer verified: command, screenshot, and keyboard action completed.'}});
  }finally{await client.close();await server.close();await vz.close();shell.close();}
 },60000);
 // Opt-in: exercises a locally installed pinned image and removes only this test's isolated guest resources.
 it.skipIf(process.env.AGENT_OS_LINUX_COMPUTER_E2E!=='1')('runs an HTTP-submitted user prompt through Pi tools into an isolated Linux Docker computer without an owner click',async()=>{
  const {agents,library,template,create}=await setup(),toolRows=await f.db.sql`SELECT r.id,v.content_hash FROM resources r JOIN LATERAL (SELECT content_hash FROM resource_versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true WHERE r.kind='tool' AND r.name IN ('vm-list','vm-provision','vm-exec','vm-screenshot','vm-input','vm-lifecycle')`;
  expect(toolRows).toHaveLength(6);const saved=await library.get(f.owner,template.id);
  await library.publish(f.owner,{id:template.id,kind:'agent_template',name:'central-pi-worker',expectedHash:template.hash,content:saved.versions[0]!.content,manifest:{...saved.versions[0]!.metadata,permissions:['vm:use'],tools:toolRows.map(tool=>({id:tool.id,hash:tool.content_hash}))}});
  const agentId=await create('Prompt-owned Linux computer',template.id),session=await agents.createSession(f.owner,agentId),auth={ownerPrincipal:async()=>f.owner,requireOwnerMutation:async()=>f.owner} as unknown as AuthService,app=Fastify();
  registerAgentRoutes(app,{agents,auth});
  const computer=new LinuxComputerService(join(f.root,'prompt-linux-computer'),f.db.sql),prompt='Use your isolated computer to write a marker, inspect the screen, move the pointer, and report verified completion.';
  let initialized=false;
  try{
   await app.ready();
   const accepted=await app.inject({method:'POST',url:'/api/sessions/'+session.id+'/runs',payload:{prompt,idempotencyKey:randomUUID()}});
   expect(accepted.statusCode).toBe(202);
   const runId=accepted.json<{runId:string}>().runId,[run]=await f.db.sql`SELECT input FROM runs WHERE id=${runId}`;
   expect(run?.input.prompt).toBe(prompt);
   await f.db.sql`UPDATE host_operation_policy SET mode='automatic',revision=revision+1 WHERE singleton`;
   const claimed=await claimNext(f.db);expect(claimed?.id).toBe(runId);
   const upstream=randomUUID();await f.db.sql`UPDATE sandboxes SET upstream_id=${upstream},observed_state='running' WHERE agent_id=${agentId}`;await f.db.sql`UPDATE runs SET state='running' WHERE id=${runId}`;
   await computer.initialize();initialized=true;agents.dependencies.vz=computer;
   const principal:Principal={id:'agent:'+agentId,kind:'agent',agentId,runId,leaseEpoch:Number(claimed!.lease_epoch),permissions:[],prefixes:[]},prepared=await library.prepareProfile(agentId,1),events:AgentEvent[]=[];
   const transport=agents as unknown as {dispatchTool(request:RunnerToolRequest):Promise<unknown>},dispatch=transport.dispatchTool.bind(agents);
   const tool=(name:string,args:Record<string,unknown>)=>({type:'toolCall' as const,id:'prompt-computer-'+turn,name,arguments:args});
   let turn=0,sandboxId='',leaseId='',screenshotObserved=false,commandVerified=false,inputDelivered=false;
   const context:RunContext={cwd:f.root,stateDir:join(f.root,'prompt-linux-state'),profile:prepared.profile,tools:prepared.tools,credentialRef:'CENTRAL_CONNECTION',credentialEnv:{},mcpUrl:'http://127.0.0.1:8081/mcp',mcpToken:randomUUID(),signal:new AbortController().signal,invokeTool:(name,args)=>dispatch({requestId:randomUUID(),agentId,sandboxId:upstream,generation:1,runId,leaseEpoch:principal.leaseEpoch!,name,args,phase:'execute',state:'pending'}),streamModel:async function*(request){
    const parsed=parseModelRequest(JSON.parse(JSON.stringify(request)),100),previous=parsed.context.messages.filter(message=>message.role==='toolResult').at(-1);
    if(turn===0)expect(JSON.stringify(parsed.context.messages)).toContain(prompt);
    if(turn===2){const result=JSON.parse(String(previous?.content.find(item=>item.type==='text')?.text));expect(result.status).toBe('ready');sandboxId=result.sandbox.id;leaseId=result.lease.id;}
    if(turn===4){const result=JSON.parse(String(previous?.content.find(item=>item.type==='text')?.text));expect(result.exitCode).toBe(0);expect(result.stdout).toContain('PROMPT_COMPUTER_TASK_COMPLETE');commandVerified=true;}
    if(turn===5){screenshotObserved=previous?.content.some(item=>item.type==='image'&&item.mimeType==='image/png')===true;expect(screenshotObserved).toBe(true);}
    if(turn===6){const result=JSON.parse(String(previous?.content.find(item=>item.type==='text')?.text));inputDelivered=result.delivered===true;expect(inputDelivered).toBe(true);}
    if(turn===7)expect(previous?.content.some(item=>item.type==='image'&&item.mimeType==='image/png')).toBe(true);
    const calls=[
     {name:'vm_list',args:{}},
     {name:'vm_provision',args:{name:'Prompt computer fixture'}},
     {name:'vm_lifecycle',args:{sandboxId,leaseId,action:'start'}},
     {name:'vm_exec',args:{sandboxId,leaseId,command:"printf 'PROMPT_COMPUTER_TASK_COMPLETE\\n' > /home/agent/prompt-computer-result.txt && cat /home/agent/prompt-computer-result.txt",timeoutMs:30000}},
     {name:'vm_screenshot',args:{sandboxId,leaseId}},
     {name:'vm_input',args:{sandboxId,leaseId,input:{kind:'move',x:100,y:100}}},
     {name:'vm_screenshot',args:{sandboxId,leaseId}},
    ];
    const call=calls[turn],message={role:'assistant' as const,api:spec.api,provider:spec.provider,model:spec.id,content:call?[tool(call.name,call.args)]:[{type:'text' as const,text:'The guest marker, desktop image, and pointer action were verified.'}],stopReason:call?'toolUse' as const:'stop' as const,endTurn:!call,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},timestamp:Date.now()};
    turn++;yield {type:'start',partial:{...message,content:[]}};yield {type:'done',reason:message.stopReason,message};
   }};
   for await(const event of new PiDriver().run({runId,sessionId:session.id,profileVersion:1,prompt,limits:prepared.profile.limits},context))events.push(event);
   expect(turn).toBe(8);expect(commandVerified&&screenshotObserved&&inputDelivered).toBe(true);
   expect(events.some(event=>event.type==='message.final'&&event.payload.text==='The guest marker, desktop image, and pointer action were verified.')).toBe(true);
   const rows=await f.db.sql`SELECT name,state,result FROM tool_calls WHERE run_id=${runId} ORDER BY event_seq`;
   expect(rows.map(row=>row.name)).toEqual(['vm_list','vm_provision','vm_lifecycle','vm_exec','vm_screenshot','vm_input','vm_screenshot']);
   expect(rows.every(row=>row.state==='succeeded')).toBe(true);
   const automatic=await f.db.sql`SELECT payload FROM events WHERE type='computer.automatic_authorized'`;
   expect(automatic.map(row=>row.payload.action)).toEqual(['provision','start']);
   const [pending]=await f.db.sql`SELECT count(*) AS count FROM agent_host_approvals WHERE actor=${f.db.sql.json({kind:'subagent',id:agentId})} AND state='pending'`;
   expect(Number(pending!.count)).toBe(0);
  }finally{
   try{await app.close();await agents.shutdown();}
   finally{if(initialized)try{for(const row of await f.db.sql`SELECT id FROM linux_computers`)await computer.delete(String(row.id));expect(await f.db.sql`SELECT id FROM linux_computers`).toHaveLength(0);}finally{await computer.close();}}
  }
 },240000);
});
