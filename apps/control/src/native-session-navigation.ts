import type {Database} from '@agent-os/db';
import type {NativeAgentService} from './native-agent.ts';
import type {ConsoleSession,OpenClawRunDeps} from './native-tools-openclaw/run-tools.ts';

// This is not the console sidebar: no previews, saved transcripts, attachments, or event payloads
// leave this projection. Check the entire session for foreign ingress, not just the newest event.
const eligible = `s.channel='console' AND s.external_ref IS NULL AND s.archived_at IS NULL
 AND s.title NOT LIKE '🔌 %' AND s.title NOT LIKE 'API · %'
 AND NOT EXISTS (SELECT 1 FROM native_runs r WHERE r.session_id=s.id AND r.idempotency_key LIKE 'mcp:%')
 AND NOT EXISTS (SELECT 1 FROM project_sessions ps WHERE ps.session_id=s.id AND ps.origin_id IS NOT NULL)
 AND NOT EXISTS (SELECT 1 FROM native_events e WHERE e.session_id=s.id AND e.type IN ('run.queued','run.steered','run.merged')
  AND (json_extract(e.payload,'$.origin') IS NOT NULL OR (json_extract(e.payload,'$.requester.kind') IS NOT NULL
   AND NOT (json_extract(e.payload,'$.requester.kind')='owner' OR (json_extract(e.payload,'$.requester.kind')='orchestrator'
    AND coalesce(json_extract(e.payload,'$.requester.on.kind'),'')='owner')))))`;

const noPrivate=`NOT EXISTS (SELECT 1 FROM project_private_contexts pc WHERE pc.session_id=s.id)`;
const scope = `WITH RECURSIVE scope(id, parent_session_id, root, project, private, safe_title, depth) AS (
 SELECT s.id,NULL,s.id,p.slug,NOT ${noPrivate},p.name,0 FROM native_sessions s
 LEFT JOIN project_sessions ps ON ps.session_id=s.id
 LEFT JOIN projects p ON p.id=coalesce(s.project_id,ps.project_id)
 WHERE s.parent_session_id IS NULL AND s.voice_owner_id IS NULL AND ${eligible}
 AND (p.id IS NULL OR p.state<>'archived')
 AND (${noPrivate} OR p.session_id=s.id)
 AND ($1 IS NULL OR s.id=$1)
 UNION ALL
 SELECT s.id,s.parent_session_id,scope.root,scope.project,0,NULL,scope.depth+1 FROM scope JOIN native_sessions s ON s.parent_session_id=scope.id
 WHERE $1 IS NOT NULL AND scope.depth<20 AND NOT scope.private AND ${noPrivate} AND ${eligible}
)`;

// Use the same predicate inside the enqueue transaction and immediately before admitting a steer.
export async function writableNavigationSession(sql:Database['sql'],id:string,source=false){
 const [row]=await sql.unsafe(`SELECT 1 FROM native_sessions s WHERE s.id=$1 AND s.parent_session_id IS NULL
  AND ($2=1 OR s.voice_owner_id IS NULL) AND s.project_id IS NULL AND NOT EXISTS (SELECT 1 FROM project_sessions ps WHERE ps.session_id=s.id)
  AND ${noPrivate} AND ${eligible}`, [id,source?1:0]);
 return !!row;
}

const projection=`SELECT scope.id,scope.parent_session_id,scope.root,scope.project,CASE WHEN scope.private THEN scope.safe_title ELSE s.title END AS title,s.updated_at,
 (SELECT r.state FROM native_runs r WHERE r.session_id=s.id AND r.rewound_at IS NULL
  ORDER BY (r.state='running') DESC,(r.state='queued') DESC,r.created_at DESC,r.rowid DESC LIMIT 1) AS state,
 (SELECT r.id FROM native_runs r WHERE r.session_id=s.id AND NOT scope.private AND r.rewound_at IS NULL AND r.state='running'
  ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1) AS active_run
 FROM scope JOIN native_sessions s ON s.id=scope.id`;
const item=(row:Record<string,unknown>):ConsoleSession=>({id:String(row.id),channel:'console',parentSessionId:row.parent_session_id?String(row.parent_session_id):null,rootSessionId:String(row.root),title:String(row.title),updatedAt:String(row.updated_at),lastState:row.state?String(row.state):null,activeRunId:row.active_run?String(row.active_run):null,...row.project?{project:String(row.project)}:{}});

