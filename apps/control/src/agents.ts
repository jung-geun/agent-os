import {randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {lookup} from 'node:dns/promises';
import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {Row} from '@agent-os/db';
import {AgentCreate,AgentProfile,SessionCreate,RunSubmit,RunCancel,AgentAction,Pagination,InternalTools,AppError,assertPiExecution,type Principal,type RunState} from '@agent-os/contracts';
import {payloadHash,requireOwner,requirePermission} from '@agent-os/contracts/security';
import {appendEvent,currentAgentPrincipal,type Database,type Sql} from '@agent-os/db';
import {NamedVolumeStore,ProviderMediation,buildSandboxPolicy,sandboxName,workVolumeName,libraryVolumeName,OwnerEndpointBinding} from '@agent-os/runtime';
import {dockerCommand} from '../../../packages/runtime/src/volumes.ts';
import {assertPublicEndpointAddresses} from '@agent-os/contracts/public-network';
import type {SandboxRuntime,SandboxRef,RunnerIdentity,RunnerActiveRun} from '@agent-os/contracts/runtime';
import {PrivateStore,type AppConfig} from './config.ts';
import type {LibraryService,PreparedProfile} from './library.ts';
import type {HostService} from './host.ts';
import type {TerminalService} from './terminals.ts';
import type {KnowledgeService} from '@agent-os/knowledge';
import type {MemoryService} from './memory.ts';
import type {AgentVaultTools} from './agent-vault-tools.ts';
import type {AuthService} from './auth.ts';
import {ArtifactService} from './artifacts.ts';
import {RunnerClient,type RunnerToolRequest} from './runner-client.ts';
import {seedRunnerBootstrap} from './runner-bootstrap.ts';
import {RunEventStore,finishRun} from './run-events.ts';
import {OrchestrationService} from './orchestration.ts';
import {RunCompletionSignals,assertAdmission,claimNext,isTerminal,lockAgent,lockScheduler,rebuildDependencies,releaseSandboxCapacity,schedulerLimits} from './scheduler.ts';
import {assertComputeBudget,sandboxComputeRequest,releaseComputeReservation,confirmUnallocatedSandboxAbsent,MiB} from './compute-budget.ts';
import {requestHeaders} from './settings.ts';
import type {ModelConnectionService} from './model-connections.ts';
import {dispatchModel} from './model-dispatch.ts';
import type {NativeAuthStatus,NativeAuthModel,NativeHarness} from '../../../packages/runner/src/native-auth.ts';
import {nativeSubscriptionAllowances} from '../../../packages/runner/src/native-auth/policy.ts';
import type {DockerProxyService} from './docker-proxy.ts';
import type {VzSandboxAccess} from './vz-sandbox-service.ts';
import type {ComputerService} from './computer-service.ts';
import {vmToolSchemas} from '../../../packages/runner/src/vm-tools.ts';
import {waitForComputerApproval} from './computer-approval.ts';
import {redactToolImages} from '../../../packages/runner/src/tool-events.ts';

export interface AgentDependencies {
 runtime:SandboxRuntime&{providers?:ProviderMediation;lookup?(agentId:string,generation:number):Promise<SandboxRef|undefined>};library:LibraryService;host:HostService;terminals:TerminalService;knowledge:KnowledgeService;memory:MemoryService;
 /** Agent Vault answering memory_* and knowledge_* when its bundle is installed; the old stores are the fallback. */
 vaultTools?:AgentVaultTools;
 volumes?:NamedVolumeStore;providers?:ProviderMediation;store?:PrivateStore;artifacts?:ArtifactService;models?:ModelConnectionService;
 docker?:DockerProxyService;
 vz?:ComputerService;
}
export interface PreparedAgent {id:string;sandboxId:string;input:z.infer<typeof AgentCreate>;profile:AgentProfile;snapshot:PreparedProfile}
export interface SubmittedRun {runId:string;run_id:string;position:number}
const binaries=['/usr/local/bin/node','/usr/local/libexec/agent-os/claude','/usr/local/libexec/agent-os/codex/bin/codex'] as const;
const json=(sql:Sql,value:unknown)=>sql.json(z.json().parse(JSON.parse(JSON.stringify(value))));
const errorInfo=(error:unknown)=>({code:error instanceof AppError?error.code:'runtime_unavailable',message:error instanceof Error?error.message:'Operation failed'});
const NativeStatus=z.object({harness:z.enum(['claude','codex']),status:z.enum(['disconnected','connecting','connected','error']),billing:z.literal('subscription').optional(),authMethod:z.enum(['claude.ai','chatgpt']).optional(),accountLabel:z.string().max(1024).optional(),plan:z.string().max(256).optional(),flow:z.object({id:z.uuid(),expiresAt:z.iso.datetime(),verificationUrl:z.url().max(8192).optional(),userCode:z.string().max(1024).optional(),prompt:z.string().max(4096).optional()}).optional(),error:z.object({code:z.string().max(160),message:z.string().max(4096)}).optional()});
const NativeModels=z.object({status:NativeStatus,items:z.array(z.object({id:z.string().min(1).max(256),name:z.string().max(1024),description:z.string().max(10000).optional(),resolvedModel:z.string().max(256).optional(),reasoning:z.boolean().optional(),input:z.array(z.string().max(128)).optional()})).max(10000)});

export class AgentService {
 readonly store:PrivateStore;readonly artifacts:ArtifactService;readonly completions:RunCompletionSignals;readonly orchestration:OrchestrationService;readonly events:RunEventStore;
 private clients=new Map<string,RunnerClient>();private adopted=new Set<string>();private launching=new Set<string>();private pumping?:Promise<void>;private timer?:NodeJS.Timeout;private subscription?:()=>Promise<void>;private started=false;private accepting=false;private requestedAdmission=false;private reconciling?:Promise<void>;
 private commandLocks=new Map<string,Promise<void>>();
 private cleanupAgents=new Set<string>();
 private profiles=new Map<string,Promise<PreparedProfile>>();
 private vmTools=new Set<{runId:string;abort:AbortController;done:Promise<void>}>();
 private vmRevocations=new Map<string,number>();
 private grantMutations=new Map<string,Promise<void>>();
 private closing=false;
 constructor(readonly db:Database,readonly config:AppConfig,readonly dependencies:AgentDependencies){
  this.store=dependencies.store??new PrivateStore(config.privateDir);this.artifacts=dependencies.artifacts??new ArtifactService(db,join(config.home,'artifacts'));this.completions=new RunCompletionSignals(db);this.orchestration=new OrchestrationService(this);this.events=new RunEventStore(db,this.artifacts,async id=>{await this.settle(id);this.wake();});
 }
 private async deleteDockerIdentity(id:string,generation:number){
  if(!this.dependencies.docker)return;
  const rows=await this.db.sql`SELECT generation FROM docker_tenants WHERE kind='agent' AND tenant_id=${id} AND deleted_at IS NULL`;
  for(const current of new Set([String(generation),...rows.map(row=>String(row.generation))]))await this.dependencies.docker.removeTenant({kind:'agent',id,generation:current});
 }
 private async runnerCommand<T>(agentId:string,operation:()=>Promise<T>):Promise<T>{
  const previous=this.commandLocks.get(agentId)??Promise.resolve();
  const gate=Promise.withResolvers<void>();
  const current=previous.then(()=>gate.promise);this.commandLocks.set(agentId,current);
  await previous;
  try{return await operation();}
  finally{gate.resolve();if(this.commandLocks.get(agentId)===current)this.commandLocks.delete(agentId);}
 }
 private prepareProfile(agentId:string,version:number){
  const key=agentId+':'+version;
  const existing=this.profiles.get(key);if(existing)return existing;
  const prepared=this.dependencies.library.prepareProfile(agentId,version).catch(error=>{this.profiles.delete(key);throw error;});
  this.profiles.set(key,prepared);return prepared;
 }
 async imageDigest(){const [setting]=await this.db.sql`SELECT value FROM settings WHERE key='agent_image'`;const value=setting?.value;let image=typeof value==='string'?value:value?.image??value?.digest;if(!image){const identities=JSON.parse(await readFile(new URL('../../../infra/image-identities.json',import.meta.url),'utf8'));image=identities.agent.image;}return z.string().regex(/^(?:[^\s]+@)?sha256:[a-f0-9]{64}$/).parse(image);}
 async prepareCreation(id:string,input:z.infer<typeof AgentCreate>):Promise<PreparedAgent>{
  const profile=await this.dependencies.library.resolveTemplate(input.templateId,{templateHash:input.templateHash,model:input.model,provider:input.provider,authMode:input.authMode,modelConnectionId:input.modelConnectionId,imageDigest:await this.imageDigest()});
  await this.assertConfiguredModel(this.db.sql,profile);
  const snapshot=await this.dependencies.library.createProfileSnapshot(id,profile,{name:input.name});return {id,sandboxId:randomUUID(),input,profile,snapshot};
 }
 async insertPrepared(sql:Sql,p:Principal,prepared:PreparedAgent,ownerRoot?:string){
  const {id,input,profile,snapshot,sandboxId}=prepared;await lockAgent(sql,id);
  const workspaceId=randomUUID();
  await sql`INSERT INTO agents(id,name,harness,profile_version,retention,workspace_id,sandbox_id,owner_root_run_id,created_by) VALUES(${id},${input.name},${profile.harness},1,${input.retention},${workspaceId},${sandboxId},${ownerRoot??null},${p.id})`;
  await sql`INSERT INTO workspaces(id,agent_id,volume_name,library_volume_name) VALUES(${workspaceId},${id},${workVolumeName(id)},${libraryVolumeName(id)})`;
  await sql`INSERT INTO agent_versions(agent_id,version,profile,profile_hash,created_by) VALUES(${id},1,${json(sql,profile)},${snapshot.profileHash},${p.id})`;
  await sql`INSERT INTO sandboxes(id,agent_id,workspace_id,name,image_digest,policy_version,generation) VALUES(${sandboxId},${id},${workspaceId},${sandboxName(id,1)},${profile.imageDigest},1,1)`;
  await sql`INSERT INTO agent_access(agent_id,principal_id,permissions,created_by) VALUES(${id},${'agent:'+id},${profile.permissions},${p.id})`;
  for(const [kind,bindings]of [['tool',profile.tools],['skill',profile.skills],['prompt',profile.prompts]] as const)for(const binding of bindings)await sql`INSERT INTO agent_bindings(agent_id,profile_version,resource_id,kind,content_hash) VALUES(${id},1,${binding.id},${kind},${binding.hash})`;
  await appendEvent(sql,{agentId:id,type:'agent.created',payload:{name:input.name,retention:input.retention,profileVersion:1,templateId:input.templateId,templateHash:input.templateHash}});
 }
 async livePrincipal(p:Principal,sql:Sql=this.db.sql):Promise<Principal>{
  if(p.kind==='owner')return p;
  if(p.kind!=='agent'||!p.agentId||!p.runId||p.leaseEpoch===undefined)throw new AppError('forbidden','Tool calls require an active agent principal',403);
  const live=await currentAgentPrincipal(sql,p.agentId,p.runId,p.leaseEpoch);
  const [delegation]=await sql`SELECT permissions FROM delegations WHERE target_run_id=${p.runId} ORDER BY created_at LIMIT 1`;
  if(delegation)live.permissions=live.permissions.filter(permission=>delegation.permissions.includes(permission));return live;
 }
 async authorizeAgent(sql:Sql,p:Principal,id:string,permission:string){
  if(p.kind==='owner')return;requirePermission(p,permission);if(p.agentId===id)return;
  if(p.kind==='agent'){
   const [profile]=await sql`SELECT v.profile FROM sessions s JOIN agent_versions v ON v.agent_id=s.agent_id AND v.version=s.profile_version WHERE s.id=${p.sessionId!}`;
   if(profile?.profile?.delegateTargets?.includes(id))return;
  }
  const [grant]=await sql`SELECT 1 FROM agent_access WHERE agent_id=${id} AND principal_id=${p.id} AND revoked_at IS NULL AND ${permission}=ANY(permissions)`;
  if(!grant)throw new AppError('forbidden','Agent is outside the principal access scope',403);
 }
 async authorizeSession(sql:Sql,p:Principal,id:string,permission:string){
  const [session]=await sql`SELECT * FROM sessions WHERE id=${z.uuid().parse(id)}`;if(!session)throw new AppError('not_found','Session not found',404);if(p.kind==='owner')return session;
  requirePermission(p,permission);if(p.agentId===session.agent_id)return session;
  const [grant]=await sql`SELECT 1 FROM session_grants WHERE session_id=${id} AND principal_id=${p.id} AND revoked_at IS NULL AND ${permission}=ANY(permissions)`;
  if(!grant)await this.authorizeAgent(sql,p,session.agent_id,permission);return session;
 }
 async authorizeRun(sql:Sql,p:Principal,id:string,permission:string){const [run]=await sql`SELECT * FROM runs WHERE id=${z.uuid().parse(id)}`;if(!run)throw new AppError('not_found','Run not found',404);await this.authorizeSession(sql,p,run.session_id,permission);return run;}
 async createSessionInTransaction(sql:Sql,p:Principal,agentId:string,value:unknown={}){
  await lockAgent(sql,agentId);await this.authorizeAgent(sql,p,agentId,'agent:send');const input=SessionCreate.parse(value);const [agent]=await sql`SELECT * FROM agents WHERE id=${agentId} FOR UPDATE`;if(!agent)throw new AppError('not_found','Agent not found',404);if(agent.lifecycle!=='active')throw new AppError(agent.lifecycle==='draining'?'agent_draining':'session_closed','Agent does not accept new sessions',agent.lifecycle==='draining'?409:410);
  const version=input.profileVersion??agent.profile_version;const [profile]=await sql`SELECT profile FROM agent_versions WHERE agent_id=${agentId} AND version=${version}`;if(!profile)throw new AppError('not_found','Profile version not found',404);
  const selected=AgentProfile.parse(profile.profile);assertPiExecution(selected);
  if(selected.model===null)throw new AppError('model_unavailable','Select a central provider connection and model before creating a conversation',422);
  const [session]=await sql`INSERT INTO sessions(agent_id,profile_version,harness,created_by) VALUES(${agentId},${version},${profile.profile.harness},${p.id}) RETURNING *`;return {...session!,id:String(session!.id),agent_id:String(session!.agent_id)};
 }
 async createSession(p:Principal,id:string,input:unknown={}){return this.db.tx(sql=>this.createSessionInTransaction(sql,p,id,input));}
 async idempotent(sql:Sql,p:string,key:string,value:unknown){await sql`SELECT pg_advisory_xact_lock(hashtextextended(${p+':'+key},0))`;const [prior]=await sql`SELECT * FROM idempotency WHERE principal_id=${p} AND key=${key} FOR UPDATE`;if(prior&&prior.payload_hash!==payloadHash(value))throw new AppError('idempotency_conflict','Key already belongs to a different request',409);return prior?.response;}
 async remember(sql:Sql,p:string,key:string,value:unknown,id:string,response:unknown){await sql`INSERT INTO idempotency(principal_id,key,payload_hash,resource_type,resource_id,response) VALUES(${p},${key},${payloadHash(value)},'agent',${id},${json(sql,response)})`;}
 async submitInTransaction(sql:Sql,p:Principal,sessionId:string,value:unknown):Promise<SubmittedRun>{
  const input=RunSubmit.parse(value);
  await lockScheduler(sql);
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${p.id+':run:'+input.idempotencyKey},0))`;
  const hash=payloadHash({sessionId,...input});
  const [prior]=await sql`SELECT * FROM runs WHERE principal_id=${p.id} AND idempotency_key=${input.idempotencyKey}`;
  if(prior){
   if(prior.payload_hash!==hash)throw new AppError('idempotency_conflict','Run key already belongs to a different payload',409);
   await this.authorizeSession(sql,p,prior.session_id,'agent:send');
   return {runId:prior.id,run_id:prior.id,position:await this.position(sql,prior.id)};
  }
  await assertAdmission(sql);
  if(p.kind==='agent')p=await this.livePrincipal(p,sql);
  const session=await this.authorizeSession(sql,p,sessionId,'agent:send');
  assertPiExecution({harness:session.harness});
  await lockAgent(sql,session.agent_id);
  const [agent]=await sql`SELECT * FROM agents WHERE id=${session.agent_id} FOR UPDATE`;
  if(session.state!=='open'||agent?.lifecycle==='archived'||agent?.lifecycle==='deleting')throw new AppError('session_closed','Session is closed',410);
  if(agent?.lifecycle==='draining')throw new AppError('agent_draining','Agent is draining accepted work',409);
  const [nativeAuth]=await sql`SELECT value FROM settings WHERE key=${'native-auth:'+session.agent_id}`;
  if(nativeAuth?.value?.busy)throw new AppError('native_auth_busy','Finish or cancel native authentication before submitting work',409);
  const [box]=await sql`SELECT desired_state,observed_state FROM sandboxes WHERE id=${agent.sandbox_id}`;
  if(box?.observed_state==='deleted')throw new AppError('runtime_unavailable','Owner must explicitly start a new sandbox generation before submitting work',409);
  if(box?.desired_state==='stopped'&&box.observed_state==='reconciling')throw new AppError('agent_draining','Sandbox stop is in progress; new work is blocked',409);
  if(input.retryOf){const [old]=await sql`SELECT session_id,state FROM runs WHERE id=${input.retryOf}`;if(!old||old.session_id!==sessionId||!isTerminal(old.state))throw new AppError('revision_conflict','Continue requires a terminal run in the same session',409);}
  const [version]=await sql`SELECT profile FROM agent_versions WHERE agent_id=${session.agent_id} AND version=${session.profile_version}`;
  const profile=AgentProfile.parse(version!.profile);await this.assertConfiguredModel(sql,profile);
  let parent:Row|undefined;
  if(p.kind==='agent'){
   [parent]=await sql`SELECT * FROM runs WHERE id=${p.runId!}`;
   const limits=await schedulerLimits(sql);
   const [depth]=await sql`WITH RECURSIVE ancestors(id,parent_run_id,depth) AS (SELECT id,parent_run_id,1 FROM runs WHERE id=${p.runId!} UNION ALL SELECT r.id,r.parent_run_id,a.depth+1 FROM runs r JOIN ancestors a ON r.id=a.parent_run_id) SELECT max(depth)::int AS value FROM ancestors`;
   if(Number(depth!.value)>=Number(limits.max_tree_depth))throw new AppError('capacity_exceeded','Task tree depth limit reached',409);
  }
  const id=randomUUID();await sql`INSERT INTO runs(id,session_id,agent_id,parent_run_id,root_run_id,retry_of,principal_id,idempotency_key,payload_hash,input,limits) VALUES(${id},${sessionId},${session.agent_id},${parent?.id??null},${parent?.root_run_id??id},${input.retryOf??null},${p.id},${input.idempotencyKey},${hash},${json(sql,{prompt:input.prompt})},${json(sql,profile.limits)})`;
  if(parent){
   const [caller]=await sql`SELECT v.profile FROM sessions s JOIN agent_versions v ON v.agent_id=s.agent_id AND v.version=s.profile_version WHERE s.id=${p.sessionId!}`;
   const delegated=profile.permissions.filter(permission=>p.permissions.includes(permission)&&(caller?.profile?.delegablePermissions??[]).includes(permission));
   await sql`INSERT INTO delegations(caller_run_id,caller_session_id,target_run_id,target_session_id,permissions) VALUES(${parent.id},${p.sessionId!},${id},${sessionId},${delegated})`;
  }
  const seq=await appendEvent(sql,{runId:id,agentId:session.agent_id,sessionId,type:'run.state',payload:{state:'queued'}});await sql`INSERT INTO messages(run_id,agent_id,session_id,event_seq,role,content) VALUES(${id},${session.agent_id},${sessionId},${seq},'user',${json(sql,{text:input.prompt})})`;
  if(agent.retention==='ephemeral'&&!agent.owner_root_run_id)await sql`UPDATE agents SET owner_root_run_id=${parent?.root_run_id??id} WHERE id=${session.agent_id} AND owner_root_run_id IS NULL`;
  await rebuildDependencies(sql);return {runId:id,run_id:id,position:await this.position(sql,id)};
 }
 private async position(sql:Sql,id:string){const [row]=await sql`SELECT count(*)::int AS value FROM runs r JOIN runs t ON t.id=${id} WHERE r.agent_id=t.agent_id AND r.accepted_seq<=t.accepted_seq AND r.state='queued'`;return Number(row?.value??0);}
 async submit(p:Principal,sessionId:string,value:unknown){const result=await this.db.tx(sql=>this.submitInTransaction(sql,p,sessionId,value));this.wake();return result;}
 async assertConfiguredModel(sql:Sql,profile:AgentProfile){
  assertPiExecution(profile);
  if(!profile.model)throw new AppError('model_unavailable','Select an available model before running',422);
  if(profile.authMode==='connection'){
   if(!this.dependencies.models)throw new AppError('provider_not_configured','Provider connection service is unavailable',503);
   await this.dependencies.models.resolveProfile(profile);return;
  }
  const [model]=await sql`SELECT p.provider,p.endpoint,p.credential_ref,p.id FROM provider_bindings p JOIN model_bindings m ON m.provider_binding_id=p.id WHERE (p.name=${profile.provider} OR p.id::text=${profile.provider}) AND p.state='ready' AND m.state='available' AND m.model_id=${profile.model}`;
  if(!model)throw new AppError('provider_not_configured','The pinned model/provider is not configured and verified',503);
  if(!await this.store.get(model.credential_ref))throw new AppError('provider_not_configured','The model credential is not configured',503);
  return model;
 }
 private subscriptionHarness(profile:AgentProfile):NativeHarness{
  if(profile.authMode!=='subscription'||!((profile.harness==='claude'&&profile.provider==='anthropic')||(profile.harness==='codex'&&profile.provider==='openai'))||profile.modelConnectionId||profile.modelEndpoint||profile.modelSpec)throw new AppError('model_unavailable','Subscription billing requires the matching official native harness without an API binding',422);
  return profile.harness as NativeHarness;
 }
 private async installationOwner():Promise<Principal>{
  const [installation]=await this.db.sql`SELECT user_id FROM owner_settings WHERE singleton`;
  if(!installation?.user_id)throw new AppError('unauthorized','Owner identity is not initialized',401);
  return {id:'owner:'+installation.user_id,kind:'owner',permissions:['*'],prefixes:[]};
 }
 private async nativeIdle(sql:Sql,id:string){
  const [agent]=await sql`SELECT active_run_id,lifecycle FROM agents WHERE id=${id}`;
  if(!agent)throw new AppError('not_found','Agent not found',404);
  if(agent.lifecycle!=='active')throw new AppError('agent_draining','Native authentication requires an active agent',409);
  const [work]=await sql`SELECT 1 FROM runs WHERE agent_id=${id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
  if(agent.active_run_id||work)throw new AppError('native_auth_busy','Finish or cancel all accepted work before native authentication',409);
 }
 private async saveNativeStatus(sql:Sql,id:string,status:NativeAuthStatus){
  const safe={status:status.status,busy:status.status==='connecting'||status.error?.code==='operation_uncertain',...(status.flow?{flowId:status.flow.id,expiresAt:status.flow.expiresAt}:{}),...(status.billing?{billing:status.billing}:{}),...(status.authMethod?{authMethod:status.authMethod}:{}),...(status.accountLabel?{accountLabel:status.accountLabel}:{}),...(status.plan?{plan:status.plan}:{}),lastCheckedAt:new Date().toISOString(),...(status.error?{error:{code:status.error.code}}:{})};
  await sql`INSERT INTO settings(key,value) VALUES(${'native-auth:'+id},${json(sql,safe)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
 }
 private cachedNativeStatus(harness:NativeHarness,cached:unknown):NativeAuthStatus&{lastCheckedAt?:string}{
  const parsed=z.object({status:z.literal('connected'),billing:z.literal('subscription'),authMethod:z.enum(['claude.ai','chatgpt']),accountLabel:z.string().max(1024).optional(),plan:z.string().max(256).optional(),lastCheckedAt:z.iso.datetime().optional()}).safeParse(cached);
  if(parsed.success&&parsed.data.authMethod===(harness==='claude'?'claude.ai':'chatgpt'))return {harness,...parsed.data};
  return {harness,status:'error',error:{code:'native_auth_busy',message:'Account status cannot be refreshed while accepted work is active'}};
 }
 async nativeSubscription(p:Principal,id:string,operation:'status'|'start'|'input'|'cancel'|'logout'|'models',input?:unknown):Promise<NativeAuthStatus|{status:NativeAuthStatus;items:NativeAuthModel[]}>{
  requireOwner(p);z.uuid().parse(id);
  const payload=operation==='input'?z.object({flowId:z.uuid(),text:z.string().min(1).max(4096).refine(text=>!/[\r\n\u0000]/.test(text))}).strict().parse(input):operation==='cancel'?z.object({flowId:z.uuid()}).strict().parse(input):undefined;
  return this.runnerCommand(id,async()=>{
   const agent=await this.detail(p,id),harness=this.subscriptionHarness(agent.profile);
   if(operation==='start'||operation==='input')assertPiExecution(agent.profile);
   const disconnected:NativeAuthStatus={harness,status:'disconnected'};
   if(!agent.sandbox?.upstream_id||agent.sandbox.observed_state!=='running'){
    if(operation==='status'){
     const [work]=await this.db.sql`SELECT 1 FROM agents WHERE id=${id} AND active_run_id IS NOT NULL UNION ALL SELECT 1 FROM runs WHERE agent_id=${id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
     if(work){const [cached]=await this.db.sql`SELECT value FROM settings WHERE key=${'native-auth:'+id}`;return this.cachedNativeStatus(harness,cached?.value);}
    }
    if(operation==='status')return disconnected;
    if(operation==='models')return {status:disconnected,items:[]};
    throw new AppError('provider_not_configured','Start this agent before managing its native account',409);
   }
   const admitted=await this.db.tx(async sql=>{
    await lockScheduler(sql);await lockAgent(sql,id);
    const [current]=await sql`SELECT profile_version FROM agents WHERE id=${id} FOR UPDATE`;
    if(Number(current?.profile_version)!==Number(agent.profile_version))throw new AppError('revision_conflict','Agent profile changed during native authentication',409);
    const [cached]=await sql`SELECT value FROM settings WHERE key=${'native-auth:'+id}`;
    try{await this.nativeIdle(sql,id);}catch(error){
     if(operation==='status'&&error instanceof AppError&&error.code==='native_auth_busy'){
      return {cached:this.cachedNativeStatus(harness,cached?.value)};
     }
     throw error;
    }
    await sql`INSERT INTO settings(key,value) VALUES(${'native-auth:'+id},${json(sql,{...(cached?.value??{}),busy:true})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
    return {cached:undefined};
   });
   if(admitted.cached)return admitted.cached;
   try{
    const providers=this.dependencies.providers??this.dependencies.runtime.providers;
    if(!providers)throw new AppError('runtime_unavailable','OpenShell provider selection is unavailable',503);
    await providers.select(this.ref(agent.sandbox));
    await this.applyModelPolicy(agent.sandbox,agent.profile);
    const raw=await (await this.client(agent.sandbox)).nativeAuth(p,id,harness,operation,payload);
    const result=operation==='models'?NativeModels.parse(raw):NativeStatus.parse(raw);
    const status=typeof result.status==='string'?NativeStatus.parse(result):result.status;
    if(status.harness!==harness||!['disconnected','connecting','connected','error'].includes(status.status))throw new AppError('runtime_identity_mismatch','Native authentication response identity differs',503);
    await this.db.tx(async sql=>{await lockScheduler(sql);await lockAgent(sql,id);await this.saveNativeStatus(sql,id,status);});
    this.wake();return result;
   }catch(error){
    // A lost reply is not proof that the CLI stopped. Reconciliation alone clears this gate.
    await this.db.sql`UPDATE settings SET value=json_set(value,'$.busy',json('true'),'$.error',json(${json(this.db.sql,{code:error instanceof AppError?error.code:'operation_uncertain'})})),revision=revision+1 WHERE key=${'native-auth:'+id}`;
    throw error;
   }
  });
 }
 async nativeSubscriptionModel(p:Principal,id:string,input:unknown){
  requireOwner(p);const value=z.object({model:z.string().min(1).max(256),expectedProfileVersion:z.number().int().positive()}).strict().parse(input);
  const agent=await this.detail(p,id);assertPiExecution(agent.profile);this.subscriptionHarness(agent.profile);
  return this.dependencies.library.bind(p,id,{expectedProfileVersion:value.expectedProfileVersion,bindings:[...agent.profile.tools,...agent.profile.skills,...agent.profile.prompts],profile:{model:value.model}});
 }
 private effectiveModelPolicy(profile:AgentProfile,baseline?:Record<string,unknown>):Record<string,unknown>{
  const policy=baseline??(Object.keys(profile.networkPolicy).length?profile.networkPolicy:buildSandboxPolicy());
  if(profile.authMode!=='subscription')return policy;
  const fixed=buildSandboxPolicy(nativeSubscriptionAllowances(this.subscriptionHarness(profile)));
  return {...policy,networkPolicies:{...(policy.networkPolicies as Record<string,unknown>??{}),...(fixed.networkPolicies as Record<string,unknown>)}};
 }
 private async networkProfile(sql:Sql,id:string,pinnedVersion?:number){
  const [row]=await sql`SELECT v.version,v.profile FROM agents a LEFT JOIN runs r ON r.id=a.active_run_id LEFT JOIN sessions s ON s.id=r.session_id JOIN agent_versions v ON v.agent_id=a.id AND v.version=coalesce(${pinnedVersion??null}::int,s.profile_version,a.profile_version) WHERE a.id=${id}`;
  if(!row)throw new AppError('not_found','Network policy profile not found',404);
  return {profileVersion:Number(row.version),profile:AgentProfile.parse(row.profile)};
 }
 private async applyModelPolicy(sandbox:Row,profile:AgentProfile){
  const [network]=await this.db.sql`SELECT value FROM settings WHERE key=${'network:'+sandbox.agent_id}`;
  if(network?.value?.applying)throw new AppError('operation_uncertain','Reconcile the pending owner policy before model dispatch',409);
  const policy=this.effectiveModelPolicy(profile,network?.value?.policy),hash=payloadHash({authMode:profile.authMode,harness:profile.harness,policy});
  const key='model-policy:'+sandbox.id,[stored]=await this.db.sql`SELECT value FROM settings WHERE key=${key}`;
  if(stored?.value?.hash===hash)return;
  const revision=await this.dependencies.runtime.applyNetworkPolicy(this.ref(sandbox),policy);
  if(!revision.applied)throw new AppError('operation_uncertain','Model network policy application is unconfirmed',503);
  await this.db.sql`UPDATE sandboxes SET applied_policy_revision=${revision.id} WHERE id=${sandbox.id}`;
  await this.db.sql`INSERT INTO settings(key,value) VALUES(${key},${json(this.db.sql,{hash,revision:revision.id})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
 }
 private async reconcileNativeAuth(){
  const rows=await this.db.sql`SELECT a.id,a.harness FROM settings st JOIN agents a ON st.key='native-auth:'||a.id::text WHERE st.value->>'busy'='true'`;
  for(const row of rows){
   if(this.launching.has(row.id)||this.cleanupAgents.has(row.id))continue;
   await this.runnerCommand(row.id,async()=>{
    try{
     // Native credential/process ownership outlives profile auth-mode changes.
     const harness=z.enum(['claude','codex']).parse(row.harness);
     const [box]=await this.db.sql`SELECT s.* FROM agents a JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${row.id}`;
     if(!box?.upstream_id)return;
     const observed=await this.dependencies.runtime.inspect(this.ref(box));
     let status:NativeAuthStatus;
     if(observed.state==='stopped'||observed.state==='deleted')status={harness,status:'disconnected'};
     else if(observed.state==='running'){
      const [work]=await this.db.sql`SELECT 1 FROM agents WHERE id=${row.id} AND active_run_id IS NOT NULL UNION ALL SELECT 1 FROM runs WHERE agent_id=${row.id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
      if(work)return;
      status=NativeStatus.parse(await (await this.client(box)).nativeAuth(await this.installationOwner(),row.id,harness,'status'));
     }
     else return;
     if(status.harness!==harness)throw new AppError('runtime_identity_mismatch','Native status belongs to a different harness',503);
     await this.db.tx(async sql=>{await lockScheduler(sql);await lockAgent(sql,row.id);await this.saveNativeStatus(sql,row.id,status);});
    }catch{
     // No expiry guess, automatic login, or transport failure may release native ownership.
    }
   });
  }
 }
 async listForOwner(p:Principal){requireOwner(p);return this.db.sql<{id:string;name:string;lifecycle:string}[]>`SELECT id,name,lifecycle FROM agents ORDER BY id`;}
 async list(p:Principal,query:unknown={}){
  requireOwner(p);
  const {cursor,limit,workspaceState}=Pagination.extend({workspaceState:z.enum(['retained','deleted','all']).default('retained')}).parse(query);if(cursor)z.uuid().parse(cursor);
  // Observation view: includes the spawning creator (Pi parent run or main actor), run count and last completion.
  // The first creating delegation is selected by a correlated id lookup (SQLite has no LATERAL join).
  const rows=await this.db.sql`SELECT a.*,r.state AS active_state,w.state AS workspace_state,s.observed_state AS sandbox_state,s.last_heartbeat_at,spawn.id IS NOT NULL AS spawned,spawn.created_by_actor,spawn_caller.id AS caller_agent_id,spawn_caller.name AS caller_agent_name,(SELECT count(*)::int FROM runs n WHERE n.agent_id=a.id) AS run_count,(SELECT max(c.completed_at) FROM runs c WHERE c.agent_id=a.id) AS last_completed_at FROM agents a JOIN workspaces w ON w.id=a.workspace_id LEFT JOIN runs r ON r.id=a.active_run_id LEFT JOIN sandboxes s ON s.id=a.sandbox_id LEFT JOIN delegations spawn ON spawn.id=(SELECT d.id FROM delegations d JOIN runs t ON t.id=d.target_run_id WHERE t.agent_id=a.id AND d.created_agent ORDER BY d.created_at LIMIT 1) LEFT JOIN runs spawn_caller_run ON spawn_caller_run.id=spawn.caller_run_id LEFT JOIN agents spawn_caller ON spawn_caller.id=spawn_caller_run.agent_id WHERE (${cursor??null}::uuid IS NULL OR a.id>${cursor??null}::uuid) AND (${workspaceState}='all' OR (${workspaceState}='deleted' AND w.state='deleted') OR (${workspaceState}='retained' AND w.state<>'deleted')) ORDER BY a.id LIMIT ${limit+1}`;
  return {items:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1]!.id:null};
 }
 async detail(p:Principal,id:string){await this.authorizeAgent(this.db.sql,p,id,'agent:status');const [agent]=await this.db.sql`SELECT a.*,v.profile,w.state AS workspace_state,s.observed_state AS sandbox_state,EXISTS(SELECT 1 FROM delegations d JOIN runs t ON t.id=d.target_run_id WHERE t.agent_id=a.id AND d.created_agent) AS spawned FROM agents a JOIN agent_versions v ON v.agent_id=a.id AND v.version=a.profile_version JOIN workspaces w ON w.id=a.workspace_id LEFT JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${z.uuid().parse(id)}`;if(!agent)throw new AppError('not_found','Agent not found',404);return {...agent,id:String(agent.id),workspace_state:String(agent.workspace_state),sandbox_state:agent.sandbox_state===null?null:String(agent.sandbox_state),profile_version:Number(agent.profile_version),spawned:Boolean(agent.spawned),profile:AgentProfile.parse(agent.profile),sandbox:(await this.db.sql`SELECT * FROM sandboxes WHERE id=${agent.sandbox_id}`)[0]??null,sessions:await this.db.sql`SELECT * FROM sessions WHERE agent_id=${id} ORDER BY created_at DESC LIMIT 100`};}
 async getRun(p:Principal,id:string){
  const run=await this.authorizeRun(this.db.sql,p,id,'agent:status');
  return {
   ...run,id:String(run.id),state:String(run.state),result:run.result,error:run.error,
   events:await this.db.sql`SELECT * FROM events WHERE run_id=${id} ORDER BY seq LIMIT 100`,
   messages:await this.db.sql`SELECT * FROM messages WHERE run_id=${id} AND is_final ORDER BY event_seq`,
   tool_calls:await this.db.sql`SELECT * FROM tool_calls WHERE run_id=${id} ORDER BY event_seq`,
   children:p.kind==='owner'?await this.db.sql`SELECT * FROM runs WHERE parent_run_id=${id} ORDER BY accepted_seq`:await this.db.sql`SELECT id,agent_id,session_id,parent_run_id,root_run_id,state FROM runs WHERE parent_run_id=${id} ORDER BY accepted_seq`,
   artifacts:await this.db.sql`SELECT id,sha256,media_type,size_bytes,state FROM artifacts WHERE run_id=${id}`,
   parent:run.parent_run_id?(await this.db.sql`SELECT id,state,session_id,agent_id FROM runs WHERE id=${run.parent_run_id}`)[0]:null,
  };
 }
 async listRuns(p:Principal,value:unknown={}){requireOwner(p);const input=Pagination.extend({agentId:z.uuid().optional(),sessionId:z.uuid().optional()}).parse(value);const cursor=input.cursor?z.string().regex(/^\d+$/).parse(input.cursor):null;const rows=await this.db.sql`SELECT * FROM runs WHERE (${cursor}::bigint IS NULL OR accepted_seq<${cursor}::bigint) AND (${input.agentId??null}::uuid IS NULL OR agent_id=${input.agentId??null}::uuid) AND (${input.sessionId??null}::uuid IS NULL OR session_id=${input.sessionId??null}::uuid) ORDER BY accepted_seq DESC LIMIT ${input.limit+1}`;return {items:rows.slice(0,input.limit),nextCursor:rows.length>input.limit?String(rows[input.limit-1]!.accepted_seq):null};}
 async closeSession(p:Principal,id:string){return this.db.tx(async sql=>{
  const session=await this.authorizeSession(sql,p,id,'agent:close');await lockAgent(sql,session.agent_id);
  const [busy]=await sql`SELECT 1 FROM runs WHERE session_id=${id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') UNION ALL SELECT 1 FROM agents a JOIN runs r ON r.id=a.active_run_id WHERE r.session_id=${id} LIMIT 1`;
  if(busy)throw new AppError('revision_conflict','Session still has accepted work or unconfirmed execution ownership',409);
  await sql`UPDATE sessions SET state='closed',closed_at=now() WHERE id=${id} AND state='open'`;
  return {state:'closed'};
 });}
 async getSandboxRef(agentId:string):Promise<SandboxRef>{const [sandbox]=await this.db.sql`SELECT s.* FROM agents a JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${agentId}`;if(!sandbox?.upstream_id||sandbox.observed_state!=='running')throw new AppError('runtime_unavailable','Agent sandbox is not ready',503);return this.ref(sandbox);}
 private ref(row:Row):SandboxRef{return {agentId:row.agent_id,name:row.name,id:row.upstream_id,workspace:'default',generation:Number(row.generation)};}
 private async client(row:Row){
  const existing=this.clients.get(row.agent_id);
  if(existing&&existing.ref.id===row.upstream_id&&existing.ref.generation===Number(row.generation)){
   try{await existing.connect();return existing;}
   catch{this.clients.delete(row.agent_id);}
  }
  await existing?.close();
  if(!row.runner_credential_ref)throw new AppError('runtime_unavailable','Runner credential identity is missing',503);
  const credential=await this.store.get(row.runner_credential_ref);
  if(!credential)throw new AppError('runtime_unavailable','Runner connection credential is unavailable',503);
  const client=new RunnerClient(this.dependencies.runtime,this.ref(row),{agentId:row.agent_id,sandboxId:row.upstream_id,generation:Number(row.generation),credential},{onEvent:record=>this.events.receive(client,record),onToolRequest:request=>this.dispatchTool(request),onModelRequest:(request,signal)=>dispatchModel(this.db,this.dependencies.models,request,signal),docker:this.dependencies.docker});
  try{await client.connect();}
  catch(error){
   await client.close();
   const [agent]=await this.db.sql`SELECT lease_epoch FROM agents WHERE id=${row.agent_id}`;
   const rotated=await this.store.get('runner-adopt-'+row.id+'-'+Number(agent?.lease_epoch));
   if(!rotated||rotated===credential)throw error;
   client.identity={...client.identity,credential:rotated};await client.connect();await this.store.set(row.runner_credential_ref,rotated);
  }
  this.clients.set(row.agent_id,client);return client;
 }
 async readLocalMemory(p:Principal,id:string,input:{path:string}){requireOwner(p);const [row]=await this.db.sql`SELECT s.* FROM agents a JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${id}`;if(!row)throw new AppError('not_found','Agent not found',404);return (await this.client(row)).readLocalMemory(p,id,input);}
 async writeLocalMemory(p:Principal,id:string,input:{path:string;expected_revision:string|null;content:string}){requireOwner(p);const [row]=await this.db.sql`SELECT s.* FROM agents a JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${id}`;if(!row)throw new AppError('not_found','Agent not found',404);return (await this.client(row)).writeLocalMemory(p,id,input);}
 async start(){
  await this.setAdmission(false);
  if(this.started){this.adopted.clear();await this.reconcile();await this.setAdmission(true);return;}
  this.started=true;
  await this.completions.start();
  const subscription=await this.db.sql.listen('aos_events',()=>this.wake());this.subscription=subscription.unlisten;
  await this.reconcile();
  this.timer=setInterval(()=>{
   void this.reconcile().then(()=>this.cleanupEphemeral()).then(()=>{this.accepting=this.requestedAdmission;this.wake();}).catch(()=>{this.accepting=false;this.adopted.clear();});
  },5000);
  await this.setAdmission(true);
 }
 async pause(){await this.setAdmission(false);}
 async resume(){await this.start();}
 async setAdmission(value:boolean){this.requestedAdmission=value;this.accepting=value;await this.db.sql`INSERT INTO settings(key,value) VALUES('admission',${json(this.db.sql,{accepting:value})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;if(value)this.wake();}
 async shutdown(){this.closing=true;this.requestedAdmission=false;this.accepting=false;clearInterval(this.timer);await this.cancelVmTools();await this.subscription?.();await this.pumping;await this.completions.close();for(const client of this.clients.values())await client.close();this.clients.clear();}
 wake(){if(!this.accepting||this.pumping)return;this.pumping=this.pump().finally(()=>{this.pumping=undefined;});}
 private async pump(){
  while(this.accepting){
   let run;
   try{run=await claimNext(this.db);}
   catch(error){if(!(error instanceof AppError&&error.code==='service_unavailable')){this.accepting=false;this.adopted.clear();}return;}
   if(!run)return;
   this.launching.add(run.agent_id);
   void this.launch(run).catch(error=>this.launchFailure(run,error)).catch(()=>{this.accepting=false;this.adopted.clear();}).finally(()=>this.launching.delete(run.agent_id));
  }
 }
 private async configureProvider(profile:AgentProfile){
  if(profile.authMode!=='api_key')return;
  const binding=await this.assertConfiguredModel(this.db.sql,profile);
  if(!binding)throw new AppError('provider_not_configured','API-key model binding is unavailable',503);
  const providers=this.dependencies.providers??this.dependencies.runtime.providers;
  if(!providers)throw new AppError('runtime_unavailable','OpenShell provider mediation is unavailable',503);
  if(binding.provider==='openai-compatible'){const configured=await providers.configureEndpoint(OwnerEndpointBinding.parse({id:binding.id,kind:'openai-compatible',endpoint:binding.endpoint,credentialRef:binding.credential_ref,binaries:[...binaries]}),this.store);return {providers,name:configured.name,credentialRef:binding.credential_ref};}
  if(binding.provider!=='openai'&&binding.provider!=='anthropic')throw new AppError('provider_not_configured','Unsupported model provider binding',503);
  const configured=await providers.configure(binding.provider,this.store,[...binaries]);return {providers,name:configured.name,credentialRef:binding.credential_ref};
 }
 private async ensureSandbox(agentId:string,profileVersion:number){
  const prepared=await this.prepareProfile(agentId,profileVersion);
  assertPiExecution(prepared.profile);
  const mediated=await this.configureProvider(prepared.profile);
  const volumes=this.dependencies.volumes??new NamedVolumeStore(prepared.profile.imageDigest);
  let [sandbox]=await this.db.sql`SELECT s.* FROM agents a JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${agentId}`;
  if(!sandbox)throw new AppError('runtime_unavailable','Sandbox identity is missing',503);
  const reservation=await this.db.tx(async sql=>{await lockScheduler(sql);return assertComputeBudget(sql,await sandboxComputeRequest(sql,agentId),{allowRunning:true});});
  const owned=await volumes.ensure(agentId);
  if(sandbox.image_digest!==prepared.profile.imageDigest&&sandbox.upstream_id)throw new AppError('revision_conflict','Pinned session image differs; stop and recreate before execution',409);
  if(!sandbox.upstream_id){
   const limits=await schedulerLimits(this.db.sql);
   const [network]=await this.db.sql`SELECT value FROM settings WHERE key=${'network:'+agentId}`;
   const policy=this.effectiveModelPolicy(prepared.profile,network?.value?.policy);
   const spec={agentId,generation:Number(sandbox.generation),imageDigest:prepared.profile.imageDigest,...owned,policy,providers:mediated?[mediated.name]:[],cpu:Number(limits.agent_cpu_millicores)/1000,memoryMiB:reservation.memoryBytes/MiB};
   const [stored]=await this.db.sql`SELECT value FROM settings WHERE key=${'sandbox-spec:'+sandbox.id}`;
   await this.db.tx(async sql=>{
    await lockScheduler(sql);
    await assertComputeBudget(sql,{...reservation,memoryBytes:(stored?.value?.memoryMiB??spec.memoryMiB)*MiB});
    await sql`UPDATE sandboxes SET desired_state='running',observed_state='provisioning',updated_at=now() WHERE id=${sandbox!.id}`;
    await sql`INSERT INTO settings(key,value) VALUES(${'sandbox-spec:'+sandbox!.id},${json(sql,spec)}) ON CONFLICT(key) DO NOTHING`;
   });
   const ref=await this.dependencies.runtime.create(stored?.value??spec);
   const credentialRef='runner-'+sandbox.id;
   const credential=await this.store.create(credentialRef,randomBytes(32).toString('base64url'));
   const [previous]=await this.db.sql`SELECT * FROM sandboxes WHERE agent_id=${agentId} AND generation<${ref.generation} AND upstream_id IS NOT NULL ORDER BY generation DESC LIMIT 1`;
   let previousIdentity:RunnerIdentity|undefined;
   if(previous){
    const status=await this.dependencies.runtime.inspect(this.ref(previous));
    if(!['stopped','deleted'].includes(status.state))throw new AppError('operation_uncertain','Prior sandbox generation is not confirmed stopped',503);
    const oldCredential=await this.store.get(previous.runner_credential_ref);
    if(!oldCredential)throw new AppError('runtime_unavailable','Previous bootstrap identity credential is missing',503);
    previousIdentity={agentId,sandboxId:previous.upstream_id,generation:Number(previous.generation),credential:oldCredential};
   }
   await seedRunnerBootstrap(volumes,{agentId,sandboxId:ref.id,generation:ref.generation,credential},previousIdentity);
   await this.db.sql`UPDATE sandboxes SET upstream_id=${ref.id},runner_credential_ref=${credentialRef},observed_state='running',image_digest=${prepared.profile.imageDigest},updated_at=now() WHERE id=${sandbox.id}`;
   sandbox={...sandbox,upstream_id:ref.id,runner_credential_ref:credentialRef,observed_state:'running'};
  }else{
   const ref=this.ref(sandbox),status=await this.dependencies.runtime.inspect(ref);
   if(status.state==='stopped'){
    await this.db.tx(sql=>assertComputeBudget(sql,reservation));
    await this.dependencies.runtime.start(ref);
    await this.dependencies.terminals.markSandboxLost(agentId);
   }else if(status.state!=='running')throw new AppError('operation_uncertain','Existing sandbox is not confirmed ready',503);
  }
  const providers=this.dependencies.providers??this.dependencies.runtime.providers;
  if(!providers)throw new AppError('runtime_unavailable','OpenShell provider selection is unavailable',503);
  await providers.select(this.ref(sandbox),mediated?.name);
  await this.applyModelPolicy(sandbox,prepared.profile);
  let client:RunnerClient|undefined,lastError:unknown;
  for(let attempt=0;attempt<40;attempt++){
   try{client=await this.client(sandbox);break;}
   catch(error){lastError=error;await this.clients.get(agentId)?.close();this.clients.delete(agentId);await delay(250);}
  }
  if(!client)throw lastError??new AppError('runtime_unavailable','Runner handshake failed',503);
  return {sandbox,client,prepared,mediated};
 }
 private async launch(run:Row){
  const [session]=await this.db.sql`SELECT * FROM sessions WHERE id=${run.session_id}`;
  const {sandbox,client,prepared,mediated}=await this.ensureSandbox(run.agent_id,session!.profile_version);
  await this.assertConfiguredModel(this.db.sql,prepared.profile);
  const active=await client.inspect();if(active&&!active.quiescent&&!isTerminal(active.state))throw new AppError('operation_uncertain','Runner already owns a live execution; reconcile before dispatch',503);
  await this.runnerCommand(run.agent_id,async()=>{
  const credentialEnv=mediated?await mediated.providers.runCredentials(this.ref(sandbox),mediated.name):{};
  await this.db.tx(async sql=>{
   await lockScheduler(sql);await lockAgent(sql,run.agent_id);
   const [current]=await sql`SELECT state FROM runs WHERE id=${run.id} FOR UPDATE`;
   if(current?.state!=='provisioning')throw new AppError('stale_execution_epoch','Run was cancelled before start',409);
   await sql`UPDATE runs SET state='running' WHERE id=${run.id}`;
   await sql`UPDATE sandboxes SET desired_state='running',observed_state='running',runner_ack_seq=0,last_error=NULL,updated_at=now() WHERE id=${sandbox.id}`;
   await appendEvent(sql,{runId:run.id,agentId:run.agent_id,sessionId:run.session_id,type:'run.state',payload:{state:'running'}});
  });
  await client.start({input:{runId:run.id,sessionId:run.session_id,prompt:run.input.prompt,profileVersion:session!.profile_version,...(session!.native_session_id?{nativeSessionId:session!.native_session_id}:{}),...(session!.native_checkpoint?{checkpoint:session!.native_checkpoint}:{}),limits:run.limits},profile:prepared.profile,profileHash:prepared.profileHash,tools:prepared.tools,leaseEpoch:Number(run.lease_epoch),credentialRef:mediated?.credentialRef,credentialEnv});
  });
  this.adopted.add(run.agent_id);
 }
 private async launchFailure(run:Row,error:unknown){
  const failure=errorInfo(error);
  await this.db.tx(async sql=>{await lockScheduler(sql);await lockAgent(sql,run.agent_id);await appendEvent(sql,{runId:run.id,agentId:run.agent_id,sessionId:run.session_id,type:'run.dispatch.error',payload:{error:failure}});});
  const [sandbox]=await this.db.sql`SELECT s.* FROM agents a JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${run.agent_id}`;
  if(error instanceof AppError&&['provider_not_configured','model_unavailable','revision_conflict','forbidden'].includes(error.code)){
   await this.completeQuiescent(run.id,'failed',undefined,errorInfo(error));
   if(sandbox&&!sandbox.upstream_id){
    await confirmUnallocatedSandboxAbsent(this.db.sql,this.dependencies.runtime,{id:sandbox.id,agent_id:sandbox.agent_id,generation:Number(sandbox.generation)});
    await this.db.tx(async sql=>{await lockScheduler(sql);await sql`UPDATE sandboxes SET observed_state='pending',desired_state='stopped',last_error=${json(sql,errorInfo(error))} WHERE id=${sandbox.id}`;await releaseSandboxCapacity(sql,run.agent_id);await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:sandbox.id,generation:Number(sandbox.generation)},'deleted');});
   }
  }else if(sandbox)await this.db.sql`UPDATE sandboxes SET observed_state='reconciling',last_error=${json(this.db.sql,errorInfo(error))},updated_at=now() WHERE id=${sandbox.id}`;
  this.wake();
 }
 async reconcile(){if(this.reconciling)return this.reconciling;this.reconciling=this.reconcileAll().finally(()=>{this.reconciling=undefined;});return this.reconciling;}
 private async reconcileAll(){
  await this.reconcileNativeAuth();
  const host=await this.dependencies.host.reconcile().catch(()=>null);
  const rows=await this.db.sql`SELECT s.*,a.active_run_id,a.lease_epoch,a.harness FROM sandboxes s JOIN agents a ON a.sandbox_id=s.id WHERE s.desired_state='running' OR a.active_run_id IS NOT NULL OR s.observed_state='reconciling'`;
  for(const sandbox of rows){try{
   if(this.launching.has(sandbox.agent_id)||this.cleanupAgents.has(sandbox.agent_id))continue;
   if(sandbox.desired_state==='deleted')await this.drainRemovedVmActor(sandbox.agent_id);
   if(!sandbox.upstream_id){
    const [spec]=await this.db.sql`SELECT value FROM settings WHERE key=${'sandbox-spec:'+sandbox.id}`;
    if(spec){
     if(sandbox.harness!=='pi'){
      // Retired profiles may have lost the allocation reply. Recover only their
      // labelled identity for removal; never recreate/start a runner to discover it.
      const runtime=this.dependencies.runtime;
      if(!runtime.lookup)throw new AppError('operation_uncertain','Retired native allocation requires authoritative sandbox identity lookup before cleanup',503);
      const ref=await runtime.lookup(sandbox.agent_id,Number(sandbox.generation));
      if(ref){
       if(ref.agentId!==sandbox.agent_id||ref.generation!==Number(sandbox.generation)||ref.name!==sandbox.name||ref.workspace!=='default')throw new AppError('runtime_identity_mismatch','Retired native allocation lookup returned another identity',409);
       if((await runtime.inspect(ref)).state!=='deleted')await runtime.remove(ref);
       if((await runtime.inspect(ref)).state!=='deleted')throw new AppError('operation_uncertain','Retired native allocation removal is not independently confirmed',503);
      }
      await confirmUnallocatedSandboxAbsent(this.db.sql,runtime,{id:sandbox.id,agent_id:sandbox.agent_id,generation:Number(sandbox.generation)});
      if(sandbox.active_run_id)await this.completeQuiescent(sandbox.active_run_id,'interrupted',undefined,{code:'dispatch_not_started',message:'Retired native allocation was removed before any durable runner dispatch'});
      await this.db.tx(async sql=>{await lockScheduler(sql);await lockAgent(sql,sandbox.agent_id);await sql`UPDATE sandboxes SET observed_state='pending',desired_state='stopped',last_error=NULL WHERE id=${sandbox.id}`;await releaseSandboxCapacity(sql,sandbox.agent_id);await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:sandbox.id,generation:Number(sandbox.generation)},'deleted');});
      continue;
     }
     if(sandbox.desired_state!=='running')throw new AppError('operation_uncertain','A response-lost allocation must be identified before shutdown; it will not be recreated',503);
     const [run]=sandbox.active_run_id?await this.db.sql`SELECT session_id FROM runs WHERE id=${sandbox.active_run_id}`:[];
     const [session]=run?await this.db.sql`SELECT profile_version FROM sessions WHERE id=${run.session_id}`:[];
     const [agent]=await this.db.sql`SELECT profile_version FROM agents WHERE id=${sandbox.agent_id}`;
     await this.ensureSandbox(sandbox.agent_id,session?.profile_version??agent!.profile_version);
    }else{
     await confirmUnallocatedSandboxAbsent(this.db.sql,this.dependencies.runtime,{id:sandbox.id,agent_id:sandbox.agent_id,generation:Number(sandbox.generation)});
     if(sandbox.active_run_id)await this.completeQuiescent(sandbox.active_run_id,'interrupted',undefined,{code:'dispatch_not_started',message:'No sandbox or runner dispatch was durably initiated'});
     await this.db.tx(async sql=>{await lockScheduler(sql);await sql`UPDATE sandboxes SET observed_state='pending',desired_state='stopped' WHERE id=${sandbox.id}`;await releaseSandboxCapacity(sql,sandbox.agent_id);await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:sandbox.id,generation:Number(sandbox.generation)},'deleted');});
    }
    continue;
   }
   const status=await this.dependencies.runtime.inspect(this.ref(sandbox));
   if(sandbox.desired_state==='deleted'){
    if(sandbox.active_run_id)throw new AppError('operation_uncertain','Deletion cannot proceed while an execution still owns the agent',503);
    const [busy]=await this.db.sql`SELECT 1 FROM host_operations WHERE agent_id=${sandbox.agent_id} AND state IN ('pending','running','cancelling','uncertain') LIMIT 1`;
    if(busy)throw new AppError('operation_uncertain','Deletion is waiting for host operation quiescence',503);
    if(!['deleted','running','stopped'].includes(status.state))throw new AppError('operation_uncertain','Sandbox deletion identity is unresolved',503);
    if(status.state!=='deleted')await this.dependencies.runtime.remove(this.ref(sandbox));
    if((await this.dependencies.runtime.inspect(this.ref(sandbox))).state!=='deleted')throw new AppError('operation_uncertain','Sandbox deletion is not independently confirmed',503);
    await this.dependencies.terminals.markSandboxLost(sandbox.agent_id);
    await this.clients.get(sandbox.agent_id)?.close();this.clients.delete(sandbox.agent_id);this.adopted.delete(sandbox.agent_id);
    await this.deleteDockerIdentity(sandbox.agent_id,Number(sandbox.generation));
    await this.db.tx(async sql=>{
     await lockScheduler(sql);await lockAgent(sql,sandbox.agent_id);
     await sql`UPDATE sandboxes SET observed_state='deleted',last_error=NULL WHERE id=${sandbox.id}`;
     await sql`UPDATE sessions SET state='closed',closed_at=now() WHERE agent_id=${sandbox.agent_id} AND state='open'`;
     await sql`UPDATE agents SET lifecycle='archived' WHERE id=${sandbox.agent_id} AND lifecycle='deleting'`;
     await releaseSandboxCapacity(sql,sandbox.agent_id);
     await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:sandbox.id,generation:Number(sandbox.generation)},'deleted');
    });continue;
   }
   if(sandbox.desired_state==='stopped'&&status.state==='running'&&!sandbox.active_run_id){
    await this.dependencies.runtime.stop(this.ref(sandbox));
    if((await this.dependencies.runtime.inspect(this.ref(sandbox))).state!=='stopped')throw new AppError('operation_uncertain','Sandbox stop is not independently confirmed',503);
    await this.dependencies.terminals.markSandboxLost(sandbox.agent_id);
    await this.db.tx(async sql=>{await lockScheduler(sql);await sql`UPDATE sandboxes SET observed_state='stopped',last_error=NULL WHERE id=${sandbox.id}`;await releaseSandboxCapacity(sql,sandbox.agent_id);await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:sandbox.id,generation:Number(sandbox.generation)},'stopped');});continue;
   }
   if(['stopped','deleted'].includes(status.state)){
    await this.dependencies.terminals.markSandboxLost(sandbox.agent_id);if(sandbox.active_run_id){const cancellation=await this.dependencies.host.cancelRun(sandbox.active_run_id);if(!cancellation.quiescent)throw new AppError('operation_uncertain','Host operation shutdown is uncertain',503);await this.completeQuiescent(sandbox.active_run_id,'interrupted',undefined,{code:'runner_stopped',message:'Runner execution ended with the sandbox'});}
    await this.db.tx(async sql=>{await lockScheduler(sql);await sql`UPDATE sandboxes SET observed_state=${status.state==='deleted'?'deleted':'stopped'},desired_state='stopped',updated_at=now() WHERE id=${sandbox.id}`;await releaseSandboxCapacity(sql,sandbox.agent_id);await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:sandbox.id,generation:Number(sandbox.generation)},status.state==='deleted'?'deleted':'stopped');});continue;
   }
   if(status.state!=='running')throw new AppError('operation_uncertain','Sandbox is not conclusively live or stopped',503);
   const [pendingPolicy]=await this.db.sql`SELECT value FROM settings WHERE key=${'network:'+sandbox.agent_id}`;
   if(pendingPolicy?.value?.applying){
    const selected=await this.db.tx(async sql=>{
     await lockAgent(sql,sandbox.agent_id);
     const pinned=pendingPolicy.value.policyProfileVersion===undefined?undefined:z.number().int().positive().parse(pendingPolicy.value.policyProfileVersion);
     const selected=await this.networkProfile(sql,sandbox.agent_id,pinned);
     await sql`UPDATE settings SET value=json_set(value,'$.policyProfileVersion',json(${json(sql,selected.profileVersion)})),revision=revision+1 WHERE key=${'network:'+sandbox.agent_id}`;
     return selected;
    });
    const profile=selected.profile,policy=this.effectiveModelPolicy(profile,pendingPolicy.value.policy);
    const revision=await this.dependencies.runtime.applyNetworkPolicy(this.ref(sandbox),policy);
    if(!revision.applied)throw new AppError('operation_uncertain','Pending network policy application remains unconfirmed',503);
    await this.db.tx(async sql=>{await lockAgent(sql,sandbox.agent_id);await sql`UPDATE sandboxes SET applied_policy_revision=${revision.id} WHERE id=${sandbox.id}`;await sql`UPDATE settings SET value=${json(sql,{...pendingPolicy.value,policyProfileVersion:selected.profileVersion,applying:false,revision:revision.id})},revision=revision+1 WHERE key=${'network:'+sandbox.agent_id}`;});
    const hash=payloadHash({authMode:profile.authMode,harness:profile.harness,policy});
    await this.db.sql`INSERT INTO settings(key,value) VALUES(${'model-policy:'+sandbox.id},${json(this.db.sql,{hash,revision:revision.id})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
   }
   const client=await this.client(sandbox);let active=await client.inspect();
   if(sandbox.active_run_id&&active&&active.runId===sandbox.active_run_id&&!active.quiescent){
    const [owned]=await this.db.sql`SELECT state,cancellation_requested_at FROM runs WHERE id=${sandbox.active_run_id}`;
    if(owned&&(owned.cancellation_requested_at||isTerminal(owned.state))){
     await client.cancel(active.runId,active.leaseEpoch);
     const cancellation=await this.dependencies.host.cancelRun(active.runId);
     await this.dependencies.terminals.cancelRun(active.runId);
     if(!cancellation.quiescent)throw new AppError('operation_uncertain','Host cancellation remains unconfirmed',503);
     active=await client.inspect();
    }
   }
   if(sandbox.active_run_id){
    if(!active||active.runId!==sandbox.active_run_id){
     if(active&&!active.quiescent)throw new AppError('operation_uncertain','Runner active identity differs from DB ownership',503);
     const cancelled=await this.dependencies.host.cancelRun(sandbox.active_run_id);
     if(!cancelled.quiescent)throw new AppError('operation_uncertain','Host shutdown is unconfirmed after runner exit',503);
     await this.completeQuiescent(sandbox.active_run_id,'interrupted',undefined,{code:'runner_state_missing',message:'Runner confirms no matching live run'});
    }
    else if(isTerminal(active.state)&&active.quiescent)await this.settle(sandbox.active_run_id,active);
    else if(!this.adopted.has(sandbox.agent_id)&&Number(sandbox.lease_epoch)===active.leaseEpoch){
     const rotationKey='runner-adopt-'+sandbox.id+'-'+(active.leaseEpoch+1);let rotation=await this.store.get(rotationKey);
     rotation=rotation??await this.store.create(rotationKey,randomBytes(32).toString('base64url'));
     const epoch=await this.db.tx(async sql=>{await lockScheduler(sql);await lockAgent(sql,sandbox.agent_id);const [updated]=await sql`UPDATE agents SET lease_epoch=lease_epoch+1 WHERE id=${sandbox.agent_id} AND active_run_id=${active!.runId} AND lease_epoch=${active!.leaseEpoch} RETURNING lease_epoch`;if(!updated)throw new AppError('stale_execution_epoch','Concurrent reconciliation changed ownership',409);await sql`UPDATE runs SET lease_epoch=${updated.lease_epoch} WHERE id=${active!.runId} AND state NOT IN ('succeeded','failed','cancelled','interrupted')`;return Number(updated.lease_epoch);});
     active=await client.adopt(active.runId,active.leaseEpoch,epoch,rotation);await this.store.set(sandbox.runner_credential_ref,rotation);
    }else if(Number(sandbox.lease_epoch)>active.leaseEpoch){const rotation=await this.store.get('runner-adopt-'+sandbox.id+'-'+Number(sandbox.lease_epoch));if(!rotation)throw new AppError('operation_uncertain','Adoption credential is missing',503);active=await client.adopt(active.runId,active.leaseEpoch,Number(sandbox.lease_epoch),rotation);await this.store.set(sandbox.runner_credential_ref,rotation);}
    this.adopted.add(sandbox.agent_id);
   }else if(active&&!active.quiescent)throw new AppError('operation_uncertain','Live runner lacks DB execution ownership',503);
   if(host===null&&sandbox.active_run_id)throw new AppError('operation_uncertain','Host reconciliation is unreachable',503);
   await this.db.sql`UPDATE sandboxes SET observed_state='running',last_heartbeat_at=now(),last_error=NULL,updated_at=now() WHERE id=${sandbox.id}`;
  }catch(error){await this.db.sql`UPDATE sandboxes SET observed_state='reconciling',last_error=${json(this.db.sql,errorInfo(error))},updated_at=now() WHERE id=${sandbox.id}`;}}
 }
 async settle(id:string,known?:RunnerActiveRun){
  const [run]=await this.db.sql`SELECT r.*,s.upstream_id,s.generation,s.name,s.runner_credential_ref,s.id AS sandbox_uuid FROM runs r JOIN agents a ON a.id=r.agent_id JOIN sandboxes s ON s.id=a.sandbox_id WHERE r.id=${id}`;
  if(!run)return;
  const client=await this.client({...run,id:run.sandbox_uuid});
  const active=known??await client.inspect();
  if(!active||active.runId!==id||!active.quiescent||!isTerminal(active.state))return;
  const [pending]=await this.db.sql`SELECT 1 FROM artifacts WHERE run_id=${id} AND state<>'stored' LIMIT 1`;
  const [acked]=await this.db.sql`SELECT count(DISTINCT source_seq)::bigint AS count,min(source_seq) AS first,max(source_seq) AS last FROM events WHERE run_id=${id} AND sandbox_id=${run.sandbox_uuid} AND generation=${run.generation} AND source_seq>=1`;
  if(pending||Number(acked?.count??0)!==active.lastSourceSeq||(active.lastSourceSeq>0&&(Number(acked?.first)!==1||Number(acked?.last)!==active.lastSourceSeq))||active.ackSourceSeq<active.lastSourceSeq)return;
  await this.dependencies.host.reconcile();
  const host=await this.dependencies.host.cancelRun(id);
  if(!host.quiescent){
   await this.db.tx(async sql=>{
    await lockScheduler(sql);await lockAgent(sql,run.agent_id);
    const operations=await sql`SELECT id,state FROM host_operations WHERE run_id=${id} AND state IN ('pending','running','cancelling','uncertain')`;
    const error={code:'operation_uncertain',message:'Run ended but host operation termination is not confirmed',uncertain_operations:operations};
    const [current]=await sql`SELECT state FROM runs WHERE id=${id} FOR UPDATE`;
    if(current&&!isTerminal(current.state)){
     await sql`UPDATE runs SET state='interrupted',error=${json(sql,error)},completed_at=now() WHERE id=${id}`;
     await appendEvent(sql,{runId:id,agentId:run.agent_id,sessionId:run.session_id,type:'run.state',payload:{state:'interrupted',error}});
    }
    await sql`UPDATE sandboxes SET observed_state='reconciling',last_error=${json(sql,error)} WHERE id=${run.sandbox_uuid}`;
   });return;
  }
  await this.dependencies.terminals.cancelRun(id);const [message]=await this.db.sql`SELECT content FROM messages WHERE run_id=${id} AND role='assistant' AND is_final ORDER BY event_seq DESC LIMIT 1`;const [terminal]=await this.db.sql`SELECT payload FROM events WHERE run_id=${id} AND type='runner.run.state' AND payload->>'state' IN ('succeeded','failed','cancelled','interrupted') ORDER BY seq DESC LIMIT 1`;
  await this.completeQuiescent(id,active.state as RunState,message?.content??terminal?.payload?.result,terminal?.payload?.error);
 }
 private async completeQuiescent(id:string,state:RunState,result?:unknown,error?:unknown){
  await this.cancelVmTools(id);
  await this.db.tx(async sql=>{
   await lockScheduler(sql);
   const [run]=await sql`SELECT * FROM runs WHERE id=${id} FOR UPDATE`;if(!run)return;
   await lockAgent(sql,run.agent_id);
   if(!isTerminal(run.state))await finishRun(sql,id,state,result,error);
   else await sql`UPDATE queue_reservations SET state='released',released_at=now() WHERE run_id=${id} AND kind IN ('run','progress') AND state='held'`;
   await sql`UPDATE agents SET active_run_id=NULL,updated_at=now() WHERE id=${run.agent_id} AND active_run_id=${id}`;
   await rebuildDependencies(sql);
  });
  await this.cleanupEphemeral();this.wake();
 }
 async cancel(first:Principal|string,second:string|Principal,input:unknown={}){
  const p=typeof first==='string'?second as Principal:first;
  const id=typeof first==='string'?first:second as string;
  const value=RunCancel.parse(input);
  const targets=await this.db.tx(async sql=>{
   await lockScheduler(sql);await this.authorizeRun(sql,p,id,'agent:cancel');
   const rows=value.cascade?await sql`WITH RECURSIVE tree AS (SELECT * FROM runs WHERE id=${id} UNION ALL SELECT r.* FROM runs r JOIN tree t ON r.parent_run_id=t.id) SELECT * FROM tree ORDER BY accepted_seq DESC`:await sql`SELECT * FROM runs WHERE id=${id}`;
   for(const run of rows){
    if(isTerminal(run.state))continue;
    await lockAgent(sql,run.agent_id);
    if(run.state==='queued'){await finishRun(sql,run.id,'cancelled');continue;}
    await sql`UPDATE runs SET state='cancelling',cancellation_requested_at=coalesce(cancellation_requested_at,now()) WHERE id=${run.id}`;
    await sql`UPDATE agents SET lease_epoch=lease_epoch+1 WHERE id=${run.agent_id} AND active_run_id=${run.id}`;
    await sql`UPDATE approvals SET state='revoked' WHERE run_id=${run.id} AND state IN ('pending','approved')`;
    await appendEvent(sql,{runId:run.id,agentId:run.agent_id,sessionId:run.session_id,type:'run.state',payload:{state:'cancelling'}});
   }
   return rows;
  });
  for(const run of targets){
   if(run.state==='queued'||isTerminal(run.state))continue;
   try{
    const shutdown=Promise.allSettled([this.dependencies.host.cancelRun(run.id),this.dependencies.terminals.cancelRun(run.id),this.cancelVmTools(run.id)]);
    const [sandbox]=await this.db.sql`SELECT s.* FROM agents a JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${run.agent_id}`;
    if(!sandbox)throw new AppError('operation_uncertain','Sandbox identity is missing during cancellation',503);
    const client=await this.client(sandbox);
    await this.runnerCommand(run.agent_id,async()=>{
     const active=await client.inspect();
     if(active&&active.runId===run.id)await client.cancel(run.id,active.leaseEpoch);
    });
    const [hostResult,terminalResult,vmResult]=await shutdown;
    if(hostResult!.status==='rejected')throw hostResult!.reason;
    if(terminalResult!.status==='rejected')throw terminalResult!.reason;
    if(vmResult!.status==='rejected')throw vmResult!.reason;
    const host=hostResult!.value;
    const final=await client.inspect();
    if(!host.quiescent)throw new AppError('operation_uncertain','Host operation cancellation is unconfirmed',503);
    if(!final||final.runId!==run.id){
     if(final&&!final.quiescent)throw new AppError('operation_uncertain','Runner has a different live execution',503);
     if(this.launching.has(run.agent_id))throw new AppError('operation_uncertain','Provisioning is still resolving cancellation',503);
     await this.completeQuiescent(run.id,'cancelled');
    }else if(final.quiescent)await this.settle(run.id,final);
    else throw new AppError('operation_uncertain','Runner process-group termination is unconfirmed',503);
   }catch(error){
    await this.db.tx(async sql=>{
     await lockScheduler(sql);await lockAgent(sql,run.agent_id);
     const [current]=await sql`SELECT state FROM runs WHERE id=${run.id} FOR UPDATE`;
     if(current&&!isTerminal(current.state)){
      const uncertain=await sql`SELECT id,state FROM host_operations WHERE run_id=${run.id} AND state IN ('running','cancelling','uncertain')`;
      const details={...errorInfo(error),uncertain_operations:uncertain};
      await sql`UPDATE runs SET state='interrupted',error=${json(sql,details)},completed_at=now() WHERE id=${run.id}`;
      await appendEvent(sql,{runId:run.id,agentId:run.agent_id,sessionId:run.session_id,type:'run.state',payload:{state:'interrupted',error:details}});
     }
     // Keep active_run_id and reservations until independent reconciliation proves quiescence.
     await sql`UPDATE sandboxes SET observed_state='reconciling',last_error=${json(sql,errorInfo(error))} WHERE agent_id=${run.agent_id} AND desired_state<>'deleted'`;
    });
   }
  }
  await this.cleanupEphemeral();this.wake();
  const [run]=await this.db.sql`SELECT state FROM runs WHERE id=${id}`;
  return {state:String(run!.state)};
 }
 async invokeTool(name:string,args:unknown,p:Principal){
  p=await this.livePrincipal(p);
  if(Object.hasOwn(vmToolSchemas,name))return this.invokeVmTool(name,args,p);
  if(name in InternalTools)return this.orchestration.invoke(name as keyof typeof InternalTools,args,p);
  // Agent Vault is the default memory and knowledge base; ids of the old stores (and an install without the bundle) stay with them.
  if((name.startsWith('knowledge_')||name.startsWith('memory_'))&&this.dependencies.vaultTools?.handles(name,args))return this.dependencies.vaultTools.invoke(name,args,p);
  if(name.startsWith('knowledge_'))return this.dependencies.knowledge.invoke(name,args,p);
  if(name.startsWith('memory_'))return this.dependencies.memory.invoke(name,args,p);
  if(name==='host_invoke')return this.dependencies.host.invoke(p,args);
  if(name.startsWith('terminal_')||name==='sandbox_exec')return this.dependencies.terminals.invokeTool(p,name,args);
  throw new AppError('forbidden','Tool must execute inside its approved runner snapshot',403);
 }
 private async cancelVmTools(runId?:string){
  const calls=[...this.vmTools].filter(call=>!runId||call.runId===runId);
  for(const call of calls)call.abort.abort(new AppError('stale_execution_epoch','Pi VM tool authority was cancelled',409));
  await Promise.all(calls.map(call=>call.done));
 }
 private async invokeVmTool(name:string,args:unknown,p:Principal){
  if(p.kind!=='agent'||!p.agentId||!p.runId||p.leaseEpoch===undefined)throw new AppError('forbidden','VM tools require an active Pi agent run',403);
  requirePermission(p,'vm:use');
  const vz=this.dependencies.vz;if(!vz)throw new AppError('runtime_unavailable','Assigned guest computer runtime is unavailable',503);
  const abort=new AbortController(),completion=Promise.withResolvers<void>(),call={runId:p.runId,abort,done:completion.promise};
  let approvalDeadline:number|undefined,waitFailedBeforeDispatch=false;
  const access:VzSandboxAccess={kind:'agent',actor:{kind:'subagent',id:p.agentId},approvalBinding:'pi:'+p.runId+':'+p.leaseEpoch,assertCurrent:async()=>{
   abort.signal.throwIfAborted();
   if(this.closing)throw new AppError('stale_execution_epoch','Pi tool dispatch is closing',409);
   if(this.vmRevocations.has(p.agentId!))throw new AppError('forbidden','Pi VM capability is being revoked',403);
   requirePermission(await this.livePrincipal(p),'vm:use');
   if(approvalDeadline!==undefined){
    const [run]=await this.db.sql`SELECT cancellation_requested_at FROM runs WHERE id=${p.runId!}`;
    if(!run||run.cancellation_requested_at||Date.now()>=approvalDeadline)throw new AppError('stale_execution_epoch','Pi approval wait no longer has a live run deadline',409);
   }
   if(this.vmRevocations.has(p.agentId!))throw new AppError('forbidden','Pi VM capability is being revoked',403);
  }};
  const execute=async()=>{
   await access.assertCurrent();
   if(name==='vm_list'){vmToolSchemas.vm_list.parse(args);return await vz.approvedLeases(access);}
   if(name==='vm_provision'){const input=vmToolSchemas.vm_provision.parse(args);return await vz.agentAction({action:'provision',...input},access,abort.signal);}
   if(name==='vm_exec'){const {sandboxId,...input}=vmToolSchemas.vm_exec.parse(args);return await vz.exec(sandboxId,input,access,abort.signal);}
   if(name==='vm_input'){const {sandboxId,...input}=vmToolSchemas.vm_input.parse(args);return await vz.input(sandboxId,input,access,abort.signal);}
   if(name==='vm_lifecycle'){const {sandboxId,leaseId,action}=vmToolSchemas.vm_lifecycle.parse(args);return await vz.agentAction({id:sandboxId,leaseId,action},access,abort.signal);}
   const {sandboxId,leaseId}=vmToolSchemas.vm_screenshot.parse(args),image=await vz.screenshot(sandboxId,leaseId,access,abort.signal);
   return {content:[{type:'image' as const,mimeType:image.mimeType,data:image.data}]};
  };
  this.vmTools.add(call);
  try{
   try{return await execute();}
   catch(error){
    if(!(error instanceof AppError)||error.code!=='computer_owner_approval_required')throw error;
    const {approvalId}=z.object({approvalId:z.uuid()}).passthrough().parse(error.details);
    const [run]=await this.db.sql`SELECT COALESCE(started_at,created_at) AS started_at,limits FROM runs WHERE id=${p.runId!}`;
    approvalDeadline=run?new Date(run.started_at).getTime()+Number(run.limits.timeoutMs):0;
    if(!Number.isFinite(approvalDeadline))approvalDeadline=0;
    // The rejected service call has released provision/native serialization.
    // Wait only on the decision; consume it through one exact source-bound dispatch.
    try{await waitForComputerApproval(this.db.sql,{approvalId,actor:access.actor,binding:access.approvalBinding ?? '',assertCurrent:access.assertCurrent},abort.signal,Math.max(1,Math.min(120000,approvalDeadline-Date.now())));}
    catch(error){waitFailedBeforeDispatch=true;throw error;}
    await access.assertCurrent();
    return await execute();
   }
  }catch(error){
   if(!(error instanceof AppError)||!(['computer_owner_approval_required','computer_owner_approval_denied'].includes(error.code)||waitFailedBeforeDispatch&&['computer_approval_timeout','computer_approval_stale'].includes(error.code)))throw error;
   const details=z.object({approvalId:z.uuid()}).passthrough().parse(error.details);
   const message=error.code==='computer_owner_approval_denied'?'The owner denied this exact computer request. No computer effect was dispatched. Do not retry or seek another route around the decision.':waitFailedBeforeDispatch?'The bounded Pi approval wait expired or became stale before dispatch. Nothing executed; that authorization is no longer usable. A new explicit tool call under a live run/source will request a fresh owner decision. Never automatically retry.':'This exact request still requires a matching owner decision. No computer effect was dispatched. The new pending decision is still live, but this call is no longer waiting; only an explicit new call under the same live run/source can consume it. Never automatically retry.';
   const result={outcome:'rejected',error:{code:error.code,approvalId:details.approvalId,retryable:false,message}};
   return {isError:true,content:[{type:'text' as const,text:JSON.stringify(result)}],details:result};
  }finally{this.vmTools.delete(call);completion.resolve();}
 }
 private async dispatchTool(request:RunnerToolRequest){
  const p=await this.livePrincipal({id:'agent:'+request.agentId,kind:'agent',agentId:request.agentId,runId:request.runId,leaseEpoch:request.leaseEpoch,permissions:[],prefixes:[]});
  const [sandbox]=await this.db.sql`SELECT 1 FROM agents a JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${request.agentId} AND s.upstream_id=${request.sandboxId} AND s.generation=${request.generation}`;if(!sandbox)throw new AppError('runtime_identity_mismatch','Tool connection generation is no longer current',409);
  if(request.name==='native_authorize'){
   if(request.phase!=='authorize')throw new AppError('forbidden','Native authorization cannot execute a tool',403);
   const input=z.object({harness:z.enum(['claude','codex']),tool:z.string().min(1).max(200)}).strict().parse(request.args);
   const [session]=await this.db.sql`SELECT harness FROM sessions WHERE id=${p.sessionId!}`;
   if(session?.harness!==input.harness)throw new AppError('forbidden','Native authorization harness differs from the pinned session',403);
   requirePermission(p,'sandbox:exec');return {authorized:true};
  }
  const [session]=await this.db.sql`SELECT profile_version FROM sessions WHERE id=${p.sessionId!}`;
  const prepared=await this.prepareProfile(p.agentId!,session!.profile_version);
  const descriptor=prepared.tools.find(tool=>tool.id===request.name);
  if(!descriptor)throw new AppError('forbidden','Tool is not in the pinned session catalog',403);
  for(const permission of descriptor.requiredPermissions)requirePermission(p,permission);
  z.fromJSONSchema(descriptor.inputSchema).parse(request.args);
  if(request.phase==='authorize'||request.phase==='local')return {authorized:true};
  const existing=await this.db.tx(async sql=>{await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'tool:'+request.runId+':'+request.requestId},0))`;await this.livePrincipal(p,sql);const [prior]=await sql`SELECT * FROM tool_calls WHERE run_id=${request.runId} AND native_call_id=${request.requestId} FOR UPDATE`;if(prior){if(prior.name!==request.name||payloadHash(prior.input)!==payloadHash(request.args))throw new AppError('idempotency_conflict','Tool request ID changed arguments',409);return prior;}if(request.state==='dispatched')throw new AppError('operation_uncertain','Runner dispatched this request before control durably recorded it; do not replay',409);const seq=await appendEvent(sql,{runId:request.runId,agentId:request.agentId,sessionId:p.sessionId,type:'tool.start',payload:{requestId:request.requestId,name:request.name}});await sql`INSERT INTO tool_calls(run_id,agent_id,session_id,event_seq,native_call_id,name,location,input,state) VALUES(${request.runId},${request.agentId},${p.sessionId!},${seq},${request.requestId},${request.name},${descriptor.location},${json(sql,request.args)},'running')`;return null;});
  if(existing){
   if(existing.state==='succeeded'&&request.name!=='vm_screenshot')return existing.result;
   if(existing.state==='failed')throw new AppError(existing.result?.error?.code??'tool_error',existing.result?.error?.message??'Previous tool request failed',422);
   const recovered=await this.recoverTool(request,p);
   await this.db.sql`UPDATE tool_calls SET state='succeeded',result=${json(this.db.sql,redactToolImages(recovered??null))},completed_at=now() WHERE run_id=${request.runId} AND native_call_id=${request.requestId} AND state IN ('running','interrupted','succeeded')`;
   return recovered;
  }
  try{
   const result=await this.invokeTool(request.name,request.args,p);
   const persisted=redactToolImages(result);
   await this.db.tx(async sql=>{await sql`UPDATE tool_calls SET state='succeeded',result=${json(sql,persisted??null)},completed_at=now() WHERE run_id=${request.runId} AND native_call_id=${request.requestId} AND state='running'`;await appendEvent(sql,{runId:request.runId,agentId:request.agentId,sessionId:p.sessionId,type:'tool.result',payload:{requestId:request.requestId,name:request.name,result:persisted??null}});});
   return result;
  }
  catch(error){
   const uncertain=!(error instanceof AppError)||error.status>=500||['operation_uncertain','stale_execution_epoch'].includes(error.code);
   await this.db.sql`UPDATE tool_calls SET state=${uncertain?'interrupted':'failed'},result=${json(this.db.sql,{error:errorInfo(error)})},completed_at=now() WHERE run_id=${request.runId} AND native_call_id=${request.requestId} AND state='running'`;
   throw error;
  }
 }
 private async recoverTool(request:RunnerToolRequest,p:Principal):Promise<unknown>{
  const args=z.record(z.string(),z.unknown()).parse(request.args);
  const key=typeof args.idempotency_key==='string'?args.idempotency_key:undefined;
  if(['agent_status','agent_wait','knowledge_fetch','knowledge_search','knowledge_neighbors','knowledge_operation','memory_search','vm_list','vm_screenshot'].includes(request.name))return this.invokeTool(request.name,request.args,p);
  // Agent Vault writes are idempotent per key (a dated slug, a key-derived note path, a content check before appending): replaying returns the first result.
  if(key&&['memory_add','knowledge_record','knowledge_revise','knowledge_link'].includes(request.name)&&this.dependencies.vaultTools?.handles(request.name,request.args))return this.invokeTool(request.name,request.args,p);
  if(request.name==='host_invoke'&&key){
   const [operation]=await this.db.sql`SELECT resource_id FROM idempotency WHERE principal_id=${p.id} AND key=${'host:'+key} AND resource_type='host_operation'`;
   if(operation)return this.dependencies.host.invoke(p,request.args);
  }
  if(request.name==='agent_spawn'&&key){
   const [operation]=await this.db.sql`SELECT response,payload_hash FROM idempotency WHERE principal_id=${p.id} AND key=${'spawn:'+payloadHash(key)}`;
   if(operation){if(operation.payload_hash!==payloadHash(request.args))throw new AppError('idempotency_conflict','Spawn journal differs from tool request',409);return operation.response;}
  }
  if(request.name==='agent_send'&&key){
   const [run]=await this.db.sql`SELECT id,state FROM runs WHERE principal_id=${p.id} AND idempotency_key=${key}`;
   if(run)return {runId:run.id,run_id:run.id,state:run.state};
  }
  if(request.name==='agent_cancel'&&typeof args.run_id==='string'){
   const run=await this.authorizeRun(this.db.sql,p,args.run_id,'agent:cancel');
   if(run.cancellation_requested_at||isTerminal(run.state))return {state:run.state};
  }
  if(request.name==='agent_close'&&typeof args.session_id==='string'){
   const session=await this.authorizeSession(this.db.sql,p,args.session_id,'agent:close');
   if(session.state==='closed')return {state:'closed'};
  }
  if(['knowledge_record','knowledge_revise','knowledge_link'].includes(request.name)&&key){
   const [operation]=await this.db.sql`SELECT id FROM knowledge_operations WHERE principal_id=${p.id} AND idempotency_key=${key}`;
   if(operation)return this.dependencies.knowledge.invoke('knowledge_operation',{operation_id:operation.id},p);
   // Sub-agent writes are durable Main-reviewed proposals; their receipt is the recovered result.
   const [proposal]=await this.db.sql`SELECT id FROM knowledge_proposals WHERE proposer=${p.id} AND idempotency_key=${key}`;
   if(proposal)return this.dependencies.knowledge.invoke('knowledge_operation',{operation_id:proposal.id},p);
  }
  if(['memory_add','memory_update','memory_delete'].includes(request.name)&&key){
   const [operation]=await this.db.sql`SELECT state,result,error FROM memory_operations WHERE principal_id=${p.id} AND idempotency_key=${key}`;
   if(operation?.state==='recorded')return operation.result;
   if(operation?.state==='failed')throw new AppError(operation.error?.code??'memory_unavailable',operation.error?.message??'Memory operation failed',422);
  }
  throw new AppError('operation_uncertain','No durable result proves this dispatched effect; automatic replay is forbidden',409);
 }
 async action(p:Principal,id:string,value:unknown){
  requireOwner(p);if(p.delegated)throw new AppError('forbidden','Agent credentials cannot change sub-agent lifecycle; use spawn, cancel or close under granted authority',403);const {action}=AgentAction.parse(value);
  if(action==='promote')return this.db.tx(async sql=>{
   await lockScheduler(sql);await lockAgent(sql,id);
   const [agent]=await sql`SELECT * FROM agents WHERE id=${id} FOR UPDATE`;
   if(!agent)throw new AppError('not_found','Agent not found',404);
   if(['deleting','archived'].includes(agent.lifecycle))throw new AppError('session_closed','Deletion already began',410);
   // Spawned sub-agents are removed automatically; reuse goes through an immutable bundle and a fresh pinned spawn.
   if(await this.spawnedChild(sql,id))throw new AppError('forbidden','Spawned sub-agents cannot be promoted; their creator can bundle the profile for a later pinned relaunch',403);
   await sql`UPDATE agents SET retention='persistent',lifecycle='active',owner_root_run_id=NULL WHERE id=${id}`;
   return {state:'active',retention:'persistent'};
  });
  const selected=await this.db.tx(async sql=>{
   await lockScheduler(sql);await lockAgent(sql,id);
   const [agent]=await sql`SELECT * FROM agents WHERE id=${id} FOR UPDATE`;
   if(!agent)throw new AppError('not_found','Agent not found',404);
   if(agent.lifecycle!=='active'&&action!=='archive')throw new AppError('session_closed','Agent is not active',410);
   const [busy]=await sql`SELECT 1 FROM runs WHERE agent_id=${id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
   if(busy||agent.active_run_id)throw new AppError('revision_conflict','Finish or cancel accepted work before changing sandbox lifecycle',409);
   const [auth]=await sql`SELECT value FROM settings WHERE key=${'native-auth:'+id}`;
   if(auth?.value?.busy&&action!=='stop')throw new AppError('native_auth_busy','Finish or cancel native authentication, or explicitly stop an uncertain sandbox, before changing lifecycle',409);
   const [previous]=await sql`SELECT * FROM sandboxes WHERE id=${agent.sandbox_id} FOR UPDATE`;
   let sandbox=previous!;
   if(sandbox.observed_state==='provisioning'||this.launching.has(id))throw new AppError('operation_uncertain','A sandbox lifecycle operation is already in progress',409);
   if(action==='start'){
    assertPiExecution({harness:agent.harness});
    await assertAdmission(sql);
    const limits=await schedulerLimits(sql);
    const [capacity]=await sql`SELECT count(DISTINCT agent_id)::int AS value FROM (SELECT agent_id FROM queue_reservations WHERE kind='sandbox' AND state='held' AND agent_id<>${id} UNION SELECT agent_id FROM sandboxes WHERE desired_state='running' AND observed_state NOT IN ('deleted','stopped') AND agent_id<>${id}) occupied`;
    if(Number(capacity!.value)>=Number(limits.max_sandboxes))throw new AppError('capacity_exceeded','No sandbox slot is available',409);
    if(sandbox.observed_state==='deleted'){
     const generation=Number(sandbox.generation)+1,newId=randomUUID();
     const [profile]=await sql`SELECT profile FROM agent_versions WHERE agent_id=${id} AND version=${agent.profile_version}`;
     const [created]=await sql`INSERT INTO sandboxes(id,agent_id,workspace_id,name,image_digest,policy_version,generation) VALUES(${newId},${id},${agent.workspace_id},${sandboxName(id,generation)},${profile!.profile.imageDigest},1,${generation}) RETURNING *`;
     sandbox=created!;await sql`UPDATE agents SET sandbox_id=${newId} WHERE id=${id}`;
    }
    if(sandbox.observed_state==='reconciling')throw new AppError('operation_uncertain','Reconcile the existing sandbox before starting another generation',409);
    await assertComputeBudget(sql,await sandboxComputeRequest(sql,id));
    await sql`UPDATE sandboxes SET desired_state='running',observed_state='provisioning',updated_at=now() WHERE id=${sandbox.id}`;
   }else{
    if(sandbox.observed_state==='reconciling')throw new AppError('operation_uncertain','Existing sandbox termination is unresolved',409);
    await sql`UPDATE sandboxes SET desired_state=${action==='archive'?'deleted':'stopped'},observed_state=${action==='archive'?'deleting':'reconciling'},updated_at=now() WHERE id=${sandbox.id}`;
    if(action==='archive'){
     await sql`INSERT INTO settings(key,value) VALUES(${'vm-actor-removal:'+id},${json(sql,{pending:true})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
     await sql`UPDATE agents SET lifecycle='deleting' WHERE id=${id}`;
    }
   }
   return {agent,sandbox};
  });
  this.launching.add(id);
  try{
   if(action==='start'){
    const ready=await this.ensureSandbox(id,selected.agent.profile_version);await ready.client.inspect();
    await this.db.sql`UPDATE sandboxes SET observed_state='running',last_error=NULL WHERE id=${ready.sandbox.id}`;
    return {state:'running'};
   }
   const {sandbox}=selected;
   if(action==='archive')await this.drainRemovedVmActor(id);
   if(sandbox.upstream_id){
    if(action==='archive')await this.dependencies.runtime.remove(this.ref(sandbox));
    else await this.dependencies.runtime.stop(this.ref(sandbox));
    const terminated=await this.dependencies.runtime.inspect(this.ref(sandbox));
    if(terminated.state!==(action==='archive'?'deleted':'stopped'))throw new AppError('operation_uncertain','Sandbox termination is not independently confirmed',503);
    await this.dependencies.terminals.markSandboxLost(id);
    await this.clients.get(id)?.close();this.clients.delete(id);this.adopted.delete(id);
   }else await confirmUnallocatedSandboxAbsent(this.db.sql,this.dependencies.runtime,{id:sandbox.id,agent_id:sandbox.agent_id,generation:Number(sandbox.generation)});
   if(action==='archive')await this.deleteDockerIdentity(sandbox.agent_id,Number(sandbox.generation));
   await this.db.tx(async sql=>{
    await lockScheduler(sql);await lockAgent(sql,id);
    await sql`UPDATE sandboxes SET desired_state=${action==='archive'?'deleted':'stopped'},observed_state=${action==='archive'?'deleted':'stopped'},last_error=NULL WHERE id=${sandbox.id}`;
    await releaseSandboxCapacity(sql,id);
    await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:sandbox.id,generation:Number(sandbox.generation)},sandbox.upstream_id&&action!=='archive'?'stopped':'deleted');
    if(action==='archive'){
     await sql`UPDATE agents SET lifecycle='archived' WHERE id=${id}`;
     await sql`UPDATE sessions SET state='closed',closed_at=now() WHERE agent_id=${id} AND state='open'`;
    }
   });
   return {state:action==='archive'?'archived':'stopped'};
  }catch(error){await this.db.sql`UPDATE sandboxes SET observed_state='reconciling',last_error=${json(this.db.sql,errorInfo(error))} WHERE agent_id=${id} AND id=(SELECT sandbox_id FROM agents WHERE id=${id})`;throw error;}
  finally{this.launching.delete(id);this.wake();}
 }
 async spawnedChild(sql:Sql,id:string){const [row]=await sql`SELECT 1 FROM delegations d JOIN runs t ON t.id=d.target_run_id WHERE t.agent_id=${id} AND d.created_agent LIMIT 1`;return Boolean(row);}
 /**
  * Ephemeral removal eligibility over `agents a LEFT JOIN runs root`. A spawned child follows its OWN completion: every run terminal and no live
  * explicit waiter, then released by a main creator (no follow-up path), a finished Pi caller tree, all sessions closed, or 60s idle for parent follow-ups.
  * Other ephemeral agents keep root-tree completion; a run-less ephemeral agent without an owner root is reaped after a bounded 10 minute window.
  */
 private reapable(sql:Sql){
  return sql`a.retention='ephemeral' AND a.lifecycle IN ('active','draining','deleting') AND CASE WHEN EXISTS(SELECT 1 FROM delegations d JOIN runs t ON t.id=d.target_run_id WHERE t.agent_id=a.id AND d.created_agent) THEN NOT EXISTS(SELECT 1 FROM runs u WHERE u.agent_id=a.id AND u.state NOT IN ('succeeded','failed','cancelled','interrupted')) AND NOT EXISTS(SELECT 1 FROM wait_edges e JOIN runs t ON t.id=e.target_run_id WHERE t.agent_id=a.id AND e.kind='explicit' AND (e.expires_at IS NULL OR e.expires_at>now())) AND (EXISTS(SELECT 1 FROM delegations d JOIN runs t ON t.id=d.target_run_id WHERE t.agent_id=a.id AND d.created_agent AND d.created_by_actor IS NOT NULL) OR coalesce(root.state IN ('succeeded','failed','cancelled','interrupted'),false) OR NOT EXISTS(SELECT 1 FROM sessions o WHERE o.agent_id=a.id AND o.state='open') OR (SELECT max(c.completed_at) FROM runs c WHERE c.agent_id=a.id)<now()-interval '60 seconds') ELSE coalesce(root.state IN ('succeeded','failed','cancelled','interrupted'),false) OR (a.owner_root_run_id IS NULL AND a.created_at<now()-interval '10 minutes' AND NOT EXISTS(SELECT 1 FROM runs n WHERE n.agent_id=a.id)) END`;
 }
 async cleanupEphemeral(){
  const candidates=await this.db.sql`SELECT a.id FROM agents a LEFT JOIN runs root ON root.id=a.owner_root_run_id WHERE ${this.reapable(this.db.sql)}`;
  for(const candidate of candidates){
   if(this.cleanupAgents.has(candidate.id))continue;
   this.cleanupAgents.add(candidate.id);
   let sandbox:Row|undefined;
   try{
    sandbox=await this.db.tx(async sql=>{
     await lockScheduler(sql);await lockAgent(sql,candidate.id);
     const [agent]=await sql`SELECT * FROM agents WHERE id=${candidate.id} FOR UPDATE`;
     if(!agent||agent.retention!=='ephemeral'||agent.lifecycle==='archived')return;
     const [auth]=await sql`SELECT value FROM settings WHERE key=${'native-auth:'+agent.id}`;if(auth?.value?.busy)return;
     if(agent.lifecycle==='active'){
      // Re-evaluate under the agent lock: a parent follow-up accepted after candidate selection keeps the child alive.
      const [eligible]=await sql`SELECT 1 FROM agents a LEFT JOIN runs root ON root.id=a.owner_root_run_id WHERE a.id=${agent.id} AND ${this.reapable(sql)}`;
      if(!eligible)return;
      await sql`UPDATE agents SET lifecycle='draining' WHERE id=${agent.id}`;
     }
     const [unfinished]=await this.spawnedChild(sql,agent.id)?await sql`SELECT 1 FROM runs WHERE agent_id=${agent.id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`:await sql`SELECT 1 FROM runs WHERE (agent_id=${agent.id} OR root_run_id=${agent.owner_root_run_id}) AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
     if(unfinished||agent.active_run_id)return;
     const [pending]=await sql`SELECT 1 FROM artifacts WHERE agent_id=${agent.id} AND state<>'stored' UNION ALL SELECT 1 FROM host_operations WHERE agent_id=${agent.id} AND state IN ('pending','running','cancelling','uncertain') LIMIT 1`;
     if(pending)return;
     const [box]=await sql`SELECT * FROM sandboxes WHERE id=${agent.sandbox_id} FOR UPDATE`;
     if(box?.observed_state==='reconciling')return;
     return box;
    });
    if(!sandbox)continue;
    const status=sandbox.upstream_id?await this.dependencies.runtime.inspect(this.ref(sandbox)):undefined;
    if(status&&!['running','stopped','deleted'].includes(status.state))throw new AppError('operation_uncertain','Ephemeral sandbox is not conclusively live or stopped',503);
    const client=status?.state==='running'?await this.client(sandbox):undefined;
    if(status&&status.state!=='running')await this.dependencies.terminals.markSandboxLost(candidate.id);
    if(client){
     const active=await client.inspect();
     if(active&&(!active.quiescent||active.ackSourceSeq<active.lastSourceSeq))throw new AppError('operation_uncertain','Runner execution or event delivery is not quiescent',503);
    }
    const deleting=await this.db.tx(async sql=>{
     await lockScheduler(sql);await lockAgent(sql,candidate.id);
     const [agent]=await sql`SELECT retention,lifecycle,active_run_id FROM agents WHERE id=${candidate.id} FOR UPDATE`;
     if(agent?.retention!=='ephemeral'||!['draining','deleting'].includes(agent.lifecycle)||agent.active_run_id)return false;
     const [unfinished]=await sql`SELECT 1 FROM runs WHERE agent_id=${candidate.id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
     if(unfinished)return false;
     const [auth]=await sql`SELECT value FROM settings WHERE key=${'native-auth:'+candidate.id}`;if(auth?.value?.busy)return false;
     await sql`UPDATE agents SET lifecycle='deleting' WHERE id=${candidate.id}`;
     await sql`UPDATE sandboxes SET desired_state='deleted' WHERE id=${sandbox!.id}`;
     return true;
    });
    if(!deleting)continue;
    const [installation]=await this.db.sql`SELECT user_id FROM owner_settings WHERE singleton`;
    if(!installation?.user_id)throw new AppError('unauthorized','Owner identity is not initialized',401);
    const owner:Principal={id:'owner:'+installation.user_id,kind:'owner',permissions:['*'],prefixes:[]};
    const {terminals}=await this.dependencies.terminals.list(owner,candidate.id);
    for(const terminal of terminals)if(['open','opening'].includes(terminal.state))await this.dependencies.terminals.close(owner,terminal.id);
    if(sandbox.upstream_id&&status?.state!=='deleted')await this.dependencies.runtime.remove(this.ref(sandbox));
    if(sandbox.upstream_id&&(await this.dependencies.runtime.inspect(this.ref(sandbox))).state!=='deleted')throw new AppError('operation_uncertain','Ephemeral sandbox deletion is not independently confirmed',503);
    if(!sandbox.upstream_id)await confirmUnallocatedSandboxAbsent(this.db.sql,this.dependencies.runtime,{id:sandbox.id,agent_id:sandbox.agent_id,generation:Number(sandbox.generation)});
    await client?.close();this.clients.delete(candidate.id);this.adopted.delete(candidate.id);
    await this.deleteDockerIdentity(candidate.id,Number(sandbox.generation));
    await this.db.tx(async sql=>{
     await lockScheduler(sql);await lockAgent(sql,candidate.id);
     await sql`UPDATE sandboxes SET observed_state='deleted' WHERE id=${sandbox!.id}`;
     await sql`UPDATE sessions SET state='closed',closed_at=now() WHERE agent_id=${candidate.id} AND state='open'`;
     await sql`UPDATE agents SET lifecycle='archived' WHERE id=${candidate.id} AND lifecycle='deleting'`;
     await releaseSandboxCapacity(sql,candidate.id);
     await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:sandbox!.id,generation:Number(sandbox!.generation)},'deleted');
    });
   }catch(error){if(sandbox)await this.db.sql`UPDATE sandboxes SET observed_state='reconciling',last_error=${json(this.db.sql,errorInfo(error))} WHERE id=${sandbox.id}`;}
   finally{this.cleanupAgents.delete(candidate.id);}
  }
 }
 async network(p:Principal,id:string,value?:unknown){
  requireOwner(p);if(value!==undefined&&p.delegated)throw new AppError('forbidden','Agent credentials cannot change network allowances',403);const agent=await this.detail(p,id);
  const [stored]=await this.db.sql`SELECT value FROM settings WHERE key=${'network:'+id}`;
  if(value===undefined){const selected=await this.db.tx(async sql=>{await lockAgent(sql,id);return this.networkProfile(sql,id);});return {policy:this.effectiveModelPolicy(selected.profile,stored?.value?.policy),allowances:stored?.value?.allowances??[],applying:Boolean(stored?.value?.applying),appliedRevision:agent.sandbox?.applied_policy_revision??null,policyVersion:Number(agent.sandbox?.policy_version??1)};}
  const allowance=z.object({name:z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),host:z.string(),port:z.number().int().min(1).max(65535).optional(),binaries:z.array(z.enum(binaries)).min(1),readOnly:z.boolean().optional()}).strict();
  const input=z.object({allowances:z.array(allowance).max(100),expectedPolicyVersion:z.number().int().positive().optional()}).strict().parse(value);
  if(new Set(input.allowances.map(rule=>rule.name)).size!==input.allowances.length)throw new AppError('invalid_input','Network allowance names must be unique');
  const policy=buildSandboxPolicy(input.allowances);
  for(const rule of input.allowances)assertPublicEndpointAddresses((await lookup(rule.host,{all:true})).map(address=>address.address));
  const ref=await this.getSandboxRef(id);
  const selected=await this.db.tx(async sql=>{
   await lockAgent(sql,id);
   const selected=await this.networkProfile(sql,id);
   const [sandbox]=await sql`SELECT policy_version FROM sandboxes WHERE upstream_id=${ref.id} FOR UPDATE`;
   if(!sandbox||(input.expectedPolicyVersion!==undefined&&Number(sandbox.policy_version)!==input.expectedPolicyVersion))throw new AppError('revision_conflict','Network policy changed',409);
   const [pending]=await sql`SELECT value FROM settings WHERE key=${'network:'+id}`;
   if(pending?.value?.applying)throw new AppError('operation_uncertain','A previous policy application must be reconciled before another update',409);
   await sql`UPDATE sandboxes SET policy_version=policy_version+1 WHERE upstream_id=${ref.id}`;
   await sql`INSERT INTO settings(key,value) VALUES(${'network:'+id},${json(sql,{policy,allowances:input.allowances,policyProfileVersion:selected.profileVersion,applying:true})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
   return {...selected,policyVersion:Number(sandbox.policy_version)+1};
  });
  const version=selected.policyVersion,effective=this.effectiveModelPolicy(selected.profile,policy);
  const revision=await this.dependencies.runtime.applyNetworkPolicy(ref,effective);
  if(!revision.applied)throw new AppError('runtime_unavailable','Policy application was not confirmed',503);
  await this.db.tx(async sql=>{
   await lockAgent(sql,id);
   await sql`UPDATE sandboxes SET applied_policy_revision=${revision.id} WHERE upstream_id=${ref.id} AND policy_version=${version}`;
   await sql`UPDATE settings SET value=${json(sql,{policy,allowances:input.allowances,policyProfileVersion:selected.profileVersion,revision:revision.id,applying:false})},revision=revision+1 WHERE key=${'network:'+id}`;
   const hash=payloadHash({authMode:selected.profile.authMode,harness:selected.profile.harness,policy:effective});
   await sql`INSERT INTO settings(key,value) SELECT ${'model-policy:'}||id::text,${json(sql,{hash,revision:revision.id})} FROM sandboxes WHERE upstream_id=${ref.id} ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
  });
  return {policy:effective,allowances:input.allowances,applying:false,appliedRevision:revision.id,policyVersion:version};
 }
 private async drainRemovedVmActor(id:string){
  const key='vm-actor-removal:'+id,[pending]=await this.db.sql`SELECT 1 FROM settings WHERE key=${key}`;
  if(!pending)return;
  await this.dependencies.vz?.revokeActor({kind:'subagent',id});
  await this.db.sql`DELETE FROM settings WHERE key=${key}`;
 }
 async grants(p:Principal,id:string,value?:unknown){
  requireOwner(p);if(value!==undefined&&p.delegated)throw new AppError('forbidden','Agent credentials cannot change agent grants',403);z.uuid().parse(id);
  const input=value===undefined?undefined:z.object({permissions:z.array(z.string().min(1).max(160)).max(200),expectedHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(value);
  const previous=input?this.grantMutations.get(id)??Promise.resolve():Promise.resolve(),gate=Promise.withResolvers<void>(),joined=previous.then(()=>gate.promise);
  if(input)this.grantMutations.set(id,joined);
  await previous;
  let vmRevoking=false;
  try{
  if(input&&!input.permissions.includes('vm:use')){
   const [current]=await this.db.sql`SELECT a.id,access.permissions FROM agents a LEFT JOIN agent_access access ON access.agent_id=a.id AND access.principal_id=${'agent:'+id} AND access.revoked_at IS NULL WHERE a.id=${id}`;
   if(!current)throw new AppError('not_found','Agent not found',404);
   const permissions=z.array(z.string()).parse(current.permissions??[]).sort(),rows=await this.db.sql`SELECT DISTINCT p.value::text AS permission FROM agent_versions v, json_each(v.profile,'$.permissions') p WHERE v.agent_id=${id}`;
   if(payloadHash(permissions)!==input.expectedHash)throw new AppError('revision_conflict','Current owner capability grant changed',409);
   if(input.permissions.some(permission=>!rows.some(row=>row.permission===permission)))throw new AppError('forbidden','Grant contains a capability absent from this agent approved profiles',403);
   vmRevoking=permissions.includes('vm:use');
   if(vmRevoking)this.vmRevocations.set(id,(this.vmRevocations.get(id)??0)+1);
  }
  if(vmRevoking)await this.dependencies.vz?.revokeActor({kind:'subagent',id});
  const updated=await this.db.tx(async sql=>{
   await lockAgent(sql,id);
   const [agent]=await sql`SELECT id,active_run_id FROM agents WHERE id=${id} FOR UPDATE`;
   if(!agent)throw new AppError('not_found','Agent not found',404);
   const rows=await sql`SELECT DISTINCT p.value::text AS permission FROM agent_versions v, json_each(v.profile,'$.permissions') p WHERE v.agent_id=${id} ORDER BY permission`;
   const availablePermissions=rows.map(row=>String(row.permission));
   const [current]=await sql`SELECT permissions FROM agent_access WHERE agent_id=${id} AND principal_id=${'agent:'+id} AND revoked_at IS NULL`;
   let permissions=z.array(z.string()).parse(current?.permissions??[]).sort();
   const hash=payloadHash(permissions);
   const previousPermissions=[...permissions];
   if(input){
    if(input.expectedHash!==hash)throw new AppError('revision_conflict','Current owner capability grant changed',409);
    permissions=[...new Set(input.permissions)].sort();
    if(permissions.some(permission=>!availablePermissions.includes(permission)))throw new AppError('forbidden','Grant contains a capability absent from this agent approved profiles',403);
    await sql`UPDATE agent_access SET revoked_at=now() WHERE agent_id=${id} AND principal_id=${'agent:'+id} AND revoked_at IS NULL`;
    await sql`INSERT INTO agent_access(agent_id,principal_id,permissions,created_by) VALUES(${id},${'agent:'+id},${permissions},${p.id})`;
    await appendEvent(sql,{agentId:id,type:'agent.grants',payload:{permissions,changedBy:p.id}});
   }
   const revoked=Boolean(input&&previousPermissions.some(permission=>!permissions.includes(permission)));
   return {permissions,hash:payloadHash(permissions),availablePermissions,revoked,activeRunId:agent.active_run_id as string|null};
  });
  if(updated.revoked&&updated.activeRunId)await this.cancel(p,updated.activeRunId,{cascade:true});
  return {permissions:updated.permissions,hash:updated.hash,availablePermissions:updated.availablePermissions,activeRunInterrupted:Boolean(updated.revoked&&updated.activeRunId)};
  }finally{
   if(vmRevoking){const pending=(this.vmRevocations.get(id)??1)-1;if(pending)this.vmRevocations.set(id,pending);else this.vmRevocations.delete(id);}
   gate.resolve();if(input&&this.grantMutations.get(id)===joined)this.grantMutations.delete(id);
  }
 }
 async deleteWorkspace(p:Principal,id:string,value:unknown){
  requireOwner(p);z.uuid().parse(id);const input=z.object({confirmAgentId:z.uuid()}).strict().parse(value);
  if(input.confirmAgentId!==id)throw new AppError('invalid_input','Workspace deletion requires the exact agent confirmation');
  const selected=await this.db.tx(async sql=>{
   await lockScheduler(sql);await lockAgent(sql,id);
   const [agent]=await sql`SELECT a.*,w.state AS workspace_state,s.observed_state,s.desired_state FROM agents a JOIN workspaces w ON w.id=a.workspace_id LEFT JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${id} FOR UPDATE OF a,w`;
   if(!agent)throw new AppError('not_found','Agent not found',404);
   if(agent.workspace_state==='deleted')return agent;
   const [busy]=await sql`SELECT 1 FROM runs WHERE agent_id=${id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
   if(busy||agent.active_run_id)throw new AppError('revision_conflict','Finish or cancel accepted work before permanently deleting the workspace',409);
   const [auth]=await sql`SELECT value FROM settings WHERE key=${'native-auth:'+id}`;
   if(auth?.value?.busy)throw new AppError('native_auth_busy','Finish or cancel native authentication before permanently deleting the workspace',409);
   return agent;
  });
  await this.dependencies.vz?.revokeActor({kind:'subagent',id});
  if(selected.workspace_state==='deleted')return {state:'deleted'};
  if(selected.lifecycle!=='archived'||selected.observed_state!=='deleted'||selected.desired_state!=='deleted')await this.action(p,id,{action:'archive'});
  const workspace=await this.db.tx(async sql=>{
   await lockScheduler(sql);await lockAgent(sql,id);
   const [agent]=await sql`SELECT a.*,w.volume_name,w.library_volume_name,w.state AS workspace_state,s.observed_state,s.desired_state FROM agents a JOIN workspaces w ON w.id=a.workspace_id LEFT JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${id} FOR UPDATE OF a,w`;
   if(!agent)throw new AppError('not_found','Agent not found',404);
   const [open]=await sql`SELECT 1 FROM sessions WHERE agent_id=${id} AND state='open' LIMIT 1`;
   const [busy]=await sql`SELECT 1 FROM runs WHERE agent_id=${id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
   const [auth]=await sql`SELECT value FROM settings WHERE key=${'native-auth:'+id}`;
   if(auth?.value?.busy)throw new AppError('native_auth_busy','Finish or cancel native authentication before permanently deleting the workspace',409);
   if(agent.lifecycle!=='archived'||agent.active_run_id||busy||open||agent.observed_state!=='deleted'||agent.desired_state!=='deleted')throw new AppError('revision_conflict','Archive, delete sandbox and close every session before permanently deleting the workspace',409);
   await sql`UPDATE workspaces SET state='deleting' WHERE id=${agent.workspace_id} AND state<>'deleted'`;
   return agent;
  });
  if(workspace.workspace_state==='deleted')return {state:'deleted'};
  const volumes=this.dependencies.volumes??new NamedVolumeStore(await this.imageDigest());
  for(const kind of ['work','library'] as const){
   const name=kind==='work'?workspace.volume_name:workspace.library_volume_name;
   const journalKey='workspace-delete:'+workspace.workspace_id+':'+kind;
   const [journal]=await this.db.sql`SELECT value FROM settings WHERE key=${journalKey}`;
   if(journal&&journal.value.name!==name)throw new AppError('runtime_identity_mismatch','Workspace deletion journal identity differs',409);
   if(journal?.value?.state==='deleted')continue;
   if(!journal){
    await volumes.assertOwned(id,kind,name);
    await this.db.sql`INSERT INTO settings(key,value) VALUES(${journalKey},${json(this.db.sql,{name,state:'authorized',owner:p.id})}) ON CONFLICT(key) DO NOTHING`;
   }
   // An absent volume is accepted only after the exact owner-approved deletion intent was durable.
   const present=(await dockerCommand(['volume','ls','--filter','name=^'+name+'$','--format','{{.Name}}'])).trim().split('\n').includes(name);
   if(present){await volumes.assertOwned(id,kind,name);await dockerCommand(['volume','rm',name]);}
   await this.db.sql`UPDATE settings SET value=${json(this.db.sql,{name,state:'deleted',owner:p.id})},revision=revision+1 WHERE key=${journalKey}`;
  }
  await this.db.tx(async sql=>{
   await lockAgent(sql,id);
   const deleted=await sql`UPDATE workspaces SET state='deleted',deleted_at=now() WHERE id=${workspace.workspace_id} AND state<>'deleted' RETURNING id`;
   if(deleted.length)await appendEvent(sql,{agentId:id,type:'agent.workspace_deleted',payload:{workspaceId:String(workspace.workspace_id),deletedBy:p.id}});
  });
  return {state:'deleted'};
 }
}

export function registerAgentRoutes(app:FastifyInstance,{agents,auth}:{agents:AgentService;auth:AuthService}){
 const owner=(request:FastifyRequest)=>auth.ownerPrincipal(requestHeaders(request));
 const mutate=(request:FastifyRequest)=>auth.requireOwnerMutation(requestHeaders(request));
 const id=(params:unknown)=>z.object({id:z.uuid()}).parse(params).id;
 app.get('/api/agents',async request=>agents.list(await owner(request),request.query));
 app.get('/api/agents/:id',async request=>agents.detail(await owner(request),id(request.params)));
 app.post('/api/agents/:id/actions',async request=>agents.action(await mutate(request),id(request.params),request.body));
 app.get('/api/agents/:id/grants',async request=>agents.grants(await owner(request),id(request.params)));
 app.put('/api/agents/:id/grants',async request=>agents.grants(await mutate(request),id(request.params),request.body));
 app.get('/api/agents/:id/network',async request=>agents.network(await owner(request),id(request.params)));
 app.post('/api/agents/:id/network',async request=>agents.network(await mutate(request),id(request.params),request.body));
 app.post('/api/agents/:id/workspace/delete',async request=>agents.deleteWorkspace(await mutate(request),id(request.params),request.body));
 app.get('/api/agents/:id/sessions',async request=>{
  const p=await owner(request),agentId=id(request.params);
  await agents.authorizeAgent(agents.db.sql,p,agentId,'agent:status');
  const {cursor,limit}=Pagination.parse(request.query);if(cursor)z.uuid().parse(cursor);
  const rows=await agents.db.sql`SELECT * FROM sessions WHERE agent_id=${agentId} AND (${cursor??null}::uuid IS NULL OR id>${cursor??null}::uuid) ORDER BY id LIMIT ${limit+1}`;
  return {items:rows.slice(0,limit),nextCursor:rows.length>limit?String(rows[limit-1]!.id):null};
 });
 app.post('/api/agents/:id/sessions',async(request,reply)=>reply.code(201).send(await agents.createSession(await mutate(request),id(request.params),request.body??{})));
 app.get('/api/sessions/:id',async request=>agents.authorizeSession(agents.db.sql,await owner(request),id(request.params),'agent:status'));
 app.get('/api/sessions/:id/messages',async request=>{
  const p=await owner(request),sessionId=id(request.params);
  await agents.authorizeSession(agents.db.sql,p,sessionId,'agent:status');
  const input=z.object({cursor:z.string().regex(/^\d+$/).optional(),limit:z.coerce.number().int().min(1).max(500).default(500)}).parse(request.query);
  const rows=await agents.db.sql`SELECT * FROM messages WHERE session_id=${sessionId} AND is_final AND (${input.cursor??null}::bigint IS NULL OR event_seq<${input.cursor??null}::bigint) ORDER BY event_seq DESC LIMIT ${input.limit+1}`;
  return {items:rows.slice(0,input.limit).reverse(),nextCursor:rows.length>input.limit?String(rows[input.limit-1]!.event_seq):null,truncated:rows.length>input.limit};
 });
 app.post('/api/sessions/:id/close',async request=>agents.closeSession(await mutate(request),id(request.params)));
 app.post('/api/sessions/:id/runs',async(request,reply)=>{const result=await agents.submit(await mutate(request),id(request.params),request.body);return reply.code(202).send(result);});
 for(const path of ['/api/runs/:id','/api/tasks/:id'])app.get(path,async request=>agents.getRun(await owner(request),id(request.params)));
 app.get('/api/runs/:id/events',async request=>{const p=await owner(request),runId=id(request.params);await agents.authorizeRun(agents.db.sql,p,runId,'agent:status');const input=z.object({after:z.string().regex(/^\d+$/).default('0'),limit:z.coerce.number().int().min(1).max(100).default(100),excludeType:z.string().regex(/^[a-z_.]{1,64}$/).default('')}).parse(request.query);const rows=await agents.db.sql`SELECT * FROM events WHERE run_id=${runId} AND seq>${input.after} AND type<>${input.excludeType} ORDER BY seq LIMIT ${input.limit+1}`;return {items:rows.slice(0,input.limit),nextCursor:rows.length>input.limit?String(rows[input.limit-1]!.seq):null};});
 app.post('/api/runs/:id/cancel',async request=>agents.cancel(await mutate(request),id(request.params),request.body??{}));
 app.get('/api/tasks',async request=>agents.listRuns(await owner(request),request.query));
 app.get('/api/workspace',async request=>{const p=await owner(request);return {agents:(await agents.list(p,{limit:100})).items,runs:(await agents.listRuns(p,{limit:100})).items,approvals:await agents.db.sql`SELECT * FROM approvals WHERE state='pending' ORDER BY created_at`};});
}
