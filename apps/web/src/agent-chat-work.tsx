import {useId,useState,type ReactNode} from 'react';
import {wakeIcons,wakeLine,wakeReport,type NativeWake} from '@agent-os/contracts/native-wake';
import type {JobView,RunView} from './task-console-model.ts';
import {attemptLabel,formatElapsed,threadState} from './agent-chat-model.ts';
import {koreanCount} from './agent-chat-panel-model.ts';
import {taskResult,taskStats,taskStatus} from './agent-chat-tasks.ts';
import {formatTime} from './agent-ui.tsx';
import './agent-chat-work.css';

/*
 * Background work in the conversation (docs/background-work.md): the compact row of a sub-agent, a background command or a monitor, the
 * card its result arrives as, and the one line that says why the conversation went on. The whole of one is the side panel's 백그라운드
 * 작업 view (agent-chat-work-panel.tsx).
 */

/** What the 백그라운드 작업 view shows: a sub-agent by its sub-session, or one background command by its run and job. */
export type WorkTarget={kind:'agent';sessionId:string}|{kind:'job';runId:string;jobId:string};

export const jobStateText=(job:JobView)=>job.interrupted?'중단됨':{running:'실행 중',succeeded:'완료',failed:'실패',cancelled:'멈춤'}[job.state];
export const jobKind=(job:JobView)=>job.monitor?'모니터':'백그라운드 작업';
export const jobElapsed=(job:JobView,nowMs:number)=>formatElapsed(0,job.durationMs??Math.max(0,nowMs-Date.parse(job.startedAt)));
/** "맞은 줄 12 · 전달 8 · 전달 줄임": what a monitor saw and gave to the conversation. */
export const monitorText=(job:JobView)=>job.monitor?['맞은 줄 '+job.monitor.lines,'전달 '+job.monitor.delivered,job.monitor.throttled?'전달을 줄임(끝날 때만 알림)':''].filter(Boolean).join(' · '):'';

/** One compact row: a dot, what it is, how long; the row unfolds to what it does now, 열기 shows all of it beside the conversation. */
function WorkRow({state,tone,label,title,meta,children,onOpen}:{state:string;tone:string;label:string;title:string;meta:string;children:ReactNode;onOpen:()=>void}){
 const [open,setOpen]=useState(false),id=useId();
 return <div className="chat-work-item">
  <div className="chat-thread-card" data-state={state} data-tone={tone}>
   <button type="button" className="chat-work-fold" aria-expanded={open} aria-controls={open?id:undefined} title={title+' · '+label+(meta?' · '+meta:'')} onClick={()=>setOpen(value=>!value)}>
    <i className="chat-thread-dot" aria-hidden="true"/>
    <span className="chat-sr">{label}: </span>
    <span className="chat-thread-prompt">{title}</span>
    {meta&&<small className="chat-thread-meta">{meta}</small>}
    <svg className="chat-work-chevron" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
   </button>
   <button type="button" className="chat-thread-open" aria-label={title+' 열기'} onClick={onOpen}>열기 ›</button>
  </div>
  {open&&<div className="chat-work-now" id={id}>{children}</div>}
 </div>;
}
export function AgentRow({view,title,nowMs,onOpen,detached}:{detached:boolean;view:RunView;title:string;nowMs:number;onOpen:()=>void}){
 const {run}=view,{label,tone}=threadState(run.state),works=attemptLabel(view.attempt),stats=taskStats(view,nowMs).replace(/^effort \S+( · )?/,''),result=taskResult(view);
 return <WorkRow state={run.state} tone={tone} label={label} title={title} meta={[detached?'분리 실행 중':'',works,stats].filter(Boolean).join(' · ')} onOpen={onOpen}>
  <p>{result.tone==='live'?'하위 에이전트 실행 중':'하위 에이전트 '+(run.state==='succeeded'?'실행됨':label)} · {works||run.model||'모델 정보 없음'}</p>
  <p className="chat-work-doing">{result.text}</p>
 </WorkRow>;
}
export function JobRow({job,nowMs,onOpen}:{job:JobView;nowMs:number;onOpen:()=>void}){
 const state=jobStateText(job);
 return <WorkRow state={job.interrupted?'interrupted':job.state} tone={job.state==='running'?'live':'done'} label={jobKind(job)+' '+state} title={job.label||job.tool} meta={[jobKind(job),state,jobElapsed(job,nowMs)].join(' · ')} onOpen={onOpen}>
  {job.monitor&&<p>{monitorText(job)}</p>}
  {job.note&&<p>{job.note}</p>}
  <p className="chat-work-doing">{job.summary?.split('\n').at(-1)??(job.state==='running'?'아직 출력이 없습니다.':'출력이 없습니다.')}</p>
 </WorkRow>;
}

