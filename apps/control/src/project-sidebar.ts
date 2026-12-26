import {AppError} from '@agent-os/contracts';
import {ProjectSidebarMove} from '@agent-os/contracts/workspace-projects';
import type {Database} from '@agent-os/db';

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

export class ProjectSidebarGroups {
 constructor(private readonly db:Database){}
 async projects(){
  const rows=await this.db.sql`SELECT id,name,session_id FROM projects WHERE state<>'archived' ORDER BY name COLLATE NOCASE,id`;
  return rows.map(row=>({id:String(row.id),name:String(row.name),orchestratorSessionId:String(row.session_id)}));
 }
 async move(sessionId:string,input:unknown){
  const {projectId}=ProjectSidebarMove.parse(input);
  await this.db.tx(async sql=>{
   const [session]=await sql`SELECT s.parent_session_id,s.archived_at,
    EXISTS(SELECT 1 FROM projects p WHERE p.session_id=s.id) AS orchestrator FROM native_sessions s WHERE s.id=${sessionId}`;
   if(!session)throw new AppError('not_found','대화를 찾을 수 없습니다.',404);
   if(session.parent_session_id)throw new AppError('invalid_input','하위 대화는 따로 옮길 수 없습니다.',422);
   if(Number(session.orchestrator))throw new AppError('invalid_input','오케스트레이터 대화는 옮길 수 없습니다.',422);
   if(session.archived_at)throw new AppError('conflict','보관된 대화는 옮길 수 없습니다.',409);
   if(projectId){
    const [project]=await sql`SELECT id FROM projects WHERE id=${projectId} AND state<>'archived'`;
    if(!project)throw new AppError('not_found','프로젝트를 찾을 수 없습니다.',404);
   }
   await sql`INSERT INTO project_sidebar_groups(session_id,project_id) VALUES(${sessionId},${projectId})
    ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id WHERE project_sidebar_groups.project_id IS NOT excluded.project_id`;
  });
  return {projectId};
 }
}
