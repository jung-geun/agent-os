import {z} from 'zod';
import {AgentProfile,Limits,AppError,type ModelStreamEvent} from '@agent-os/contracts';
import {currentAgentPrincipal,type Database,type Sql} from '@agent-os/db';
import type {RunnerModelRequest} from './runner-client.ts';
import type {ModelConnectionService} from './model-connections.ts';
import {boundedJson,parseModelRequest} from './model-auth-validation.ts';

const Usage=z.object({input:z.number().finite().nonnegative(),output:z.number().finite().nonnegative(),cacheRead:z.number().finite().nonnegative(),cacheWrite:z.number().finite().nonnegative(),totalTokens:z.number().finite().nonnegative()});

/** A paid model call is claimed once. Lost streams require an explicit new run. */
export async function* dispatchModel(db:Database,models:Pick<ModelConnectionService,'resolveProfile'|'stream'>|undefined,request:RunnerModelRequest,signal:AbortSignal):AsyncIterable<ModelStreamEvent>{
 if(!models)throw new AppError('provider_not_configured','Provider connection service is unavailable',503);
 z.uuid().parse(request.requestId);
 boundedJson(request.context,4*1024*1024);
 // A conservative byte-based allowance covers text, tool schemas, inline images
 // and opaque replay data before the paid effect. It is not an exact vendor count.
 const inputAllowance=2*Buffer.byteLength(JSON.stringify(request.context),'utf8')+1024;
 const requestedMax=request.options.maxTokens===undefined?undefined:z.number().int().min(16).max(2000000).parse(request.options.maxTokens);
 const parsed=parseModelRequest({context:request.context,options:request.options},2000000);
 const hasImages=parsed.context.messages.some(message=>Array.isArray(message.content)&&message.content.some(block=>block.type==='image'));
 const hasReplay=parsed.context.messages.some(message=>message.role==='assistant'&&Boolean(message.providerReplay));
 const authorize=async(sql:Sql)=>{
  signal.throwIfAborted();
  await currentAgentPrincipal(sql,request.agentId,request.runId,request.leaseEpoch);
  const [row]=await sql`SELECT r.limits,r.started_at,v.profile,sb.upstream_id,sb.generation FROM runs r JOIN sessions s ON s.id=r.session_id JOIN agent_versions v ON v.agent_id=r.agent_id AND v.version=s.profile_version JOIN agents a ON a.id=r.agent_id JOIN sandboxes sb ON sb.id=a.sandbox_id WHERE r.id=${request.runId}`;
  if(!row||row.upstream_id!==request.sandboxId||Number(row.generation)!==request.generation)throw new AppError('runtime_identity_mismatch','Model request does not belong to the current sandbox generation',409);
  const profile=AgentProfile.parse(row.profile);
  if(profile.authMode!=='connection'||profile.harness!=='pi'||!profile.model||!profile.modelConnectionId)throw new AppError('forbidden','This session does not authorize a host provider model call',403);
  return {profile,limits:Limits.parse(row.limits),startedAt:new Date(row.started_at).getTime()};
 };
 const prepared=await db.tx(async sql=>{
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'model-run:'+request.runId},0))`;
  const current=await authorize(sql);
  const [prior]=await sql`SELECT id FROM model_requests WHERE id=${request.requestId}`;
  if(prior)throw new AppError('operation_uncertain','This model invocation was already admitted; automatic paid replay is forbidden',409);
  const [usage]=await sql`SELECT count(*)::int AS turns,coalesce(sum(total_tokens),0)::bigint AS tokens,bool_or(state IN ('started','interrupted')) AS unresolved FROM model_requests WHERE run_id=${request.runId}`;
  if(usage?.unresolved)throw new AppError('operation_uncertain','A prior model invocation has no confirmed terminal result',409);
  const remaining=current.limits.maxTokens-Number(usage?.tokens??0);
  // Compressed images and opaque continuation blobs have no portable token bound.
  // Reserve the selected model's entire input capacity rather than guessing from bytes.
  const admittedInput=hasImages||hasReplay?Math.max(inputAllowance,current.profile.modelSpec?.contextWindow??current.limits.maxTokens):inputAllowance;
  if(Number(usage?.turns??0)>=current.limits.maxTurns||remaining<admittedInput+16)throw new AppError('budget_exceeded','The remaining run budget cannot cover the conservative input allowance and model output; image/replay requests reserve the model context capacity',422);
  if(Date.now()>=current.startedAt+current.limits.timeoutMs)throw new AppError('budget_exceeded','The run model deadline has expired',422);
  await models.resolveProfile(current.profile);
  await sql`INSERT INTO model_requests(id,run_id,agent_id,lease_epoch,connection_id,provider,model_id) VALUES(${request.requestId},${request.runId},${request.agentId},${request.leaseEpoch},${current.profile.modelConnectionId!},${current.profile.provider},${current.profile.model!})`;
  return {...current,remaining,outputAllowance:remaining-admittedInput};
 });
 const timeout=AbortSignal.timeout(Math.max(1,prepared.startedAt+prepared.limits.timeoutMs-Date.now()));
 const scopedSignal=AbortSignal.any([signal,timeout]);
 let completed=false,errorCode='operation_uncertain';
 try{
  const maxTokens=Math.min(requestedMax??prepared.outputAllowance,prepared.outputAllowance,prepared.profile.modelSpec?.maxTokens??prepared.outputAllowance);
  const stream=models.stream(prepared.profile,{context:parsed.context,options:{...request.options,maxTokens,sessionId:request.runId}},{signal:scopedSignal,assertCurrent:async()=>{scopedSignal.throwIfAborted();await authorize(db.sql);}});
  for await(const event of stream){
   scopedSignal.throwIfAborted();
   if(event.type==='done'){
    const message=z.object({usage:Usage}).parse(event.message),usage=message.usage;
    const total=Math.max(usage.totalTokens,usage.input+usage.output+usage.cacheRead+usage.cacheWrite);
    await db.sql`UPDATE model_requests SET state='completed',input_tokens=${Math.ceil(usage.input+usage.cacheRead+usage.cacheWrite)},output_tokens=${Math.ceil(usage.output)},total_tokens=${Math.ceil(total)},finished_at=now() WHERE id=${request.requestId} AND state='started'`;
    completed=true;
    if(total>prepared.remaining)throw new AppError('budget_exceeded','The provider exceeded the remaining run token budget',422);
   }
   if(event.type==='error')errorCode='provider_error';
   yield event;
  }
  if(!completed)throw new AppError('operation_uncertain','The model stream ended without a confirmed completion',503);
 }catch(error){errorCode=error instanceof AppError?error.code:'operation_uncertain';throw error;}
 finally{
  if(!completed)await db.sql`UPDATE model_requests SET state='interrupted',error_code=${errorCode},finished_at=now() WHERE id=${request.requestId} AND state='started'`;
 }
}
