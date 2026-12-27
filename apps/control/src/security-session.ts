import {setTimeout as delay} from 'node:timers/promises';
import type {Database} from '@agent-os/db';
import type {CommandLimit} from './custom-commands.ts';

export const reviewKeyPrefix='security-review:',fixKeyPrefix='security-fix:';
/**
 * What the main run of a 보안 점검 conversation may do: start its sub-agents and wait for them, nothing else. Read from the run's request
 * key (native-agent.ts commandLimitOf), so it still holds after a restart.
 */
export const securityRunLimit=(key:string):CommandLimit|null=>key.startsWith(reviewKeyPrefix)||key.startsWith(fixKeyPrefix)
 ?{command:key.startsWith(fixKeyPrefix)?'security-fix':'security-review',restrict:true,tools:['spawn_agent','wait_agent','list_agents','cancel_agent'],bash:null,guarded:[],guardedFrom:''}:null;

/**
 * Follows a conversation the 보안 점검 started until nothing of it works any more, by its rows: a run that a restart or an update moved to
 * another process ends the same way. `interrupted` is given a few minutes, since the agent service resumes such a run.
 */
export type SessionEnd='succeeded'|'failed'|'cancelled'|'interrupted'|'timeout';
export async function watchSession(db:Database,sessionId:string,{signal,timeoutMs,pollMs=3000,graceMs=5*60_000}:{signal:AbortSignal;timeoutMs:number;pollMs?:number;graceMs?:number}):Promise<SessionEnd>{
 const started=Date.now();let stopped=0;
 for(;;){
  signal.throwIfAborted();
  const [busy]=await db.sql`SELECT count(*) AS n FROM native_runs WHERE state IN ('queued','running') AND session_id IN (SELECT id FROM native_sessions WHERE id=${sessionId} OR parent_session_id=${sessionId})`;
  if(!Number(busy?.n)){
   const [last]=await db.sql`SELECT state FROM native_runs WHERE session_id=${sessionId} AND role='main' ORDER BY created_at DESC,rowid DESC LIMIT 1`,state=last?.state as SessionEnd|undefined;
   if(state&&state!=='interrupted')return state;
   stopped||=Date.now();
   if(Date.now()-stopped>graceMs)return state??'failed';
  }else stopped=0;
  if(Date.now()-started>timeoutMs)return 'timeout';
  await delay(pollMs,undefined,{signal,ref:false});
 }
}
