import {redactToolImages} from '../../../packages/runner/src/tool-events.ts';
import {AppError,AgentEvent,type RunState} from '@agent-os/contracts';
import {appendEvent,type Database,type Sql} from '@agent-os/db';
import type {RunnerEventRecord} from '@agent-os/contracts/runtime';
import type {ArtifactService} from './artifacts.ts';
import type {RunnerClient} from './runner-client.ts';
import {isTerminal,lockAgent,lockScheduler,releaseRunCapacity,rebuildDependencies} from './scheduler.ts';

export async function finishRun(sql:Sql,runId:string,state:RunState,result?:unknown,error?:unknown){
 if(!isTerminal(state))throw new AppError('invalid_input','Completion requires a terminal state');
 const [run]=await sql`SELECT * FROM runs WHERE id=${runId} FOR UPDATE`;if(!run||isTerminal(run.state))return;
 await sql`UPDATE runs SET state=${state},result=${result===undefined?null:sql.json(result as never)},error=${error===undefined?null:sql.json(error as never)},completed_at=now() WHERE id=${runId}`;
 await releaseRunCapacity(sql,runId);await sql`DELETE FROM wait_edges WHERE caller_run_id=${runId} OR target_run_id=${runId}`;
 const [activeSandbox]=await sql`SELECT 1 FROM sandboxes WHERE agent_id=${run.agent_id} AND desired_state='running' AND observed_state NOT IN ('pending','stopped','deleted') LIMIT 1`;
 const [accepted]=await sql`SELECT 1 FROM runs WHERE agent_id=${run.agent_id} AND state NOT IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
 if(!activeSandbox&&!accepted)await sql`UPDATE queue_reservations SET state='released',released_at=now() WHERE agent_id=${run.agent_id} AND kind='sandbox' AND state='held'`;
 await appendEvent(sql,{runId,agentId:run.agent_id,sessionId:run.session_id,type:'run.state',payload:{state,...(result===undefined?{}:{result}),...(error===undefined?{}:{error})}});
 await rebuildDependencies(sql);
}
export class RunEventStore {
 constructor(readonly db:Database,readonly artifacts:ArtifactService,readonly onTerminal:(runId:string)=>Promise<void>){}
 async receive(client:RunnerClient,record:RunnerEventRecord){
  const event=AgentEvent.parse(record.event);
  // Native harnesses echo MCP image content (including Pi details and Claude source blocks).
  // The runner/model may receive it; Control event history retains only content identity.
  if(event.type==='tool.result')event.payload=redactToolImages(event.payload) as Record<string,unknown>;
  // The forwarded connection binds upstream identity; DB events use the corresponding UUID FK.
  const [sandbox]=await this.db.sql`SELECT id FROM sandboxes WHERE upstream_id=${record.sandboxId} AND agent_id=${client.identity.agentId} AND generation=${record.generation}`;
  if(!sandbox)throw new AppError('runtime_identity_mismatch','Runner event has no authenticated sandbox mapping',409);
  const [run]=await this.db.sql`SELECT * FROM runs WHERE id=${record.runId} AND agent_id=${client.identity.agentId}`;
  if(!run)throw new AppError('runtime_identity_mismatch','Event run does not belong to this agent',409);
  let artifactId:string|undefined;
  if(event.type==='artifact')artifactId=await this.artifacts.ingest(client,record);
  await this.db.tx(async sql=>{
   await lockScheduler(sql);await lockAgent(sql,run.agent_id);
   const [prior]=await sql`SELECT seq FROM events WHERE sandbox_id=${sandbox.id} AND generation=${record.generation} AND run_id=${record.runId} AND source_seq=${record.sourceSeq}`;if(prior)return;
   const seq=await appendEvent(sql,{runId:record.runId,agentId:run.agent_id,sessionId:run.session_id,sandboxId:sandbox.id,generation:record.generation,sourceSeq:record.sourceSeq,type:event.type==='run.state'&&isTerminal(String(event.payload.state))?'runner.run.state':event.type,payload:event.payload});
   if(artifactId)await sql`UPDATE artifacts SET event_seq=${seq} WHERE id=${artifactId}`;
   if(event.type==='native.session'){
    const native=event.payload.nativeSessionId;
    if(typeof native==='string'){
     const path=typeof event.payload.nativeStatePath==='string'?event.payload.nativeStatePath:typeof event.payload.statePath==='string'?event.payload.statePath:null;
     await sql`UPDATE sessions SET native_session_id=${native},native_state_path=coalesce(native_state_path,${path}),native_checkpoint=coalesce(${event.payload.checkpoint===undefined?null:sql.json(event.payload.checkpoint as never)},native_checkpoint) WHERE id=${run.session_id} AND state='open' AND (native_session_id IS NULL OR native_session_id=${native})`;
    }
   }
   if(event.type==='message.final')await sql`INSERT INTO messages(run_id,agent_id,session_id,event_seq,role,content,is_final) VALUES(${run.id},${run.agent_id},${run.session_id},${seq},'assistant',${sql.json(event.payload as never)},true)`;
   if(event.type==='message.delta')await sql`INSERT INTO messages(run_id,agent_id,session_id,event_seq,role,content,is_final) VALUES(${run.id},${run.agent_id},${run.session_id},${seq},'assistant',${sql.json(event.payload as never)},false)`;
   const nativeCallId=event.payload.toolCallId;
   if(event.type==='tool.start'&&typeof nativeCallId==='string'&&typeof event.payload.name==='string')await sql`INSERT INTO tool_calls(run_id,agent_id,session_id,event_seq,native_call_id,name,location,input,state,native_helper) VALUES(${run.id},${run.agent_id},${run.session_id},${seq},${'native:'+nativeCallId},${event.payload.name},'sandbox',${sql.json((event.payload.input??{}) as never)},'running',${Boolean(event.payload.parentToolUseId)}) ON CONFLICT(run_id,native_call_id) DO NOTHING`;
   if(event.type==='tool.result'&&typeof nativeCallId==='string')await sql`UPDATE tool_calls SET state=${event.payload.isError?'failed':'succeeded'},result=${sql.json((event.payload.result??event.payload.content??event.payload) as never)},completed_at=now() WHERE run_id=${run.id} AND native_call_id=${'native:'+nativeCallId} AND state='running'`;
   // Terminal events are evidence, not proof that run-owned processes/host effects stopped.
   // Ownership and slots are released only by the reconciliation/quiescence path.
   if(event.type==='run.state'&&!isTerminal(String(event.payload.state))){
    const state=String(event.payload.state);if(['running','waiting_child','waiting_approval'].includes(state))await sql`UPDATE runs SET state=${state} WHERE id=${run.id} AND state IN ('provisioning','running','waiting_child','waiting_approval')`;
   }
   await sql`UPDATE sandboxes SET last_heartbeat_at=now(),updated_at=now() WHERE id=${sandbox.id}`;
  });
  const [durable]=await this.db.sql`SELECT coalesce(min(position) FILTER(WHERE source_seq<>position)-1,max(source_seq),0) AS contiguous FROM (SELECT source_seq,row_number() OVER(ORDER BY source_seq) AS position FROM events WHERE sandbox_id=${sandbox.id} AND generation=${record.generation} AND run_id=${record.runId} AND source_seq>=1) ordered`;
  const contiguous=Number(durable!.contiguous);
  await client.ack(record.runId,contiguous);
  await this.db.sql`UPDATE sandboxes SET runner_ack_seq=${contiguous} WHERE id=${sandbox.id}`;
  if(event.type==='run.state'&&isTerminal(String(event.payload.state)))await this.onTerminal(record.runId);
 }
}
