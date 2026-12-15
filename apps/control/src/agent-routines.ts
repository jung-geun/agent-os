import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {payloadHash,requireOwner} from '@agent-os/contracts/security';
import {appendEvent,type Database,type Sql} from '@agent-os/db';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import type {PrivateStore} from './config.ts';
import type {ModelConnectionService} from './model-connections.ts';
import type {OrchestrationService,MainSubagentAuthority} from './orchestration.ts';
import {assertAdmission,isTerminal,lockScheduler} from './scheduler.ts';
import {requestHeaders} from './settings.ts';
import {standaloneControlConnections} from './standalone-control.ts';

const Hash=z.string().regex(/^[a-f0-9]{64}$/);
const RoutineLimits={minIntervalSeconds:300,maxIntervalSeconds:2592000,maxActiveRoutines:50,maxSavedRoutines:200,maxOccurrencesPerRollingHour:100,windowMs:3600000} as const;
const Configuration=z.object({name:z.string().trim().min(1).max(100),source_connection_id:z.uuid(),template_id:z.uuid(),template_hash:Hash,task:z.string().trim().min(1).max(11800),interval_seconds:z.number().int().min(RoutineLimits.minIntervalSeconds).max(RoutineLimits.maxIntervalSeconds),model_connection_id:z.uuid().optional(),model:z.string().trim().min(1).max(200).optional(),reviewed:z.literal(true)}).strict().refine(value=>(value.model_connection_id===undefined)===(value.model===undefined),{message:'Select both provider connection and model'});
const Revision=z.object({expected_revision:z.number().int().positive()}).strict();
const Update=z.object({configuration:Configuration,expected_revision:z.number().int().positive()}).strict();
const Spawned=z.object({run_id:z.uuid(),agent_id:z.uuid()});
type Configuration=z.infer<typeof Configuration>;
type Routine={id:string;name:string;source_connection_id:string;source_created_at:string;template_id:string;template_hash:string;task:string;interval_seconds:number;model_connection_id:string|null;model:string|null;state:'active'|'paused'|'blocked'|'deleted';block_reason:string|null;revision:number;next_due_at:number};
type Occurrence={id:string;routine_id:string;routine_revision:number;scheduled_at:number;source_connection_id:string;request:Record<string,unknown>;state:'pending'|'spawned'|'failed';run_id:string|null;agent_id:string|null;error_code:string|null};
const owner=(principal:Principal)=>{requireOwner(principal);if(principal.delegated||currentAgentAuthority())throw new AppError('forbidden','Only the real owner can manage routines',403);};
const conflict=()=>new AppError('revision_conflict','Routine changed; refresh before saving',409);
const actor=(id:string)=>'main:external:'+id;

