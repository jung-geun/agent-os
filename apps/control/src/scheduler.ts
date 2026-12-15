import {AppError,terminalStates} from '@agent-os/contracts';
import {appendEvent,type Database,type Sql} from '@agent-os/db';
import {assertComputeBudget,sandboxComputeRequest} from './compute-budget.ts';

export const schedulerLock=43100040;
export const isTerminal=(state:string)=>terminalStates.includes(state as typeof terminalStates[number]);
export async function lockScheduler(sql:Sql){await sql`SELECT pg_advisory_xact_lock(${schedulerLock})`;}
export async function lockAgent(sql:Sql,id:string){await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'agent:'+id},0))`;}
export async function schedulerLimits(sql:Sql){const [limits]=await sql`SELECT * FROM scheduler_limits WHERE singleton`;if(!limits)throw new AppError('service_unavailable','Scheduler limits are not initialized',503);return limits;}
export async function assertAdmission(sql:Sql){const [setting]=await sql`SELECT value FROM settings WHERE key='admission'`;if(setting?.value?.accepting===false)throw new AppError('service_unavailable','New work admission is paused',503,true);}

/** All callers hold the global scheduler lock. A progress reservation is a real run slot. */
export async function reserveCapacity(sql:Sql,run:{id:string;agent_id:string},kind:'run'|'progress'='run',reservedBy?:string){
 const limits=await schedulerLimits(sql);
 const [held]=await sql`SELECT 1 FROM queue_reservations WHERE run_id=${run.id} AND kind IN ('run','progress') AND state='held'`;
 if(!held){
  const [count]=await sql`SELECT count(DISTINCT run_id)::int AS value FROM queue_reservations WHERE kind IN ('run','progress') AND state='held'`;
  if(Number(count!.value)>=Number(limits.max_runs))throw new AppError('capacity_exceeded','No product harness run slot is available',409);
 }
 const [sandbox]=await sql`SELECT 1 FROM queue_reservations WHERE agent_id=${run.agent_id} AND kind='sandbox' AND state='held' UNION ALL SELECT 1 FROM sandboxes WHERE agent_id=${run.agent_id} AND desired_state='running' AND observed_state NOT IN ('deleted','stopped') LIMIT 1`;
 if(!sandbox){
  const [count]=await sql`SELECT count(DISTINCT agent_id)::int AS value FROM (SELECT agent_id FROM queue_reservations WHERE kind='sandbox' AND state='held' UNION SELECT agent_id FROM sandboxes WHERE desired_state='running' AND observed_state NOT IN ('deleted','stopped')) capacity`;
  if(Number(count!.value)>=Number(limits.max_sandboxes))throw new AppError('capacity_exceeded','No active/provisioning sandbox slot is available',409);
 }
 await assertComputeBudget(sql,await sandboxComputeRequest(sql,run.agent_id),{allowRunning:true});
 if(!held)await sql`INSERT INTO queue_reservations(run_id,agent_id,kind,reserved_by_run_id) VALUES(${run.id},${run.agent_id},${kind},${reservedBy??null})`;
 if(!sandbox){
  await sql`INSERT INTO queue_reservations(run_id,agent_id,kind,reserved_by_run_id) VALUES(${run.id},${run.agent_id},'sandbox',${reservedBy??null}) ON CONFLICT(run_id,kind) WHERE state='held' DO NOTHING`;
 }
}
export async function releaseRunCapacity(sql:Sql,runId:string){await sql`UPDATE queue_reservations SET state='released',released_at=now() WHERE run_id=${runId} AND kind IN ('run','progress') AND state='held'`;}
export async function releaseSandboxCapacity(sql:Sql,agentId:string){await sql`UPDATE queue_reservations SET state='released',released_at=now() WHERE agent_id=${agentId} AND kind='sandbox' AND state='held'`;}

/** Rebuild implied dependencies inside the same admission transaction as explicit waits. */
export async function rebuildDependencies(sql:Sql){
 await sql`DELETE FROM wait_edges WHERE kind IN ('fifo','active') OR expires_at<=now()`;
 await sql`INSERT INTO wait_edges(caller_run_id,target_run_id,kind) SELECT r.id,a.active_run_id,'active' FROM runs r JOIN agents a ON a.id=r.agent_id WHERE r.state='queued' AND a.active_run_id IS NOT NULL AND a.active_run_id<>r.id ON CONFLICT DO NOTHING`;
 await sql`INSERT INTO wait_edges(caller_run_id,target_run_id,kind) SELECT id,predecessor,'fifo' FROM (SELECT id,lag(id) OVER(PARTITION BY agent_id ORDER BY accepted_seq) predecessor FROM runs WHERE state='queued') q WHERE predecessor IS NOT NULL ON CONFLICT DO NOTHING`;
}
export async function registerWait(sql:Sql,caller:string,target:string,timeoutMs:number){
 await lockScheduler(sql);await rebuildDependencies(sql);
 const [run]=await sql`SELECT * FROM runs WHERE id=${target} FOR UPDATE`;
 if(!run)throw new AppError('not_found','Target run not found',404);
 if(isTerminal(run.state))return run;
 if(caller===target)throw new AppError('cyclic_wait','A run cannot wait for itself',409);
 await sql`INSERT INTO wait_edges(caller_run_id,target_run_id,kind,expires_at) VALUES(${caller},${target},'explicit',now()+${timeoutMs}*interval '1 millisecond') ON CONFLICT(caller_run_id,target_run_id,kind) DO UPDATE SET expires_at=excluded.expires_at`;
 const [cycle]=await sql`WITH RECURSIVE reachable(id) AS (SELECT target_run_id FROM wait_edges WHERE caller_run_id=${target} UNION SELECT e.target_run_id FROM wait_edges e JOIN reachable r ON e.caller_run_id=r.id) SELECT 1 FROM reachable WHERE id=${caller} LIMIT 1`;
 if(cycle)throw new AppError('cyclic_wait','Explicit wait and agent FIFO dependencies form a cycle',409);
 const chain=await sql`WITH RECURSIVE needed(id) AS (SELECT ${target}::uuid UNION SELECT e.target_run_id FROM wait_edges e JOIN needed n ON e.caller_run_id=n.id WHERE e.kind IN ('fifo','active')) SELECT r.id,r.agent_id,r.accepted_seq FROM needed n JOIN runs r ON r.id=n.id WHERE r.state='queued' ORDER BY r.accepted_seq`;
 for(const predecessor of chain)await reserveCapacity(sql,{id:String(predecessor.id),agent_id:String(predecessor.agent_id)},'progress',caller);
 return run;
}
export async function claimNext(db:Database){return db.tx(async sql=>{
 await lockScheduler(sql);await assertAdmission(sql);
 const candidates=await sql`SELECT r.* FROM runs r JOIN agents a ON a.id=r.agent_id WHERE r.state='queued' AND a.active_run_id IS NULL AND a.lifecycle IN ('active','draining') AND NOT EXISTS(SELECT 1 FROM runs earlier WHERE earlier.agent_id=r.agent_id AND earlier.state='queued' AND earlier.accepted_seq<r.accepted_seq) AND NOT EXISTS(SELECT 1 FROM sandboxes s WHERE s.id=a.sandbox_id AND s.observed_state IN ('reconciling','provisioning','deleting')) AND NOT EXISTS(SELECT 1 FROM settings auth WHERE auth.key='native-auth:'||a.id::text AND auth.value->>'busy'='true') ORDER BY r.accepted_seq FOR UPDATE OF r SKIP LOCKED`;
 for(const row of candidates){
  await lockAgent(sql,row.agent_id);
  // Capacity checks precede all inserts, so a full candidate leaves no partial reservation.
  let capacity=true;
  try{await reserveCapacity(sql,{id:row.id,agent_id:row.agent_id});}catch(error){if(error instanceof AppError&&error.code==='capacity_exceeded')capacity=false;else throw error;}
  if(!capacity)continue;
  const [agent]=await sql`UPDATE agents SET active_run_id=${row.id},lease_epoch=lease_epoch+1,updated_at=now() WHERE id=${row.agent_id} AND active_run_id IS NULL RETURNING lease_epoch`;
  if(!agent)continue;
  const [claimed]=await sql`UPDATE runs SET state='provisioning',lease_epoch=${agent.lease_epoch},started_at=coalesce(started_at,now()) WHERE id=${row.id} RETURNING *`;
  await rebuildDependencies(sql);await appendEvent(sql,{runId:row.id,agentId:row.agent_id,sessionId:row.session_id,type:'run.state',payload:{state:'provisioning'}});
  return claimed;
 }
 return null;
});}

/** Completion notifications are DB notifications, not model-driven or timer-driven polling. */
export class RunCompletionSignals {
 private listeners=new Map<string,Set<()=>void>>();private stop?:()=>Promise<void>;private closed=false;
 constructor(readonly db:Database){}
 async start(){const subscription=await this.db.sql.listen('aos_events',()=>{for(const callbacks of this.listeners.values())for(const notify of callbacks)notify();});this.stop=subscription.unlisten;}
 async wait(runId:string,timeoutMs:number){
  const done=Promise.withResolvers<void>();let checking=false,pending=false,closed=false;
  const check=async()=>{if(closed)return;if(this.closed){done.resolve();return;}if(checking){pending=true;return;}checking=true;try{do{pending=false;const [run]=await this.db.sql`SELECT state FROM runs WHERE id=${runId}`;if(!run||isTerminal(run.state)){done.resolve();break;}}while(pending);}catch(error){done.reject(error);}finally{checking=false;}};
  const callbacks=this.listeners.get(runId)??new Set<()=>void>();callbacks.add(check);this.listeners.set(runId,callbacks);
  const timer=setTimeout(done.resolve,timeoutMs);void check();try{await done.promise;}finally{closed=true;clearTimeout(timer);callbacks.delete(check);if(!callbacks.size)this.listeners.delete(runId);}
 }
 async close(){this.closed=true;await this.stop?.();for(const callbacks of this.listeners.values())for(const callback of callbacks)callback();}
}
