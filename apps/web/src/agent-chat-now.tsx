import {useId,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {nativeActivityLabels,NativeSessionActivity,type NativeActivityItem} from '@agent-os/contracts/session-activity';
import {permissionModeInfo} from '@agent-os/contracts/permission-mode';
import {api,ApiError} from './api.ts';
import {messageOf} from './agent-chat-settings.tsx';
import {formatElapsed} from './agent-chat-model.ts';
import {koreanCount,share} from './agent-chat-panel-model.ts';
import {nowCounts,nowOrder,nowText,outputPeek} from './agent-chat-now-model.ts';
import type {BackgroundView} from './agent-chat-background.tsx';
import {backgroundLabel} from './agent-chat-background.tsx';
import type {WorkTarget} from './agent-chat-work.tsx';
import {usePermissionMode} from './permission-mode-chip.tsx';
import {AutomationBriefList,AutomationsLink,useAutomations} from './automation-brief.tsx';
import {countsText,typeCounts} from './automation-brief-model.ts';
import './agent-chat-now.css';

/*
 * 진행 상황 (docs/background-work.md): what the open conversation runs and waits for right now, what the conversation is set to, and every
 * automation. A view of the chat's side panel, opened by the chip at the left of the composer's bottom row. It keeps nothing of its own:
 * the work comes from GET …/activity (session-activity.ts), stopping goes to the routes 취소 and 멈추기 always used, cards are answered in
 * the 질문함, and automations are read and switched through the 자동화 window's routes.
 */
export const activityKey=(sessionId:string|null)=>['native-agent','activity',sessionId] as const;
/** Events after which the list is read again at once; what changes between them (steps, output) comes with the next poll. */
export const activityEvents:ReadonlySet<string>=new Set(['run.queued','run.started','run.finished','run.job','run.question']);
const none:readonly NativeActivityItem[]=[];

export function useSessionActivity(sessionId:string|null,open:boolean){
 return useQuery({queryKey:activityKey(sessionId),enabled:sessionId!==null,retry:false,refetchOnWindowFocus:true,
  queryFn:async()=>NativeSessionActivity.parse(await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId!)+'/activity')),
  // A Control from before this route answers 404: not asked again.
  refetchInterval:({state})=>state.error instanceof ApiError&&state.error.status===404?false:open?(state.data?.items.length?2000:6000):state.data?.items.length?6000:20_000});
}

/**
 * The composer's bottom row: how much runs or waits, and the way to 진행 상황. Always there in a conversation, so what was scheduled can be
 * looked up while nothing runs. Open questions are counted by their own chip beside it.
 */
export function NowChip({items,work,open,onOpen}:{items:readonly NativeActivityItem[];/** Work that goes on after the last run ended. */work:BackgroundView|null;open:boolean;onOpen:()=>void}){
 const counts=nowCounts(items),count=counts.running+counts.waiting||(work?work.counts.jobs+work.counts.agents+work.counts.terminals:0),text=work?backgroundLabel(work.counts):nowText({...counts,cards:0})||'지금 실행 중인 작업 없음';
 return <button type="button" className={work?'chat-background-chip':'chat-now-chip'} data-busy={count>0||undefined} data-running={counts.running>0||undefined} aria-controls="chat-side-panel" aria-pressed={open} aria-label={text+' · 진행 상황 열기'} title={text+' · 누르면 진행 상황과 자동화'} onClick={onOpen}>
  <i className={work?'chat-background-ring':'chat-now-dot'} aria-hidden="true"/><span>{work?'백그라운드':'진행'}</span>{count>0&&<b>{count}</b>}
 </button>;
}

export interface SessionFacts {
 model:string|null;effort:string|null;project:{id:string;name:string}|null;
 /** The development computer the conversation is pinned to; null: this computer. */
 host:string|null;
 usage:{contextTokens:number;contextWindow:number}|null;
 /** Tokens of the newest run. */
 runTokens:number;
}

