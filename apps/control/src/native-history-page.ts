import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {Sql} from '@agent-os/db';

export const historyPageTurns=30;
export const historyPageBytes=512*1024;
const Cursor=z.object({session:z.uuid(),at:z.string().max(40),id:z.uuid(),pinned:z.array(z.uuid())});
export function decodeHistoryCursor(session:string,before:string|undefined){
 if(!before)return null;
 try{
  const value=Cursor.parse(JSON.parse(Buffer.from(before,'base64url').toString('utf8')));
  if(value.session===session)return value;
 }catch{/* malformed or from another conversation */}
 throw new AppError('invalid_input','이 대화의 이전 페이지 위치가 올바르지 않습니다.',422);
}
export const historyCursor=(session:string,row:Record<string,unknown>,pinned:string[])=>Buffer.from(JSON.stringify({session,at:row.created_at,id:row.id,pinned})).toString('base64url');

/** The viewed session plus every nested sub-session (including workers resumed in the same sub-session). */
export const historyScope=`scope(id) AS (SELECT $1 UNION ALL SELECT s.id FROM native_sessions s JOIN scope ON s.parent_session_id=scope.id)`;
export async function historyLastSeq(sql:Sql,id:string){
 const [top]=await sql.unsafe(`WITH RECURSIVE ${historyScope} SELECT max((SELECT seq FROM native_events WHERE session_id=scope.id AND type<>'model.usage' ORDER BY seq DESC LIMIT 1)) AS seq FROM scope`,[id]);
 return Number(top?.seq??0);
}
export function historyRoots(sql:Sql,id:string,before:ReturnType<typeof decodeHistoryCursor>){
 const past=before?'AND (created_at,id)<($2,$3) AND id NOT IN (SELECT value FROM json_each($4))':'';
 return sql.unsafe(`SELECT id,created_at FROM native_runs WHERE session_id=$1 ${past} ORDER BY created_at DESC,id DESC LIMIT ${historyPageTurns+1}`,
  before?[id,before.at,before.id,JSON.stringify(before.pinned)]:[id]);
}
/** Reach a turn's root from active (or explicitly requested) runs, without walking completed turns. */
export async function historyPinned(sql:Sql,id:string,include:string[]){
 const rows=await sql.unsafe(`WITH RECURSIVE ${historyScope},
  ancestors(id,parent_run_id,session_id) AS (
   SELECT r.id,r.parent_run_id,r.session_id FROM native_runs r WHERE r.state IN ('queued','running') AND r.session_id IN (SELECT id FROM scope)
   UNION SELECT r.id,r.parent_run_id,r.session_id FROM native_runs r WHERE r.id IN (SELECT value FROM json_each($2))
   UNION SELECT p.id,p.parent_run_id,p.session_id FROM ancestors a JOIN native_runs p ON p.id=a.parent_run_id WHERE a.session_id<>$1
  ) SELECT id FROM ancestors WHERE session_id=$1`,[id,JSON.stringify(include)]);
 return rows.map(row=>String(row.id));
}
const tree=`tree(root,id) AS (SELECT id,id FROM native_runs WHERE id IN (SELECT value FROM json_each($1)) UNION ALL SELECT tree.root,c.id FROM tree JOIN native_runs c ON c.parent_run_id=tree.id)`;
/** Estimate before reading large payloads into JS. A turn is indivisible, including all of its descendants. */
export async function historySizes(sql:Sql,ids:string[]){
 if(!ids.length)return new Map<string,number>();
 const rows=await sql.unsafe(`WITH RECURSIVE ${tree} SELECT t.root,
  sum(1024+coalesce(length(cast(r.prompt AS blob)),0)+coalesce(length(cast(r.final_text AS blob)),0)+coalesce(length(cast(r.error_message AS blob)),0)+
    coalesce((SELECT sum(256+length(cast(e.payload AS blob))) FROM native_events e WHERE e.run_id=t.id AND e.type<>'model.usage'),0)) AS bytes
  FROM tree t JOIN native_runs r ON r.id=t.id GROUP BY t.root`,[JSON.stringify(ids)]);
 return new Map(rows.map(row=>[String(row.root),Number(row.bytes)]));
}
export async function historyRows(sql:Sql,ids:string[]){
 if(!ids.length)return {runs:[],events:[]};
 const runs=await sql.unsafe(`WITH RECURSIVE ${tree} SELECT t.root,r.*,
  (SELECT json_extract(q.payload,'$.sender') FROM native_events q WHERE q.run_id=r.id AND q.type='run.queued' LIMIT 1) AS sender,
  (SELECT json_extract(q.payload,'$.wake') FROM native_events q WHERE q.run_id=r.id AND q.type IN ('run.queued','run.started') AND json_extract(q.payload,'$.wake') IS NOT NULL ORDER BY q.seq LIMIT 1) AS wake
  FROM tree t JOIN native_runs r ON r.id=t.id ORDER BY r.created_at,r.id`,[JSON.stringify(ids)]);
 const events=await sql.unsafe(`WITH RECURSIVE ${tree} SELECT t.root,e.*,r.parent_run_id,r.role
  FROM tree t JOIN native_runs r ON r.id=t.id CROSS JOIN native_events e INDEXED BY native_events_run ON e.run_id=t.id WHERE e.type<>'model.usage' ORDER BY e.seq`,[JSON.stringify(ids)]);
 return {runs,events};
}
