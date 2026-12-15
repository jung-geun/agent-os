import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AgentProfile} from '@agent-os/contracts';
import {payloadHash} from '@agent-os/contracts/security';
import {buildSandboxPolicy,libraryVolumeName,workVolumeName} from '@agent-os/runtime';
import {LibraryService,type LibraryVolumes} from '../../apps/control/src/library.ts';
import {integrationFixture,seedAgent,seedRun,profile,type IntegrationFixture} from './fixtures.ts';
import {agentServices,configuredAdmission} from './services.ts';
import {RunnerDaemon} from '../../packages/runner/src/daemon.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {claimNext} from '../../apps/control/src/scheduler.ts';

// Only Docker volume storage is replaced. Profile parsing, immutable snapshots,
// relational bindings and effective capability selection use the real service.
function volumes(f:IntegrationFixture):LibraryVolumes{
 return {
  async ensure(id){return {workVolume:workVolumeName(id),libraryVolume:libraryVolumeName(id)};},
  async appendSnapshot(id,snapshot){
   for(const file of snapshot.files){const target=join(f.root,'library-volume',id,snapshot.profileHash,file.path);await mkdir(dirname(target),{recursive:true});await writeFile(target,Buffer.from(file.content,'base64'));}
   return '/sandbox/library/profiles/'+snapshot.profileHash;
  },
 };
}

