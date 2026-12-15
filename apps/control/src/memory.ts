import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, MemoryAdd, MemorySearch, MemoryUpdate, MemoryDelete, SourceRef, type Principal } from '@agent-os/contracts';
import { payloadHash, requirePermission } from '@agent-os/contracts/security';
import { OwnerMemoryOverview, type OwnerMemoryItem } from '@agent-os/contracts/memory-view';
import { currentAgentPrincipal, type Database, type Sql } from '@agent-os/db';
import type { AppConfig, PrivateStore } from './config.ts';
import type { AuthService } from './auth.ts';
import { mem0ProviderSecret, Mem0Configuration } from './mem0-setup.ts';

const namespace='agent-os:shared';
const Metadata=z.object({aos_operation_id:z.uuid(),aos_created_by:z.string().min(1),aos_revision_operation_id:z.uuid().optional(),aos_session_id:z.uuid().optional(),aos_run_id:z.uuid().optional()}).passthrough();
const UpstreamMemory=z.object({id:z.string().min(1),memory:z.string(),user_id:z.string(),metadata:Metadata,score:z.number().optional()}).passthrough();
type MemoryItem=z.infer<typeof UpstreamMemory>;
const List=z.object({results:z.array(z.unknown())}).passthrough();
const AddResult=z.object({results:z.array(z.object({id:z.string(),event:z.string()}).passthrough())}).passthrough();
const Id=z.object({id:z.string().min(1).max(1000)}).strict();
const OperationId=z.object({id:z.uuid()}).strict();
type Operation={id:string;principal_id:string;idempotency_key:string;payload_hash:string;kind:'add'|'update'|'delete';memory_id:string|null;expected_revision:string|null;text:string|null;created_by:string;source_session_id:string|null;source_run_id:string|null;state:string;result:unknown;error:unknown};
const operationView=(operation:Operation)=>({operation_id:operation.id,state:operation.state,result:operation.result,error:operation.error});
const revision=(item:MemoryItem)=>payloadHash({id:item.id,text:item.memory,scope:item.user_id,aos_operation_id:item.metadata.aos_operation_id});
const json=(sql:Sql,value:unknown)=>sql.json(z.json().parse(value));
class Mem0ResponseError extends AppError {
 constructor(readonly upstreamStatus:number){super('memory_unavailable','Shared memory upstream rejected the request',503,false,{upstream_status:upstreamStatus});}
}