function NowRow({item,sessionId,nowMs,onWork,onOpenSession,onShow}:{item:NativeActivityItem;sessionId:string;nowMs:number;onWork:(target:WorkTarget)=>void;onOpenSession:(sessionId:string)=>void;onShow:(view:'questions'|'tasks')=>void}){
 const cache=useQueryClient(),[whole,setWhole]=useState(false),[stopping,setStopping]=useState(false),[said,setSaid]=useState<{ok:boolean;text:string}|null>(null),output=useId();
 const from=item.startedAt?Date.parse(item.startedAt):NaN,left=item.until?Date.parse(item.until)-nowMs:0,lines=item.output?.split('\n').length??0;
 async function stop(){
  setStopping(true);setSaid(null);
  try{
   if(item.jobId){const {stopped}=await api<{stopped:boolean}>('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/background/stop',{runId:item.runId,jobId:item.jobId});setSaid({ok:true,text:stopped?'멈췄습니다.':'이미 끝난 작업입니다.'});}
   else{await api('/api/native-agent/runs/'+encodeURIComponent(item.runId!)+'/cancel',{});setSaid({ok:true,text:'중지를 요청했습니다.'});}
  }catch(reason){setSaid({ok:false,text:messageOf(reason)});}
  finally{setStopping(false);void cache.invalidateQueries({queryKey:activityKey(sessionId)});}
 }
 const open=item.kind==='agent'&&item.sessionId?()=>onWork({kind:'agent',sessionId:item.sessionId!}):item.jobId&&item.runId?()=>onWork({kind:'job',runId:item.runId!,jobId:item.jobId!}):item.kind==='card'?()=>onShow('questions'):item.kind==='graph'?()=>onShow('tasks'):null;
 return <li className="chat-now-item" data-kind={item.kind} data-state={item.state}>
  <div className="chat-now-top">
   <i className="chat-now-dot" aria-hidden="true"/><span className="chat-now-kind">{nativeActivityLabels[item.kind]}<span className="chat-sr"> {item.state==='waiting'?'대기 중':'실행 중'}</span></span>
   {Number.isFinite(from)&&<time dateTime={item.startedAt!} title={new Date(from).toLocaleString('ko-KR')+'부터'}>{formatElapsed(from,Math.max(nowMs,from+1000))}</time>}
  </div>
  <p className="chat-now-name" title={item.label}>{item.label}</p>
  {item.waitsFor&&<p className="chat-now-wait"><strong>대기</strong> {item.waitsFor}</p>}
  {(item.step||item.host||left>0)&&<p className="chat-now-step">{[item.host?item.host+'에서 실행':'',item.step??'',left>0?'최대 '+formatElapsed(0,left)+' 뒤 끝남':''].filter(Boolean).join(' · ')}</p>}
  {item.output&&<pre id={output} className="chat-now-output" aria-label="최근 출력">{whole?item.output:outputPeek(item.output)}</pre>}
  {item.attach&&<code className="chat-now-attach" title="다른 터미널에서 이 명령으로 붙습니다">{item.attach}</code>}
  {(open||item.stoppable||lines>3)&&<div className="chat-now-actions">
   {lines>3&&<button type="button" aria-expanded={whole} aria-controls={output} onClick={()=>setWhole(value=>!value)}>{whole?'출력 줄이기':'출력 더 보기'}</button>}
   {open&&<button type="button" aria-label={item.label+(item.kind==='card'?' 답하기':' 자세히')} onClick={open}>{item.kind==='card'?'답하기':'자세히'}</button>}
   {item.kind==='agent'&&item.sessionId&&<button type="button" aria-label={item.label+' 세션 열기'} onClick={()=>onOpenSession(item.sessionId!)}>세션 열기</button>}
   {item.stoppable&&item.runId&&<button type="button" className="chat-now-stop" disabled={stopping} aria-label={item.label+' 중지'} onClick={()=>void stop()}>{stopping?'중지하는 중…':'중지'}</button>}
  </div>}
  {said&&<p role={said.ok?'status':'alert'} className={said.ok?'chat-now-step':'chat-error'}>{said.text}</p>}
 </li>;
}