/** Interval journal only: all child creation, grants, capacity and execution remain in OrchestrationService.main. */
export class AgentRoutineService {
 private accepting=false;
 private closed=false;
 private timer:NodeJS.Timeout|undefined;
 private inFlight:Promise<void>|undefined;
 constructor(readonly db:Database,readonly store:PrivateStore,readonly orchestration:Pick<OrchestrationService,'main'|'canDelegate'>,readonly options:{models?:Pick<ModelConnectionService,'connections'>;now?:()=>number;onError?:(error:unknown)=>void}={}){}
 private now(){return this.options.now?.()??Date.now();}
 private async source(id:string,createdAt?:string){
  const source=(await standaloneControlConnections(this.store)).find(item=>item.id===id);
  if(!source||!source.capabilities.includes('agent:spawn')||createdAt!==undefined&&source.createdAt!==createdAt)throw new AppError('routine_source_unavailable','Source connection no longer grants agent:spawn; review its grant, then resume this routine',409);
  return source;
 }
 private async template(id:string,hash:string,sql:Sql=this.db.sql){
  const [row]=await sql`SELECT r.name,v.content,v.metadata FROM resources r JOIN resource_versions v ON v.resource_id=r.id WHERE r.id=${id} AND r.kind='agent_template' AND v.content_hash=${hash}`;
  if(!row||row.metadata.harness!=='pi')throw new AppError('routine_template_unavailable','Select an existing reviewed Pi template version',422);
  return row;
 }
 private async validate(value:Configuration){
  const source=await this.source(value.source_connection_id),template=await this.template(value.template_id,value.template_hash);
  const pinned=template.metadata.model!==undefined||template.metadata.provider!==undefined;
  if(pinned&&value.model_connection_id!==undefined)throw new AppError('invalid_input','This template pins its model; omit a model override',422);
  if(!pinned){
   const connection=(await this.options.models?.connections())?.items.find(item=>item.id===value.model_connection_id&&item.status==='configured');
   if(!connection||!connection.models.some(model=>model.id===value.model))throw new AppError('provider_not_configured','Select an available central provider connection and model',422);
  }
  return source;
 }
 private async get(id:string,sql:Sql=this.db.sql):Promise<Routine>{
  const [row]=await sql<Routine[]>`SELECT * FROM agent_routines WHERE id=${z.uuid().parse(id)} AND state<>'deleted'`;
  if(!row)throw new AppError('not_found','Routine not found',404);return row;
 }
 async catalog(principal:Principal){
  owner(principal);
  const sources=(await standaloneControlConnections(this.store)).filter(item=>item.capabilities.includes('agent:spawn'));
  const templates=await this.db.sql`SELECT r.id,r.name,v.content_hash,v.metadata FROM resources r JOIN LATERAL (SELECT * FROM resource_versions WHERE resource_id=r.id ORDER BY version DESC LIMIT 1) v ON true WHERE r.kind='agent_template' AND v.metadata->>'harness'='pi' ORDER BY r.name LIMIT 100`;
  const connections=this.options.models?(await this.options.models.connections()).items.filter(item=>item.status==='configured').map(item=>({id:item.id,label:item.label,models:item.models.map(model=>model.id)})):[];
  return {sources,templates,connections};
 }
 async review(principal:Principal,sourceId:string,id:string,hash:string){
  owner(principal);const source=await this.source(z.uuid().parse(sourceId)),template=await this.template(z.uuid().parse(id),Hash.parse(hash));
  const permissions=z.array(z.string()).parse(template.metadata.permissions??[]);
  return {...template,effective_permissions:permissions.filter(permission=>this.orchestration.canDelegate(permission,source.capabilities))};
 }
 async list(principal:Principal){
  owner(principal);await this.blockUnavailableSources();
  const sources=await standaloneControlConnections(this.store);
  const rows=await this.db.sql<Routine[]>`SELECT * FROM agent_routines WHERE state<>'deleted' ORDER BY created_at DESC LIMIT 200`;
  const items=[];
  for(const row of rows){
   const [last]=await this.db.sql`SELECT o.*,r.state AS run_state,r.completed_at FROM agent_routine_occurrences o LEFT JOIN runs r ON r.id=o.run_id WHERE o.routine_id=${row.id} ORDER BY o.scheduled_at DESC LIMIT 1`;
   const [active]=await this.db.sql`SELECT o.run_id,r.state AS run_state FROM agent_routine_occurrences o JOIN runs r ON r.id=o.run_id WHERE o.routine_id=${row.id} AND o.state='spawned' ORDER BY o.scheduled_at DESC LIMIT 1`;
   const source=sources.find(item=>item.id===row.source_connection_id&&item.createdAt===row.source_created_at);
   const [template]=await this.db.sql`SELECT name FROM resources WHERE id=${row.template_id}`;
   items.push({...row,source_name:source?.label??'연결 제거됨',source_available:!!source?.capabilities.includes('agent:spawn'),template_name:template?.name??row.template_id,last:last??null,active:active&&!isTerminal(String(active.run_state))?active:null});
  }
  const [attempts]=await this.db.sql`SELECT count(*)::int AS value FROM agent_routine_occurrences WHERE attempted_at>${this.now()-RoutineLimits.windowMs} AND (error_code IS NULL OR error_code<>'routine_hourly_limit')`;
  return {items,accepting:this.accepting,limits:{...RoutineLimits,attemptsInRollingHour:Number(attempts!.value)},schedule:{trigger:'interval',basis:'utc_epoch_milliseconds',timezone:'UTC',displayTimezone:'browser-local',firstOccurrence:'one-interval-after-save-or-resume',missedIntervals:'coalesce-latest',overlap:'skip',maxActiveRuns:1}};
 }
 async history(principal:Principal,id:string){owner(principal);const [row]=await this.db.sql`SELECT id FROM agent_routines WHERE id=${z.uuid().parse(id)}`;if(!row)throw new AppError('not_found','Routine not found',404);return {items:await this.db.sql`SELECT o.*,r.state AS run_state,r.completed_at FROM agent_routine_occurrences o LEFT JOIN runs r ON r.id=o.run_id WHERE o.routine_id=${id} ORDER BY o.scheduled_at DESC LIMIT 50`};}
 async create(principal:Principal,input:unknown){
  owner(principal);const value=Configuration.parse(input),source=await this.validate(value),id=randomUUID();
  await this.db.tx(async sql=>{
   await this.source(source.id,source.createdAt);
   const [count]=await sql`SELECT count(*)::int AS value FROM agent_routines WHERE state<>'deleted'`;
   if(Number(count!.value)>=RoutineLimits.maxSavedRoutines)throw new AppError('capacity_exceeded','Saved routine limit reached',409);
   const [active]=await sql`SELECT count(*)::int AS value FROM agent_routines WHERE state='active'`;
   if(Number(active!.value)>=RoutineLimits.maxActiveRoutines)throw new AppError('routine_active_limit','At most 50 routines can be active; pause a routine first',409);
   await sql`INSERT INTO agent_routines(id,name,source_connection_id,source_created_at,template_id,template_hash,task,interval_seconds,model_connection_id,model,state,next_due_at,created_by) VALUES(${id},${value.name},${source.id},${source.createdAt},${value.template_id},${value.template_hash},${value.task},${value.interval_seconds},${value.model_connection_id??null},${value.model??null},'active',${this.now()+value.interval_seconds*1000},${principal.id})`;
   await appendEvent(sql,{type:'routine.created',payload:{routineId:id,sourceConnectionId:source.id,templateId:value.template_id,templateHash:value.template_hash}});
  });return this.get(id);
 }
 async update(principal:Principal,id:string,input:unknown){
  owner(principal);const {configuration:value,expected_revision}=Update.parse(input),source=await this.validate(value);
  return this.db.tx(async sql=>{
   const current=await this.get(id,sql);if(current.revision!==expected_revision)throw conflict();await this.source(source.id,source.createdAt);
   await sql`UPDATE agent_routines SET name=${value.name},source_connection_id=${source.id},source_created_at=${source.createdAt},template_id=${value.template_id},template_hash=${value.template_hash},task=${value.task},interval_seconds=${value.interval_seconds},model_connection_id=${value.model_connection_id??null},model=${value.model??null},state=${current.state==='active'?'active':'paused'},block_reason=NULL,revision=revision+1,next_due_at=${this.now()+value.interval_seconds*1000},updated_at=now() WHERE id=${id}`;
   await appendEvent(sql,{type:'routine.updated',payload:{routineId:id,revision:expected_revision+1}});return this.get(id,sql);
  });
 }
 async action(principal:Principal,id:string,action:'pause'|'resume'|'delete',input:unknown){
  owner(principal);const {expected_revision}=Revision.parse(input);
  return this.db.tx(async sql=>{
   const row=await this.get(id,sql);if(row.revision!==expected_revision)throw conflict();
   if(action==='resume'){
    await this.source(row.source_connection_id,row.source_created_at);await this.template(row.template_id,row.template_hash,sql);
    const [active]=await sql`SELECT count(*)::int AS value FROM agent_routines WHERE state='active' AND id<>${id}`;
    if(Number(active!.value)>=RoutineLimits.maxActiveRoutines)throw new AppError('routine_active_limit','At most 50 routines can be active; pause a routine first',409);
   }
   await sql`UPDATE agent_routines SET state=${action==='delete'?'deleted':action==='resume'?'active':'paused'},block_reason=NULL,revision=revision+1,next_due_at=${this.now()+row.interval_seconds*1000},updated_at=now() WHERE id=${id}`;
   await appendEvent(sql,{type:'routine.'+action,payload:{routineId:id,activeWorkCancelled:false}});return {id,state:action==='delete'?'deleted':action==='resume'?'active':'paused',activeWorkCancelled:false};
  });
 }
 private async blockUnavailableSources(){
  const sources=await standaloneControlConnections(this.store),rows=await this.db.sql<Routine[]>`SELECT * FROM agent_routines WHERE state='active'`;
  for(const row of rows)if(!sources.some(item=>item.id===row.source_connection_id&&item.createdAt===row.source_created_at&&item.capabilities.includes('agent:spawn'))){
   await this.db.sql`UPDATE agent_routines SET state='blocked',block_reason='routine_source_unavailable',revision=revision+1,updated_at=now() WHERE id=${row.id} AND revision=${row.revision} AND state='active'`;
  }
 }
 /** Read the spawn receipt even after grant revocation. This cannot authorize any new work. */
 private async reconcile(occurrence:Occurrence,otherwise:string){
  return this.db.tx(async sql=>{
   const occurrenceKey='routine:'+occurrence.routine_id+':'+occurrence.scheduled_at;
   if(occurrence.request.idempotency_key!==occurrenceKey)throw new AppError('routine_receipt_invalid','Routine occurrence identity does not match its request',503);
   const [receipt]=await sql`SELECT response,payload_hash FROM idempotency WHERE principal_id=${actor(occurrence.source_connection_id)} AND key=${'main-spawn:'+payloadHash(occurrenceKey)}`;
   const parsed=receipt?.payload_hash===payloadHash(occurrence.request)?Spawned.safeParse(receipt.response):undefined;
   if(parsed?.success){
    const [run]=await sql`SELECT r.id FROM runs r JOIN delegations d ON d.target_run_id=r.id WHERE r.id=${parsed.data.run_id} AND r.agent_id=${parsed.data.agent_id} AND d.created_by_actor=${actor(occurrence.source_connection_id)} AND d.created_agent`;
    if(!run)throw new AppError('routine_receipt_invalid','Routine spawn receipt has no matching owned run',503);
    await sql`UPDATE agent_routine_occurrences SET state='spawned',run_id=${parsed.data.run_id},agent_id=${parsed.data.agent_id},error_code=NULL WHERE id=${occurrence.id} AND state='pending'`;
   }else await sql`UPDATE agent_routine_occurrences SET state='failed',error_code=${otherwise} WHERE id=${occurrence.id} AND state='pending'`;
  });
 }
 /** Startup never repeats an uncommitted occurrence. Committed spawn receipts recover the exact existing run. */
 async recover(){
  for(const row of await this.db.sql<Occurrence[]>`SELECT * FROM agent_routine_occurrences WHERE state='pending'`){
   try{await this.reconcile(row,'routine_restart_interrupted');}
   catch(error){this.options.onError?.(error);}
  }
  try{await this.blockUnavailableSources();}
  catch(error){this.options.onError?.(error);}
 }
 async resume(){if(this.closed)throw new AppError('service_unavailable','Routine scheduler is closed',503);this.accepting=true;if(!this.timer){this.timer=setInterval(()=>{void this.tick().catch(error=>this.options.onError?.(error));},15000);this.timer.unref();}}
 async pause(){this.accepting=false;clearInterval(this.timer);this.timer=undefined;await this.inFlight?.catch(()=>{});}
 async close(){this.closed=true;await this.pause();}
 /** Single flight also makes pause/shutdown join every in-flight spawn admission. It never cancels accepted children. */
 tick():Promise<void>{if(this.inFlight)return this.inFlight;if(!this.accepting)return Promise.resolve();const work=this.fire();this.inFlight=work;void work.finally(()=>{if(this.inFlight===work)this.inFlight=undefined;}).catch(()=>{});return work;}
 private async fire(){
  await this.blockUnavailableSources();
  const due=await this.db.sql<Routine[]>`SELECT * FROM agent_routines WHERE state='active' AND next_due_at<=${this.now()} ORDER BY next_due_at LIMIT 200`;
  for(const candidate of due){
   if(!this.accepting)return;
   const occurrence=await this.db.tx(async sql=>{
    await lockScheduler(sql);await assertAdmission(sql);const row=await this.get(candidate.id,sql),now=this.now();
    if(!this.accepting||row.state!=='active'||row.next_due_at>now)return;
    const next=row.next_due_at+(Math.floor((now-row.next_due_at)/(row.interval_seconds*1000))+1)*row.interval_seconds*1000;
    // Coalesce missed intervals and skip while a prior child (including queued/waiting work) remains nonterminal.
    const [pending]=await sql`SELECT id FROM agent_routine_occurrences WHERE routine_id=${row.id} AND state='pending' LIMIT 1`;
    const [latestSpawned]=await sql`SELECT r.id,r.state FROM agent_routine_occurrences o JOIN runs r ON r.id=o.run_id WHERE o.routine_id=${row.id} AND o.state='spawned' ORDER BY o.scheduled_at DESC LIMIT 1`;
    const active=latestSpawned&&!isTerminal(String(latestSpawned.state));
    await sql`UPDATE agent_routines SET next_due_at=${next},updated_at=now() WHERE id=${row.id}`;
    if(pending||active)return;
    const id=randomUUID(),scheduled=row.next_due_at+Math.floor((now-row.next_due_at)/(row.interval_seconds*1000))*row.interval_seconds*1000;
    const request={action:'spawn',template_id:row.template_id,template_hash:row.template_hash,task:'[루틴: '+row.name+']\n'+row.task,idempotency_key:'routine:'+row.id+':'+scheduled,...row.model_connection_id?{model_connection_id:row.model_connection_id,model:row.model!}:{}};
    // Budget denials remain visible but consume no attempt: counting them would prevent a saturated window from draining.
    const [attempts]=await sql`SELECT count(*)::int AS value,min(attempted_at) AS earliest_attempt_at FROM agent_routine_occurrences WHERE attempted_at>${now-RoutineLimits.windowMs} AND (error_code IS NULL OR error_code<>'routine_hourly_limit')`;
    const overLimit=Number(attempts!.value)>=RoutineLimits.maxOccurrencesPerRollingHour;
    const inserted=await sql`INSERT INTO agent_routine_occurrences(id,routine_id,routine_revision,scheduled_at,attempted_at,source_connection_id,request,state,error_code) VALUES(${id},${row.id},${row.revision},${scheduled},${now},${row.source_connection_id},${sql.json(request)},${overLimit?'failed':'pending'},${overLimit?'routine_hourly_limit':null}) ON CONFLICT(routine_id,scheduled_at) DO NOTHING RETURNING id`;
    if(!inserted.length)return;
    if(overLimit){
     // Retry on the first original interval boundary after a real attempt expires, not on every saturated interval.
     const expiry=Number(attempts!.earliest_attempt_at)+RoutineLimits.windowMs;
     const retryAt=Math.max(next,row.next_due_at+Math.ceil((expiry-row.next_due_at)/(row.interval_seconds*1000))*row.interval_seconds*1000);
     await sql`UPDATE agent_routines SET next_due_at=${retryAt},updated_at=now() WHERE id=${row.id}`;
     return;
    }
    return {id,routine_id:row.id,routine_revision:row.revision,scheduled_at:scheduled,source_connection_id:row.source_connection_id,request,state:'pending' as const,run_id:null,agent_id:null,error_code:null};
   });
   if(!occurrence)continue;
   let errorCode='routine_spawn_interrupted';
   try{
    const current=await this.get(occurrence.routine_id),source=await this.source(occurrence.source_connection_id,current.source_created_at),vm=source.capabilities.includes('vm:use');
    const authority:MainSubagentAuthority={actor:{kind:'main',id:'external:'+source.id},capabilities:source.capabilities,assertCurrent:async()=>{
     if(!this.accepting)throw new AppError('routine_paused','Routine scheduler is paused',409);
     const current=await this.get(occurrence.routine_id),fresh=await this.source(source.id,source.createdAt);
     const [pending]=await this.db.sql`SELECT id FROM agent_routine_occurrences WHERE id=${occurrence.id} AND state='pending'`;
     if(!this.accepting||!pending||current.state!=='active'||current.revision!==occurrence.routine_revision)throw new AppError('routine_paused','Routine changed before spawn commit',409);
     if(vm&&!fresh.capabilities.includes('vm:use'))throw new AppError('routine_source_unavailable','Source vm:use grant changed before commit',409);
    }};
    await this.orchestration.main(authority,occurrence.request);
   }catch(error){errorCode=error instanceof AppError?error.code:'routine_spawn_failed';}
   await this.reconcile(occurrence,errorCode);
  }
 }
}