export class MemoryService {
 constructor(readonly db:Database,readonly config:AppConfig,readonly store:PrivateStore){
  const url=new URL(config.mem0Url);if(url.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(url.hostname)||url.username||url.password||url.pathname!=='/')throw new AppError('invalid_input','Mem0 must use a private loopback HTTP origin');
 }
 private async principal(p:Principal,permission:string,sql:Sql=this.db.sql):Promise<Principal>{
  if(p.kind==='agent'){
   if(!p.agentId||!p.runId||p.leaseEpoch===undefined)throw new AppError('forbidden','Active internal agent execution required',403);
   p=await currentAgentPrincipal(sql,p.agentId,p.runId,p.leaseEpoch);
  }else if(p.kind!=='owner')throw new AppError('forbidden','Shared memory is internal only',403);
  requirePermission(p,permission);return p;
 }
 private async request(path:string,method='GET',body?:unknown,beforeDispatch?:()=>Promise<unknown>,onDispatch?:()=>void):Promise<unknown>{
  if(!(await this.store.get(mem0ProviderSecret))?.trim())throw new AppError('provider_not_configured','Shared memory requires an owner-configured OpenAI key',503);
  const key=await this.store.get('mem0-api-key');if(!key)throw new AppError('memory_unavailable','Mem0 control credential is not configured; run setup',503);
  const url=new URL(path,this.config.mem0Url),init:RequestInit={method,redirect:'error',signal:AbortSignal.timeout(120000),headers:{'x-api-key':key,...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)};
  await beforeDispatch?.();
  let response:Response;
  // Once fetch is invoked, transport errors cannot prove that no upstream effect occurred.
  onDispatch?.();
  try{response=await fetch(url,init);}catch{throw new AppError('memory_unavailable','Shared memory request outcome is unknown',503,false);}
  if(!response.ok)throw new Mem0ResponseError(response.status);
  try{return await response.json();}catch{throw new AppError('memory_unavailable','Shared memory returned an invalid response',503,false);}
 }
 private async locks<T>(sql:Sql,keys:string[],fn:()=>Promise<T>):Promise<T>{
  const acquired:string[]=[];
  // Every operation acquires its operation lock before any memory-ID lock. ADD discovers IDs
  // after dispatch and takes those locks one at a time, on the same reserved connection.
  const ordered=[...new Set(keys)].sort((a,b)=>Number(a.startsWith('memory:id:'))-Number(b.startsWith('memory:id:'))||a.localeCompare(b));
  try{for(const key of ordered){await sql`SELECT pg_advisory_lock(hashtextextended(${key},431008))`;acquired.push(key);}return await fn();}
  finally{for(const key of acquired.reverse())await sql`SELECT pg_advisory_unlock(hashtextextended(${key},431008))`;}
 }
 private async locked<T>(keys:string[],fn:(sql:Sql)=>Promise<T>):Promise<T>{
  const reserved=await this.db.sql.reserve();const sql=reserved as unknown as Sql;
  try{return await this.locks(sql,keys,()=>fn(sql));}finally{reserved.release();}
 }
 private async upstreamMemory(id:string):Promise<MemoryItem|null>{
  const raw=await this.request('/memories/'+encodeURIComponent(id));if(raw===null)return null;
  const result=UpstreamMemory.safeParse(raw);if(!result.success||result.data.id!==id||result.data.user_id!==namespace)return null;return result.data;
 }
 private metadata(operation:Operation){return {aos_operation_id:operation.id,aos_created_by:operation.created_by,...(operation.source_session_id?{aos_session_id:operation.source_session_id}:{}),...(operation.source_run_id?{aos_run_id:operation.source_run_id}:{})};}
 private async reserve(sql:Sql,p:Principal,kind:'add'|'update'|'delete',input:{idempotency_key:string;text?:string;memory_id?:string;expected_revision?:string}):Promise<{operation:Operation;fresh:boolean}>{
  const hash=payloadHash({kind,...input});
  const [existing]=await sql<Operation[]>`SELECT * FROM memory_operations WHERE principal_id=${p.id} AND idempotency_key=${input.idempotency_key}`;
  if(existing){if(existing.payload_hash!==hash)throw new AppError('idempotency_conflict','Memory idempotency key has a different payload',409);return {operation:existing,fresh:false};}
  const [operation]=await sql<Operation[]>`INSERT INTO memory_operations(id,principal_id,idempotency_key,payload_hash,kind,memory_id,expected_revision,text,created_by,source_session_id,source_run_id) VALUES(${randomUUID()},${p.id},${input.idempotency_key},${hash},${kind},${input.memory_id??null},${input.expected_revision??null},${input.text??null},${p.id},${p.sessionId??null},${p.runId??null}) RETURNING *`;
  return {operation:operation!,fresh:true};
 }
 private async state(sql:Sql,operation:Operation,state:string,result?:unknown,error?:unknown):Promise<Operation>{
  const [updated]=await sql<Operation[]>`UPDATE memory_operations SET state=${state},result=CASE WHEN ${result!==undefined} THEN ${result===undefined?null:json(sql,result)} ELSE result END,error=${error===undefined?null:json(sql,error)},updated_at=now(),completed_at=CASE WHEN ${['recorded','failed'].includes(state)} THEN now() ELSE NULL END WHERE id=${operation.id} RETURNING *`;return updated!;
 }
 private async failed(sql:Sql,operation:Operation,error:unknown,dispatched:boolean,acknowledged:boolean):Promise<boolean>{
  const definite=!dispatched||(!acknowledged&&error instanceof Mem0ResponseError&&[400,401,403,404,422,429].includes(error.upstreamStatus));
  await this.state(sql,operation,definite?'failed':'uncertain',undefined,{code:error instanceof AppError?error.code:'memory_unavailable',outcome:!dispatched?'not_dispatched':definite?'rejected':'unknown'});
  return definite;
 }
 private async ref(sql:Sql,item:MemoryItem):Promise<{memory_id:string;text:string;revision:string;created_by:string;source_refs:z.infer<typeof SourceRef>[]} | null>{
  const [origin]=await sql<Operation[]>`SELECT * FROM memory_operations WHERE id=${item.metadata.aos_operation_id} AND kind='add' AND namespace=${namespace}`;
  if(!origin||origin.created_by!==item.metadata.aos_created_by||origin.source_session_id!==(item.metadata.aos_session_id??null)||origin.source_run_id!==(item.metadata.aos_run_id??null))return null;
  const hash=revision(item);const [existing]=await sql`SELECT * FROM memory_refs WHERE memory_id=${item.id}`;
  if(existing){
   if(existing.state!=='active')return null;
   if(existing.revision!==hash){await sql`UPDATE memory_refs SET state='conflicted',updated_at=now() WHERE memory_id=${item.id}`;return null;}
  }else{
   const sources=origin.source_run_id?[{kind:'run',run_id:origin.source_run_id}]:[];
   await sql`INSERT INTO memory_refs(memory_id,operation_id,namespace,created_by,source_session_id,source_run_id,revision,text,source_refs,upstream_metadata) VALUES(${item.id},${origin.id},${namespace},${origin.created_by},${origin.source_session_id},${origin.source_run_id},${hash},${item.memory},${json(sql,sources)},${json(sql,item.metadata)}) ON CONFLICT(memory_id) DO NOTHING`;
  }
  const source_refs:z.infer<typeof SourceRef>[]=origin.source_run_id?[{kind:'run',run_id:origin.source_run_id}]:[];
  return {memory_id:item.id,text:item.memory,revision:hash,created_by:origin.created_by,source_refs};
 }
 private async addReference(sql:Sql,operation:Operation,id:string){
  return this.locks(sql,['memory:id:'+id],async()=>{
   const item=await this.upstreamMemory(id);
   return item?.metadata.aos_operation_id===operation.id?this.ref(sql,item):null;
  });
 }
 async add(principal:Principal,raw:unknown):Promise<unknown>{
  const input=MemoryAdd.parse(raw),p=await this.principal(principal,'memory:add');
  return this.locked(['memory:op:'+p.id+':'+input.idempotency_key],async sql=>{
   const {operation,fresh}=await this.reserve(sql,p,'add',input);
   if(!fresh)return operationView(await this.recover(sql,operation));
   await this.state(sql,operation,'publishing');
   let dispatched=false,acknowledged=false;
   try{
    const result=await this.request('/memories','POST',{messages:[{role:'user',content:input.text}],user_id:namespace,metadata:this.metadata(operation)},()=>this.principal(p,'memory:add',sql),()=>{dispatched=true;});
    acknowledged=true;
    const parsed=AddResult.parse(result);
    await this.state(sql,operation,'publishing',{upstream_acknowledged:result});
    for(const event of parsed.results){
     await sql`INSERT INTO memory_events(operation_id,memory_id,upstream_event,payload) VALUES(${operation.id},${event.id},${event.event},${json(sql,event)})`;
     if(!await this.addReference(sql,operation,event.id))throw new AppError('memory_unavailable','Mem0 extraction result provenance could not be verified',503);
    }
    return operationView(await this.state(sql,operation,'recorded',result));
   }catch(error){await this.failed(sql,operation,error,dispatched,acknowledged);throw error;}
  });
 }
 private async recover(sql:Sql,operation:Operation):Promise<Operation>{
  if(['recorded','failed'].includes(operation.state))return operation;
  if(operation.kind!=='add'){
   if(!operation.memory_id)return operation;
   const item=await this.upstreamMemory(operation.memory_id);
   if(operation.kind==='delete'){
    const [ack]=await sql`SELECT id FROM memory_events WHERE operation_id=${operation.id} AND memory_id=${operation.memory_id} AND upstream_event='DELETE' LIMIT 1`;
    if(!item&&ack){await sql`UPDATE memory_refs SET state='deleted',deleted_at=coalesce(deleted_at,now()),updated_at=now() WHERE memory_id=${operation.memory_id}`;return this.state(sql,operation,'recorded',{memory_id:operation.memory_id,deleted:true,revision:operation.expected_revision,recovered:true});}
    // Absence alone does not establish who deleted it; never claim an unacknowledged deletion succeeded.
    return this.state(sql,operation,'uncertain',undefined,{code:'memory_unavailable',outcome:item?'not_confirmed':'absent_without_acknowledgement'});
   }
   if(item?.metadata.aos_revision_operation_id===operation.id&&item.memory===operation.text){
    await sql`UPDATE memory_refs SET revision=${revision(item)},text=${item.memory},upstream_metadata=${json(sql,item.metadata)},state='active',updated_at=now() WHERE memory_id=${item.id} AND state<>'deleted'`;
    return this.state(sql,operation,'recorded',{memory_id:item.id,text:item.memory,revision:revision(item),recovered:true});
   }
   return this.state(sql,operation,'uncertain',undefined,{code:'memory_unavailable',outcome:'not_confirmed'});
  }
  const acknowledged=z.object({upstream_acknowledged:AddResult}).safeParse(operation.result);
  if(acknowledged.success){
   for(const event of acknowledged.data.upstream_acknowledged.results){
    if(!await this.addReference(sql,operation,event.id))return this.state(sql,operation,'uncertain',undefined,{code:'memory_unavailable',outcome:'acknowledged_result_changed'});
    await sql`INSERT INTO memory_events(operation_id,memory_id,upstream_event,payload) SELECT ${operation.id},${event.id},${event.event},${json(sql,event)} WHERE NOT EXISTS(SELECT 1 FROM memory_events WHERE operation_id=${operation.id} AND memory_id=${event.id} AND upstream_event=${event.event})`;
   }
   return this.state(sql,operation,'recorded',acknowledged.data.upstream_acknowledged);
  }
  const listed=List.parse(await this.request('/memories?user_id='+encodeURIComponent(namespace)+'&top_k=1000&show_expired=true'));
  const recovered:unknown[]=[];
  for(const raw of listed.results){const parsed=UpstreamMemory.safeParse(raw);if(!parsed.success||parsed.data.user_id!==namespace||parsed.data.metadata.aos_operation_id!==operation.id)continue;const memory=await this.addReference(sql,operation,parsed.data.id);if(memory){recovered.push(memory);await sql`INSERT INTO memory_events(operation_id,memory_id,upstream_event,payload) SELECT ${operation.id},${memory.memory_id},'ADD',${json(sql,{...memory,recovered:true})} WHERE NOT EXISTS(SELECT 1 FROM memory_events WHERE operation_id=${operation.id} AND memory_id=${memory.memory_id} AND upstream_event='ADD')`;}}
  // An interrupted ADD may have persisted only part of a batch. Recovered IDs are evidence, not proof of completion.
  return this.state(sql,operation,'uncertain',{recovered_memories:recovered,recovery_listing_limit:1000,recovery_listing_capped:listed.results.length===1000},{code:'memory_unavailable',outcome:'upstream_completion_unconfirmed'});
 }
 async search(principal:Principal,raw:unknown):Promise<unknown>{
  const input=MemorySearch.parse(raw);await this.principal(principal,'memory:search');
  const response=List.parse(await this.request('/search','POST',{query:input.query,filters:{user_id:namespace},top_k:20}));const results:unknown[]=[];
  for(const hit of response.results){const parsed=UpstreamMemory.safeParse(hit);if(!parsed.success||parsed.data.user_id!==namespace)continue;
   const memory=await this.locked(['memory:id:'+parsed.data.id],async sql=>{const item=await this.upstreamMemory(parsed.data.id);return item?this.ref(sql,item):null;});
   if(memory)results.push({...memory,...(parsed.data.score===undefined?{}:{score:parsed.data.score})});if(results.length===input.limit)break;
  }
  return {scope:'shared',results};
 }
 async ownerOverview(principal:Principal):Promise<OwnerMemoryOverview>{
  if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','Memory overview requires the owner',403);
  await this.principal(principal,'memory:search');
  const [pending]=await this.db.sql`SELECT count(*)::integer AS count FROM memory_operations WHERE namespace=${namespace} AND state IN ('reserved','publishing','uncertain')`;
  const base={limit:1000 as const,pending_operation_count:Number(pending?.count??0)};
  let listed:z.infer<typeof List>;
  try{
   // The pinned API has top_k<=1000 but no cursor/offset. Listing/get do not invoke
   // search, embeddings or extraction; never manufacture a semantic search to list.
   // Include expiry records: upstream filters expiry after a bounded fetch otherwise.
   listed=List.parse(await this.request('/memories?user_id='+encodeURIComponent(namespace)+'&top_k=1000&show_expired=true'));
  }catch(error){
   const cached=await this.db.sql<{memory_id:string;text:string;revision:string;created_by:string}[]>`
    SELECT r.memory_id,r.text,r.revision,r.created_by FROM memory_refs r
    JOIN memory_operations o ON o.id=r.operation_id
    WHERE r.namespace=${namespace} AND r.state='active' AND o.kind='add' AND o.state='recorded'
     AND o.namespace=r.namespace AND o.created_by=r.created_by
     AND NOT EXISTS(SELECT 1 FROM memory_operations p WHERE p.memory_id=r.memory_id AND p.state IN ('reserved','publishing','uncertain'))
    ORDER BY r.updated_at DESC,r.memory_id LIMIT 1001`;
   return OwnerMemoryOverview.parse({...base,source:'cached',state:error instanceof AppError&&error.code==='provider_not_configured'?'unconfigured':'unavailable',
    completeness:'partial',capped:cached.length>1000,total:null,excluded_count:0,unconfirmed_count:0,results:cached.slice(0,1000)});
  }
  const results:z.infer<typeof OwnerMemoryItem>[]=[],seen=new Set<string>();
  const listedItems=listed.results.slice(0,1000);
  const today=new Date().toISOString().slice(0,10);
  const expirySchema=z.iso.date().nullable().optional();
  let excluded=0,unconfirmed=0,next=0;
  // Bound concurrency while re-reading under the same per-ID lock used by writers.
  // A stale list response must not mark a concurrently updated reference conflicted.
  await Promise.all(Array.from({length:Math.min(4,listedItems.length)},async()=>{
   while(next<listedItems.length){
    const parsed=UpstreamMemory.safeParse(listedItems[next++]);
    if(!parsed.success||parsed.data.user_id!==namespace||seen.has(parsed.data.id)){excluded++;continue;}
    const id=parsed.data.id;seen.add(id);
    try{
     const memory=await this.locked(['memory:id:'+id],async sql=>{
      const item=await this.upstreamMemory(id);if(!item)return null;
      const ref=await this.ref(sql,item);if(!ref)return null;
      const expiry=expirySchema.safeParse(item.expiration_date);
      return {...ref,...(expiry.success?{expiration_date:expiry.data??null,expired:!!expiry.data&&expiry.data<today}:{})};
     });
     if(memory)results.push({memory_id:memory.memory_id,text:memory.text,revision:memory.revision,created_by:memory.created_by,expiration_date:memory.expiration_date,expired:memory.expired});else excluded++;
    }catch{unconfirmed++;}
   }
  }));
  results.sort((a,b)=>a.memory_id.localeCompare(b.memory_id));
  const capped=listed.results.length>=1000,complete=!capped&&excluded===0&&unconfirmed===0;
  return OwnerMemoryOverview.parse({...base,source:'live',state:'ready',completeness:complete?'complete':'partial',capped,
   total:complete?results.length:null,excluded_count:excluded,unconfirmed_count:unconfirmed,results});
 }
 async fetch(principal:Principal,id:string):Promise<unknown>{
  await this.principal(principal,'memory:search');id=Id.parse({id}).id;
  return this.locked(['memory:id:'+id],async sql=>{const item=await this.upstreamMemory(id);const result=item?await this.ref(sql,item):null;if(!result)throw new AppError('not_found','Accessible shared memory not found',404);return result;});
 }
 private async mutate(principal:Principal,kind:'update'|'delete',raw:unknown):Promise<unknown>{
  const input=kind==='update'?MemoryUpdate.parse(raw):MemoryDelete.parse(raw),p=await this.principal(principal,'memory:'+kind);
  return this.locked(['memory:id:'+input.memory_id,'memory:op:'+p.id+':'+input.idempotency_key],async sql=>{
   const prior=await sql<Operation[]>`SELECT * FROM memory_operations WHERE principal_id=${p.id} AND idempotency_key=${input.idempotency_key}`;
   if(prior[0]){const {operation}=await this.reserve(sql,p,kind,input);return operationView(await this.recover(sql,operation));}
   const [pending]=await sql`SELECT id FROM memory_operations WHERE memory_id=${input.memory_id} AND state IN ('reserved','publishing','uncertain') LIMIT 1`;
   if(pending)throw new AppError('revision_conflict','A previous memory mutation has an unresolved outcome',409,false,{operation_id:pending.id});
   const item=await this.upstreamMemory(input.memory_id);const ref=item?await this.ref(sql,item):null;
   if(!item||!ref)throw new AppError('not_found','Accessible active shared memory not found',404);
   if(p.kind!=='owner'&&ref.created_by!==p.id)throw new AppError('forbidden','Only the memory author or owner may modify it',403);
   if(ref.revision!==input.expected_revision)throw new AppError('revision_conflict','Memory revision has changed',409);
   const {operation}=await this.reserve(sql,p,kind,input);
   let dispatched=false,acknowledged=false;
   try{
    // Recheck inside the failure boundary: no PUT/DELETE has been dispatched yet.
    // This serializes AgentOS writers, not independent upstream administrators.
    const checked=await this.upstreamMemory(input.memory_id);
    if(!checked||revision(checked)!==input.expected_revision)throw new AppError('revision_conflict','Memory changed before upstream mutation',409);
    await this.state(sql,operation,'publishing');
    const upstream=await this.request('/memories/'+encodeURIComponent(input.memory_id),kind==='update'?'PUT':'DELETE',kind==='update'?{text:MemoryUpdate.parse(input).text,metadata:{...checked.metadata,aos_revision_operation_id:operation.id}}:undefined,()=>this.principal(p,'memory:'+kind,sql),()=>{dispatched=true;});
    acknowledged=true;
    await sql`INSERT INTO memory_events(operation_id,memory_id,upstream_event,payload) VALUES(${operation.id},${input.memory_id},${kind==='update'?'UPDATE':'DELETE'},${json(sql,upstream)})`;
    if(kind==='delete'){
     if(await this.upstreamMemory(input.memory_id))throw new AppError('memory_unavailable','Memory deletion could not be confirmed',503);
     await sql`UPDATE memory_refs SET state='deleted',deleted_at=now(),updated_at=now() WHERE memory_id=${input.memory_id}`;
     return operationView(await this.state(sql,operation,'recorded',{memory_id:input.memory_id,deleted:true,revision:input.expected_revision}));
    }
    const updated=await this.upstreamMemory(input.memory_id);
    if(!updated||updated.metadata.aos_revision_operation_id!==operation.id||updated.memory!==MemoryUpdate.parse(input).text)throw new AppError('memory_unavailable','Memory update could not be confirmed',503);
    await sql`UPDATE memory_refs SET revision=${revision(updated)},text=${updated.memory},upstream_metadata=${json(sql,updated.metadata)},updated_at=now() WHERE memory_id=${input.memory_id} AND state='active'`;
    return operationView(await this.state(sql,operation,'recorded',{...ref,text:updated.memory,revision:revision(updated)}));
   }catch(error){const rejected=await this.failed(sql,operation,error,dispatched,acknowledged);if(!rejected)await sql`UPDATE memory_refs SET state='uncertain',updated_at=now() WHERE memory_id=${input.memory_id} AND state='active'`;throw error;}
  });
 }
 update(principal:Principal,raw:unknown):Promise<unknown>{return this.mutate(principal,'update',raw);}
 delete(principal:Principal,raw:unknown):Promise<unknown>{return this.mutate(principal,'delete',raw);}
 async operation(principal:Principal,id:string):Promise<unknown>{
  const p=await this.principal(principal,'memory:search');id=OperationId.parse({id}).id;
  const [found]=await this.db.sql<Operation[]>`SELECT * FROM memory_operations WHERE id=${id}`;
  if(!found||(p.kind!=='owner'&&found.principal_id!==p.id))throw new AppError('not_found','Memory operation not found',404);
  const keys=['memory:op:'+found.principal_id+':'+found.idempotency_key,...(found.memory_id?['memory:id:'+found.memory_id]:[])];
  return this.locked(keys,async sql=>{const [operation]=await sql<Operation[]>`SELECT * FROM memory_operations WHERE id=${id}`;return operationView(await this.recover(sql,operation!));});
 }
 async status():Promise<{state:string;code?:string}>{
  if(!(await this.store.get(mem0ProviderSecret))?.trim())return {state:'unconfigured',code:'provider_not_configured'};
  if(!await this.store.get('mem0-api-key'))return {state:'unconfigured',code:'memory_unavailable'};
  try{Mem0Configuration.parse(await this.request('/configure'));return {state:'ready'};}catch{return {state:'unavailable',code:'memory_unavailable'};}
 }
 async invoke(name:string,input:unknown,principal:Principal):Promise<unknown>{
  switch(name){case 'memory_add':return this.add(principal,input);case 'memory_search':return this.search(principal,input);case 'memory_update':return this.update(principal,input);case 'memory_delete':return this.delete(principal,input);default:throw new AppError('not_found','Unknown memory tool',404);}
 }
}
function headers(request:FastifyRequest):Headers{const result=new Headers();for(const [name,value] of Object.entries(request.headers)){if(Array.isArray(value))for(const item of value)result.append(name,item);else if(value!==undefined)result.set(name,value);}return result;}
export function registerMemoryRoutes(app:FastifyInstance,services:{memory:MemoryService;auth:AuthService}):void{
 const {memory,auth}=services;
 app.get('/api/memory/status',async request=>{await auth.ownerPrincipal(headers(request));return memory.status();});
 app.get('/api/memory/overview',async(request,reply)=>{reply.header('cache-control','no-store');return memory.ownerOverview(await auth.ownerPrincipal(headers(request)));});
 app.post('/api/memory/search',async request=>memory.search(await auth.requireOwnerMutation(headers(request)),request.body));
 app.post('/api/memory',async request=>memory.add(await auth.requireOwnerMutation(headers(request)),request.body));
 app.get('/api/memory/operations/:id',async request=>memory.operation(await auth.ownerPrincipal(headers(request)),OperationId.parse(request.params).id));
 app.get('/api/memory/:id',async request=>memory.fetch(await auth.ownerPrincipal(headers(request)),Id.parse(request.params).id));
 app.put('/api/memory/:id',async request=>{const {id}=Id.parse(request.params),body=MemoryUpdate.omit({memory_id:true}).parse(request.body);return memory.update(await auth.requireOwnerMutation(headers(request)),{...body,memory_id:id});});
 app.delete('/api/memory/:id',async request=>{const {id}=Id.parse(request.params),body=MemoryDelete.omit({memory_id:true}).parse(request.body);return memory.delete(await auth.requireOwnerMutation(headers(request)),{...body,memory_id:id});});
}