/**
 * Something that came back to the conversation, as its own card: what it is and who sent it, a few faded lines, the rest behind 더 보기.
 * It is data from a sub-agent, a command or a hook, so it is never drawn like a message somebody typed.
 */
export function ReportCard({title,from,meta,text,className='',onOpen}:{onOpen?:()=>void;title:string;from?:string|undefined;meta?:string|undefined;text?:string|undefined;className?:string}){
 const body=text?.trim()??'',lines=body.split('\n').filter(line=>line.trim()).slice(0,3).join('\n').slice(0,320);
 return <details className={'chat-report '+className}>
  <summary>
   <strong>{title}</strong>
   {from&&<span className="chat-report-from">보낸 사람: {from}</span>}
   {meta&&<small>{meta}</small>}
   {body&&<span className="chat-report-peek">{lines}</span>}
   {body&&<span className="chat-report-more"><span>더 보기</span><span>접기</span></span>}
  </summary>
  {body?<p>{body}</p>:<p>내용이 없습니다.</p>}
  {onOpen&&<button type="button" className="chat-link-button chat-report-open" onClick={onOpen}>한 일 모두 보기 ›</button>}
 </details>;
}

const reportTitles:Record<NativeWake['kind'],string>={agent:'하위 에이전트의 보고',job:'백그라운드 작업의 결과',monitor:'이벤트',hook:'이벤트',schedule:'예약된 지시',restart:'재시작 소식',notice:'AgentOS 알림'};
/** Why the conversation went on (`working`: it went into a run at work), and what came with it, folded. */
export function WakeNotice({wake,text,at,working=false}:{wake:NativeWake;text:string;at?:string|undefined;working?:boolean}){
 return <div className="chat-wake" data-kind={wake.kind}>
  <p className="chat-wake-line" role="note"><span aria-hidden="true">{wakeIcons[wake.kind]} </span>{wakeLine(wake,working)}{at&&<time dateTime={at}>{formatTime(at)}</time>}</p>
  {wakeReport(text)&&<ReportCard title={reportTitles[wake.kind]} from={wake.name} text={wakeReport(text)}/>}
 </div>;
}

/** Under the last message while the run works: how long, and how many tokens so far. */
export function LiveMeter({view,nowMs}:{view:RunView;nowMs:number}){
 const from=Date.parse(view.run.startedAt??view.run.createdAt),tokens=liveTokens(view);
 return <p className="chat-live-meter" role="timer" aria-live="off">{[Number.isFinite(from)?formatElapsed(from,Math.max(from,nowMs)):'',tokens>0?'토큰 '+koreanCount(tokens)+'개':''].filter(Boolean).join(' · ')}</p>;
}
/** The tokens of a run: its row's count, or the sum its replies reported while the row is behind. */
export function liveTokens(view:RunView):number{
 return Math.max(taskStatus(view).tokens,view.timeline.reduce((sum,step)=>sum+(step.kind==='reply'?step.turns.reduce((all,reply)=>all+(reply.tokens?.total??((reply.tokens?.input??0)+(reply.tokens?.output??0)+(reply.tokens?.cacheRead??0)+(reply.tokens?.cacheWrite??0))),0):0),0));
}

export function QuietWakeGroup({count,children}:{count:number;children:ReactNode}){
 return <details className="chat-turn chat-wake"><summary className="chat-wake-line">이벤트 {count}건 확인함</summary>{children}</details>;
}
