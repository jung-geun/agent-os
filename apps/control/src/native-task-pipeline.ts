import type {Database} from '@agent-os/db';
import {AppError} from '@agent-os/contracts';
import {PipelineContinue,PipelineTask,TaskPageQuery,type PipelinePage} from '@agent-os/contracts/native-task-pipeline';
import {maskNavigationText} from './content-destinations.ts';
import {foreignNavigationEvent,ownerNavigationEligible} from './owner-navigation-scope.ts';
import type {NativeAgentService} from './native-agent.ts';

const open=`('planned','in_progress','waiting_on_owner','waiting_on_work','blocked','interrupted','deferred')`;
const clip=(value:unknown,max:number)=>maskNavigationText(String(value??'')).replace(/\s+/g,' ').trim().slice(0,max);
const text=(value:unknown,max:number)=>clip(value,max)||null;

const openQuestion=(run:string)=>`EXISTS (SELECT 1 FROM native_events e
 WHERE e.session_id=${run}.session_id AND e.type='run.question' AND json_extract(e.payload,'$.state')='asked'
 AND NOT EXISTS (SELECT 1 FROM native_events done WHERE done.session_id=e.session_id AND done.type=e.type AND done.seq>e.seq
  AND json_extract(done.payload,'$.askId')=json_extract(e.payload,'$.askId') AND json_extract(done.payload,'$.state') IN ('answered','closed','refused')))`;
const workPending=(run:string)=>`(EXISTS (SELECT 1 FROM native_sessions child JOIN native_runs worker ON worker.session_id=child.id
 WHERE child.parent_session_id=${run}.session_id AND worker.rewound_at IS NULL AND worker.state IN ('queued','running'))
 OR EXISTS (SELECT 1 FROM native_background_jobs j WHERE j.conversation_id=${run}.session_id AND j.state='running'))`;

const ownerRequest=(alias:string)=>`(${alias}.pipeline_owner_request=1 OR EXISTS (SELECT 1 FROM native_events e WHERE e.run_id=${alias}.id AND e.type='run.queued'
 AND json_extract(e.payload,'$.typed')=1 AND json_extract(e.payload,'$.requester.kind')='owner'))`;

/** Persist only provenance and branch facts, in the same transaction as journal retention. */
export async function archivePipelineFacts(sql:Database['sql'],cutoff:string){
 await sql.unsafe(`UPDATE native_sessions SET pipeline_foreign_ingress=1 WHERE id IN (SELECT e.session_id FROM native_events e WHERE e.created_at<$1 AND ${foreignNavigationEvent('e')})`,[cutoff]);
 await sql`UPDATE native_runs SET pipeline_owner_request=1 WHERE id IN (SELECT e.run_id FROM native_events e WHERE e.created_at<${cutoff} AND e.type='run.queued' AND json_extract(e.payload,'$.typed')=1 AND json_extract(e.payload,'$.requester.kind')='owner')`;
 await sql`UPDATE native_runs SET pipeline_resumed_from=(SELECT json_extract(e.payload,'$.resumedFrom') FROM native_events e WHERE e.run_id=native_runs.id AND e.type='run.queued' AND e.created_at<${cutoff} ORDER BY e.seq DESC LIMIT 1)
  WHERE id IN (SELECT e.run_id FROM native_events e WHERE e.type='run.queued' AND e.created_at<${cutoff} AND json_extract(e.payload,'$.resumedFrom') IS NOT NULL)`;
 await sql`UPDATE native_runs SET pipeline_branch=coalesce((SELECT json_extract(e.payload,'$.branch') FROM native_events e WHERE e.run_id=native_runs.id AND e.type='run.worktree' AND e.created_at<${cutoff} ORDER BY e.seq DESC LIMIT 1),pipeline_branch)
  WHERE id IN (SELECT e.run_id FROM native_events e WHERE e.type='run.worktree' AND e.created_at<${cutoff})`;
}

