import {randomUUID} from 'node:crypto';
import type {z} from 'zod';
import {AppError,InternalTools,AgentCreate,AgentProfile,SubagentControl,type Principal} from '@agent-os/contracts';
import {requirePermission,payloadHash} from '@agent-os/contracts/security';
import type {Sql} from '@agent-os/db';
import type {AgentService,PreparedAgent} from './agents.ts';
import type {TemplateManifest} from './library.ts';
import {assertAdmission,isTerminal,lockScheduler,registerWait,reserveCapacity,schedulerLimits} from './scheduler.ts';

/** Ceiling a main agent can hand to a sub-agent. vm:use follows the main connection's own grant; main never delegates further spawning. */
const mainDelegable=['knowledge:read','knowledge:write','memory:local','memory:add','memory:search','memory:update','memory:delete','artifact:publish','skill:read','sandbox:exec','terminal:use','agent:status','agent:send','agent:wait','agent:cancel','agent:close','host:invoke'];
const secretKey=/^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|password|passwd|secret|client[-_]?secret|token|access[-_]?token|refresh[-_]?token|bearer|private[-_]?key|credentials?)$/i,credentialValue=/^(?:bearer|basic)\s+\S/i;
/** Fresh source authority for one main-agent request; assertCurrent rechecks the live agent:spawn grant before every commit. */
export interface MainSubagentAuthority {actor:{kind:'main';id:string};capabilities:readonly string[];assertCurrent:()=>Promise<void>}
/** prepare runs after the child's profile volume exists and before any row commits; commit joins the spawn transaction. */
export interface MainSpawnHooks {prepare?:(agentId:string)=>Promise<void>;commit?:(sql:Sql,spawned:{agent_id:string;run_id:string})=>Promise<void>}

