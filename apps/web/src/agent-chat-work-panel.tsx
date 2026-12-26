import {useEffect,useId,useMemo,useRef,useState,type KeyboardEvent} from 'react';
import {api,ApiError} from './api.ts';
import type {JobView,RunView,TimelineStep,ToolStep} from './task-console-model.ts';
import {attemptLabel,formatElapsed,isLiveState,threadState,toolLabel} from './agent-chat-model.ts';
import {koreanCount} from './agent-chat-panel-model.ts';
import {Markdown,ToolRow} from './agent-chat-message.tsx';
import {FoldText} from './agent-chat-fold-text.tsx';
import {messageOf} from './agent-chat-settings.tsx';
import {jobElapsed,jobKind,jobStateText,liveTokens,monitorText,WakeNotice,type WorkTarget} from './agent-chat-work.tsx';

/*
 * The side panel's 백그라운드 작업 view: one sub-agent (its instruction, model, tool calls in folded groups, answer, what it took, and a
 * message box) or one background command or monitor (its command, state, end of the output, 멈추기). Both routes it writes to are the
 * owner's alone (agent-route-policy 'deny'); what it shows is the open conversation's own history.
 */

const groupNames:Record<string,(count:number)=>string>={
 web_fetch:n=>'가져옴 페이지 '+n+'개',web_search:n=>'웹 검색 '+n+'번',exec:n=>'명령 '+n+'개 실행',read_file:n=>'파일 '+n+'개 읽음',write_file:n=>'파일 '+n+'개 씀',edit_file:n=>'파일 '+n+'번 고침',list_dir:n=>'폴더 '+n+'개 살펴봄',
};
export type WorkStepItem={kind:'tools';id:string;name:string;steps:ToolStep[]}|{kind:'step';step:Exclude<TimelineStep,ToolStep>};
/** Consecutive calls of the same tool in one group; reasoning and model lines between them do not split it. */
export function groupSteps(timeline:readonly TimelineStep[]):WorkStepItem[]{
 const out:WorkStepItem[]=[];
 for(const step of timeline){
  if(step.kind==='thinking'||step.kind==='reply')continue;
  const last=out.at(-1);
  if(step.kind!=='tool')out.push({kind:'step',step});
  else if(last?.kind==='tools'&&last.name===step.name)last.steps.push(step);
  else out.push({kind:'tools',id:step.id,name:step.name,steps:[step]});
 }
 return out;
}
export const groupLabel=(name:string,steps:readonly ToolStep[])=>groupNames[name]?.(steps.length)??toolLabel(steps[0]!).verb+(steps.length>1?' '+steps.length+'번':'');

function ToolGroup({name,steps,nowMs}:{name:string;steps:ToolStep[];nowMs:number}){
 const [open,setOpen]=useState(false),failed=steps.filter(step=>step.state==='failed').length,running=steps.some(step=>step.state==='running');
 return <section className="chat-work-group">
  <button type="button" aria-expanded={open} onClick={()=>setOpen(value=>!value)}><span aria-hidden="true">{open?'▾':'▸'}</span>{groupLabel(name,steps)}{running&&' · 실행 중'}{failed>0&&' · 실패 '+failed}</button>
  {open&&<ol>{steps.map(step=><ToolRow key={step.id} step={step} nowMs={nowMs}/>)}</ol>}
 </section>;
}

