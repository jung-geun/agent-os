/**
 * The rows of native_sessions and native_runs that NativeAgentService (native-agent.ts) reads and writes outside transactions, as
 * named statements. Each method returns the query unchanged and unawaited (it runs when awaited, like `db.sql` itself), so a caller
 * that awaits it sees the same rows at the same time as before; the statements are the ones the service had inline, word for word.
 */
import type {Database} from '@agent-os/db';

/** native_sessions statements. */
export class NativeSessionRows {
 constructor(private readonly db:Database){}
 /** A session's title. */
 title(id:unknown){return this.db.sql`SELECT title FROM native_sessions WHERE id=${id}`;}
 /** Marks a session as updated at `at`. */
 touch(at:unknown,id:unknown){return this.db.sql`UPDATE native_sessions SET updated_at=${at} WHERE id=${id}`;}
 /** A session's own model choice (connection and model). */
 model(id:unknown){return this.db.sql`SELECT connection_id,model FROM native_sessions WHERE id=${id}`;}
 /** Sets a session's own model choice. */
 setModel(connectionId:unknown,model:unknown,id:unknown){return this.db.sql`UPDATE native_sessions SET connection_id=${connectionId},model=${model} WHERE id=${id}`;}
 /** Sets a session's own model choice (the same statement as setModel, kept with its original spacing). */
 setModelSpaced(connectionId:unknown,model:unknown,id:unknown){return this.db.sql`UPDATE native_sessions SET connection_id=${connectionId}, model=${model} WHERE id=${id}`;}
 /** The session of a channel reference. */
 idByChannelRef(channel:unknown,externalRef:unknown){return this.db.sql`SELECT id FROM native_sessions WHERE channel=${channel} AND external_ref=${externalRef}`;}
 /** A session's channel and channel reference. */
 channelRef(id:unknown){return this.db.sql`SELECT channel,external_ref FROM native_sessions WHERE id=${id}`;}
 /** Titles of several sessions. */
 titlesOf(ids:readonly unknown[]){return this.db.sql`SELECT id,title FROM native_sessions WHERE id IN ${this.db.sql(ids)}`;}
 /** A session's channel. */
 channel(id:unknown){return this.db.sql`SELECT channel FROM native_sessions WHERE id=${id}`;}
 /** A session's agent profile. */
 agentProfile(id:unknown){return this.db.sql`SELECT agent_profile FROM native_sessions WHERE id=${id}`;}
 /** A session's parent session (null for a main conversation). */
 parentSession(id:unknown){return this.db.sql`SELECT parent_session_id FROM native_sessions WHERE id=${id}`;}
 /** A session's permission mode and 전체 권한 deadline. */
 permission(id:unknown){return this.db.sql`SELECT permission_mode,permission_choice,full_access_until FROM native_sessions WHERE id=${id}`;}
 /** Turns 전체 권한 on until `until`. */
 setFullAccess(until:unknown,id:unknown){return this.db.sql`UPDATE native_sessions SET permission_mode='auto',permission_choice=NULL,full_access_until=${until} WHERE id=${id}`;}
 /** Sets a permission mode (native-permission-mode.ts splitMode), ending 전체 권한. */
 setPermissionMode({mode,choice}:{mode:string;choice:string|null},id:unknown){return this.db.sql`UPDATE native_sessions SET permission_mode=${mode},permission_choice=${choice},full_access_until=NULL WHERE id=${id}`;}
 /** Ends 전체 권한 that is still the one that expired at `until`. */
 expireFullAccess(id:unknown,until:unknown){return this.db.sql`UPDATE native_sessions SET full_access_until=NULL,permission_mode='auto',permission_choice=NULL WHERE id=${id} AND full_access_until=${until} RETURNING id,channel,external_ref`;}
 /** Sessions whose 전체 권한 has a deadline. */
 fullAccessDeadlines(){return this.db.sql`SELECT id,full_access_until FROM native_sessions WHERE full_access_until IS NOT NULL AND full_access_until<>'forever'`;}
 /** 전체 권한 deadlines of main conversations. */
 mainFullAccess(){return this.db.sql`SELECT full_access_until FROM native_sessions WHERE parent_session_id IS NULL AND full_access_until IS NOT NULL`;}
 /** A new web console conversation. */
 insertConsole(id:string,title:string,host?:string,fingerprint?:string){return this.db.sql`INSERT INTO native_sessions(id,title,channel,execution_host,execution_host_fingerprint) VALUES(${id},${title},'console',${host??null},${fingerprint??null})`;}
 executionHost(id:string){return this.db.sql`SELECT execution_host,execution_host_fingerprint FROM native_sessions WHERE id=${id}`;}
 /** A session's title and parent session. */
 titleAndParent(id:unknown){return this.db.sql`SELECT title,parent_session_id FROM native_sessions WHERE id=${id}`;}
 /** A session's channel, channel reference and parent session. */
 channelRefAndParent(id:unknown){return this.db.sql`SELECT channel,external_ref,parent_session_id FROM native_sessions WHERE id=${id}`;}
 /** A session and its parent session. */
 idAndParent(id:unknown){return this.db.sql`SELECT id,parent_session_id FROM native_sessions WHERE id=${id}`;}
}

