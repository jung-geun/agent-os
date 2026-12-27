import type {Database} from '@agent-os/db';
import {redactSecretPatterns} from './secret-patterns.ts';
import {hideSecrets} from './native-safety.ts';
import {safety} from './safety-runtime.ts';

export const projectBriefMax=3600;
const id=(value:unknown)=>String(value);
function fragment(value:unknown,max=260){
 if(typeof value!=='string')return '';
 return redactSecretPatterns(hideSecrets(value,safety.knownSecrets()).text).text
  .replace(/[\u0000-\u001f\u007f]/gu,' ').replace(/\s+/gu,' ').trim().slice(0,max);
}

/** A read-only sketch of previous work for a private owner console. Never a summary of private material sent to a channel. */
export async function projectBrief(db:Database,sessionId:string){
 return db.readSnapshot(async sql=>{
  const [project]=await sql`SELECT p.id,p.status_md,p.session_id,p.vault_project FROM native_sessions s
   LEFT JOIN project_sessions m ON m.session_id=s.id JOIN projects p ON p.id=coalesce(s.project_id,m.project_id)
   WHERE s.id=${sessionId} AND s.channel='console' AND s.external_ref IS NULL AND s.parent_session_id IS NULL AND p.state<>'archived'`;
  if(!project)return '';
  const [started]=await sql`SELECT id FROM native_runs WHERE session_id=${sessionId} AND state IN ('succeeded','failed','cancelled','interrupted') LIMIT 1`;
  if(started)return '';
  const sources=await sql`SELECT s.id,m.worktree_path,m.worktree_branch,(SELECT count(*) FROM native_runs r WHERE r.session_id=s.id AND r.state IN ('queued','running')) AS working
   FROM native_sessions s LEFT JOIN project_sessions m ON m.session_id=s.id WHERE s.id<>${sessionId} AND s.parent_session_id IS NULL
    AND (s.id=${id(project.session_id)} OR m.project_id=${id(project.id)})
    AND (s.external_ref IS NULL OR instr(s.external_ref,'#guest:')=0) ORDER BY s.updated_at DESC LIMIT 6`;
  const todos=await sql`SELECT number,title,state,result FROM project_todos WHERE project_id=${id(project.id)} AND state<>'cancelled' ORDER BY (state='done'),updated_at DESC LIMIT 5`;
  const lines:string[]=[],status=fragment(project.status_md,550);
  if(status)lines.push('결정·현재 상태 (프로젝트 기록): '+status);
  for(const row of todos){
   const result=row.state==='done'?fragment(row.result,120):'';
   lines.push('할 일 #'+String(row.number)+' ['+String(row.state)+'] '+fragment(row.title,130)+(result?' · 결과 '+result:''));
  }
  for(const source of sources){
   const ref=id(source.id);
   const [run]=await sql`SELECT id,state,substr(final_text,1,1500) AS result FROM native_runs WHERE session_id=${ref} AND role='main' AND state<>'queued' ORDER BY created_at DESC,rowid DESC LIMIT 1`;
   const [compact]=await sql`SELECT substr(json_extract(payload,'$.summaryExcerpt'),1,1800) AS summary FROM native_events WHERE session_id=${ref} AND type='run.compacted' ORDER BY seq DESC LIMIT 1`;
   const [logged]=run?await sql`SELECT seq FROM native_events WHERE session_id=${ref} AND run_id=${id(run.id)} AND type='run.finished' LIMIT 1`:[];
   if(!run&&!source.worktree_branch&&!Number(source.working))continue;
   lines.push('대화 '+ref+(run?' · 실행 '+id(run.id)+' ['+String(run.state)+']':'')+(Number(source.working)?' · 진행/대기 '+String(source.working)+'건':''));
   const summary=fragment(compact?.summary??run?.result);
   if(summary)lines.push('최근 요약/결과: '+summary);
   if(source.worktree_branch)lines.push('브랜치 '+fragment(source.worktree_branch,100)+' · 작업 트리 '+fragment(source.worktree_path,180));
   if(run?.state==='succeeded'&&logged)lines.push('Agent Vault 실행 일지 찾기: run-'+id(run.id).slice(0,8));
  }
  return lines.join('\n').slice(0,projectBriefMax);
 });
}

/** Messenger continuity contains only references and states of work the same participant started in this exact origin. */
export async function channelProjectBrief(db:Database,sessionId:string,requester:{kind:'discord'|'slack'|'telegram';userId:string}){
 const rows=await db.sql`SELECT earlier.session_id,r.id,r.state FROM project_sessions current
  JOIN native_sessions live ON live.id=current.session_id AND live.channel='discord' AND live.parent_session_id IS NULL
  JOIN project_sessions earlier ON earlier.messenger_key=current.messenger_key AND earlier.project_id=current.project_id AND earlier.session_id<>current.session_id
  JOIN project_channel_discovery d ON d.stable_key=current.messenger_key AND d.platform=${requester.kind} AND d.present=1 AND d.opted_out=0
  LEFT JOIN project_origins o ON o.id=d.origin_id AND o.revoked_at IS NULL
  JOIN project_channel_rollout mode ON mode.id=1 AND mode.state='active'
  JOIN native_runs r ON r.session_id=earlier.session_id AND r.role='main'
  JOIN native_events e ON e.run_id=r.id AND e.type='run.queued'
  WHERE current.session_id=${sessionId} AND current.messenger_managed=1 AND earlier.messenger_managed=1
  AND coalesce(o.project_id,d.telegram_project_id)=current.project_id
  AND json_extract(e.payload,'$.origin.kind')='guild' AND json_extract(e.payload,'$.origin.guildId')=d.team_id
  AND CASE d.platform WHEN 'discord' THEN json_extract(e.payload,'$.origin.channelId')
      ELSE d.platform||':'||replace(json_extract(e.payload,'$.origin.channelId'), '/', ':') END = live.external_ref
  AND json_extract(e.payload,'$.origin.guest') IS NULL
  AND json_extract(e.payload,'$.requester.kind')=${requester.kind} AND json_extract(e.payload,'$.requester.userId')=${requester.userId}
  AND NOT EXISTS(SELECT 1 FROM native_runs old WHERE old.session_id=current.session_id AND old.state IN ('succeeded','failed','cancelled','interrupted'))
  ORDER BY r.created_at DESC,r.id LIMIT 5`;
 return rows.map(row=>'이 채널에서 요청한 실행 '+String(row.id)+' · 대화 '+String(row.session_id)+' ['+String(row.state)+']').join('\n');
}
