import {AppError} from '@agent-os/contracts';
import {ProjectSidebarMove,ProjectSidebarReorder} from '@agent-os/contracts/workspace-projects';
import type {Database,Sql} from '@agent-os/db';

/** Display order/affiliation only. Do not use either table alias below to grant access or select a checkout. */
export const sidebarMains=`
 grouped AS (
  SELECT s.id,p.id AS project_id
  FROM native_sessions s
  LEFT JOIN project_sidebar_groups g ON g.session_id=s.id
  LEFT JOIN project_sessions ps ON ps.session_id=s.id
  LEFT JOIN projects own ON own.session_id=s.id
  JOIN projects p ON p.state<>'archived' AND p.id=CASE
    WHEN own.id IS NOT NULL THEN own.id
    WHEN g.session_id IS NOT NULL THEN g.project_id ELSE ps.project_id END
  WHERE s.parent_session_id IS NULL AND s.archived_at IS NULL
 ),
 recent AS (SELECT id FROM native_sessions WHERE parent_session_id IS NULL AND archived_at IS NULL
  AND id NOT IN (SELECT id FROM grouped) ORDER BY (pinned_at IS NULL),updated_at DESC LIMIT 50),
 mains AS (SELECT id FROM grouped UNION ALL SELECT id FROM recent)`;

// Only a recorded canonical start workspace can make a suggestion; ordinary channels and imports have no such record.
export const sidebarSuggestion=`(SELECT p.id FROM project_sessions ps
 JOIN project_workspaces w ON w.id=ps.workspace_id AND w.on_control=1
 JOIN projects p ON p.id=w.project_id AND p.state<>'archived'
 WHERE ps.session_id=s.id AND NOT EXISTS(SELECT 1 FROM grouped g WHERE g.id=s.id)
 AND NOT EXISTS(SELECT 1 FROM projects other WHERE other.state<>'archived' AND other.id<>p.id AND other.work_dir=w.root))`;

/** Owner display grouping only; the key uses the provider's category ID when it has one. */
export async function projectCategories(db:Database){
 const rows=await db.sql`SELECT coalesce(o.project_id,d.telegram_project_id) AS project_id,d.platform,d.connector_id,d.team_id,d.category,d.category_id
  FROM project_channel_discovery d LEFT JOIN project_origins o ON o.id=d.origin_id AND o.revoked_at IS NULL
  JOIN project_channel_rollout r ON r.id=1 AND r.state='active'
  WHERE d.present=1 AND d.opted_out=0 AND coalesce(o.project_id,d.telegram_project_id) IS NOT NULL
   AND (d.platform<>'discord' OR r.discord_categories_approved=0 OR d.channel_id=d.category_id) ORDER BY d.stable_key`;
 const categories=new Map<string,{category:string;categoryKey:string}>();
 for(const row of rows){
  const id=String(row.project_id);
  if(!categories.has(id))categories.set(id,{category:String(row.category),categoryKey:JSON.stringify([row.platform,row.connector_id,row.platform==='telegram'?null:row.team_id,row.category_id??null])});
 }
 return categories;
}

export async function assertMovableSession(sql:Sql,sessionId:string){
 const [session]=await sql`SELECT s.parent_session_id,s.archived_at,
  EXISTS(SELECT 1 FROM projects p WHERE p.session_id=s.id) AS orchestrator FROM native_sessions s WHERE s.id=${sessionId}`;
 if(!session)throw new AppError('not_found','대화를 찾을 수 없습니다.',404);
 if(session.parent_session_id)throw new AppError('invalid_input','하위 대화는 따로 옮길 수 없습니다.',422);
 if(Number(session.orchestrator))throw new AppError('invalid_input','오케스트레이터 대화는 옮길 수 없습니다.',422);
 if(session.archived_at)throw new AppError('conflict','보관된 대화는 옮길 수 없습니다.',409);
}

export async function writeSidebarGroup(sql:Sql,sessionId:string,projectId:string|null){
 await sql`INSERT INTO project_sidebar_groups(session_id,project_id) VALUES(${sessionId},${projectId})
  ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id WHERE project_sidebar_groups.project_id IS NOT excluded.project_id`;
}

export class ProjectSidebarGroups {
 constructor(private readonly db:Database){}
 async projects(){
  const [rows,categories]=await Promise.all([this.db.sql`SELECT id,name,session_id FROM projects WHERE state<>'archived' ORDER BY sidebar_order IS NULL,sidebar_order,name COLLATE NOCASE,id`,projectCategories(this.db)]);
  return rows.map(row=>({id:String(row.id),name:String(row.name),orchestratorSessionId:String(row.session_id),...categories.get(String(row.id))}));
 }
 async reorder(input:unknown){
  const {projectId,beforeId,after}=ProjectSidebarReorder.parse(input);
  await this.db.tx(async sql=>{
   const rows=await sql`SELECT id FROM projects WHERE state<>'archived' ORDER BY sidebar_order IS NULL,sidebar_order,name COLLATE NOCASE,id`;
   const ids=rows.map(row=>String(row.id));
   if(!ids.includes(projectId)||!ids.includes(beforeId))throw new AppError('not_found','프로젝트를 찾을 수 없습니다.',404);
   if(projectId===beforeId)return;
   ids.splice(ids.indexOf(projectId),1);ids.splice(ids.indexOf(beforeId)+(after?1:0),0,projectId);
   for(const [index,id] of ids.entries())await sql`UPDATE projects SET sidebar_order=${index} WHERE id=${id}`;
  });
  return {ok:true};
 }
 async move(sessionId:string,input:unknown){
  const {projectId}=ProjectSidebarMove.parse(input);
  await this.db.tx(async sql=>{
   await assertMovableSession(sql,sessionId);
   if(projectId){
    const [project]=await sql`SELECT id FROM projects WHERE id=${projectId} AND state<>'archived'`;
    if(!project)throw new AppError('not_found','프로젝트를 찾을 수 없습니다.',404);
   }
   await writeSidebarGroup(sql,sessionId,projectId);
  });
  return {projectId};
 }
}