/** native_runs statements (and the joins that read a run with its session). */
export class NativeRunRows {
 constructor(private readonly db:Database){}
 /** A run's prompt with its session's title. */
 promptAndTitle(id:unknown){return this.db.sql`SELECT r.prompt,s.title FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.id=${id}`;}
 /** A run's request key. */
 idempotencyKey(id:unknown){return this.db.sql`SELECT idempotency_key FROM native_runs WHERE id=${id}`;}
 /** Whether a conversation has a queued main run. */
 hasQueuedMain(sessionId:unknown){return this.db.sql`SELECT 1 FROM native_runs WHERE session_id=${sessionId} AND role='main' AND state='queued' LIMIT 1`;}
 /** Every queued or running run. */
 open(){return this.db.sql`SELECT id,session_id,parent_run_id,role,state,owner_generation FROM native_runs WHERE state IN ('queued','running')`;}
 /** Sub-agents of project conversations that a restart cut off since `since` and that nothing continued yet. */
 interruptedProjectChildren(since:unknown){return this.db.sql`SELECT r.id,r.session_id,r.parent_run_id,s.title,s.parent_session_id AS conversation FROM native_runs r JOIN native_sessions s ON s.id=r.session_id JOIN native_sessions m ON m.id=s.parent_session_id
   WHERE r.role<>'main' AND r.state='interrupted' AND r.error_code='restart_interrupted' AND m.project_id IS NOT NULL AND r.finished_at>=${since}
   AND NOT EXISTS(SELECT 1 FROM native_runs n WHERE n.session_id=r.session_id AND n.created_at>r.created_at)
   AND NOT EXISTS(SELECT 1 FROM native_runs o WHERE o.session_id=m.id AND o.role='main' AND o.created_at>r.finished_at)`;}
 /** States of several runs. */
 statesOf(ids:readonly unknown[]){return this.db.sql`SELECT id,state FROM native_runs WHERE id IN ${this.db.sql(ids)}`;}
 /** A conversation's queued or running main runs. */
 openMainIds(sessionId:unknown){return this.db.sql`SELECT id FROM native_runs WHERE session_id=${sessionId} AND role='main' AND state IN ('queued','running')`;}
 /** A main run without a prompt, running from `startedAt` (notices and command runs). */
 insertRunningMain(generation:unknown,id:unknown,sessionId:unknown,key:unknown,promptHash:unknown,startedAt:unknown){return this.db.sql`INSERT INTO native_runs(owner_generation,id,session_id,role,idempotency_key,prompt,prompt_hash,state,started_at) VALUES(${generation},${id},${sessionId},'main',${key},'',${promptHash},'running',${startedAt})`;}
 /** The role of a session's first run. */
 firstRole(sessionId:unknown){return this.db.sql`SELECT role FROM native_runs WHERE session_id=${sessionId} ORDER BY created_at,rowid LIMIT 1`;}
 /** A run's session. */
 sessionOf(id:unknown){return this.db.sql`SELECT session_id FROM native_runs WHERE id=${id}`;}
 /** A run's parent run. */
 parentRun(id:unknown){return this.db.sql`SELECT parent_run_id FROM native_runs WHERE id=${id}`;}
 /** The run of a request key in a session, with its state. */
 byKey(sessionId:unknown,key:unknown){return this.db.sql`SELECT id,state FROM native_runs WHERE session_id=${sessionId} AND idempotency_key=${key}`;}
 /** A conversation's newest main run that made a model call. */
 lastAnsweredMain(sessionId:unknown){return this.db.sql`SELECT id FROM native_runs WHERE session_id=${sessionId} AND role='main' AND turns>0 ORDER BY created_at DESC,rowid DESC LIMIT 1`;}
 /** The run of a request key in a session. */
 idByKey(sessionId:unknown,key:unknown){return this.db.sql`SELECT id FROM native_runs WHERE session_id=${sessionId} AND idempotency_key=${key}`;}
 /** Tokens all runs of a session used. */
 sessionTokens(sessionId:unknown){return this.db.sql`SELECT coalesce(sum(total_tokens),0) AS value FROM native_runs WHERE session_id=${sessionId}`;}
 /** A session's newest run. */
 newest(sessionId:unknown){return this.db.sql`SELECT id FROM native_runs WHERE session_id=${sessionId} ORDER BY created_at DESC,rowid DESC LIMIT 1`;}
 /** A run's state, answer and error message. */
 result(id:unknown){return this.db.sql`SELECT state,final_text,error_message,error_code FROM native_runs WHERE id=${id}`;}
 /** A conversation's running main run owned by another generation. */
 runningMainElsewhere(sessionId:unknown,generation:unknown){return this.db.sql`SELECT id,owner_generation FROM native_runs WHERE session_id=${sessionId} AND role='main' AND state='running' AND owner_generation IS NOT NULL AND owner_generation<>${generation} ORDER BY started_at DESC LIMIT 1`;}
 /** How many queued runs a generation owns. */
 queuedCountOf(generation:unknown){return this.db.sql`SELECT count(*)::int AS value FROM native_runs WHERE state='queued' AND owner_generation=${generation}`;}
 /** Hands queued main runs (unowned or of `from`) to generation `to`. */
 adoptQueuedMain(to:unknown,from:unknown){return this.db.sql`UPDATE native_runs SET owner_generation=${to} WHERE state='queued' AND role='main' AND (owner_generation IS NULL OR owner_generation=${from}) RETURNING id`;}
 /** Queued or running runs owned by another generation. */
 openElsewhere(generation:unknown){return this.db.sql`SELECT id,session_id,parent_run_id,role,state,owner_generation FROM native_runs WHERE state IN ('queued','running') AND owner_generation IS NOT NULL AND owner_generation<>${generation}`;}
 /** Hands one queued run from generation `from` to `to`. */
 handOverQueued(to:unknown,id:unknown,from:unknown){return this.db.sql`UPDATE native_runs SET owner_generation=${to} WHERE id=${id} AND state='queued' AND owner_generation=${from}`;}
 /** Running main runs of chat channel conversations owned by another generation. */
 runningChannelMainsElsewhere(generation:unknown){return this.db.sql`SELECT r.id,r.session_id,r.owner_generation,s.channel,s.external_ref FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.role='main' AND r.state='running' AND r.owner_generation IS NOT NULL AND r.owner_generation<>${generation} AND s.channel<>'console' AND s.external_ref IS NOT NULL`;}
 /** Whether a session has a run of a request key. */
 hasKey(sessionId:unknown,key:unknown){return this.db.sql`SELECT 1 AS one FROM native_runs WHERE session_id=${sessionId} AND idempotency_key=${key} LIMIT 1`;}
 /** A conversation's running main runs, newest first. */
 runningMain(sessionId:unknown){return this.db.sql`SELECT id,owner_generation FROM native_runs WHERE session_id=${sessionId} AND role='main' AND state='running' ORDER BY started_at DESC,rowid DESC LIMIT 5`;}
 /** A main run's state and prompt. */
 mainPrompt(id:unknown,sessionId:unknown){return this.db.sql`SELECT id,state,prompt,prompt_hash FROM native_runs WHERE id=${id} AND session_id=${sessionId} AND role='main'`;}
 /** Replaces a queued run's prompt. */
 editQueued(prompt:unknown,promptHash:unknown,id:unknown){return this.db.sql`UPDATE native_runs SET prompt=${prompt},prompt_hash=${promptHash} WHERE id=${id} AND state='queued' RETURNING id`;}
 /** A conversation's queued main runs in order. */
 queuedMain(sessionId:unknown){return this.db.sql`SELECT id,created_at FROM native_runs WHERE session_id=${sessionId} AND role='main' AND state='queued' ORDER BY created_at,rowid`;}
 /** A run's state. */
 state(id:unknown){return this.db.sql`SELECT state FROM native_runs WHERE id=${id}`;}
 /** A run's identity, state and owning generation. */
 stateRow(id:unknown){return this.db.sql`SELECT id,session_id,parent_run_id,role,state,owner_generation FROM native_runs WHERE id=${id}`;}
 /** Every queued run. */
 queued(){return this.db.sql`SELECT id,session_id,parent_run_id,role FROM native_runs WHERE state='queued'`;}
 /** Every queued main run. */
 queuedMainIds(){return this.db.sql`SELECT id FROM native_runs WHERE state='queued' AND role='main'`;}
 /** Gives run `id` the queue place (created_at) of run `from`. */
 takePlace(from:unknown,id:unknown){return this.db.sql`UPDATE native_runs SET created_at=(SELECT created_at FROM native_runs WHERE id=${from}) WHERE id=${id} AND EXISTS(SELECT 1 FROM native_runs WHERE id=${from})`;}
 /** Appends to a queued run's prompt. */
 appendPrompt(text:unknown,id:unknown){return this.db.sql`UPDATE native_runs SET prompt=prompt||${text} WHERE id=${id} AND state='queued'`;}
 /** Records the end of a queued or running run. */
 finish(state:unknown,finalText:unknown,errorCode:unknown,errorMessage:unknown,tokens:unknown,turns:unknown,finishedAt:unknown,id:unknown,question?:string|null,ask?:unknown){return this.db.sql.begin(async sql=>{
  const saved=await sql`UPDATE native_runs SET state=${state},final_text=${finalText},error_code=${errorCode},error_message=${errorMessage},total_tokens=${tokens},turns=${turns},finished_at=${finishedAt} WHERE id=${id} AND state IN ('queued','running') RETURNING role,channel_delivery_version`;
  if(saved[0]?.role==='main'&&saved[0].channel_delivery_version===1)await sql`INSERT INTO native_channel_deliveries(run_id,platform,ref,finished_at,live_id,guild_id,question,ask)
   SELECT run_id,platform,ref,finished_at,live_id,guild_id,${question??null},${ask?JSON.stringify(ask):null} FROM native_channel_delivery_candidates WHERE run_id=${id} AND ref NOT LIKE 'googlechat:%'
   ON CONFLICT(run_id) DO NOTHING`;
  return saved;
 });}
 /** Sessions with a running main run owned by another generation. */
 runningMainSessionsElsewhere(generation:unknown){return this.db.sql`SELECT session_id FROM native_runs WHERE state='running' AND role='main' AND owner_generation IS NOT NULL AND owner_generation<>${generation}`;}
 /** The oldest queued main runs. */
 nextQueuedMain(limit:unknown){return this.db.sql`SELECT id,session_id,parent_run_id,role,prompt,state,final_text,error_code,error_message,model,total_tokens,turns,created_at,started_at,finished_at,rewound_at,rewind_id,idempotency_key,prompt_hash,owner_generation FROM native_runs WHERE state='queued' AND role='main' ORDER BY created_at,rowid LIMIT ${limit}`;}
 /** Starts a queued run for a generation (when no other generation owns it). */
 claimFor(startedAt:unknown,generation:unknown,id:unknown){return this.db.sql`UPDATE native_runs SET state='running',started_at=${startedAt},owner_generation=${generation} WHERE id=${id} AND state='queued' AND (owner_generation IS NULL OR owner_generation=${generation}) RETURNING id,prompt`;}
 /** Starts a queued run. */
 claim(startedAt:unknown,id:unknown){return this.db.sql`UPDATE native_runs SET state='running',started_at=${startedAt} WHERE id=${id} AND state='queued' RETURNING id,prompt`;}
 /** A run's children with their sub-session titles and states. */
 childTitles(parentId:unknown){return this.db.sql`SELECT r.id,s.title,r.state FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.parent_run_id=${parentId} ORDER BY r.created_at`;}
 /** When a run started. */
 startedAt(id:unknown){return this.db.sql`SELECT started_at FROM native_runs WHERE id=${id}`;}
 /** How many queued or running main runs a conversation has. */
 openMainCount(sessionId:unknown){return this.db.sql`SELECT count(*) AS value FROM native_runs WHERE session_id=${sessionId} AND role='main' AND state IN ('queued','running')`;}
 /** Other generations that own some of these queued or running runs. */
 ownersElsewhere(ids:readonly unknown[],generation:unknown){return this.db.sql`SELECT owner_generation FROM native_runs WHERE id IN ${this.db.sql(ids)} AND state IN ('queued','running') AND owner_generation IS NOT NULL AND owner_generation<>${generation}`;}
 /** A run's role and parent run. */
 roleRow(id:unknown){return this.db.sql`SELECT id,role,parent_run_id FROM native_runs WHERE id=${id}`;}
 /** A run's identity. */
 identity(id:unknown){return this.db.sql`SELECT id,session_id,parent_run_id,role FROM native_runs WHERE id=${id}`;}
 /** Whether a conversation has a succeeded main run that made a model call. */
 hasAnsweredMain(sessionId:unknown){return this.db.sql`SELECT id FROM native_runs r WHERE session_id=${sessionId} AND role='main' AND state='succeeded' AND turns>0
  AND NOT EXISTS (SELECT 1 FROM native_events e WHERE e.run_id=r.id AND e.type='run.started' AND json_extract(e.payload,'$.engine') IS NOT NULL) LIMIT 1`;}
 // Keep wait_agent/list_agents projections stable while a newer Control adds columns.
 /** A child run of `parentId`, or of a sub-session of its session. */
 childInTree(id:unknown,parentId:unknown,parentSessionId:unknown){return this.db.sql`SELECT r.id,r.session_id,r.parent_run_id,r.role,r.prompt,r.state,r.final_text,r.error_code,r.error_message,r.model,r.total_tokens,r.turns,r.created_at,r.started_at,r.finished_at,r.rewound_at,r.rewind_id,r.idempotency_key,r.prompt_hash,r.owner_generation FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.id=${id} AND r.parent_run_id IS NOT NULL AND (r.parent_run_id=${parentId} OR s.parent_session_id=${parentSessionId})`;}
 /** A child run of `parentId`. */
 childOf(id:unknown,parentId:unknown){return this.db.sql`SELECT id,session_id,parent_run_id,role,prompt,state,final_text,error_code,error_message,model,total_tokens,turns,created_at,started_at,finished_at,rewound_at,rewind_id,idempotency_key,prompt_hash,owner_generation FROM native_runs WHERE id=${id} AND parent_run_id=${parentId}`;}
 /** A run's children and the runs listed in `idsJson`, in order. */
 childrenAnd(parentId:unknown,idsJson:unknown){return this.db.sql`SELECT id,session_id,parent_run_id,role,prompt,state,final_text,error_code,error_message,model,total_tokens,turns,created_at,started_at,finished_at,rewound_at,rewind_id,idempotency_key,prompt_hash,owner_generation FROM native_runs WHERE parent_run_id=${parentId} OR id IN (SELECT value FROM json_each(${idsJson})) ORDER BY created_at,rowid`;}
 /** A run's children in order. */
 children(parentId:unknown){return this.db.sql`SELECT id,session_id,parent_run_id,role,prompt,state,final_text,error_code,error_message,model,total_tokens,turns,created_at,started_at,finished_at,rewound_at,rewind_id,idempotency_key,prompt_hash,owner_generation FROM native_runs WHERE parent_run_id=${parentId} ORDER BY created_at,rowid`;}
 /** Records the model a run uses. */
 setModel(model:unknown,id:unknown){return this.db.sql`UPDATE native_runs SET model=${model} WHERE id=${id}`;}
}