export function registerAgentRoutineRoutes(app:FastifyInstance,{routines,auth}:{routines:AgentRoutineService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const principal=async(request:FastifyRequest,mutation=false)=>{if(currentAgentAuthority())throw new AppError('forbidden','Agent credentials cannot manage routines',403);const p=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));owner(p);return p;};
 const id=(request:FastifyRequest)=>z.object({id:z.uuid()}).parse(request.params).id;
 app.get('/api/agent-routines',async(request,reply)=>{reply.header('cache-control','no-store');return routines.list(await principal(request));});
 app.get('/api/agent-routines/catalog',async(request,reply)=>{reply.header('cache-control','no-store');return routines.catalog(await principal(request));});
 app.get('/api/agent-routines/templates/:sourceId/:id/:hash',async(request,reply)=>{reply.header('cache-control','no-store');const p=await principal(request),params=z.object({sourceId:z.uuid(),id:z.uuid(),hash:Hash}).parse(request.params);return routines.review(p,params.sourceId,params.id,params.hash);});
 app.get('/api/agent-routines/:id/history',async(request,reply)=>{reply.header('cache-control','no-store');return routines.history(await principal(request),id(request));});
 app.post('/api/agent-routines',async(request,reply)=>{const result=await routines.create(await principal(request,true),request.body);reply.code(201);return result;});
 app.put('/api/agent-routines/:id',async request=>routines.update(await principal(request,true),id(request),request.body));
 for(const action of ['pause','resume'] as const)app.post('/api/agent-routines/:id/'+action,async request=>routines.action(await principal(request,true),id(request),action,request.body));
 app.delete('/api/agent-routines/:id',async request=>routines.action(await principal(request,true),id(request),'delete',request.body));
}
