import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {open,realpath} from 'node:fs/promises';
import {resolve,sep} from 'node:path';
import {z} from 'zod';
import {AppError,OntologySourceInput,OntologyCollectionInput,type Principal} from '@agent-os/contracts';
import {payloadHash} from '@agent-os/contracts/security';
import type {Database,Sql} from '@agent-os/db';
import type {KnowledgeService} from '@agent-os/knowledge';
import {hash,parseSource,safePath,safeRoot} from '../../../packages/knowledge/src/source.ts';
import {ONTOLOGY_EXTRACTOR_VERSION,normalizeOntologyText} from './ontology-extraction.ts';
export {normalizeOntologyText} from './ontology-extraction.ts';

export interface OntologyExternalReader {
 describe(id:string):Promise<{incarnation:string;enabled:boolean;kind:string}>;
 history(id:string,input:{session:string;sessionId?:string;limit:number},signal?:AbortSignal):Promise<{session:string;items:{id:string;role:string;text:string;timestamp:string|number|null}[];truncated:boolean}>;
}
type Scope=z.infer<typeof OntologyCollectionInput>['scope'];
type Source={id:string;kind:'pi'|'external'|'control'|'knowledge';native_id:string;label:string;incarnation:string;owner_id:string;created_at:Date};
export type OntologyGrant={id:string;source_id:string;revision:number;state:'active'|'paused'|'revoked';scope:Scope;destination_prefix:string;content_retention_days:number;external_model_allowed:boolean;provider_binding_id:string|null;model_id?:string|null;audience:'owner'|'scoped';updated_at:Date};
type Observation={source_key:string;kind:string;actor:string;text:string|null;metadata:Record<string,unknown>;observed_at:Date};
type Batch={items:Observation[];last_seq?:string;high_water?:string;window?:Record<string,unknown>;coverage:Record<string,unknown>};
type Collection={controller:AbortController;promise:Promise<unknown>};
type ExternalPoll={id:string;pending:Set<Promise<unknown>>;signal:AbortSignal;finish:()=>Promise<void>};
const EXTERNAL_POLL_INTERVAL_SECONDS=30;
const EXTERNAL_COLLECTION_DEADLINE_MS=20_000;
const EXTERNAL_POLL_LEASE_SECONDS=60;
const ArtifactSchema=z.object({id:z.uuid(),sha256:z.string().regex(/^[a-f0-9]{64}$/),media_type:z.string(),size_bytes:z.union([z.bigint(),z.number().int().nonnegative(),z.string().regex(/^\d+$/)]),state:z.string(),storage_path:z.string().nullable()});
const outcomeNames:Record<string,true>={started:true,completed:true,applied:true,dispatched:true,rejected:true,expired:true,uncertain:true,failed:true,cancelled:true,succeeded:true,interrupted:true,queued:true,provisioning:true,cancelling:true,running:true,waiting_child:true,waiting_approval:true};
/** PostgreSQL jsonb `||` on objects: shallow merge, right side wins (SQLite json_patch would merge deeply and drop nulls). */
const mergeJson=(current:unknown,patch:Record<string,unknown>)=>z.json().parse({...z.record(z.string(),z.unknown()).catch({}).parse(current),...patch});
const secondsFromNow=(seconds:number)=>new Date(Date.now()+seconds*1000);
const evidenceBySource:Record<Source['kind'],readonly string[]>={pi:['pi_message','pi_tool','artifact'],external:['external_message'],control:['control_activity'],knowledge:['knowledge']};
/** Stable authority policy identity; no endpoint, credential, model result or principal is included. */
export function ontologyPolicyHash(grant:Pick<OntologyGrant,'source_id'|'revision'|'scope'|'destination_prefix'|'content_retention_days'|'external_model_allowed'|'provider_binding_id'|'audience'|'model_id'>):string {
 return payloadHash({source_id:grant.source_id,revision:grant.revision,scope:grant.scope,destination_prefix:grant.destination_prefix,content_retention_days:grant.content_retention_days,external_model_allowed:grant.external_model_allowed,provider_binding_id:grant.provider_binding_id,model_id:grant.model_id??null,audience:grant.audience});
}
export class OntologySources {
 private paused=true;
 private closed=false;
 private readonly active=new Map<string,Collection>();
 private readonly fences=new Map<string,number>();
 private extractionDrain:((sourceId:string)=>Promise<void>)|undefined;
 constructor(private readonly db:Database,private readonly dependencies:{external?:OntologyExternalReader;control?:{describe(id:string):Promise<{incarnation:string;enabled:boolean}>};knowledge?:KnowledgeService;artifactRoot?:string;artifactTextAllowed?:boolean;validateModelSelection?:(connectionId:string,modelId:string)=>Promise<void>}={}){}
 bindExtractionDrain(drain:(sourceId:string)=>Promise<void>):void{this.extractionDrain=drain;}
 assertDispatchAllowed(sourceId:string):void{if(this.closed||this.paused||this.fences.has(sourceId))throw new AppError('collection_paused','Ontology source dispatch is fenced',409);}
 async assertEvidenceCurrent(sourceId:string,incarnation:string,signal?:AbortSignal):Promise<void>{
  this.assertDispatchAllowed(sourceId);signal?.throwIfAborted();
  const source=await this.source(sourceId);
  if(source.incarnation!==incarnation)throw new AppError('source_replaced','Source evidence incarnation changed',409);
  const identity=this.identity(source.kind,source.native_id,true),current=signal?await this.abortable(identity,signal):await identity;
  signal?.throwIfAborted();this.assertDispatchAllowed(sourceId);
  if(current!==incarnation)throw new AppError('source_replaced','Live source evidence incarnation changed',409);
 }
 private async owner(p:Principal):Promise<void>{
  if(p.kind!=='owner'||p.delegated)throw new AppError('forbidden','Owner ontology management required',403);
  const [row]=await this.db.sql`SELECT user_id FROM owner_settings WHERE singleton`;
  if(!row?.user_id||p.id!=='owner:'+row.user_id)throw new AppError('forbidden','Current owner required',403);
 }
 private async abortable<T>(work:Promise<T>,signal:AbortSignal):Promise<T>{
  if(signal.aborted){void work.catch(()=>{});signal.throwIfAborted();}const cancelled=Promise.withResolvers<never>(),abort=()=>cancelled.reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  try{return await Promise.race([work,cancelled.promise]);}finally{signal.removeEventListener('abort',abort);}
 }
 private async source(id:string,sql=this.db.sql):Promise<Source>{const [row]=await sql<Source[]>`SELECT * FROM ontology_sources WHERE id=${z.uuid().parse(id)}`;if(!row)throw new AppError('not_found','Ontology source not found',404);return row;}
 private async identity(kind:Source['kind'],nativeId:string,collecting=false):Promise<string>{
  if(kind==='external'||kind==='control'){
   const reader=kind==='external'?this.dependencies.external:this.dependencies.control;
   if(!reader)throw new AppError('source_unavailable','Source identity reader is unavailable',503);
   let description:{incarnation:string;enabled:boolean};
   try{description=await reader.describe(nativeId);}catch(error){if(collecting&&error instanceof AppError&&error.code==='not_found')throw new AppError('source_replaced','Source identity was removed',409);throw error;}
   if(!description.enabled||!description.incarnation)throw new AppError(collecting?'source_replaced':'source_unavailable','Source is disabled or unavailable',409);
   return description.incarnation;
  }
  z.uuid().parse(nativeId);
  const [row]=kind==='pi'?await this.db.sql`SELECT created_at FROM agents WHERE id=${nativeId} AND harness='pi' AND lifecycle<>'deleting'`:await this.db.sql`SELECT created_at FROM knowledge_vaults WHERE id=${nativeId}`;
  if(!row)throw new AppError(collecting?'source_replaced':'not_found','Registered source identity not found',collecting?409:404);
  return nativeId+':'+new Date(row.created_at).toISOString();
 }
 async list(p:Principal){await this.owner(p);return this.db.tx(async sql=>{
  const sources=await sql`SELECT * FROM ontology_sources ORDER BY created_at,id`,grants=new Map((await sql`SELECT * FROM ontology_collection_grants`).map(row=>[String(row.source_id),row])),coverage=new Map((await sql`SELECT grant_id,coverage FROM ontology_cursors`).map(row=>[String(row.grant_id),row.coverage]));
  return {items:sources.map(source=>{const grant=grants.get(String(source.id))??null;return {...source,grant,coverage:(grant&&coverage.get(String(grant.id)))??{}};})};
 });}
 async register(value:unknown,p:Principal):Promise<Source>{
  await this.owner(p);const input=OntologySourceInput.parse(value);
  if(normalizeOntologyText(input.label).state!=='available'||normalizeOntologyText(input.native_id).state!=='available')throw new AppError('invalid_input','Source identity and label cannot contain private material',422);
  const incarnation=await this.identity(input.kind,input.native_id);
  const [source]=await this.db.sql<Source[]>`INSERT INTO ontology_sources(kind,native_id,label,incarnation,owner_id) VALUES(${input.kind},${input.native_id},${input.label},${incarnation},${p.id}) ON CONFLICT(kind,native_id) DO NOTHING RETURNING *`;
  if(source)return source;
  const [existing]=await this.db.sql<Source[]>`SELECT * FROM ontology_sources WHERE kind=${input.kind} AND native_id=${input.native_id}`;
  if(!existing||existing.owner_id!==p.id||existing.incarnation!==incarnation)throw new AppError('revision_conflict','Source identity changed; existing collection must be revoked',409);
  return existing;
 }
 private async fenced<T>(sourceId:string,work:()=>Promise<T>,drainCollection=true):Promise<T>{
  this.fences.set(sourceId,(this.fences.get(sourceId)??0)+1);
  const running=drainCollection?this.active.get(sourceId):undefined;running?.controller.abort(new AppError('collection_revoked','Collection authority changed',409));
  try{if(running)await running.promise.catch(()=>{});await this.extractionDrain?.(sourceId);return await work();}finally{const remaining=this.fences.get(sourceId)!-1;if(remaining)this.fences.set(sourceId,remaining);else this.fences.delete(sourceId);}
 }
 /** Source authority (advisory 431023, shared with ontology review) is held on a reserved handle around, never inside, the serialised transaction. */
 private async locked<T>(sourceId:string,work:(sql:Sql)=>Promise<T>):Promise<T>{
  const session=await this.db.sql.reserve();let held=false;
  try{await session`SELECT pg_advisory_lock(hashtextextended(${sourceId},431023))`;held=true;return await this.db.tx(work);}
  finally{try{if(held)await session`SELECT pg_advisory_unlock(hashtextextended(${sourceId},431023))`;}finally{session.release();}}
 }
 private async stale(sql:Sql,sourceId:string,redact:boolean){
  if(redact)await sql`UPDATE ontology_observations SET content=NULL,state='withdrawn' WHERE source_id=${sourceId} AND state IN ('available','quarantined')`;
  await sql`UPDATE ontology_jobs j SET state='cancelled',lease_until=NULL,error_code='source_authority_changed',updated_at=now() FROM ontology_observations o WHERE j.observation_id=o.id AND o.source_id=${sourceId} AND j.state IN ('queued','running')`;
  if(redact)await this.redactCandidates(sql,sourceId);
  else await sql`UPDATE ontology_candidates c SET state='stale',revision=revision+1,updated_at=now() WHERE c.state NOT IN ('rejected','retracted','stale') AND EXISTS(SELECT 1 FROM ontology_evidence_links l JOIN ontology_observations o ON o.id=l.observation_id WHERE l.candidate_id=c.id AND o.source_id=${sourceId})`;
 }
 private async redactCandidates(sql:Sql,sourceId:string,observationIds?:string[]):Promise<void>{
  const selected=observationIds?sql`o.id IN ${sql(observationIds)}`:sql`true`;
  await sql`UPDATE ontology_candidates AS c SET claim=CASE WHEN json_type(c.claim,'$.object.value') IS NOT NULL THEN json_set(c.claim,'$.title','Evidence content redacted','$.body','[evidence content redacted]','$.object.value','[evidence content redacted]','$.object.unit',NULL) ELSE json_set(c.claim,'$.title','Evidence content redacted','$.body','[evidence content redacted]') END,state=CASE WHEN c.state IN ('rejected','retracted') THEN c.state ELSE 'stale' END,revision=c.revision+1,updated_at=now() WHERE c.claim->>'body' IS DISTINCT FROM '[evidence content redacted]' AND EXISTS(SELECT 1 FROM ontology_evidence_links l JOIN ontology_observations o ON o.id=l.observation_id WHERE l.candidate_id=c.id AND o.source_id=${sourceId} AND ${selected})`;
  const locations=await sql`SELECT DISTINCT k.id AS operation_id,k.vault_id,k.path FROM knowledge_operations k JOIN ontology_candidates c ON c.publication_operation_id=k.id OR c.record_id=k.record_id WHERE EXISTS(SELECT 1 FROM ontology_evidence_links l JOIN ontology_observations o ON o.id=l.observation_id WHERE l.candidate_id=c.id AND o.source_id=${sourceId})`;
  const redaction={scope:observationIds?'expired_observations':'withdrawn_source',observation_ids:observationIds??null,observation_content:'redacted',linked_candidate_claim_content:'redacted',residual_owner_history:{publications:locations,locations:['accepted_knowledge_markdown','knowledge_operations_journal','backups'],backups_inspected:false,backups_erased:false},physical_forget:false};
  for(const cursor of await sql`SELECT grant_id,coverage FROM ontology_cursors WHERE grant_id IN(SELECT id FROM ontology_collection_grants WHERE source_id=${sourceId})`)await sql`UPDATE ontology_cursors SET coverage=${sql.json(mergeJson(cursor.coverage,{redaction}))},updated_at=now() WHERE grant_id=${cursor.grant_id}`;
 }
 async configure(sourceId:string,value:unknown,p:Principal):Promise<OntologyGrant>{
  await this.owner(p);const input=OntologyCollectionInput.parse(value),source=await this.source(sourceId);
  if(input.scope.evidence_kinds.some(kind=>!evidenceBySource[source.kind].includes(kind)))throw new AppError('invalid_input','Evidence kind does not belong to source',422);
  if(source.kind==='pi'&&input.scope.agent_ids.some(id=>id!==source.native_id))throw new AppError('invalid_input','Pi agent scope must match its source',422);
  if(source.kind==='knowledge'&&input.scope.agent_ids.length)throw new AppError('invalid_input','Knowledge collection uses explicit record session selectors',422);
  if(input.scope.session_ids.some(id=>normalizeOntologyText(id).state!=='available'||!/^[a-zA-Z0-9_:./-]{1,512}$/.test(id))||normalizeOntologyText(input.destination_prefix).state!=='available')throw new AppError('invalid_input','Collection selectors must be safe opaque identifiers',422);
  const incarnation=input.state==='active'?await this.identity(source.kind,source.native_id):source.incarnation;
  if(input.state==='active'&&source.kind==='external'&&(!input.scope.session_ids.length||input.scope.agent_ids.length))throw new AppError('invalid_input','External collection requires explicit session selectors',422);
  if(input.state==='active'&&source.kind==='control'&&(!input.scope.session_ids.includes(source.native_id)||input.scope.agent_ids.length))throw new AppError('invalid_input','Control session scope must include connection identity',422);
  if(input.state==='active'&&input.external_model_allowed){if(!this.dependencies.validateModelSelection)throw new AppError('source_unavailable','Approved model selection validator unavailable',503);await this.dependencies.validateModelSelection(input.provider_binding_id!,input.model_id!);}
  return this.fenced(sourceId,()=>this.locked(sourceId,async sql=>{
   const [prior]=await sql<OntologyGrant[]>`SELECT * FROM ontology_collection_grants WHERE source_id=${sourceId}`;
   if((prior?.revision??0)!==input.expected_revision)throw new AppError('revision_conflict','Collection revision changed',409);
   if(prior)await this.stale(sql,sourceId,input.state==='revoked'||incarnation!==source.incarnation);
   const [grant]=await sql<OntologyGrant[]>`INSERT INTO ontology_collection_grants(source_id,revision,state,scope,destination_prefix,content_retention_days,external_model_allowed,provider_binding_id,model_id,audience) VALUES(${sourceId},1,${input.state},${sql.json(input.scope)},${input.destination_prefix},${input.content_retention_days},${input.external_model_allowed},${input.provider_binding_id},${input.model_id},${input.audience}) ON CONFLICT(source_id) DO UPDATE SET revision=ontology_collection_grants.revision+1,state=excluded.state,scope=excluded.scope,destination_prefix=excluded.destination_prefix,content_retention_days=excluded.content_retention_days,external_model_allowed=excluded.external_model_allowed,provider_binding_id=excluded.provider_binding_id,model_id=excluded.model_id,audience=excluded.audience,updated_at=now() RETURNING *`;
   await sql`UPDATE ontology_sources SET incarnation=${incarnation} WHERE id=${sourceId}`;
   const [existingCursor]=await sql`SELECT coverage FROM ontology_cursors WHERE grant_id=${grant!.id}`;
   await sql`INSERT INTO ontology_cursors(grant_id,source_incarnation,poll_revision) VALUES(${grant!.id},${incarnation},${grant!.revision}) ON CONFLICT(grant_id) DO UPDATE SET source_incarnation=excluded.source_incarnation,poll_revision=excluded.poll_revision,poll_reserved_at=NULL,next_poll_at=NULL,last_seq=0,high_water=NULL,"window"='{}',coverage=${sql.json(mergeJson(existingCursor?.coverage,{status:'unavailable',reason:input.state==='revoked'?'collection_revoked':'collection_policy_changed'}))},updated_at=now()`;
   return grant!;
  }));
 }
 async coverage(sourceId:string,p:Principal){await this.owner(p);await this.source(sourceId);const [row]=await this.db.sql`SELECT g.id AS grant_id,g.state,c.last_seq,c.high_water,c."window",c.coverage,c.poll_revision,c.poll_reserved_at,c.next_poll_at,c.poll_lease_until FROM ontology_collection_grants g LEFT JOIN ontology_cursors c ON c.grant_id=g.id WHERE g.source_id=${sourceId}`;return {source_id:sourceId,grant_id:row?.grant_id??null,state:row?.state??'unconfigured',last_seq:row?.last_seq??'0',high_water:row?.high_water??null,window:row?.window??{},coverage:row?.coverage??{status:'unavailable'},polling:{revision:row?.poll_revision??null,reserved_at:row?.poll_reserved_at??null,next_poll_at:row?.next_poll_at??null,lease_until:row?.poll_lease_until??null}};}
 async collect(sourceId:string,p:Principal){await this.owner(p);return this.collectSource(sourceId);}
 async collectActive():Promise<void>{if(this.paused||this.closed)return;const rows=await this.db.sql`SELECT source_id FROM ontology_collection_grants WHERE state='active' ORDER BY source_id`;for(const row of rows){if(this.paused||this.closed)return;await this.collectSource(row.source_id).catch(()=>{});}}
 private collectSource(sourceId:string):Promise<unknown>{
  if(this.closed||this.paused||this.fences.has(sourceId))return Promise.reject(new AppError('collection_paused','Ontology collection is paused',409));
  const prior=this.active.get(sourceId);if(prior)return prior.promise;
  const controller=new AbortController();const promise=Promise.resolve().then(()=>this.runCollection(sourceId,controller.signal)).finally(()=>{if(this.active.get(sourceId)?.controller===controller)this.active.delete(sourceId);});this.active.set(sourceId,{controller,promise});return promise;
 }
 private async reserveExternal(source:Source,grant:OntologyGrant):Promise<{receipt:Record<string,unknown>}|{id:string}>{
  return this.locked(source.id,async sql=>{
   const [current]=await sql`SELECT revision,state FROM ontology_collection_grants WHERE id=${grant.id}`;
   if(!current||current.state!=='active'||current.revision!==grant.revision)throw new AppError('revision_conflict','Collection authority changed before reservation',409);
   const [cursor]=await sql`SELECT *,next_poll_at>now() AS scheduled,poll_lease_until>now() AS leased FROM ontology_cursors WHERE grant_id=${grant.id} FOR UPDATE`;
   if(!cursor||cursor.poll_revision!==grant.revision||cursor.source_incarnation!==source.incarnation)throw new AppError('revision_conflict','Collection schedule revision or incarnation changed',409);
   if(cursor.scheduled||cursor.leased)return {receipt:{source_id:source.id,grant_revision:grant.revision,inserted:0,status:'scheduled',scheduled:true,throttled:true,reason:cursor.leased?'collection_in_progress':'minimum_poll_interval',next_poll_at:cursor.next_poll_at,lease_until:cursor.poll_lease_until}};
   const id=randomUUID();
   await sql`UPDATE ontology_cursors SET poll_reserved_at=now(),next_poll_at=${secondsFromNow(EXTERNAL_POLL_INTERVAL_SECONDS)},poll_lease_id=${id},poll_lease_revision=${grant.revision},poll_lease_until=${secondsFromNow(EXTERNAL_POLL_LEASE_SECONDS)} WHERE grant_id=${grant.id} AND poll_revision=${grant.revision}`;
   return {id};
  });
 }
 private externalPoll(grant:OntologyGrant,id:string,signal:AbortSignal):ExternalPoll{
  const controller=new AbortController(),pending=new Set<Promise<unknown>>();
  const combined=AbortSignal.any([signal,controller.signal,AbortSignal.timeout(EXTERNAL_COLLECTION_DEADLINE_MS)]);
  let renewing=false;
  const timer=setInterval(()=>{
   if(renewing)return;renewing=true;
   // Keep the reservation while an abort-ignoring transport settles, even after policy revocation.
   void this.db.sql`UPDATE ontology_cursors SET poll_lease_until=${secondsFromNow(EXTERNAL_POLL_LEASE_SECONDS)} WHERE grant_id=${grant.id} AND poll_lease_id=${id} AND poll_lease_until>now() RETURNING grant_id`.then(rows=>{if(!rows.length)controller.abort(new AppError('revision_conflict','External collection lease expired',409));},()=>controller.abort(new AppError('source_unavailable','External collection lease unavailable',503))).finally(()=>{renewing=false;});
  },10_000);timer.unref();
  const release=async()=>{clearInterval(timer);await this.db.sql`UPDATE ontology_cursors SET poll_lease_id=NULL,poll_lease_revision=NULL,poll_lease_until=NULL WHERE grant_id=${grant.id} AND poll_lease_id=${id}`;};
  return {id,pending,signal:combined,finish:async()=>{
   if(pending.size){void Promise.allSettled([...pending]).then(release).catch(()=>{});return;}
   await release();
  }};
 }
 private async runCollection(sourceId:string,signal:AbortSignal){
  const source=await this.source(sourceId),[grant]=await this.db.sql<OntologyGrant[]>`SELECT * FROM ontology_collection_grants WHERE source_id=${sourceId}`;
  if(!grant||grant.state!=='active')throw new AppError('collection_paused','An active collection grant is required',409);
  const scope=grant.scope;if(!scope.evidence_kinds.length||(!scope.agent_ids.length&&!scope.session_ids.length))throw new AppError('collection_paused','Empty collection scope denies all',409);
  signal.throwIfAborted();
  let poll:ExternalPoll|undefined;
  if(source.kind==='external'){
   const reservation=await this.reserveExternal(source,grant);if('receipt' in reservation)return reservation.receipt;
   poll=this.externalPoll(grant,reservation.id,signal);signal=poll.signal;
  }
  try{return await this.runReservedCollection(source,grant,signal,poll);}finally{await poll?.finish();}
 }
 private async runReservedCollection(source:Source,grant:OntologyGrant,signal:AbortSignal,poll?:ExternalPoll){
  const sourceId=source.id,scope=grant.scope;
  signal.throwIfAborted();
  let batch:Batch,cursorToken:string|null=null;
  try{
   if(await this.abortable(this.identity(source.kind,source.native_id,true),signal)!==source.incarnation)throw new AppError('source_replaced','Source incarnation changed',409);
   const [cursor]=await this.db.sql`SELECT * FROM ontology_cursors WHERE grant_id=${grant.id}`;
   cursorToken=payloadHash({last_seq:String(cursor?.last_seq??'0'),high_water:cursor?.high_water===null?null:String(cursor?.high_water??'0'),window:cursor?.window??{}});
   batch=source.kind==='external'?await this.externalBatch(source,grant,cursor?.window??{},signal,poll!):source.kind==='knowledge'?await this.knowledgeBatch(source,grant,signal):await this.eventBatch(source,grant,String(cursor?.last_seq??'0'),cursor?.high_water===null?null:String(cursor?.high_water??'0'),signal);
   signal.throwIfAborted();
   if(await this.abortable(this.identity(source.kind,source.native_id,true),signal)!==source.incarnation)throw new AppError('source_replaced','Source incarnation changed',409);
  }catch(error){
   signal.throwIfAborted();
   if(error instanceof AppError&&error.code==='source_replaced'){await this.fenced(sourceId,()=>this.locked(sourceId,async sql=>{const changed=await sql`UPDATE ontology_collection_grants SET state='paused',revision=revision+1,updated_at=now() WHERE id=${grant.id} AND revision=${grant.revision} RETURNING id`;if(changed.length)await this.stale(sql,sourceId,true);}),false);throw error;}
   batch={items:[],coverage:{status:'unavailable',reason:'source_read_failed'}};
  }
  return this.locked(sourceId,async sql=>{
   signal.throwIfAborted();const [current]=await sql<OntologyGrant[]>`SELECT * FROM ontology_collection_grants WHERE id=${grant.id}`;
   if(this.paused||this.closed||this.fences.has(sourceId)||!current||current.state!=='active'||current.revision!==grant.revision)throw new AppError('revision_conflict','Collection authority changed before commit',409);
   const [cursor]=await sql`SELECT *,poll_lease_until>now() AS poll_leased FROM ontology_cursors WHERE grant_id=${grant.id}`;
   if(poll&&(cursor?.poll_lease_id!==poll.id||cursor.poll_lease_revision!==grant.revision||!cursor.poll_leased))throw new AppError('revision_conflict','External collection reservation changed before commit',409);
   if(cursorToken!==null&&cursorToken!==payloadHash({last_seq:String(cursor?.last_seq??'0'),high_water:cursor?.high_water===null?null:String(cursor?.high_water??'0'),window:cursor?.window??{}}))throw new AppError('revision_conflict','Collection cursor advanced before commit',409);
   let inserted=0;
   for(const item of batch.items){
    if(!scope.evidence_kinds.includes(item.kind as Scope['evidence_kinds'][number]))continue;
    const normalized=item.text===null?{content:null,state:'available' as const}:normalizeOntologyText(item.text);
    const content=normalized.content,state=normalized.state;
    const metadata={...item.metadata,locator:'ontology:'+source.id+':'+item.source_key,...('reason' in normalized?{quarantine_reason:normalized.reason}:{})};
    const normalizedHash=createHash('sha256').update(content??(state==='quarantined'?'quarantined':JSON.stringify(metadata))).digest('hex');
    const [observation]=await sql`INSERT INTO ontology_observations(source_id,grant_id,grant_revision,source_key,source_incarnation,kind,actor,normalized_sha256,content,metadata,state,observed_at,expires_at) VALUES(${sourceId},${grant.id},${grant.revision},${item.source_key},${source.incarnation},${item.kind},${item.actor},${normalizedHash},${content},${sql.json(z.json().parse(metadata))},${state},${item.observed_at},${new Date(Date.now()+grant.content_retention_days*86400000)}) ON CONFLICT(grant_id,grant_revision,source_incarnation,source_key,normalized_sha256) DO NOTHING RETURNING id`;
    if(observation){inserted++;if(state==='available'&&content)await sql`INSERT INTO ontology_jobs(observation_id,extractor_version,policy_hash) VALUES(${observation.id},${ONTOLOGY_EXTRACTOR_VERSION},${ontologyPolicyHash(grant)}) ON CONFLICT DO NOTHING`;}
   }
   await sql`UPDATE ontology_cursors SET last_seq=coalesce(${batch.last_seq??null}::bigint,last_seq),high_water=coalesce(${batch.high_water??null}::bigint,high_water),"window"=coalesce(${batch.window?sql.json(z.json().parse(batch.window)):null}::jsonb,"window"),coverage=${sql.json(mergeJson(cursor?.coverage,z.json().parse(batch.coverage) as Record<string,unknown>))},updated_at=now() WHERE grant_id=${grant.id}`;
   return {source_id:sourceId,grant_revision:grant.revision,inserted,...batch.coverage};
  });
 }
 private matches(scope:Scope,agentId:unknown,sessionId:unknown):boolean{return (!scope.agent_ids.length||scope.agent_ids.includes(String(agentId)))&&(!scope.session_ids.length||scope.session_ids.includes(String(sessionId)));}
 private async eventBatch(source:Source,grant:OntologyGrant,lastSeq:string,previousWater:string|null,signal:AbortSignal):Promise<Batch>{
  const [counter]=await this.db.sql`SELECT value FROM event_counter WHERE singleton`;const water=previousWater&&BigInt(previousWater)>BigInt(lastSeq)?previousWater:String(counter!.value);
  const rows=await this.db.sql`SELECT e.*, (SELECT m.content->>'text' FROM messages m WHERE m.event_seq=e.seq AND m.role='user' AND m.is_final ORDER BY m.id LIMIT 1) AS user_text FROM events e WHERE e.seq>${lastSeq}::bigint AND e.seq<=${water}::bigint ORDER BY e.seq LIMIT 250`;
  const items:Observation[]=[];let skipped=0;
  for(const event of rows){signal.throwIfAborted();const p=event.payload as Record<string,unknown>,at=new Date(event.created_at),seq=String(event.seq),metadata:Record<string,unknown>={event_seq:seq,agent_id:event.agent_id,session_id:event.session_id,run_id:event.run_id,sandbox_id:event.sandbox_id,generation:event.generation,source_seq:event.source_seq===null?null:String(event.source_seq),dependency_key:event.run_id?'run:'+event.run_id:'event:'+seq,independent_support:false};
   if(source.kind==='control'){
    if(event.type!=='standalone.control_activity'||p.connectionId!==source.native_id||!this.matches(grant.scope,null,p.connectionId))continue;
    const phase=typeof p.phase==='string'&&['started','completed','applied','dispatched','rejected','expired','uncertain','failed','cancelled'].includes(p.phase)?p.phase:'uncertain';
    if(!z.uuid().safeParse(p.activityId).success||!['agent_os_shell','agent_os_resources','agent_os_screen','agent_os_macos_vm'].includes(String(p.tool)))continue;
    items.push({source_key:'activity:'+p.activityId+':'+phase+':'+seq,kind:'control_activity',actor:'control',text:'Control activity '+p.tool+' phase '+phase+'. No command arguments or execution result were collected.',metadata:{...metadata,session_id:source.native_id,activity_id:p.activityId,tool:p.tool,outcome:phase,complete:false,dependency_key:'control:'+source.native_id+':'+p.activityId},observed_at:at});continue;
   }
   if(event.agent_id!==source.native_id||!this.matches(grant.scope,event.agent_id,event.session_id))continue;
   if(event.type==='message.delta'||event.type==='runner.run.state'||/thinking|reasoning|checkpoint/.test(event.type)){skipped++;continue;}
   if(typeof event.user_text==='string')items.push({source_key:'user:'+seq,kind:'pi_message',actor:'user',text:event.user_text,metadata:{...metadata,complete:true},observed_at:at});
   if(event.type==='message.final'||event.type==='message.interim'||event.type==='message.user'){
    const text=typeof p.text==='string'?p.text:typeof p.content==='string'?p.content:typeof p.message==='string'?p.message:null;
    if(text!==null)items.push({source_key:'event:'+seq,kind:'pi_message',actor:event.type==='message.user'?'user':'assistant',text,metadata:{...metadata,complete:true},observed_at:at});else skipped++;
   }else if(event.type==='run.created'||event.type==='run.queued'){
    // runs.input is never joined: that would duplicate the durable user-message projection.
    skipped++;
   }else if(event.type==='tool.start'||event.type==='tool.result'||event.type==='run.state'){
    const state=event.type==='tool.start'?'started':typeof p.state==='string'&&Object.hasOwn(outcomeNames,p.state)?p.state:typeof p.isError==='boolean'?(p.isError?'failed':'succeeded'):'uncertain';
    const name=typeof p.name==='string'&&/^[a-zA-Z0-9_.:-]{1,100}$/.test(p.name)?p.name:'unidentified_tool';
    const terminal=event.type==='run.state'&&['succeeded','failed','cancelled','interrupted'].includes(state);
    const result=z.object({exitCode:z.number().int().min(-2147483648).max(2147483647).optional(),exit_code:z.number().int().min(-2147483648).max(2147483647).optional()}).safeParse(p.result),exitCode=result.success?result.data.exitCode??result.data.exit_code:null;
    items.push({source_key:'event:'+seq,kind:'pi_tool',actor:'tool',text:event.type==='run.state'?(terminal?'Control committed terminal run state ':'Observed run state ')+state+'. This observation alone does not establish process quiescence.':'Observed tool '+name+' outcome '+state+'.'+(exitCode!==null&&exitCode!==undefined?' Observed exit code '+exitCode+'.':'')+' Tool arguments and unrestricted output are excluded.',metadata:{...metadata,outcome:state,...exitCode!==null&&exitCode!==undefined?{exit_code:exitCode}:{},complete:terminal,authority:terminal?'control_terminal_state':event.type==='run.state'?'run_lifecycle':'tool_observation'},observed_at:at});
   }else if(event.type==='artifact.created'||event.type==='artifact.stored'||event.type==='artifact'){
    const artifacts=await this.db.sql`SELECT * FROM artifacts WHERE event_seq=${event.seq}`;
    for(const artifact of artifacts)items.push(await this.artifactObservation(artifact,seq,metadata,at));
   }else skipped++;
  }
  const next=rows.length?String(rows[rows.length-1]!.seq):water;
  return {items,last_seq:next,high_water:water,coverage:{status:BigInt(next)>=BigInt(water)?'complete':'partial',adapter:'committed-event-counter-v1',high_water:water,last_seq:next,excluded:skipped,independent_support:false}};
 }
 private async artifactObservation(value:unknown,seq:string,metadata:Record<string,unknown>,at:Date):Promise<Observation>{
  const artifact=ArtifactSchema.parse(value);
  const mediaType=typeof artifact.media_type==='string'&&/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(artifact.media_type)?artifact.media_type:'application/octet-stream';
  const safe={...metadata,artifact_id:artifact.id,sha256:artifact.sha256,media_type:mediaType,size_bytes:String(artifact.size_bytes),content_mode:'metadata_only'};
  let text='Artifact '+artifact.id+' SHA-256 '+artifact.sha256+' media type '+mediaType+' size '+artifact.size_bytes+' bytes. Metadata observation only.';
  // Text content requires a separate application-owned opt-in; artifactRoot alone is metadata-only.
  if(this.dependencies.artifactTextAllowed===true&&this.dependencies.artifactRoot&&artifact.state==='stored'&&['text/plain','text/markdown'].includes(artifact.media_type)&&BigInt(artifact.size_bytes)<=65536n&&artifact.storage_path){
   try{
    const root=await realpath(this.dependencies.artifactRoot),path=resolve(artifact.storage_path);
    if(path.startsWith(root+sep)&&await realpath(path)===path){const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const stat=await file.stat();if(stat.isFile()&&stat.size===Number(artifact.size_bytes)&&stat.size<=65536){const bytes=await file.readFile();if(hash(bytes)===artifact.sha256){text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);safe.content_mode='verified_text';}}}finally{await file.close();}}
   }catch{safe.content_mode='metadata_only';}
  }
  return {source_key:'artifact:'+artifact.id+':'+seq,kind:'artifact',actor:'artifact',text,metadata:safe,observed_at:at};
 }
 private async externalBatch(source:Source,grant:OntologyGrant,previous:Record<string,unknown>,signal:AbortSignal,poll:ExternalPoll):Promise<Batch>{
  if(!this.dependencies.external)throw new AppError('source_unavailable','External source reader unavailable',503);
  const items:Observation[]=[],windows:Record<string,unknown>={};let gap=false,unsupported=0,suppressed=0,observed=0;
  for(const session of grant.scope.session_ids){
   signal.throwIfAborted();
   const [authority]=await this.db.sql`SELECT c.grant_id FROM ontology_cursors c JOIN ontology_collection_grants g ON g.id=c.grant_id WHERE g.id=${grant.id} AND g.state='active' AND g.revision=${grant.revision} AND c.poll_revision=${grant.revision} AND c.poll_lease_id=${poll.id} AND c.poll_lease_revision=${grant.revision} AND c.poll_lease_until>now()`;
   signal.throwIfAborted();if(!authority)throw new AppError('revision_conflict','Collection authority changed before external dispatch',409);
   await this.assertEvidenceCurrent(source.id,source.incarnation,signal);
   const work=this.dependencies.external.history(source.native_id,{session,limit:100},signal);poll.pending.add(work);
   void work.then(()=>poll.pending.delete(work),()=>poll.pending.delete(work));
   const result=await this.abortable(work,signal);signal.throwIfAborted();
   if(result.session!==session)throw new AppError('source_replaced','External session identity changed',409);
   const windowId=randomUUID(),fingerprints:string[]=[],previousWindow=z.object({fingerprints:z.array(z.string())}).safeParse(previous[session]),old=previousWindow.success?previousWindow.data.fingerprints:[];
   const overlapCounts=new Map<string,number>();for(const fingerprint of old)overlapCounts.set(fingerprint,(overlapCounts.get(fingerprint)??0)+1);
   for(let index=0;index<Math.min(result.items.length,100);index++){
    const item=result.items[index]!;if(!['user','assistant','tool'].includes(item.role)){unsupported++;continue;}
    const normalized=normalizeOntologyText(item.text),fingerprint=hash(item.role+'\0'+(normalized.content??'quarantined'));fingerprints.push(fingerprint);
    observed++;const remaining=overlapCounts.get(fingerprint)??0;
    if(remaining>0){overlapCounts.set(fingerprint,remaining-1);suppressed++;continue;}
    // Adapter IDs are page-local. Only new multiset occurrences get observation-local keys.
    items.push({source_key:'window:'+windowId+':'+index,kind:'external_message',actor:item.role,text:item.text,metadata:{session_id:session,window_id:windowId,window_index:index,dependency_key:'external:'+source.id+':'+hash(session),independent_support:false,completeness:'bounded_window',stable_native_id:false},observed_at:new Date()});
   }
   const overlap=old.length>0&&fingerprints.some(value=>old.includes(value)),classification=!previousWindow.success?'initial':overlap||(!old.length&&!fingerprints.length)?'overlap':'gap';if(classification==='gap')gap=true;
   windows[session]={window_id:windowId,fingerprints,classification,truncated:result.truncated||result.items.length>100,complete:false};
  }
  return {items,window:windows,coverage:{status:'partial',adapter:'bounded-observation-window-v1',gap,windows:grant.scope.session_ids.length,observed,suppressed,unsupported,extraction_suppressed:suppressed,stable_native_id:false,complete_history:false,independent_support:false}};
 }
 private async knowledgeBatch(source:Source,grant:OntologyGrant,signal:AbortSignal):Promise<Batch>{
  const [vault]=await this.db.sql`SELECT root_path,state FROM knowledge_vaults WHERE id=${source.native_id}`;if(!vault||vault.state!=='ready')throw new AppError('source_unavailable','Knowledge vault unavailable',503);
  const root=await safeRoot(vault.root_path),items:Observation[]=[];let unavailable=0;
  for(const recordId of grant.scope.session_ids){
   signal.throwIfAborted();const rows=await this.db.sql`SELECT n.* FROM knowledge_nodes n WHERE n.vault_id=${source.native_id} AND n.record_id=${recordId} AND n.active AND n.present AND n.is_current_head AND n.lineage_state='ready' AND NOT EXISTS(SELECT 1 FROM ontology_candidates c WHERE c.record_id::text=n.record_id) AND NOT EXISTS(SELECT 1 FROM knowledge_operations o WHERE o.vault_id=n.vault_id AND (o.record_id::text=n.record_id OR o.path=n.path) AND (json_type(o.payload,'$.ontology') IS NOT NULL OR json_type(o.payload,'$.ontology_vocabulary') IS NOT NULL OR json_type(o.payload,'$.replacement.ontology') IS NOT NULL OR json_type(o.payload,'$.replacement.ontology_vocabulary') IS NOT NULL))`;
   if(rows.length!==1){unavailable++;continue;}const row=rows[0]!;
   const path=await safePath(root,row.path),file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);let bytes:Buffer;
   try{const stat=await file.stat();if(!stat.isFile()||stat.size>65536){unavailable++;continue;}bytes=await file.readFile();}finally{await file.close();}
   if(bytes.length>65536||hash(bytes)!==row.source_revision||await realpath(path)!==path){unavailable++;continue;}
   const parsed=parseSource(row.path,bytes,source.native_id);if(parsed.properties.aos_ontology!==undefined||parsed.properties.aos_ontology_vocabulary!==undefined){unavailable++;continue;}
   items.push({source_key:'knowledge:'+hash(row.record_id)+':'+row.source_revision,kind:'knowledge',actor:'knowledge',text:parsed.body,metadata:{session_id:recordId,record_id:recordId,record_revision:row.source_revision,knowledge_record_id:row.record_id,knowledge_revision:row.source_revision,knowledge_path:row.path,dependency_key:'knowledge:'+recordId,complete:true},observed_at:new Date()});
  }
  return {items,coverage:{status:unavailable?'partial':'complete',unavailable,requested:grant.scope.session_ids.length,adapter:'explicit-current-record-v1'}};
 }
 async invalidateNative(kind:'external'|'control',nativeId:string):Promise<void>{const rows=await this.db.sql`SELECT id FROM ontology_sources WHERE kind=${kind} AND native_id=${nativeId}`;for(const row of rows)await this.fenced(row.id,()=>this.locked(row.id,async sql=>{await sql`UPDATE ontology_collection_grants SET state='revoked',revision=revision+1,updated_at=now() WHERE source_id=${row.id}`;await this.stale(sql,row.id,true);}));}
 async invalidateExpired():Promise<void>{
  const sources=await this.db.sql`SELECT DISTINCT source_id FROM ontology_observations WHERE expires_at<=now() AND state IN ('available','quarantined') ORDER BY source_id`;
  for(const source of sources)await this.fenced(source.source_id,()=>this.locked(source.source_id,async sql=>{
   const expired=await sql`UPDATE ontology_observations SET content=NULL,state='expired' WHERE source_id=${source.source_id} AND expires_at<=now() AND state IN ('available','quarantined') RETURNING id`;
   if(!expired.length)return;
   const ids=expired.map(row=>row.id);
   await sql`UPDATE ontology_jobs SET state='cancelled',lease_until=NULL,error_code='evidence_expired',updated_at=now() WHERE observation_id IN ${sql(ids)} AND state IN ('queued','running')`;
   await this.redactCandidates(sql,source.source_id,ids);
  }));
 }
 async pause():Promise<void>{this.paused=true;const collections=[...this.active.values()];for(const collection of collections)collection.controller.abort(new AppError('collection_paused','Ontology collection paused',409));await Promise.allSettled(collections.map(collection=>collection.promise));}
 async resume():Promise<void>{if(this.closed)throw new AppError('service_closed','Ontology sources are closed',409);this.paused=false;}
 async close():Promise<void>{this.closed=true;await this.pause();}
}
