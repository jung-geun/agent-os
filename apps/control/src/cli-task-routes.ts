import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {CliTasks,type CliTask} from '@agent-os/contracts/cli-models';
import {taskGraphLine,type TaskGraphNodeState} from '@agent-os/contracts/native-task-graph';
import type {NativeAgentService} from './native-agent.ts';
import {redactSecretText} from './secret-patterns.ts';

/*
 * GET /api/cli/tasks?session=<id>: the sub-agents and background jobs of every conversation of this AgentOS, for the panel the agent TUI
 * opens with ← ← (scripts/agentos-cli/tui-tasks.ts). Read-only and owner-only: the owner CLI token on the loopback (cli-routes.ts
 * authorizeCli); agents never reach it (agent-route-policy.ts: deny). No new state: a sub-agent is the newest run of its session (as in
 * native-panes.ts), a job the newest `run.job` event of its id. Working ones first, then those that ended in the last 24 hours; in both
 * the items of `session` (the conversation the terminal shows) first, then the newest. Prompts and answers are never read here; a running
 * job carries what it waits for and the masked end of its output (session-activity.ts). Titles and labels go through the same secret masking as the other views. `wait_agent` jobs are left out: they only wait
 * for a sub-agent that is listed itself. Terminals an agent session made that still work are listed as running jobs (id `terminal:<address>`),
 * and a task graph is one job (id `graph:<id>`, its tasks' states as the detail; the tasks at work are listed as sub-agents too). Stopping a
 * sub-agent is POST /api/cli/runs/:id/cancel, a job POST /api/cli/sessions/:id/background/stop.
 */

export const taskLimits={max:200,recentHours:24,titleMax:200,errorMax:200} as const;
export interface CliTaskDeps {local:(request:FastifyRequest)=>void;agent:Pick<NativeAgentService,'db'|'questions'|'jobAlive'>&Partial<Pick<NativeAgentService,'sessionTerminals'|'runningJobFacts'>>;now?:(()=>number)|undefined}

const text=(value:unknown)=>value===null||value===undefined?null:String(value);
const flatten=/\s+/g;
const line=(value:unknown,max:number)=>{
 const masked=redactSecretText(String(value??'')),flat=masked.replaceAll(flatten,' ').trim();
 return flat.length>max?flat.slice(0,max-1)+'…':flat;
};
const payloadOf=(raw:unknown):Record<string,unknown>=>{
 if(typeof raw==='string'){try{return JSON.parse(raw) as Record<string,unknown>;}catch{return {};}}
 return raw&&typeof raw==='object'?raw as Record<string,unknown>:{};
};
const at=(value:unknown)=>{const time=value?Date.parse(String(value)):NaN;return Number.isFinite(time)?new Date(time).toISOString():null;};
export const taskOpen=(state:CliTask['state'])=>state==='running'||state==='queued'||state==='blocked';

