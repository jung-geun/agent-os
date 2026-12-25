import {useState,type ReactNode} from 'react';
import type {JobView,RunView} from './task-console-model.ts';
import {formatElapsed} from './agent-chat-model.ts';
import {isLiveState} from './agent-chat-model.ts';
import {Avatar,StatePill} from './agent-chat-message.tsx';
import {sortTasks,taskModel,taskStats,taskResult,toolCount} from './agent-chat-tasks.ts';
import {ResumeControl} from './agent-chat-resume.tsx';
import {resumableTask} from './agent-chat-resume-model.ts';
import {WorktreeLine} from './agent-chat-worktree.tsx';
import type {NativeBackgroundItem} from '@agent-os/contracts/native-agent';
import {jobKind,monitorText,type WorkTarget} from './agent-chat-work.tsx';
import {backgroundElapsed} from './agent-chat-background.tsx';

/** One sub-agent: state, short title, what it works with, tool count, duration and the first line of its outcome; a click opens its sub-session. One that ended without finishing offers "이어서 진행" under its card. */
function TaskItem({view,title,nowMs,onOpen,onWork}:{onWork?:(target:WorkTarget)=>void;view:RunView;title:string;nowMs:number;onOpen:(sessionId:string)=>void}){
 const {run}=view,model=taskModel(view),result=taskResult(view),stats=taskStats(view,nowMs).replace(/^effort \S+( · )?/,'');
 return <li className="chat-task-item">
  <button type="button" className="chat-task" data-state={run.state} onClick={()=>onOpen(run.sessionId)}>
   <span className="chat-task-top"><Avatar who={run.role}/><strong title={title}>{title}</strong><StatePill state={run.state}/></span>
   <span className="chat-task-meta">
    {run.state==='queued'&&run.waitReason&&<span>{run.waitReason}</span>}
    {model&&<span className="chat-task-model" title={'모델 · 추론 강도 · 등급: '+model}>{model}</span>}
    <span>도구 {toolCount(view)}개</span>
    {stats&&<span className="chat-task-stats" title={taskStats(view,nowMs,true)}>{stats}</span>}
   </span>
   <span className="chat-task-result" data-tone={result.tone}>{result.text}</span>
   <span className="chat-task-open">하위 세션 열기 ›</span>
  </button>
  {onWork&&<button type="button" className="chat-link-button" aria-label={title+' 한 일 보기·메시지 보내기'} onClick={()=>onWork({kind:'agent',sessionId:run.sessionId})}>한 일 보기 · 메시지 보내기</button>}
  <WorktreeLine view={view} onOpen={onOpen}/>
  {resumableTask(view)&&<ResumeControl sessionId={run.sessionId} runId={run.id} subject={'하위 에이전트 '+title}/>}
 </li>;
}

const jobStates={running:'실행 중',succeeded:'완료',failed:'실패',cancelled:'취소됨'} as const;
/** One background tool call (background:true): what it does, its state and how long it ran; the result line when it ended. */
function JobItem({job,nowMs,onWork}:{onWork?:(target:WorkTarget)=>void;job:JobView;nowMs:number}){
 const took=job.durationMs??(job.state==='running'?Math.max(0,nowMs-Date.parse(job.startedAt)):undefined);
 return <li className="chat-task-item chat-job" data-state={job.state}>
  <span className="chat-task-top"><strong title={job.label}>{job.label||job.tool}</strong><span className="chat-job-state">{job.interrupted?'중단됨':jobStates[job.state]}</span></span>
  <span className="chat-task-meta"><span>{job.jobId}</span>{job.recovered&&<span title="AgentOS가 다시 시작된 뒤 이어받은 작업">재시작 뒤 복구</span>}{!!job.reruns&&<span title="재시작으로 끊겨 다시 실행한 횟수">다시 실행 {job.reruns}회</span>}{job.handedOff&&<span title="메시지가 도착해 진행 중이던 명령을 백그라운드로 넘겼습니다">메시지로 넘김</span>}{took!==undefined&&<span>{formatElapsed(0,took)}</span>}</span>
  {job.monitor&&<span className="chat-task-meta">{jobKind(job)} · {monitorText(job)}</span>}
  {job.summary&&<span className="chat-task-result">{job.summary.split('\n')[0]}</span>}
  {onWork&&<button type="button" className="chat-link-button" aria-label={(job.label||job.tool)+' 자세히'} onClick={()=>onWork({kind:'job',runId:job.runId,jobId:job.jobId})}>자세히{job.state==='running'?' · 멈추기':''}</button>}
 </li>;
}