/** One run of the sub-agent: what it was told, what it did, what it answered, and what that took. */
function AgentRun({view,nowMs}:{view:RunView;nowMs:number}){
 const {run}=view,live=isLiveState(run.state),items=useMemo(()=>groupSteps(view.timeline),[view.timeline]);
 const calls=view.timeline.filter(step=>step.kind==='tool').length,from=Date.parse(run.startedAt??run.createdAt),to=run.finishedAt?Date.parse(run.finishedAt):nowMs,tokens=liveTokens(view);
 return <>
  {run.prompt&&<FoldText className="chat-work-task" label="맡긴 일">{run.prompt}</FoldText>}
  <p className="chat-work-facts">{attemptLabel(view.attempt)||run.model||'모델 정보 없음'} · {threadState(run.state).label}</p>
  <div className="chat-work-steps">
   {items.map(item=>item.kind==='tools'?<ToolGroup key={item.id} name={item.name} steps={item.steps} nowMs={nowMs}/>
    :item.step.kind==='text'?<div key={item.step.id} className="chat-say"><Markdown text={item.step.text}/></div>
    :item.step.kind==='owner'?item.step.wake?<WakeNotice key={item.step.id} wake={item.step.wake} text={item.step.text} at={item.step.at} working/>:<p key={item.step.id} className="chat-work-said"><strong>{item.step.sender??'나'}</strong>{'\n'}{item.step.text}</p>
    :item.step.kind==='notice'?<p key={item.step.id} className="chat-work-facts">{item.step.text}</p>:null)}
   {view.streaming&&<div className="chat-say chat-streaming"><Markdown text={view.streaming}/></div>}
   {run.errorMessage&&!live&&<p className="chat-error">{run.errorMessage}</p>}
  </div>
  <p className="chat-work-facts" data-total>{['도구 호출 '+calls+'회',tokens>0?'토큰 '+koreanCount(tokens)+'개':'',Number.isFinite(from)&&Number.isFinite(to)?formatElapsed(from,Math.max(from,to)):''].filter(Boolean).join(' · ')}</p>
 </>;
}

/** A message to the sub-agent: into its run while it works, else its session goes on with it. A press keeps its key until it is answered. */
function AgentMessageBox({sessionId,live}:{sessionId:string;live:boolean}){
 const [text,setText]=useState(''),[sending,setSending]=useState(false),[state,setState]=useState<{ok:boolean;text:string}|null>(null),attempt=useRef<{text:string;key:string}|null>(null),field=useId();
 async function send(){
  const message=text.trim();
  if(!message||sending)return;
  const next=attempt.current?.text===message?attempt.current:{text:message,key:crypto.randomUUID()};
  attempt.current=next;setSending(true);setState(null);
  try{
   const answer=await api<{text?:string}>('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/child-message',{message,idempotencyKey:next.key});
   attempt.current=null;setText('');setState({ok:true,text:answer.text??'전달했습니다.'});
  }catch(reason){
   const refused=reason instanceof ApiError&&reason.status>=400&&reason.status<500;
   if(refused)attempt.current=null;
   setState({ok:false,text:messageOf(reason)+(refused?'':' 전달됐는지 확인하지 못했습니다. 다시 보내도 두 번 전달되지 않습니다.')});
  }finally{setSending(false);}
 }
 const keys=(event:KeyboardEvent)=>{if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();void send();}};
 return <form className="chat-work-send" onSubmit={event=>{event.preventDefault();void send();}}>
  <p id={field+'hint'}>{live?'일하는 중입니다. 보낸 말은 다음 단계에서 읽습니다.':'이 에이전트는 끝났습니다. 메시지를 보내면 지금까지의 기록에서 이어서 일합니다.'}</p>
  <div><textarea id={field} rows={1} maxLength={8000} value={text} aria-label="이 에이전트에게 메시지 보내기" aria-describedby={field+'hint'} placeholder="이 에이전트에게 메시지 보내기" onChange={event=>setText(event.target.value)} onKeyDown={keys}/>
   <button type="submit" disabled={sending||!text.trim()}>{sending?'보내는 중…':live?'보내기':'이어서 시키기'}</button></div>
  {state&&<p role={state.ok?'status':'alert'} className={state.ok?undefined:'chat-error'}>{state.text}</p>}
 </form>;
}