/** One snapshot for scoping, status calculation, search, and pagination. Never reads transcripts or tool results. */
async function select(db:Database,input:unknown,agent:boolean,id:string|null=null):Promise<PipelinePage>{
 const {status,q,offset,limit}=TaskPageQuery.parse(input);
 const rows=await db.sql.unsafe(`WITH RECURSIVE scope(id,root,conversation,project_id,project,branch,depth) AS (
  SELECT s.id,s.id,s.title,p.id,p.name,ps.worktree_branch,0 FROM native_sessions s
  LEFT JOIN project_sessions ps ON ps.session_id=s.id LEFT JOIN projects p ON p.id=coalesce(s.project_id,ps.project_id)
  WHERE s.parent_session_id IS NULL ${agent?'AND s.voice_owner_id IS NULL':''} AND ${ownerNavigationEligible(!agent)}
  ${agent?`AND (p.id IS NULL OR p.state<>'archived') AND NOT EXISTS (SELECT 1 FROM project_private_contexts pc WHERE pc.session_id=s.id)` : ''}
  UNION ALL SELECT s.id,a.root,a.conversation,a.project_id,a.project,a.branch,a.depth+1
  FROM scope a JOIN native_sessions s ON s.parent_session_id=a.id WHERE a.depth<20 AND ${ownerNavigationEligible(!agent)}
  ${agent?'AND NOT EXISTS (SELECT 1 FROM project_private_contexts pc WHERE pc.session_id=s.id)':''}
 ), runs AS (
  SELECT r.*,r.rowid AS ordinal,coalesce(r.finished_at,r.started_at,r.created_at) AS activity,
   CASE WHEN r.state='queued' THEN 'planned'
    WHEN r.state='cancelled' OR r.state='interrupted' OR (r.role<>'main' AND (r.error_code IN ('timeout','time_limit') OR (r.error_code='budget_exceeded' AND r.error_message LIKE '%시간 한도%'))) THEN 'interrupted'
    WHEN r.state='failed' THEN 'blocked'
    WHEN ${openQuestion('r')} THEN 'waiting_on_owner'
    WHEN r.state='running' THEN 'in_progress'
    WHEN ${workPending('r')} THEN 'waiting_on_work'
    ELSE 'done' END AS status,
   coalesce((SELECT json_extract(e.payload,'$.resumedFrom') FROM native_events e WHERE e.run_id=r.id AND e.type='run.queued' ORDER BY seq DESC LIMIT 1),r.pipeline_resumed_from) AS resumed_from,
   coalesce((SELECT json_extract(e.payload,'$.branch') FROM native_events e WHERE e.run_id=r.id AND e.type='run.worktree' ORDER BY seq DESC LIMIT 1),r.pipeline_branch) AS branch
  FROM native_runs r JOIN scope s ON s.id=r.session_id WHERE r.rewound_at IS NULL
   AND (r.role<>'main' OR (trim(r.prompt)<>'' AND trim(r.prompt) NOT LIKE '/%' AND coalesce(r.idempotency_key,'') NOT LIKE 'resume-notice:%'))
 ), latest AS (
  SELECT *,row_number() OVER (PARTITION BY session_id ORDER BY created_at DESC,ordinal DESC) AS newest,
   first_value(id) OVER (PARTITION BY session_id ORDER BY created_at,ordinal) AS first_id
  FROM runs
 ), request_chain(origin,id,session_id,depth) AS (
  SELECT r.id,r.id,r.session_id,0 FROM runs r WHERE r.role='main' AND ${ownerRequest('r')}
  UNION ALL SELECT a.origin,r.id,r.session_id,a.depth+1 FROM request_chain a JOIN runs r ON r.resumed_from=a.id AND r.session_id=a.session_id WHERE a.depth<50
 ), authorized(id,depth) AS (
  SELECT id,0 FROM request_chain
  UNION ALL SELECT r.id,a.depth+1 FROM authorized a JOIN runs r ON r.parent_run_id=a.id WHERE a.depth<20
 ), request_latest AS (
  SELECT a.origin,r.id,row_number() OVER (PARTITION BY a.origin ORDER BY r.created_at DESC,r.ordinal DESC) AS newest
  FROM request_chain a JOIN runs r ON r.id=a.id
 ), changes AS (
  SELECT l.session_id,l.run_id,l.rowid AS ordinal,j.key AS item_index,json_extract(j.value,'$.id') AS ledger_id,
   coalesce(json_extract(j.value,'$.key'),lower(trim(json_extract(j.value,'$.content')))) AS key,
   coalesce(json_extract(j.value,'$.title'),json_extract(j.value,'$.content')) AS title,
   coalesce(json_extract(j.value,'$.at'),l.updated_at) AS activity,
   CASE WHEN l.task_changes IS NOT NULL THEN json_extract(j.value,'$.status')
    WHEN json_extract(j.value,'$.status')='completed' THEN 'done'
    WHEN json_extract(j.value,'$.waitingOn')='owner' THEN 'waiting_on_owner'
    WHEN json_extract(j.value,'$.waitingOn')='work' THEN 'waiting_on_work'
    WHEN json_extract(j.value,'$.status')='in_progress' THEN 'in_progress' ELSE 'planned' END AS status,
   coalesce(json_extract(j.value,'$.reason'),json_extract(j.value,'$.blockedReason')) AS reason,json_extract(j.value,'$.nextStep') AS next_step
  FROM native_work_ledgers l JOIN runs r ON r.id=l.run_id JOIN json_each(coalesce(l.task_changes,l.todos)) j
 ), ranked AS (
  SELECT *,row_number() OVER (PARTITION BY session_id,key ORDER BY activity DESC,ordinal DESC) AS newest,
   first_value(run_id) OVER (PARTITION BY session_id,key ORDER BY activity,ordinal) AS origin_id,
   first_value(item_index) OVER (PARTITION BY session_id,key ORDER BY activity,ordinal) AS origin_index FROM changes
 ), tasks AS (
  SELECT 'todo:'||t.origin_id||':'||t.origin_index AS id,'todo' AS kind,t.title,t.session_id,t.origin_id,
   r.id AS run_id,coalesce(r.branch,old.branch) AS branch,
   CASE WHEN t.status IN ('done','dropped','removed','deferred') THEN t.status WHEN r.status='interrupted' THEN 'interrupted'
    WHEN r.status='blocked' AND t.status<>'planned' THEN 'blocked'
    WHEN t.status='waiting_on_owner' AND r.status<>'waiting_on_owner' THEN 'blocked'
    WHEN t.status='waiting_on_work' AND NOT ${workPending('r')} THEN 'blocked'
    WHEN t.status='in_progress' AND r.status='done' THEN 'blocked'
    ELSE t.status END AS status,
   CASE WHEN t.status IN ('done','dropped','removed','deferred') THEN t.activity ELSE max(t.activity,r.activity) END AS activity,
   coalesce(t.reason,CASE WHEN t.status NOT IN ('done','dropped','removed','deferred') THEN ${agent?'NULL':'r.error_message'} END) AS reason,t.next_step,
   ((t.status='deferred' AND r.role='main') OR (r.state NOT IN ('queued','running') AND t.status NOT IN ('done','dropped','removed','deferred')
    AND r.status<>'waiting_on_owner' AND (t.status<>'waiting_on_work' OR NOT ${workPending('r')}))) AS resumable,t.ledger_id
  FROM ranked t JOIN latest r ON r.session_id=t.session_id AND r.newest=1 JOIN runs old ON old.id=t.run_id WHERE t.newest=1
  UNION ALL
  SELECT 'child:'||r.session_id,'child',s.title,r.session_id,r.first_id,r.id,r.branch,r.status,r.activity,${agent?'NULL':'r.error_message'},NULL,r.status IN ('interrupted','blocked'),NULL
  FROM latest r JOIN native_sessions s ON s.id=r.session_id WHERE r.newest=1 AND r.role<>'main'
  UNION ALL
  SELECT 'request:'||o.id,'request',substr(o.prompt,1,180),r.session_id,o.id,r.id,coalesce(r.branch,o.branch),r.status,r.activity,${agent?'NULL':'r.error_message'},NULL,
   r.newest=1 AND r.status IN ('interrupted','blocked'),NULL
  FROM request_latest a JOIN latest r ON r.id=a.id JOIN runs o ON o.id=a.origin WHERE a.newest=1
 ), display AS (
  SELECT t.*,s.root,s.conversation,s.project,s.project_id,coalesce(t.branch,s.branch) AS linked_branch,
   CASE WHEN o.role='main' AND ${ownerRequest('o')} THEN substr(o.prompt,1,240)
    ELSE s.conversation END AS origin
  FROM tasks t JOIN scope s ON s.id=t.session_id JOIN runs o ON o.id=t.origin_id
  ${agent?`WHERE EXISTS (SELECT 1 FROM authorized a WHERE a.id=o.id)`:''}
 ) SELECT * FROM display WHERE ($1 IS NULL OR id=$1) AND ($2='all' OR ($2='open' AND status IN ${open}) OR status=$2)
 AND NOT EXISTS (SELECT 1 FROM json_each($3) word WHERE instr(lower(title||' '||origin||' '||conversation||' '||coalesce(project,'')||' '||coalesce(reason,'')||' '||coalesce(next_step,'')||' '||coalesce(linked_branch,'')),word.value)=0)
 ORDER BY activity DESC,id LIMIT $4 OFFSET $5`,[id,status,JSON.stringify(q.toLowerCase().split(/\s+/).filter(Boolean)),limit+1,offset]);
 return {items:rows.slice(0,limit).map(row=>PipelineTask.parse({
  id:row.id,kind:row.kind,title:clip(row.title,180)||'작업',origin:clip(row.origin,220),conversation:clip(row.conversation,180),project:text(row.project,120),projectId:row.project_id,
  status:row.status,updatedAt:row.activity,reason:text(row.reason,300)??(row.status==='interrupted'?'실행이 중단되거나 취소되었습니다.':row.status==='blocked'?'실행이 끝났지만 확인할 작업이 남았습니다.':null),
  nextStep:text(row.next_step,200)??(row.resumable?'같은 대화에서 남은 작업을 확인하고 이어서 진행하세요.':null),
  sessionId:row.session_id,rootSessionId:row.root,runId:row.run_id,originRunId:row.origin_id,branch:text(row.linked_branch,200),canContinue:!!row.resumable,...row.ledger_id?{ledgerId:row.ledger_id}:{},
 })),nextOffset:rows.length>limit?offset+limit:null};
}
export const listPipeline=(db:Database,input:unknown,agent=false)=>select(db,input,agent);
export async function continuePipeline(agent:Pick<NativeAgentService,'db'|'resumePipelineTask'>,input:unknown){
 const {id,runId,idempotencyKey}=PipelineContinue.parse(input);
 const [item]=(await select(agent.db,{status:'all',limit:1},false,id)).items;
 if(!item)throw new AppError('not_found','작업을 찾을 수 없습니다.',404);
 return agent.resumePipelineTask(item,runId,idempotencyKey);
}
