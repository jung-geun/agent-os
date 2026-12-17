import type {JobView,RunView} from './task-console-model.ts';
import {formatElapsed} from './agent-chat-model.ts';
import {isLiveState} from './agent-chat-model.ts';
import {Avatar,StatePill} from './agent-chat-message.tsx';
import {sortTasks,taskModel,taskStats,taskResult,toolCount} from './agent-chat-tasks.ts';
import {ResumeControl} from './agent-chat-resume.tsx';
import {resumableTask} from './agent-chat-resume-model.ts';
import {WorktreeLine} from './agent-chat-worktree.tsx';

/** One sub-agent: state, short title, what it works with, tool count, duration and the first line of its outcome; a click opens its sub-session. One that ended without finishing offers "이어서 진행" under its card. */
function TaskItem({view,title,nowMs,onOpen}:{view:RunView;title:string;nowMs:number;onOpen:(sessionId:string)=>void}){
 const {run}=view,model=taskModel(view),result=taskResult(view),stats=taskStats(view,nowMs).replace(/^effort \S+( · )?/,'');
 return <li className="chat-task-item">
  <button type="button" className="chat-task" data-state={run.state} onClick={()=>onOpen(run.sessionId)}>
   <span className="chat-task-top"><Avatar who={run.role}/><strong title={title}>{title}</strong><StatePill state={run.state}/></span>
   <span className="chat-task-meta">
    {model&&<span className="chat-task-model" title={'모델 · 추론 강도 · 등급: '+model}>{model}</span>}
    <span>도구 {toolCount(view)}개</span>
    {stats&&<span className="chat-task-stats" title={taskStats(view,nowMs,true)}>{stats}</span>}
   </span>
   <span className="chat-task-result" data-tone={result.tone}>{result.text}</span>
   <span className="chat-task-open">하위 세션 열기 ›</span>
  </button>
  <WorktreeLine view={view}/>
  {resumableTask(view)&&<ResumeControl sessionId={run.sessionId} runId={run.id} subject={'하위 에이전트 '+title}/>}
 </li>;
}

const jobStates={running:'실행 중',succeeded:'완료',failed:'실패',cancelled:'취소됨'} as const;
/** One background tool call (background:true): what it does, its state and how long it ran; the result line when it ended. */
function JobItem({job,nowMs}:{job:JobView;nowMs:number}){
 const took=job.durationMs??(job.state==='running'?Math.max(0,nowMs-Date.parse(job.startedAt)):undefined);
 return <li className="chat-task-item chat-job" data-state={job.state}>
  <span className="chat-task-top"><strong title={job.label}>{job.label||job.tool}</strong><span className="chat-job-state">{jobStates[job.state]}</span></span>
  <span className="chat-task-meta"><span>{job.jobId}</span>{job.handedOff&&<span title="메시지가 도착해 진행 중이던 명령을 백그라운드로 넘겼습니다">메시지로 넘김</span>}{took!==undefined&&<span>{formatElapsed(0,took)}</span>}</span>
  {job.summary&&<span className="chat-task-result">{job.summary.split('\n')[0]}</span>}
 </li>;
}

/** Every sub-agent this conversation started (those still at work first, then finished ones newest first) and its background jobs. */
export function TasksPanel({views,jobs=[],titleOf,nowMs,onOpen}:{views:readonly RunView[];jobs?:readonly JobView[];titleOf:(view:RunView)=>string;nowMs:number;onOpen:(sessionId:string)=>void}){
 const sorted=sortTasks(views),live=sorted.filter(view=>isLiveState(view.run.state)),done=sorted.filter(view=>!isLiveState(view.run.state));
 const background=jobs.length>0&&<section className="chat-tasks-group" aria-label={'백그라운드 작업 '+jobs.length+'개'}>
  <h3>백그라운드 작업<span>{jobs.filter(job=>job.state==='running').length}/{jobs.length}</span></h3>
  <ul className="chat-task-list">{jobs.map(job=><JobItem key={job.runId+job.jobId} job={job} nowMs={nowMs}/>)}</ul>
 </section>;
 if(!sorted.length&&background)return <div className="chat-tasks">{background}</div>;
 if(!sorted.length)return <p className="chat-muted chat-tasks-empty">이 대화에서 시작한 하위 에이전트가 아직 없습니다. 에이전트가 일을 나누면 진행 중인 작업은 대화 아래에, 끝난 작업은 여기에 쌓입니다.</p>;
 const section=(label:string,items:RunView[])=><section className="chat-tasks-group" aria-label={label+' '+items.length+'개'}>
  <h3>{label}<span>{items.length}</span></h3>
  <ul className="chat-task-list">{items.map(view=><TaskItem key={view.run.id} view={view} title={titleOf(view)} nowMs={nowMs} onOpen={onOpen}/>)}</ul>
 </section>;
 return <div className="chat-tasks">
  {background}
  {live.length>0&&section('진행 중',live)}
  {done.length>0&&section('끝난 작업',done)}
 </div>;
}

/**
 * The small chip at the left end of the composer's bottom row: how many sub-agents are queued or running ("🤖 하위 에이전트 3").
 * Nothing when none is; a press opens the task panel, where each one's state and details are. One sub-agent shows the chip too,
 * so the row reads the same however many there are.
 */
export function SubAgentsChip({active,onOpen,open=false}:{active:number;onOpen:()=>void;open?:boolean}){
 if(active<=0)return null;
 return <button type="button" className="chat-subs-chip" aria-controls="chat-side-panel" aria-pressed={open} onClick={onOpen}
  aria-label={`하위 에이전트 ${active}개 활성 · 태스크 패널 열기`} title="활성 하위 에이전트 (실행 중·대기 중) · 누르면 태스크 패널">
  <span aria-hidden="true">🤖</span><span>하위 에이전트</span><b>{active}</b>
 </button>;
}