/** Owner-only store. The tool checks live caller authority before and after each read. */
export function sessionNavigation(db:Database){
 // A guessed child id must still resolve through its whole authorized parent chain.
 const get=async(id:string)=>{
  const [root]=await db.sql`WITH RECURSIVE ancestry(id,parent,depth) AS (
   SELECT id,parent_session_id,0 FROM native_sessions WHERE id=${id}
   UNION ALL SELECT s.id,s.parent_session_id,a.depth+1 FROM ancestry a JOIN native_sessions s ON s.id=a.parent WHERE a.depth<20
  ) SELECT id FROM ancestry WHERE parent IS NULL`;
  if(!root)return null;
  const [row]=await db.sql.unsafe(`${scope} ${projection} WHERE s.id=$2`,[root.id,id]);
  return row?item(row):null;
 };
 return {
  get,
  async list(input:{parentSessionId?:string|undefined;activeOnly?:boolean|undefined}={}){
   const parent=input.parentSessionId?await get(input.parentSessionId):null;
   if(input.parentSessionId&&!parent)return [];
   const rows=await db.sql.unsafe(`${scope} ${projection}
    WHERE (($2 IS NULL AND scope.depth=0) OR scope.parent_session_id=$2)
    AND ($3=0 OR state IN ('running','queued')) ORDER BY s.updated_at DESC LIMIT 200`,[parent?.rootSessionId??null,input.parentSessionId??null,input.activeOnly?1:0]);
   return rows.map(item);
  },
  async turns(session:ConsoleSession,limit:number){
   // Child prompts are agent instructions and can include private context; only show their
   // user-facing final answer. Main prompts are shown only if recorded as literal owner input.
   const rows=await db.sql.unsafe(`${scope}, owner_runs(id, session_id, depth) AS (
    SELECT r.id,r.session_id,0 FROM native_runs r JOIN scope ON scope.id=r.session_id AND scope.depth=0 AND NOT scope.private
    WHERE r.rewound_at IS NULL AND EXISTS (SELECT 1 FROM native_events q WHERE q.run_id=r.id AND q.type='run.queued'
     AND (json_extract(q.payload,'$.requester.kind')='owner' OR json_extract(q.payload,'$.requester.on.kind')='owner'))
    UNION ALL
    SELECT r.id,r.session_id,o.depth+1 FROM owner_runs o JOIN native_runs r ON r.parent_run_id=o.id
    JOIN scope ON scope.id=r.session_id AND scope.parent_session_id=o.session_id
    WHERE r.rewound_at IS NULL AND o.depth<20
   ) SELECT r.id,r.state,r.created_at,r.final_text,
    CASE WHEN r.parent_run_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM native_events m WHERE m.run_id=r.id AND m.type='run.merged')
     AND EXISTS (SELECT 1 FROM native_events q WHERE q.run_id=r.id AND q.type='run.queued'
      AND json_extract(q.payload,'$.typed')=1 AND json_extract(q.payload,'$.requester.kind')='owner') THEN r.prompt END AS prompt
   FROM owner_runs o JOIN native_runs r ON r.id=o.id WHERE o.session_id=$2
   ORDER BY r.created_at DESC,r.rowid DESC LIMIT $3`,[session.rootSessionId??session.id,session.id,limit]);
   return rows.map(row=>({runId:String(row.id),prompt:typeof row.prompt==='string'?row.prompt:null,answer:typeof row.final_text==='string'?row.final_text:null,state:String(row.state),at:String(row.created_at)}));
  },
 };
}

export function sessionNavigationTools(db:Database,agent:NativeAgentService):NonNullable<OpenClawRunDeps['sessions']>{
 const navigation=sessionNavigation(db);
 return {
  ...navigation,sourceAllowed:id=>writableNavigationSession(db.sql,id,true),turns:(_id,limit,session)=>navigation.turns(session,limit),handoff:agent.mainHandoff,
  create:title=>agent.createSession({title}),submit:(id,input,requester)=>agent.submit(id,input,requester,true),
  completion:(id,signal)=>agent.completion(id,signal),steer:(id,run,message,key,requester,authorize)=>agent.steerNavigation(id,run,message,key,requester,authorize),
 };
}