/** Finished sub-agents and background jobs shown before "N개 더 보기": a long conversation's history (100+) stays one press away. */
export const recentDone=5;

/** A list that shows its first `limit` items and a button for the rest; the button folds them again. */
function Folding<T>({items,limit,render,noun}:{items:readonly T[];limit:number;render:(item:T)=>ReactNode;noun:string}){
 const [all,setAll]=useState(false),hidden=Math.max(0,items.length-limit);
 return <>
  <ul className="chat-task-list">{(all?items:items.slice(0,limit)).map(render)}</ul>
  {hidden>0&&<button type="button" className="chat-tasks-more" aria-expanded={all} onClick={()=>setAll(value=>!value)}>{all?'최근 '+limit+'개만 보기':`${noun} ${hidden}개 더 보기`}</button>}
 </>;
}

/**
 * Every sub-agent this conversation started (those still at work first, then finished ones newest first) and its background jobs.
 * Work in progress is listed in full; finished sub-agents and jobs show the newest five, the rest behind "더 보기".
 */
export function TasksPanel({graphs=null,views,jobs=[],terminals=[],titleOf,nowMs,onOpen,onWork}:{onWork?:(target:WorkTarget)=>void;/** The conversation's task graphs (agent-chat-task-graph.tsx), first in the panel. */graphs?:ReactNode;views:readonly RunView[];jobs?:readonly JobView[];/** Working terminals its agents made (agent-chat-background.tsx). */terminals?:readonly NativeBackgroundItem[];titleOf:(view:RunView)=>string;nowMs:number;onOpen:(sessionId:string)=>void}){
 const sorted=sortTasks(views),live=sorted.filter(view=>isLiveState(view.run.state)),done=sorted.filter(view=>!isLiveState(view.run.state));
 const running=jobs.filter(job=>job.state==='running'),ended=jobs.filter(job=>job.state!=='running'),job=(item:JobView)=><JobItem key={item.runId+item.jobId} job={item} nowMs={nowMs} {...onWork?{onWork}:{}}/>;
 const background=jobs.length>0&&<section className="chat-tasks-group" aria-label={'백그라운드 작업 '+jobs.length+'개'}>
  <h3>백그라운드 작업<span>{running.length}/{jobs.length}</span></h3>
  <Folding items={[...running,...ended]} limit={running.length+recentDone} render={job} noun="끝난 작업"/>
 </section>;
 const consoles=terminals.length>0&&<section className="chat-tasks-group" aria-label={'작업 중인 터미널 '+terminals.length+'개'}>
  <h3>작업 중인 터미널<span>{terminals.length}</span></h3>
  <ul className="chat-task-list">{terminals.map(item=><li key={item.id} className="chat-task-item chat-job" data-state="running">
   <span className="chat-task-top"><strong title={item.label}>{item.label}</strong><span className="chat-job-state">실행 중</span></span>
   <span className="chat-task-meta"><span>{item.address}</span><span>{backgroundElapsed(item,nowMs)}</span><code>{item.attach}</code></span>
  </li>)}</ul>
 </section>;
 if(!sorted.length&&(graphs||background||consoles))return <div className="chat-tasks">{graphs}{consoles}{background}</div>;
 if(!sorted.length)return <p className="chat-muted chat-tasks-empty">이 대화에서 시작한 하위 에이전트가 아직 없습니다. 에이전트가 일을 나누면 진행 중인 작업은 대화 아래에, 끝난 작업은 여기에 쌓입니다.</p>;
 const task=(view:RunView)=><TaskItem key={view.run.id} view={view} title={titleOf(view)} nowMs={nowMs} onOpen={onOpen} {...onWork?{onWork}:{}}/>;
 const section=(label:string,items:RunView[],limit:number)=><section className="chat-tasks-group" aria-label={label+' '+items.length+'개'}>
  <h3>{label}<span>{items.length}</span></h3>
  <Folding items={items} limit={limit} render={task} noun={label}/>
 </section>;
 return <div className="chat-tasks">
  {graphs}
  {consoles}
  {background}
  {live.length>0&&section('진행 중',live,live.length)}
  {done.length>0&&section('끝난 작업',done,recentDone)}
 </div>;
}
