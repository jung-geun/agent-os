import { z } from 'zod';
import { AppError, type Principal } from '@agent-os/contracts';
import { payloadHash } from '@agent-os/contracts/security';
import { SqliteDatabase, type DatabaseOptions, type DiagnosticsSink, type Sql, type TransactionSql } from './sqlite.ts';
export { authSchema } from './schema.ts';
export { canonicalJson, DatabaseError, Fragment, JsonParam, type DatabaseOptions, type DiagnosticsSink, type Listener, type PendingQuery, type ReservedSql, type Row, type RowList, type Sql, type TransactionSql } from './sqlite.ts';
export { TranslateError } from './dialect.ts';
/** Control's system-of-record database: one SQLite file through a postgres.js-compatible facade. */
export class Database {
 readonly sql: Sql;
 private readonly core: SqliteDatabase;
 constructor(path:string,options:DatabaseOptions={}) {this.core=new SqliteDatabase(path,options);this.sql=this.core.sql(this.core.root);}
 /** Contention diagnostics sink: one pino-compatible JSON line per slow hold, slow wait or busy failure. */
 get diagnostics():DiagnosticsSink {return this.core.diagnostics;}
 set diagnostics(sink:DiagnosticsSink) {this.core.diagnostics=sink;}
 /** Shared node:sqlite handle (better-auth). Statements on it bypass the facade's transaction mutex. */
 get raw() {return this.core.raw;}
 async tx<T>(fn:(sql:Sql)=>Promise<T>):Promise<T> {return this.core.transaction(fn as (sql:TransactionSql)=>Promise<T>);}
 /** A consistent SQLite snapshot for SELECTs, without taking the writer lock. Keep file I/O outside this callback. */
 async readSnapshot<T>(fn:(sql:Sql)=>Promise<T>):Promise<T> {return this.core.transaction(fn,'BEGIN DEFERRED');}
 async migrate(dir?:string):Promise<void> {await this.core.migrate(dir);}
 async close():Promise<void> {await this.core.close();}
}
export type EventInput={runId?:string;agentId?:string;sessionId?:string;sandboxId?:string;generation?:number;sourceSeq?:number;type:string;payload:Record<string,unknown>};
export async function appendEvent(sql:Sql,event:EventInput):Promise<string>{
 if(!('savepoint' in sql))return sql.begin(transaction=>appendEvent(transaction as unknown as Sql,event)) as Promise<string>;
 if(event.sourceSeq!==undefined){const prior=await sql`SELECT seq FROM events WHERE sandbox_id=${event.sandboxId!} AND generation=${event.generation!} AND run_id=${event.runId!} AND source_seq=${event.sourceSeq}`;if(prior[0])return String(prior[0].seq);}
 const [counter]=await sql`UPDATE event_counter SET value=value+1 WHERE singleton=true RETURNING value`;
 const [row]=await sql`INSERT INTO events(seq,run_id,agent_id,session_id,sandbox_id,generation,source_seq,type,payload) VALUES(${counter!.value},${event.runId??null},${event.agentId??null},${event.sessionId??null},${event.sandboxId??null},${event.generation??null},${event.sourceSeq??null},${event.type},${sql.json(z.json().parse(event.payload))}) ON CONFLICT(sandbox_id,generation,run_id,source_seq) DO NOTHING RETURNING seq`;
 if(!row){const [prior]=await sql`SELECT seq FROM events WHERE sandbox_id=${event.sandboxId!} AND generation=${event.generation!} AND run_id=${event.runId!} AND source_seq=${event.sourceSeq!}`;return String(prior!.seq);} await sql`SELECT pg_notify('aos_events',${String(row.seq)})`;return String(row.seq);
}
export async function currentAgentPrincipal(sql:Sql,agentId:string,runId:string,epoch:number):Promise<Principal>{
 const [row]=await sql`SELECT a.id,a.active_run_id,a.lease_epoch,r.session_id,r.state,v.profile FROM agents a JOIN runs r ON r.id=${runId} JOIN sessions s ON s.id=r.session_id JOIN agent_versions v ON v.agent_id=a.id AND v.version=s.profile_version WHERE a.id=${agentId} AND s.agent_id=a.id`;
 if(!row||row.active_run_id!==runId||Number(row.lease_epoch)!==epoch||!['running','waiting_child','waiting_approval'].includes(row.state))throw new AppError('stale_execution_epoch','Run no longer owns agent',409);
 const grants=await sql`SELECT permissions FROM agent_access WHERE agent_id=${agentId} AND revoked_at IS NULL AND principal_id=${'agent:'+agentId}`;
 const profile=z.object({permissions:z.array(z.string())}).parse(row.profile);
 let permissions=profile.permissions.filter(permission=>grants.some(grant=>z.array(z.string()).parse(grant.permissions).includes(permission)));
 const delegations=await sql`SELECT permissions FROM delegations WHERE target_run_id=${runId}`;
 for(const delegation of delegations){const allowed=z.array(z.string()).parse(delegation.permissions);permissions=permissions.filter(permission=>allowed.includes(permission));}
 return {id:'agent:'+agentId,kind:'agent',agentId,runId,sessionId:row.session_id,leaseEpoch:epoch,permissions,prefixes:[]};
}
export async function findIdempotent(sql:Sql,principalId:string,key:string,payload:unknown){const [row]=await sql`SELECT principal_id,key,payload_hash,resource_type,resource_id,response,created_at FROM idempotency WHERE principal_id=${principalId} AND key=${key} FOR UPDATE`;if(row&&row.payload_hash!==payloadHash(payload))throw new AppError('idempotency_conflict','Key already used with different payload',409);return row;}