describe('immutable profile patches retain existing capability authority',()=>{
 let f:IntegrationFixture;const modelServices:ModelConnectionService[]=[];
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{for(const models of modelServices.splice(0))await models.close();await f?.close();},60000);
 async function ready(historical=false){
  const agent=await seedAgent(f),peer=await seedAgent(f),connectionId=randomUUID(),root=join(f.root,'central-providers'),models=new ModelConnectionService(root);modelServices.push(models);
  const spec={id:'fixture-model',name:'Synthetic profile fixture',provider:'openai',api:'openai-responses',contextWindow:4096,maxTokens:100,reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  await mkdir(join(root,connectionId),{recursive:true,mode:0o700});
  await writeFile(join(root,connectionId,'connection.json'),JSON.stringify({id:connectionId,providerId:'openai',label:'Synthetic profile resolver',methodId:'fixture',status:'configured',verification:'unverified',createdAt:new Date().toISOString(),environment:{},profiles:[],config:{},models:[{...spec,baseUrl:'https://fixture.invalid/v1'}]}),{mode:0o600});
  const library=new LibraryService(f.db,f.config,volumes(f),models);
  await library.seedDefaults(f.owner);
  const [tool]=await f.db.sql`SELECT r.id,v.content_hash FROM resources r JOIN LATERAL (SELECT content_hash FROM resource_versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true WHERE r.name='sandbox-exec' AND r.kind='tool'`;
  if(!tool)throw new Error('Seeded approved sandbox tool is missing');
  const binding={id:String(tool.id),hash:String(tool.content_hash)};
  // Only a local persisted model descriptor is resolved: no login, provider worker or inference.
  const modelFields=historical?{harness:'claude',provider:'anthropic',authMode:'subscription',model:null}:{harness:'pi',provider:'openai',authMode:'connection',model:spec.id,modelConnectionId:connectionId,modelSpec:spec};
  const pinned=AgentProfile.parse({...profile,...modelFields,systemPrompt:'Original owner instruction',tools:[binding],permissions:['sandbox:exec','agent:send'],delegateTargets:[peer.id],delegablePermissions:['agent:send'],networkPolicy:buildSandboxPolicy([{name:'approved_docs',host:'docs.example.com',binaries:['/usr/local/bin/node'],readOnly:true}]),limits:{maxTurns:7,maxTokens:43210,timeoutMs:123456}});
  await f.db.tx(async sql=>{
   await sql`INSERT INTO agent_versions(agent_id,version,profile,profile_hash,created_by) VALUES(${agent.id},2,${sql.json(pinned)},${payloadHash(pinned)},${f.owner.id})`;
   await sql`UPDATE agents SET harness=${pinned.harness},profile_version=2 WHERE id=${agent.id}`;
   await sql`UPDATE agent_access SET permissions=${pinned.permissions} WHERE agent_id=${agent.id} AND principal_id=${'agent:'+agent.id}`;
  });
  return {agent,library,pinned,binding};
 }
 /** A profile without the model's effort list, which the model catalogue adds when a model is resolved again (it is derived data, not policy). */
 const plain=(value:unknown)=>JSON.parse(JSON.stringify(value,(key,item)=>key==='efforts'||key==='defaultEffort'?undefined:item)) as unknown;
 async function stored(id:string,version:number){const [row]=await f.db.sql`SELECT profile FROM agent_versions WHERE agent_id=${id} AND version=${version}`;return AgentProfile.parse(row?.profile);}
 it('changes only the prompt while preserving auth mode, permissions, budgets, network and delegation',async()=>{
  const {agent,library,pinned,binding}=await ready();
  const result=await library.bind(f.owner,agent.id,{expectedProfileVersion:2,bindings:[binding],profile:{systemPrompt:'Updated owner instruction'}});
  const next=await stored(agent.id,result.profileVersion);
  expect(plain(next)).toEqual(plain({...pinned,systemPrompt:'Updated owner instruction'}));
  const manifest=JSON.parse(await readFile(join(f.root,'library-volume',agent.id,result.profileHash,'agent.json'),'utf8'));
  expect(AgentProfile.parse(manifest.profile)).toEqual(next);
  expect(await stored(agent.id,2)).toEqual(pinned);
  const catalog=await library.effectiveCatalog(agent.id,result.profileVersion,pinned.permissions);
  expect(catalog.permissions).toEqual(pinned.permissions);
  expect(catalog.tools.map(tool=>tool.id)).toEqual(['sandbox_exec']);
  const [bound]=await f.db.sql`SELECT permissions FROM agent_bindings WHERE agent_id=${agent.id} AND profile_version=${result.profileVersion} AND resource_id=${binding.id}`;
  expect(bound?.permissions).toEqual(['sandbox:exec']);
 });
 it('changes an explicit budget without silently revoking tools or resetting unrelated policy',async()=>{
  const {agent,library,pinned,binding}=await ready(),limits={maxTurns:9,maxTokens:98765,timeoutMs:234567};
  const result=await library.bind(f.owner,agent.id,{expectedProfileVersion:2,bindings:[binding],profile:{limits}});
  expect(plain(await stored(agent.id,result.profileVersion))).toEqual(plain({...pinned,limits}));
  expect(await stored(agent.id,2)).toEqual(pinned);
  expect((await library.effectiveCatalog(agent.id,result.profileVersion,pinned.permissions)).tools.map(tool=>tool.id)).toEqual(['sandbox_exec']);
  // Omitting a field preserves it; explicitly sending [] must still revoke it.
  const revoked=await library.bind(f.owner,agent.id,{expectedProfileVersion:result.profileVersion,bindings:[binding],profile:{permissions:[]}});
  expect((await stored(agent.id,revoked.profileVersion)).permissions).toEqual([]);
  expect((await library.effectiveCatalog(agent.id,revoked.profileVersion,pinned.permissions)).tools).toEqual([]);
  expect((await stored(agent.id,result.profileVersion)).permissions).toEqual(pinned.permissions);
 });
 it('seeds only Pi templates and refuses publishing new native execution choices',async()=>{
  const library=new LibraryService(f.db,f.config,volumes(f));await library.seedDefaults(f.owner);
  const templates=await f.db.sql`SELECT r.name,v.metadata FROM resources r JOIN resource_versions v ON v.resource_id=r.id WHERE r.kind='agent_template' ORDER BY r.name`;
  expect(templates.map(row=>({name:row.name,harness:row.metadata.harness}))).toEqual([{name:'agentos-dev',harness:'pi'},{name:'general-worker',harness:'pi'}]);
  // Source development: no pinned model, no host or guest authority, only the reviewed sandbox tools and the conventions skill with its helper.
  const dev=templates.find(row=>row.name==='agentos-dev')!.metadata;
  expect(dev.model).toBeUndefined();expect(dev.provider).toBeUndefined();
  expect([...dev.permissions].sort()).toEqual(['artifact:publish','memory:local','sandbox:exec','skill:read']);expect(dev.delegablePermissions).toEqual([]);
  const bound=await f.db.sql`SELECT r.name,r.kind,v.metadata FROM resources r JOIN resource_versions v ON v.resource_id=r.id WHERE v.content_hash IN ${f.db.sql([...dev.tools,...dev.skills].map((binding:{hash:string})=>binding.hash))}`;
  expect(bound.map(row=>row.name).sort()).toEqual(['agentos-repo-conventions','artifact-publish','memory-local-read','memory-local-write','sandbox-exec','skill-read']);
  expect(Object.keys(bound.find(row=>row.kind==='skill')!.metadata.files)).toEqual(['agentos-source.mjs']);
  // Publish-if-changed: reseeding an unchanged definition creates no new immutable version.
  const versions=async()=>(await f.db.sql`SELECT count(*)::int AS value FROM resource_versions`)[0]!.value;
  const before=await versions();await library.seedDefaults(f.owner);expect(await versions()).toBe(before);
  for(const harness of ['claude','codex'])await expect(library.publish(f.owner,{kind:'agent_template',name:harness+'-new-worker',expectedHash:null,content:'Retired harness must not provision',manifest:{description:'Rejected native fixture',harness}})).rejects.toMatchObject({code:'model_unavailable',message:expect.stringContaining('create a new Pi')});
 });
 it('refuses library publication from delegated agent credentials',async()=>{
  const library=new LibraryService(f.db,f.config,volumes(f));
  const input={kind:'prompt',name:'agent-authored-prompt',expectedHash:null,content:'Agent supplied text',manifest:{description:'Delegated publication fixture'}};
  await expect(library.publish({...f.owner,delegated:true},input)).rejects.toMatchObject({code:'forbidden'});
  expect(await f.db.sql`SELECT 1 FROM resources WHERE name='agent-authored-prompt'`).toHaveLength(0);
  expect((await library.publish(f.owner,input)).unchanged).toBe(false);
 });
 it('round-trips a full profile through an immutable bundle pinned by content hash',async()=>{
  const {agent,library,pinned}=await ready(),actor='main:external:'+randomUUID();
  const manifest={description:'Bundle fidelity fixture',requiredPermissions:[],harness:'pi' as const,model:pinned.model!,provider:pinned.provider,authMode:pinned.authMode,modelConnectionId:pinned.modelConnectionId,tools:pinned.tools,skills:pinned.skills,prompts:pinned.prompts,permissions:pinned.permissions,delegablePermissions:pinned.delegablePermissions,delegateTargets:pinned.delegateTargets,networkPolicy:pinned.networkPolicy,limits:pinned.limits,bundledFrom:{agentId:agent.id,profileVersion:2,profileHash:'a'.repeat(64)}};
  const first=await library.publishBundle(actor,{name:'fidelity-bundle',expectedHash:null,content:pinned.systemPrompt,manifest});
  // Network policy and execution limits survive; no field is reset to template defaults.
  expect(plain(await library.resolveTemplate(first.id,{templateHash:first.hash,imageDigest:pinned.imageDigest}))).toEqual(plain(pinned));
  await expect(library.publishBundle(actor,{name:'fidelity-bundle',expectedHash:null,content:pinned.systemPrompt,manifest:{...manifest,limits:{maxTurns:3,maxTokens:1000,timeoutMs:60000}}})).rejects.toMatchObject({code:'revision_conflict'});
  const second=await library.publishBundle(actor,{name:'fidelity-bundle',expectedHash:first.hash,content:pinned.systemPrompt,manifest:{...manifest,limits:{maxTurns:3,maxTokens:1000,timeoutMs:60000}}});
  expect(second.version).toBe(2);
  expect((await library.resolveTemplate(first.id,{templateHash:first.hash,imageDigest:pinned.imageDigest})).limits).toEqual(pinned.limits);
  expect((await library.resolveTemplate(first.id,{templateHash:second.hash,imageDigest:pinned.imageDigest})).limits).toEqual({maxTurns:3,maxTokens:1000,timeoutMs:60000});
  await expect(library.resolveTemplate(first.id,{templateHash:'e'.repeat(64),imageDigest:pinned.imageDigest})).rejects.toMatchObject({code:'not_found'});
  // Bundles never overwrite another identity's resource, including reviewed owner templates, and must record their source profile.
  await expect(library.publishBundle('main:external:'+randomUUID(),{name:'fidelity-bundle',expectedHash:second.hash,content:pinned.systemPrompt,manifest})).rejects.toMatchObject({code:'revision_conflict'});
  const [worker]=await f.db.sql`SELECT v.content_hash FROM resources r JOIN resource_versions v ON v.resource_id=r.id WHERE r.kind='agent_template' AND r.name='general-worker' ORDER BY v.version DESC LIMIT 1`;
  await expect(library.publishBundle(actor,{name:'general-worker',expectedHash:String(worker!.content_hash),content:pinned.systemPrompt,manifest})).rejects.toMatchObject({code:'revision_conflict'});
  const {bundledFrom:_source,...unattributed}=manifest;
  await expect(library.publishBundle(actor,{name:'unattributed-bundle',expectedHash:null,content:pinned.systemPrompt,manifest:unattributed})).rejects.toMatchObject({code:'invalid_input'});
 });
 it('keeps historical native profiles, sessions and workspace identities while refusing new execution',async()=>{
  const {agent,library,pinned}=await ready(true),agents=await agentServices(f),sessionId=randomUUID(),nativeId='native-history-'+randomUUID();
  await configuredAdmission(f);
  await f.db.sql`INSERT INTO sessions(id,agent_id,profile_version,harness,native_session_id,native_checkpoint,created_by) VALUES(${sessionId},${agent.id},2,'claude',${nativeId},${f.db.sql.json({retained:'native-only'})},${f.owner.id})`;
  const [workspace]=await f.db.sql`SELECT * FROM workspaces WHERE agent_id=${agent.id}`;
  await expect(agents.createSession(f.owner,agent.id,{})).rejects.toMatchObject({code:'model_unavailable',message:expect.stringContaining('Native sessions cannot be resumed as Pi')});
  await expect(agents.submit(f.owner,sessionId,{prompt:'Do not reinterpret native history',idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'model_unavailable'});
  await expect(agents.action(f.owner,agent.id,{action:'start'})).rejects.toMatchObject({code:'model_unavailable'});
  await expect(agents.nativeSubscription(f.owner,agent.id,'start')).rejects.toMatchObject({code:'model_unavailable'});
  await expect(agents.nativeSubscriptionModel(f.owner,agent.id,{model:'native-model',expectedProfileVersion:2})).rejects.toMatchObject({code:'model_unavailable'});
  const detail=await agents.detail(f.owner,agent.id);expect(detail.profile).toEqual(pinned);expect(detail.sessions.find(session=>session.id===sessionId)).toMatchObject({harness:'claude',native_session_id:nativeId,profile_version:2});
  expect(await stored(agent.id,2)).toEqual(pinned);expect((await f.db.sql`SELECT * FROM workspaces WHERE agent_id=${agent.id}`)[0]).toEqual(workspace);
  expect(await f.db.sql`SELECT id FROM runs WHERE agent_id=${agent.id}`).toHaveLength(0);
  await expect(library.bind(f.owner,agent.id,{expectedProfileVersion:2,bindings:pinned.tools,profile:{harness:'pi'}})).rejects.toMatchObject({code:'model_unavailable'});
  const daemon=new RunnerDaemon({agentId:agent.id,sandboxId:agent.sandboxId,generation:1,credential:'fixture-authority-not-a-secret'},join(f.root,'untouched-work'),join(f.root,'untouched-state'));
  await expect(daemon.start({input:{runId:randomUUID(),sessionId,profileVersion:2,prompt:'Blocked before journal or process',nativeSessionId:nativeId,limits:pinned.limits},profile:pinned,profileHash:payloadHash(pinned),leaseEpoch:1})).rejects.toMatchObject({code:'model_unavailable'});
  await expect(readFile(join(f.root,'untouched-state','runner','active.json'))).rejects.toMatchObject({code:'ENOENT'});
 });
 it('retires a response-lost native allocation without starting a runner and preserves owner cleanup',async()=>{
  const {agent,pinned}=await ready(true),agents=await agentServices(f),sessionId=randomUUID();
  await f.db.sql`INSERT INTO sessions(id,agent_id,profile_version,harness,created_by) VALUES(${sessionId},${agent.id},2,'claude',${f.owner.id})`;
  const runId=await seedRun(f,agent,{sessionId});expect((await claimNext(f.db))?.id).toBe(runId);
  const [box]=await f.db.sql`SELECT * FROM sandboxes WHERE id=${agent.sandboxId}`;
  await f.db.sql`INSERT INTO settings(key,value) VALUES(${'sandbox-spec:'+agent.sandboxId},${f.db.sql.json({agentId:agent.id,generation:1,imageDigest:pinned.imageDigest,workVolume:workVolumeName(agent.id),libraryVolume:libraryVolumeName(agent.id),policy:buildSandboxPolicy(),providers:[],cpu:1,memoryMiB:1024})})`;
  await f.db.sql`UPDATE sandboxes SET desired_state='running',observed_state='reconciling' WHERE id=${agent.sandboxId}`;
  const runtime=agents.dependencies.runtime,ref={agentId:agent.id,id:randomUUID(),name:String(box.name),workspace:'default' as const,generation:1};let removed=false;
  vi.spyOn(runtime,'lookup').mockResolvedValue(ref);
  const create=vi.spyOn(runtime,'create'),start=vi.spyOn(runtime,'start'),forward=vi.spyOn(runtime,'forwardRunner');
  vi.spyOn(runtime,'inspect').mockImplementation(async current=>({ref:current,state:removed?'deleted':'running'}));
  const remove=vi.spyOn(runtime,'remove').mockImplementation(async current=>{expect(current).toEqual(ref);removed=true;});
  await agents.reconcile();
  expect(remove).toHaveBeenCalledExactlyOnceWith(ref);expect(create).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled();expect(forward).not.toHaveBeenCalled();
  const [run]=await f.db.sql`SELECT state,error FROM runs WHERE id=${runId}`;expect(run).toMatchObject({state:'interrupted',error:{code:'dispatch_not_started'}});
  expect((await f.db.sql`SELECT observed_state,desired_state,upstream_id FROM sandboxes WHERE id=${agent.sandboxId}`)[0]).toMatchObject({observed_state:'pending',desired_state:'stopped',upstream_id:null});
  await expect(agents.action(f.owner,agent.id,{action:'stop'})).resolves.toMatchObject({state:'stopped'});
  expect(await stored(agent.id,2)).toEqual(pinned);expect((await f.db.sql`SELECT volume_name,library_volume_name FROM workspaces WHERE agent_id=${agent.id}`)[0]).toBeDefined();
 });
});