export class OrchestrationService {
 constructor(readonly agents:AgentService){}
 async invoke(name:keyof typeof InternalTools,input:unknown,principal:Principal):Promise<unknown>{
  const p=await this.agents.livePrincipal(principal);requirePermission(p,'agent:'+name.slice(6));
  switch(name){
   case 'agent_spawn':return this.spawn(p,InternalTools.agent_spawn.parse(input));
   case 'agent_send':{const value=InternalTools.agent_send.parse(input);return this.agents.submit(p,value.session_id,{prompt:value.message,idempotencyKey:value.idempotency_key});}
   case 'agent_status':{const value=InternalTools.agent_status.parse(input);if(value.run_id)return this.agents.getRun(p,value.run_id);if(value.session_id){await this.agents.authorizeSession(this.agents.db.sql,p,value.session_id,'agent:status');return {session:(await this.agents.db.sql`SELECT * FROM sessions WHERE id=${value.session_id}`)[0],runs:await this.agents.db.sql`SELECT * FROM runs WHERE session_id=${value.session_id} ORDER BY accepted_seq DESC LIMIT 30`};}const id=value.agent_id??p.agentId!;await this.agents.authorizeAgent(this.agents.db.sql,p,id,'agent:status');return this.agents.detail(p,id);}
   case 'agent_cancel':{const value=InternalTools.agent_cancel.parse(input);return this.agents.cancel(p,value.run_id,{cascade:value.cascade});}
   case 'agent_close':{const value=InternalTools.agent_close.parse(input);return this.agents.closeSession(p,value.session_id);}
   case 'agent_wait':return this.wait(p,InternalTools.agent_wait.parse(input));
  }
 }
 /** Re-snapshot after narrowing so the immutable profile, agent grant and delegation all carry the intersected authority. */
 private async narrow(prepared:PreparedAgent,held:(permission:string)=>boolean){
  prepared.profile.permissions=prepared.profile.permissions.filter(held);
  prepared.profile.delegablePermissions=prepared.profile.delegablePermissions.filter(permission=>prepared.profile.permissions.includes(permission));
  prepared.snapshot=await this.agents.dependencies.library.createProfileSnapshot(prepared.id,prepared.profile,{name:prepared.input.name});
 }
 canDelegate(permission:string,capabilities:readonly string[]){return mainDelegable.includes(permission)||permission==='vm:use'&&capabilities.includes('vm:use');}
 async spawn(p:Principal,input:z.infer<typeof InternalTools.agent_spawn>){
  const key='spawn:'+payloadHash(input.idempotency_key);
  const replay=await this.agents.db.tx(async sql=>{await lockScheduler(sql);return this.agents.idempotent(sql,p.id,key,input);});if(replay)return replay;
  const [caller]=await this.agents.db.sql`SELECT v.profile FROM sessions s JOIN agent_versions v ON v.agent_id=s.agent_id AND v.version=s.profile_version WHERE s.id=${p.sessionId!}`;
  if(!caller)throw new AppError('forbidden','Spawn requires the active session profile',403);
  const [template]=await this.agents.db.sql`SELECT metadata FROM resource_versions WHERE resource_id=${input.template_id} AND kind='agent_template' AND content_hash=${input.template_hash}`;
  if(!template)throw new AppError('not_found','Pinned agent template version not found',404);
  const id=randomUUID();
  const inherited=template.metadata.provider===undefined&&template.metadata.model===undefined;
  const prepared=await this.agents.prepareCreation(id,AgentCreate.parse({name:'worker-'+id.slice(0,8),templateId:input.template_id,templateHash:input.template_hash,retention:'ephemeral',model:template.metadata.model??caller.profile.model,provider:template.metadata.provider??caller.profile.provider,authMode:template.metadata.authMode??(inherited?caller.profile.authMode:'api_key'),modelConnectionId:template.metadata.modelConnectionId??(inherited?caller.profile.modelConnectionId:undefined)}));
  const delegable=new Set<string>((caller.profile.delegablePermissions??[]) as string[]);
  await this.narrow(prepared,permission=>p.permissions.includes(permission)&&delegable.has(permission));
  const result=await this.agents.db.tx(async sql=>{
   await lockScheduler(sql);await assertAdmission(sql);const active=await this.agents.livePrincipal(p,sql);
   const prior=await this.agents.idempotent(sql,p.id,key,input);if(prior)return prior;
   if(prepared.profile.permissions.some(permission=>!active.permissions.includes(permission)))throw new AppError('forbidden','Delegation permission was revoked during admission',403);
   const limits=await schedulerLimits(sql);
   const [parent]=await sql`SELECT * FROM runs WHERE id=${p.runId!} FOR UPDATE`;
   const [depth]=await sql`WITH RECURSIVE ancestors(id,parent_run_id,depth) AS (SELECT id,parent_run_id,1 FROM runs WHERE id=${p.runId!} UNION ALL SELECT r.id,r.parent_run_id,a.depth+1 FROM runs r JOIN ancestors a ON r.id=a.parent_run_id) SELECT max(depth)::int AS value FROM ancestors`;
   if(Number(depth!.value)>=Number(limits.max_tree_depth))throw new AppError('capacity_exceeded','Task tree depth limit reached',409);
   const [children]=await sql`SELECT count(*)::int AS value FROM delegations d JOIN runs r ON r.id=d.caller_run_id WHERE r.root_run_id=${parent!.root_run_id} AND d.created_agent`;
   if(Number(children!.value)>=Number(limits.max_root_children))throw new AppError('capacity_exceeded','Root child creation limit reached',409);
   await this.agents.insertPrepared(sql,p,prepared,parent!.root_run_id);
   const session=await this.agents.createSessionInTransaction(sql,{...p,kind:'owner'},id,{});
   await sql`INSERT INTO session_grants(session_id,principal_id,permissions,source_run_id) VALUES(${session.id},${p.id},${['agent:send','agent:status','agent:wait','agent:cancel','agent:close']},${p.runId!})`;
   const context=await this.context(sql,p,input.context_refs??[]);
   const submitted=await this.agents.submitInTransaction(sql,p,session.id,{prompt:input.task+(context?'\n\nExplicit context references:\n'+context:''),idempotencyKey:'spawn-run:'+payloadHash(input.idempotency_key)});
   await reserveCapacity(sql,{id:submitted.runId,agent_id:id},'run',p.runId);
   await sql`INSERT INTO delegations(caller_run_id,caller_session_id,target_run_id,target_session_id,permissions,context_refs,created_agent) VALUES(${p.runId!},${p.sessionId!},${submitted.runId},${session.id},${prepared.profile.permissions},${sql.json(input.context_refs??[])},true) ON CONFLICT(caller_run_id,target_run_id) DO UPDATE SET created_agent=true,context_refs=excluded.context_refs,permissions=excluded.permissions`;
   const response={agent_id:id,session_id:session.id,run_id:submitted.runId,sandbox_id:prepared.sandboxId,template_id:input.template_id,template_hash:input.template_hash,retention:'ephemeral'};
   await this.agents.remember(sql,p.id,key,input,id,response);return response;
  });this.agents.wake();return result;
 }
 /** Main agents (OpenClaw through standalone control) have no AgentOS run; every child is owned by the durable creator actor. */
 async main(authority:MainSubagentAuthority,input:unknown,signal?:AbortSignal):Promise<unknown>{
  const value=SubagentControl.parse(input),actor='main:'+authority.actor.id;
  // Internal creator identity for row ownership only; it never reaches owner routes and every lookup below is creator-scoped.
  const p:Principal={id:actor,kind:'owner',permissions:[],prefixes:[]};
  await authority.assertCurrent();signal?.throwIfAborted();
  const sql=this.agents.db.sql;
  switch(value.action){
   case 'list':{
    const children=await sql`SELECT a.id AS agent_id,a.name,a.lifecycle,a.retention,a.created_at,d.target_session_id AS session_id,d.target_run_id AS run_id,r.state AS run_state,r.completed_at FROM delegations d JOIN runs r ON r.id=d.target_run_id JOIN agents a ON a.id=r.agent_id WHERE d.created_by_actor=${actor} AND d.created_agent ORDER BY d.created_at DESC LIMIT 50`;
    const templates=await sql`SELECT r.id,r.name,v.content_hash,v.version,v.metadata FROM resources r JOIN LATERAL (SELECT * FROM resource_versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true WHERE r.kind='agent_template' AND v.metadata->>'harness'='pi' ORDER BY r.name LIMIT 100`;
    // Central connections are listed without credentials; an unreadable catalog is reported as unavailable, never as empty.
    let connections:{id:string;providerId:string;label:string;models:string[]}[]|null=null;
    try{connections=this.agents.dependencies.models?(await this.agents.dependencies.models.connections()).items.filter(item=>item.status==='configured').map(item=>({id:item.id,providerId:item.providerId,label:item.label,models:item.models.map(model=>model.id)})):null;}catch{connections=null;}
    return {children,connections,templates:templates.map(row=>({id:String(row.id),name:String(row.name),hash:String(row.content_hash),version:Number(row.version),description:String(row.metadata.description),bundle:Boolean(row.metadata.bundledFrom),model:row.metadata.model??null,provider:row.metadata.provider??null,requiresModelSelection:row.metadata.model===undefined&&row.metadata.provider===undefined,permissions:row.metadata.permissions??[]}))};
   }
   case 'spawn':return this.mainSpawn(authority,actor,p,{templateId:value.template_id,templateHash:value.template_hash,task:value.task,idempotencyKey:value.idempotency_key,bundle:false,...value.model_connection_id!==undefined||value.model!==undefined?{selection:{connectionId:value.model_connection_id,model:value.model}}:{}},value);
   case 'relaunch':return this.mainSpawn(authority,actor,p,{templateId:value.bundle_id,templateHash:value.bundle_hash,task:value.task,idempotencyKey:value.idempotency_key,bundle:true},value);
   case 'status':{
    if(value.run_id){const run=await this.ownedRun(actor,value.run_id);return {run_id:String(run.id),agent_id:String(run.agent_id),session_id:String(run.session_id),state:String(run.state),result:run.result,error:run.error,created_at:run.created_at,completed_at:run.completed_at};}
    if(!value.agent_id)throw new AppError('invalid_input','Status requires agent_id or run_id',422);
    await this.assertOwned(actor,value.agent_id);
    const [agent]=await sql`SELECT id,name,lifecycle,retention,created_at FROM agents WHERE id=${value.agent_id}`;
    return {agent,runs:await sql`SELECT id,session_id,state,created_at,completed_at FROM runs WHERE agent_id=${value.agent_id} ORDER BY accepted_seq DESC LIMIT 30`};
   }
   case 'wait':{
    await this.ownedRun(actor,value.run_id);
    await this.agents.completions.wait(value.run_id,value.timeout_ms);signal?.throwIfAborted();
    const [run]=await sql`SELECT state,result,error FROM runs WHERE id=${value.run_id}`;
    return {run_id:value.run_id,state:String(run!.state),result:run!.result,error:run!.error,wait_timed_out:!isTerminal(run!.state)};
   }
   case 'cancel':await this.ownedRun(actor,value.run_id);return this.agents.cancel(p,value.run_id,{cascade:value.cascade});
   case 'close':{const [session]=await sql`SELECT agent_id FROM sessions WHERE id=${value.session_id}`;if(!session)throw new AppError('not_found','Sub-agent session not found for this creator',404);await this.assertOwned(actor,String(session.agent_id));return this.agents.closeSession(p,value.session_id);}
   case 'bundle':return this.bundle(authority,actor,value);
  }
 }
 private async assertOwned(actor:string,agentId:string){
  const [row]=await this.agents.db.sql`SELECT 1 FROM delegations d JOIN runs t ON t.id=d.target_run_id WHERE d.created_by_actor=${actor} AND d.created_agent AND t.agent_id=${agentId} LIMIT 1`;
  // Missing and foreign children are indistinguishable to the caller.
  if(!row)throw new AppError('not_found','Sub-agent not found for this creator',404);
 }
 private async ownedRun(actor:string,runId:string){
  const [run]=await this.agents.db.sql`SELECT * FROM runs WHERE id=${runId}`;
  if(!run)throw new AppError('not_found','Sub-agent not found for this creator',404);
  await this.assertOwned(actor,String(run.agent_id));return run;
 }
 /** Source development (source:develop): one pinned child whose library volume also receives the owner-registered source snapshot. */
 async mainSource(authority:MainSubagentAuthority,input:{templateId:string;templateHash:string;task:string;idempotencyKey:string;selection?:{connectionId?:string;model?:string}},journal:unknown,hooks:MainSpawnHooks){
  const actor='main:'+authority.actor.id;await authority.assertCurrent();
  return this.mainSpawn(authority,actor,{id:actor,kind:'owner',permissions:[],prefixes:[]},{...input,bundle:false},journal,hooks);
 }
 private async mainSpawn(authority:MainSubagentAuthority,actor:string,p:Principal,input:{templateId:string;templateHash:string;task:string;idempotencyKey:string;bundle:boolean;selection?:{connectionId?:string;model?:string}},journal:unknown,hooks:MainSpawnHooks={}){
  const key='main-spawn:'+payloadHash(input.idempotencyKey);
  const replay=await this.agents.db.tx(async sql=>{await lockScheduler(sql);return this.agents.idempotent(sql,actor,key,journal);});if(replay)return replay;
  const [template]=await this.agents.db.sql`SELECT v.metadata FROM resources r JOIN resource_versions v ON v.resource_id=r.id WHERE r.id=${input.templateId} AND r.kind='agent_template' AND v.content_hash=${input.templateHash}`;
  if(!template)throw new AppError('not_found','Pinned agent template version not found',404);
  if(input.bundle&&!template.metadata.bundledFrom)throw new AppError('invalid_input','Relaunch requires a sub-agent bundle; use spawn for reviewed templates',422);
  // Templates without their own model (e.g. the seeded general-worker) run on an explicitly selected central connection; pinned templates never change.
  const pinned=template.metadata.model!==undefined||template.metadata.provider!==undefined;
  if(pinned&&input.selection)throw new AppError('invalid_input','This template pins its model; omit model_connection_id and model',422);
  if(!pinned&&(!input.selection?.connectionId||!input.selection.model))throw new AppError('provider_not_configured','This template has no model; select model_connection_id and model from list connections',422);
  let choice={};
  if(!pinned){
   const models=this.agents.dependencies.models;if(!models)throw new AppError('provider_not_configured','Provider connection service is unavailable',503);
   const connection=(await models.connections()).items.find(item=>item.id===input.selection!.connectionId&&item.status==='configured');
   if(!connection)throw new AppError('provider_not_configured','The selected central provider connection is not configured',409);
   choice={authMode:'connection',modelConnectionId:connection.id,provider:connection.providerId,model:input.selection!.model};
  }
  const id=randomUUID();
  const prepared=await this.agents.prepareCreation(id,AgentCreate.parse({name:'worker-'+id.slice(0,8),templateId:input.templateId,templateHash:input.templateHash,retention:'ephemeral',...choice}));
  // Template ∩ fixed main delegation ceiling; vm:use additionally requires the source's live grant. Bundles cannot widen this.
  await this.narrow(prepared,permission=>this.canDelegate(permission,authority.capabilities));
  await hooks.prepare?.(prepared.id);
  const result=await this.agents.db.tx(async sql=>{
   await lockScheduler(sql);await assertAdmission(sql);
   const prior=await this.agents.idempotent(sql,actor,key,journal);if(prior)return prior;
   await authority.assertCurrent();
   const limits=await schedulerLimits(sql);
   const [children]=await sql`SELECT count(DISTINCT t.agent_id)::int AS value FROM delegations d JOIN runs t ON t.id=d.target_run_id JOIN agents a ON a.id=t.agent_id WHERE d.created_by_actor=${actor} AND d.created_agent AND a.lifecycle<>'archived'`;
   if(Number(children!.value)>=Number(limits.max_root_children))throw new AppError('capacity_exceeded','Live sub-agent limit for this main agent reached',409);
   await this.agents.insertPrepared(sql,p,prepared);
   const session=await this.agents.createSessionInTransaction(sql,p,id,{});
   const submitted=await this.agents.submitInTransaction(sql,p,session.id,{prompt:input.task,idempotencyKey:'spawn-run:'+payloadHash(input.idempotencyKey)});
   await reserveCapacity(sql,{id:submitted.runId,agent_id:id},'run');
   await sql`INSERT INTO delegations(target_run_id,target_session_id,permissions,created_agent,created_by_actor) VALUES(${submitted.runId},${session.id},${prepared.profile.permissions},true,${actor})`;
   await hooks.commit?.(sql,{agent_id:id,run_id:submitted.runId});
   const response={agent_id:id,session_id:session.id,run_id:submitted.runId,template_id:input.templateId,template_hash:input.templateHash,retention:'ephemeral',permissions:prepared.profile.permissions};
   await this.agents.remember(sql,actor,key,journal,id,response);return response;
  });this.agents.wake();return result;
 }
 /** Full-fidelity immutable template from a creator-owned child profile. Only central connection IDs are referenced; ephemeral peers are dropped. */
 private async bundle(authority:MainSubagentAuthority,actor:string,input:Extract<SubagentControl,{action:'bundle'}>){
  await this.assertOwned(actor,input.agent_id);
  const sql=this.agents.db.sql;
  const [row]=await sql`SELECT a.name,v.profile,v.profile_hash,v.version FROM agents a JOIN agent_versions v ON v.agent_id=a.id AND v.version=a.profile_version WHERE a.id=${input.agent_id}`;
  const profile=AgentProfile.parse(row!.profile);
  if(!profile.systemPrompt.trim())throw new AppError('invalid_input','A sub-agent without instructions cannot be bundled',422);
  // Owner allowances applied after creation live in settings and override the profile baseline; the bundle carries the effective policy.
  const [network]=await sql`SELECT value FROM settings WHERE key=${'network:'+input.agent_id}`;
  if(network?.value?.applying)throw new AppError('operation_uncertain','The child network policy is still being applied; bundle after it settles',409);
  const networkPolicy=AgentProfile.shape.networkPolicy.parse(network?.value?.policy??profile.networkPolicy);
  // Credential-shaped keys or header values anywhere, except owner-chosen allowance names under networkPolicies.
  const secrets=(value:unknown,names=true):boolean=>Array.isArray(value)?value.some(item=>secrets(item)):typeof value==='string'?credentialValue.test(value):value!==null&&typeof value==='object'?Object.entries(value).some(([name,child])=>names&&secretKey.test(name)||secrets(child,name!=='networkPolicies')):false;
  if(secrets(networkPolicy))throw new AppError('invalid_input','Network policy contains credential-like fields; bundles never carry secrets',422);
  const stable=profile.delegateTargets.length?(await sql`SELECT id FROM agents WHERE id IN ${sql(profile.delegateTargets)} AND retention='persistent' AND lifecycle='active'`).map(peer=>String(peer.id)):[];
  const manifest:TemplateManifest={description:input.description??'Bundled sub-agent '+String(row!.name),requiredPermissions:[],harness:profile.harness,...profile.model?{model:profile.model}:{},provider:profile.provider,authMode:profile.authMode,...profile.modelConnectionId?{modelConnectionId:profile.modelConnectionId}:{},tools:profile.tools,skills:profile.skills,prompts:profile.prompts,permissions:profile.permissions,delegablePermissions:profile.delegablePermissions,delegateTargets:profile.delegateTargets.filter(peer=>stable.includes(peer)),networkPolicy,limits:profile.limits,bundledFrom:{agentId:input.agent_id,profileVersion:Number(row!.version),profileHash:String(row!.profile_hash)}};
  await authority.assertCurrent();
  const published=await this.agents.dependencies.library.publishBundle(actor,{name:input.name,expectedHash:input.expected_hash,content:profile.systemPrompt,manifest});
  return {bundle_id:published.id,bundle_hash:published.hash,version:published.version,unchanged:published.unchanged};
 }
 private async context(sql:Sql,p:Principal,refs:string[]){
  const allowed:string[]=[];
  for(const ref of refs){
   if(!/^[0-9a-f-]{36}$/i.test(ref))throw new AppError('invalid_input','Context refs must name durable artifact IDs');
   const [artifact]=await sql`SELECT a.id,a.sha256,a.media_type,a.run_id,a.session_id FROM artifacts a WHERE a.id=${ref} AND a.state='stored'`;
   if(!artifact)throw new AppError('not_found','Context artifact is not durably stored',404);
   await this.agents.authorizeSession(sql,p,artifact.session_id,'agent:status');allowed.push(JSON.stringify({artifact_id:artifact.id,sha256:artifact.sha256,media_type:artifact.media_type}));
  }
  return allowed.join('\n');
 }
 private async wait(p:Principal,input:z.infer<typeof InternalTools.agent_wait>){
  await this.agents.db.tx(async sql=>{await this.agents.authorizeRun(sql,p,input.run_id,'agent:wait');await this.agents.livePrincipal(p,sql);await registerWait(sql,p.runId!,input.run_id,input.timeout_ms);const [session]=await sql`SELECT harness FROM sessions WHERE id=${p.sessionId!}`;if(session?.harness==='pi')await sql`UPDATE runs SET state='waiting_child' WHERE id=${p.runId!} AND state='running'`;});
  this.agents.wake();
  try{await this.agents.completions.wait(input.run_id,input.timeout_ms);const run=await this.agents.getRun(p,input.run_id);return {state:run.state,result:run.result??undefined,wait_timed_out:!isTerminal(run.state)};}
  finally{await this.agents.db.tx(async sql=>{await lockScheduler(sql);await sql`DELETE FROM wait_edges WHERE caller_run_id=${p.runId!} AND target_run_id=${input.run_id} AND kind='explicit'`;await sql`UPDATE runs SET state='running' WHERE id=${p.runId!} AND state='waiting_child' AND NOT EXISTS(SELECT 1 FROM wait_edges WHERE caller_run_id=${p.runId!} AND kind='explicit')`;});}
 }
}