function JobDetail({job,sessionId,nowMs}:{job:JobView;sessionId:string;nowMs:number}){
 const [stopping,setStopping]=useState(false),[said,setSaid]=useState<{ok:boolean;text:string}|null>(null),{monitor}=job,left=monitor?.until?monitor.until-nowMs:0;
 async function stop(){
  setStopping(true);setSaid(null);
  try{const {stopped}=await api<{stopped:boolean}>('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/background/stop',{runId:job.runId,jobId:job.jobId});setSaid({ok:true,text:stopped?'멈췄습니다.':'이미 끝난 작업입니다.'});}
  catch(reason){setSaid({ok:false,text:messageOf(reason)});}
  finally{setStopping(false);}
 }
 return <>
  <FoldText className="chat-work-task" label="명령"><code>{job.command??job.label}</code></FoldText>
  <p className="chat-work-facts">{[jobKind(job),jobStateText(job),jobElapsed(job,nowMs),job.jobId].join(' · ')}</p>
  {monitor&&<p className="chat-work-facts">{monitorText(job)}{monitor.filter&&<> · 필터 <code>{monitor.filter}</code></>}{job.state==='running'&&left>0&&' · 최대 '+formatElapsed(0,left)+' 뒤 끝남'}</p>}
  {monitor?.throttled&&<p role="note" className="chat-work-said">출력이 많아 대화에 전달하는 것을 줄였습니다. 이제 끝날 때 한 번만 알립니다.</p>}
  {job.note&&<p>{job.note}</p>}
  <FoldText as="pre" className="chat-work-output" label="출력 끝부분" height={280}>{job.summary??(job.state==='running'?'아직 출력이 없습니다.':'출력이 없습니다.')}</FoldText>
  {job.state==='running'&&<div><button type="button" disabled={stopping} onClick={()=>void stop()}>{stopping?'멈추는 중…':'멈추기'}</button></div>}
  {said&&<p role={said.ok?'status':'alert'} className={said.ok?undefined:'chat-error'}>{said.text}</p>}
 </>;
}

export function WorkPanel({target,runs,jobs,sessionId,titleOf,nowMs,truncated,onBack,onOpenSession}:{target:WorkTarget;/** Every run of the conversation, sub-agents included. */runs:readonly RunView[];jobs:readonly JobView[];sessionId:string;titleOf:(view:RunView)=>string;nowMs:number;/** Older steps of the conversation were left out of what was read. */truncated:boolean;onBack:()=>void;onOpenSession:(sessionId:string)=>void}){
 const views=target.kind==='agent'?runs.filter(view=>view.run.sessionId===target.sessionId).sort((a,b)=>Date.parse(a.run.createdAt)-Date.parse(b.run.createdAt)):[],last=views.at(-1);
 const job=target.kind==='job'?jobs.find(item=>item.runId===target.runId&&item.jobId===target.jobId):undefined,title=useRef<HTMLHeadingElement>(null),key=target.kind==='agent'?target.sessionId:target.runId+target.jobId;
 // The keyboard goes where the reader looks: to the title of what was opened.
 useEffect(()=>{title.current?.focus({preventScroll:true});},[key]);
 const heading=last?titleOf(last):job?job.label||job.tool:'백그라운드 작업';
 return <article className="chat-work-view">
  <header>
   <button type="button" className="chat-work-back" aria-label="작업 목록으로" title="작업 목록으로" onClick={onBack}><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M10 3L5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg></button>
   <h3 ref={title} tabIndex={-1} title={heading}>{heading}</h3>
   {last&&<button type="button" className="chat-link-button" onClick={()=>onOpenSession(last.run.sessionId)}>전체 기록 ›</button>}
  </header>
  {last?<>
   {truncated&&<p className="chat-work-facts">긴 대화라 이 작업의 앞부분은 빠졌을 수 있습니다. 전체 기록에서 모두 볼 수 있습니다.</p>}
   {views.map(view=><AgentRun key={view.run.id} view={view} nowMs={nowMs}/>)}
   <AgentMessageBox key={last.run.sessionId} sessionId={last.run.sessionId} live={isLiveState(last.run.state)}/>
  </>:job?<JobDetail key={key} job={job} sessionId={sessionId} nowMs={nowMs}/>:<p className="chat-muted">이 작업의 기록이 화면에 불러온 범위에 없습니다.</p>}
 </article>;
}