type Scope='all'|'project'|'here';
/** Every automation, whatever starts it, with those this conversation made or that wait for approval first. */
function NowAutomations({sessionId,project}:{sessionId:string;project:SessionFacts['project']}){
 const list=useAutomations(sessionId),[wanted,setScope]=useState<Scope>('all');
 const items=list.data?.items??[],approvals=list.data?.approvals??[],made=list.data?.madeHere??[];
 const of:Record<Scope,typeof items>={all:items,project:project?items.filter(item=>item.projectId===project.id):[],here:items.filter(item=>made.includes(item.id))};
 const scope=wanted!=='all'&&!of[wanted].length?'all':wanted,labels:Record<Scope,string>={all:'전체',project:'이 프로젝트',here:'이 대화'};
 const choices=(['all','project','here'] as const).filter(key=>key==='all'||of[key].length>0),counts=typeCounts(of[scope]);
 return <section className="chat-now-section" aria-label="자동화">
  <h3>자동화{items.length>0&&<small>{items.length}개 · 켜짐 {items.filter(item=>item.enabled).length}{approvals.length?' · 승인 대기 '+approvals.length:''}</small>}</h3>
  {list.error&&!list.data?<p role="alert" className="chat-error">자동화를 불러오지 못했습니다: {messageOf(list.error)}</p>:!list.data?<p className="chat-muted">불러오는 중…</p>:<>
   {choices.length>1&&<div className="chat-now-scope" role="group" aria-label="자동화 범위">{choices.map(key=><button key={key} type="button" aria-pressed={scope===key} onClick={()=>setScope(key)}>{labels[key]} {of[key].length}</button>)}</div>}
   {items.length>0&&<p className="chat-now-step">{countsText(counts)}</p>}
   <AutomationBriefList items={of[scope]} approvals={approvals} madeHere={made} timezone={list.data.timezone} empty="아직 자동화가 없습니다. 대화에서 “매일 아침 9시에 …”처럼 부탁하거나 자동화 창에서 만드세요."/>
  </>}
  <p className="chat-now-step"><AutomationsLink>자동화 창 열기 ↗</AutomationsLink></p>
 </section>;
}

export function NowPanel({sessionId,nowMs,activity,facts,onWork,onOpenSession,onShow}:{sessionId:string;nowMs:number;activity:ReturnType<typeof useSessionActivity>;facts:SessionFacts;onWork:(target:WorkTarget)=>void;onOpenSession:(sessionId:string)=>void;onShow:(view:'questions'|'tasks'|'context'|'session')=>void}){
 const items=nowOrder(activity.data?.items??none),mode=usePermissionMode(sessionId),{usage}=facts;
 return <div className="chat-now">
  <section className="chat-now-section" aria-label="지금">
   <h3>지금<small>{nowText(nowCounts(items))}</small></h3>
   {activity.error&&<p role="alert" className="chat-error">{activity.error instanceof ApiError&&activity.error.status===404?'이 AgentOS 버전은 진행 상황을 알려 주지 않습니다. 업데이트가 끝나면 다시 열어 주세요.':'진행 상황을 불러오지 못했습니다: '+messageOf(activity.error)}</p>}
   {items.length?<ul className="chat-now-list">{items.map(item=><NowRow key={item.id} item={item} sessionId={sessionId} nowMs={nowMs} onWork={onWork} onOpenSession={onOpenSession} onShow={onShow}/>)}</ul>
    :!activity.error&&<p className="chat-muted">{activity.data?'지금 실행 중이거나 기다리는 작업이 없습니다.':'불러오는 중…'}</p>}
  </section>
  <section className="chat-now-section" aria-label="이 대화">
   <h3>이 대화</h3>
   <dl className="chat-now-facts">
    <div><dt>모델</dt><dd>{facts.model??'선택 안 됨'}</dd></div>
    <div><dt>추론 강도</dt><dd>{facts.effort??'알 수 없음'}</dd></div>
    <div><dt>권한 모드</dt><dd>{mode.data?permissionModeInfo[mode.data.mode].label:mode.error?'읽지 못함':'불러오는 중…'}</dd></div>
    <div><dt>프로젝트</dt><dd>{facts.project?.name??'없음'}</dd></div>
    <div><dt>실행 위치</dt><dd>{facts.host?'SSH · '+facts.host:'이 컴퓨터'}</dd></div>
    <div><dt>컨텍스트</dt><dd>{usage?koreanCount(usage.contextTokens)+(usage.contextWindow?' / '+koreanCount(usage.contextWindow)+' ('+share(usage.contextTokens,usage.contextWindow)+')':''):'아직 없음'}</dd></div>
    <div><dt>최근 실행</dt><dd>{facts.runTokens>0?'토큰 '+koreanCount(facts.runTokens):'토큰 기록 없음'}</dd></div>
   </dl>
   <p className="chat-now-links"><button type="button" className="chat-link-button" onClick={()=>onShow('context')}>컨텍스트 자세히</button><button type="button" className="chat-link-button" onClick={()=>onShow('session')}>세션 정보</button><button type="button" className="chat-link-button" onClick={()=>onShow('tasks')}>끝난 작업(태스크)</button></p>
  </section>
  <NowAutomations sessionId={sessionId} project={facts.project}/>
 </div>;
}
