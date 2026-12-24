import {createHash,randomUUID} from 'node:crypto';
import type {Database} from '@agent-os/db';

/*
 * Requests that belong to no conversation (raw API calls, window-opener.ts) still go to the usage journal, whose records (native_events)
 * are keyed to a run: they are kept under one finished bookkeeping run per kind, found again by the title of its session.
 */
export interface UsageHolder {sessionId:string;runId:string}
/** The bookkeeping run named `title`, made once. `archived` keeps its session out of the conversation list. */
export async function usageHolder(sql:Database['sql'],title:string,{archived=false}:{archived?:boolean}={}):Promise<UsageHolder>{
 const [found]=await sql`SELECT r.id AS run_id,r.session_id FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE s.title=${title} AND s.parent_session_id IS NULL ORDER BY r.created_at LIMIT 1`;
 if(found)return {sessionId:String(found.session_id),runId:String(found.run_id)};
 const sessionId=randomUUID(),runId=randomUUID(),archivedAt=archived?new Date().toISOString():null;
 await sql`INSERT INTO native_sessions(id,title,channel,archived_at) VALUES(${sessionId},${title},'console',${archivedAt})`;
 await sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${runId},${sessionId},'main',${title},${createHash('sha256').update(title).digest('hex')},'succeeded')`;
 return {sessionId,runId};
}