export async function readTasks({agent,now=Date.now}:Omit<CliTaskDeps,'local'>,session:string|null):Promise<CliTasks>{
 const {sql}=agent.db,since=new Date(now()-taskLimits.recentHours*3600_000).toISOString(),shown=session??'';
 const [agents,jobs,terminals,durable,graphs,facts]=await Promise.all([
  sql`WITH recent AS (SELECT r.id,r.session_id,r.role,r.state,r.model,r.error_message,r.created_at,r.started_at,r.finished_at,s.title,s.parent_session_id AS parent, (SELECT coalesce(v.outcome,'pending') FROM native_agent_board_verifications v JOIN native_agent_board_workers w ON w.board_id=v.board_id AND w.session_id=v.worker WHERE w.session_id=r.session_id AND w.parent_run_id=r.parent_run_id ORDER BY v.request_seq DESC LIMIT 1) AS verification,(SELECT b.last_seq FROM native_agent_board_workers w JOIN native_agent_boards b ON b.id=w.board_id WHERE w.session_id=s.id AND w.parent_run_id=r.parent_run_id) AS board_messages,
    row_number() OVER (PARTITION BY r.session_id ORDER BY r.created_at DESC,r.rowid DESC) AS n
    FROM native_runs r JOIN native_sessions s ON s.id=r.session_id
    WHERE s.parent_session_id IS NOT NULL AND (r.state IN ('queued','running') OR r.finished_at>=${since}))
   SELECT recent.*,p.title AS parent_title FROM recent JOIN native_sessions p ON p.id=recent.parent
   WHERE n=1 AND (p.archived_at IS NULL OR recent.state IN ('queued','running'))
   ORDER BY (recent.state IN ('queued','running')) DESC,(recent.parent=${shown}) DESC,coalesce(recent.finished_at,recent.started_at,recent.created_at) DESC LIMIT ${taskLimits.max}`,
  sql`WITH runs AS (SELECT id,state FROM native_runs WHERE state IN ('queued','running') OR created_at>=${since} OR finished_at>=${since}),
    events AS (SELECT e.run_id,e.session_id,e.payload,e.created_at,runs.state AS run_state,json_extract(e.payload,'$.jobId') AS job,json_extract(e.payload,'$.state') AS state,
     row_number() OVER (PARTITION BY e.run_id,json_extract(e.payload,'$.jobId') ORDER BY e.seq DESC) AS n,
     min(e.created_at) OVER (PARTITION BY e.run_id,json_extract(e.payload,'$.jobId')) AS first_at
     FROM runs CROSS JOIN native_events e WHERE e.run_id=runs.id AND e.type='run.job')
   SELECT events.*,coalesce(s.parent_session_id,s.id) AS main,coalesce(p.title,s.title) AS main_title FROM events
    JOIN native_sessions s ON s.id=events.session_id LEFT JOIN native_sessions p ON p.id=s.parent_session_id
   WHERE n=1 AND job IS NOT NULL AND coalesce(json_extract(events.payload,'$.tool'),'')<>'wait_agent' AND coalesce(p.archived_at,s.archived_at) IS NULL
   ORDER BY (events.state='running') DESC,(coalesce(s.parent_session_id,s.id)=${shown}) DESC,events.created_at DESC LIMIT ${taskLimits.max}`,
  agent.sessionTerminals?.()??[],
  sql`SELECT run_id,job_id FROM native_background_jobs WHERE state='running'`,
  sql`SELECT g.*,s.title AS main_title,(SELECT json_group_array(json_object('id',n.node_id,'state',n.state)) FROM (SELECT node_id,state FROM native_task_graph_nodes WHERE graph_id=g.id ORDER BY position) n) AS nodes,(SELECT count(*) FROM native_agent_board_verifications v WHERE v.board_id=g.id AND v.outcome IS NULL) AS verifying
   FROM native_task_graphs g JOIN native_sessions s ON s.id=g.session_id WHERE s.archived_at IS NULL AND (g.state='running' OR g.finished_at>=${since})
   ORDER BY (g.state='running') DESC,(g.session_id=${shown}) DESC,coalesce(g.finished_at,g.created_at) DESC LIMIT ${taskLimits.max}`,
  agent.runningJobFacts?.()??[],
 ]);
 const factOf=new Map(facts.map(item=>['job:'+item.runId+':'+item.jobId,item]));
 const recorded=new Set(durable.map(row=>String(row.run_id)+':'+String(row.job_id)));
 const items:CliTask[]=[
  ...agents.map((row):CliTask=>{
   const child=String(row.session_id),state=String(row.state),error=row.error_message?line(row.error_message,taskLimits.errorMax):'';
   return {id:'agent:'+child,kind:'agent',title:line(row.title,taskLimits.titleMax)||'하위 에이전트',
    state:state==='running'&&agent.questions.open(child).length?'blocked':state==='interrupted'?'failed':state as CliTask['state'],
    sessionId:String(row.parent),sessionTitle:line(row.parent_title,taskLimits.titleMax),childSessionId:child,runId:String(row.id),model:text(row.model),
    startedAt:at(row.started_at),finishedAt:at(row.finished_at),
    detail:[row.role==='coding'?'코딩 에이전트':'작업 에이전트',state==='interrupted'?'중단됨':'',Number(row.board_messages)>0?'보드 '+String(row.board_messages)+'개':'',row.verification==='pending'?'검증 대기':row.verification==='confirmed'?'검증 확인':row.verification==='refuted'?'검증 반증':row.verification==='not_checked'?'검증하지 않음':'',error].filter(Boolean).join(' · ')};
  }),
  ...jobs.map((row):CliTask=>{
   const payload=payloadOf(row.payload),runId=String(row.run_id),jobId=String(row.job),tool=line(payload.tool,60);
   // Control writes the end of every job; one still "running" whose run is over and that no process holds ended with a restart.
   // A recorded job that still runs is taken over after a restart, or looked after by another generation.
   const lost=row.state==='running'&&row.run_state!=='running'&&row.run_state!=='queued'&&!agent.jobAlive(runId,jobId)&&!recorded.has(runId+':'+jobId);
   const known=z.enum(['running','succeeded','failed','cancelled']).safeParse(row.state),state=lost||!known.success?'failed':known.data;
   const now=state==='running'?factOf.get('job:'+runId+':'+jobId):undefined;
   return {...now?{waitsFor:now.waitsFor,output:now.output}:{},id:'job:'+runId+':'+line(jobId,60),kind:'job',title:line(payload.label,taskLimits.titleMax)||tool||'백그라운드 작업',state,
    sessionId:String(row.main),sessionTitle:line(row.main_title,taskLimits.titleMax),childSessionId:null,runId:null,model:null,
    startedAt:at(row.first_at),finishedAt:state==='running'||lost?null:at(row.created_at),
    detail:[tool,payload.detached===true?'분리 실행':'',payload.recovered===true?'재시작 뒤 복구':'',payload.interrupted===true?'중단됨':'',typeof payload.reruns==='number'?'다시 실행 '+payload.reruns+'회':'',lost?'끝난 기록이 없습니다 (Control이 다시 시작되면서 끊김)':''].filter(Boolean).join(' · ')||null};
  }),
  // So is a task graph: running while tasks are left, blocked while it only waits for the owner.
  ...graphs.map((row):CliTask=>{
   const nodes=(typeof row.nodes==='string'?JSON.parse(row.nodes):row.nodes??[]) as {id:string;state:TaskGraphNodeState}[],running=row.state==='running';
   return {id:'graph:'+String(row.id),kind:'job',title:line('작업 그래프 '+String(row.title),taskLimits.titleMax),state:running?row.stuck_reason?'blocked':'running':row.state==='cancelled'?'cancelled':row.state==='succeeded'?'succeeded':'failed',
    sessionId:String(row.session_id),sessionTitle:line(row.main_title,taskLimits.titleMax),childSessionId:null,runId:null,model:null,startedAt:at(row.created_at),finishedAt:at(row.finished_at),
    detail:line((row.stuck_reason?String(row.stuck_reason)+' · ':'')+taskGraphLine(nodes)+(Number(row.verifying)>0?' · 검증 대기 '+String(row.verifying)+'개':''),400)};
  }),
  // A working terminal is shown as a job: the kind every TUI version knows (CliTask.kind), told apart by its id and detail.
  ...terminals.filter(item=>!item.archived).map(({work,mainId,mainTitle}):CliTask=>({id:'terminal:'+work.address,kind:'job',title:line(work.label,taskLimits.titleMax)||work.address,state:'running',
   sessionId:mainId,sessionTitle:line(mainTitle,taskLimits.titleMax),childSessionId:null,runId:null,model:null,startedAt:work.startedAt,finishedAt:null,detail:line('터미널 '+work.address+' · '+work.attach,400)})),
 ];
 const when=(item:CliTask)=>Date.parse(item.finishedAt??item.startedAt??'')||now();
 items.sort((a,b)=>Number(taskOpen(b.state))-Number(taskOpen(a.state))||Number(b.sessionId===session)-Number(a.sessionId===session)||when(b)-when(a));
 return CliTasks.parse({items:items.slice(0,taskLimits.max)});
}

export function registerCliTaskRoutes(app:FastifyInstance,deps:CliTaskDeps){
 const Query=z.object({session:z.uuid().optional()});
 app.get('/api/cli/tasks',async request=>{
  deps.local(request);
  return readTasks(deps,Query.parse(request.query??{}).session??null);
 });
}
