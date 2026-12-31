import {useId,type ReactNode} from 'react';
import {projectDiscordState,type ProjectSummary} from '@agent-os/contracts/projects';
import {ago,checkLabel,costLabel,runLabel,stateLabel,statusLine} from './projects-model.ts';

const forumProblems={denied:'봇에 채널 관리 권한이 없어 작업 포럼 없음',unsupported:'커뮤니티 서버가 아니라 작업 포럼 없음',deleted:'작업 포럼이 삭제됨'} as const;
/** The Discord place of a project as one line: its main channel, that it has none, or an older link and its task forum. */
export function discordLine(item:Pick<ProjectSummary,'discord'>):string{
 const link=item.discord;
 const {state}=projectDiscordState(link);
 if(!link?.legacyChannelId)return state;
 return state+' · '+(link.forumId?'작업 포럼 '+link.forumId:link.forumProblem?forumProblems[link.forumProblem]:'작업 포럼 확인 중');
}

export function ProjectCardView({item,expanded=false,now,configuration,connection,children}:{item:ProjectSummary;expanded?:boolean;now?:number;configuration?:ReactNode;connection?:ReactNode;children?:ReactNode}){
 const title=useId();
 const status=statusLine(item.statusMd);
 return <li className={'projects-card is-'+item.state+(expanded?' is-expanded':'')} aria-labelledby={title}>
  <div className="projects-card-head">
   <h2 id={title}>{item.name}</h2>
   <span className={'badge projects-state is-'+item.state}>{stateLabel(item)}</span>
  </div>
  <p className="projects-slug muted"><code>{item.slug}</code> · <span className="projects-path">{item.workDir}</span></p>
  {configuration}
  <p className="projects-status">{status||<span className="muted">아직 상태 보고가 없습니다.</span>}</p>
  <dl className="projects-facts">
   <div><dt>최근 활동</dt><dd>{ago(item.lastActivityAt,now)} · {runLabel(item.runState)}</dd></div>
   <div><dt>하달·작업자</dt><dd>하달 {item.openAssignments}건 진행 · 작업자 {item.activeWorkers}/{item.maxWorkers}</dd></div>
   <div><dt>프로젝트 TODO</dt><dd>{item.openTodos?'열린 항목 '+item.openTodos+'개':'열린 항목 없음'}</dd></div>
   <div><dt>비용 (API 환산)</dt><dd>{costLabel(item.cost)}</dd></div>
   <div><dt>정기 점검</dt><dd>{checkLabel(item,now)}</dd></div>
   <div><dt>Discord</dt><dd>{discordLine(item)}</dd></div>
  </dl>
  {connection}
  {children}
 </li>;
}
