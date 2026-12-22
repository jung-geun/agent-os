import {useQuery} from '@tanstack/react-query';
import {backgroundText,NativeSessionBackground,type NativeBackgroundCounts,type NativeBackgroundItem,type NativeRunState,type NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {api,ApiError} from './api.ts';
import {formatElapsed,isLiveState,threadState} from './agent-chat-model.ts';
import './agent-chat-background.css';

/*
 * Work a conversation started that still runs after its last run ended: terminals, sub-agents, detached jobs (apps/control
 * native-background.ts). The conversation is not finished then, and nobody is typing either: the marks here are a ring instead of the
 * answering run's filled dot, there is no 취소, and the composer works as in any idle conversation.
 */
export interface BackgroundView {counts:NativeBackgroundCounts;/** What still runs, named; empty until it was read. */items:readonly NativeBackgroundItem[]}

export const backgroundLabel=(counts:NativeBackgroundCounts)=>'백그라운드 작업 중 · '+backgroundText(counts);
/** A listed session's background mark, or null while a run of its own works (that is the stronger state) or nothing runs. */
export function rowBackground(item:Pick<NativeSessionSummary,'lastState'|'background'>):{label:string}|null{
 return item.background&&!isLiveState(item.lastState)?{label:backgroundLabel(item.background)}:null;
}
export function backgroundElapsed(item:Pick<NativeBackgroundItem,'startedAt'>,nowMs:number):string{
 const from=item.startedAt?Date.parse(item.startedAt):NaN;
 return Number.isFinite(from)?formatElapsed(from,Math.max(nowMs,from+1000)):'';
}

/**
 * The open conversation's background work. The session list says whether there is any (`listed`, so header, answer and row agree); the
 * names come from the session's own route, read only while there is some. A session the list does not hold is read from the route alone.
 */
export function useSessionBackground(sessionId:string|null,listed:NativeSessionSummary|undefined):BackgroundView|null{
 const query=useQuery({
  queryKey:['native-agent','background',sessionId],enabled:sessionId!==null&&(!listed||listed.background!=null),retry:false,refetchOnWindowFocus:false,
  queryFn:async()=>NativeSessionBackground.parse(await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId!)+'/background')),
  // A Control from before this route answers 404: not asked again.
  refetchInterval:({state})=>state.error instanceof ApiError&&state.error.status===404?false:state.data?.items.length?3000:8000,
 });
 const data=query.data,counts=listed?listed.background:data&&{jobs:data.jobs,agents:data.agents,terminals:data.terminals};
 return counts&&backgroundText(counts)?{counts,items:data?.items??[]}:null;
}

/** In place of 완료 (or 실패 …) while the work goes on; the last run's own end stays in the tooltip. */
export function BackgroundPill({counts,last}:{counts:NativeBackgroundCounts;last:NativeRunState|null}){
 const text=backgroundLabel(counts);
 return <span className="chat-pill" data-tone="background" title={text+(last?' · 마지막 실행 '+threadState(last).label:'')}><i className="chat-background-ring" aria-hidden="true"/>백그라운드 작업 중<span className="chat-sr"> · {backgroundText(counts)}</span></span>;
}

const shownItems=4,kinds={terminal:'터미널',agent:'하위 에이전트',job:'작업'} as const;
/** One compact line under the answer: what still runs, for how long, and how to look at it. */
export function BackgroundLine({work,nowMs,onOpenSession}:{work:BackgroundView;nowMs:number;onOpenSession:(sessionId:string)=>void}){
 const total=work.counts.jobs+work.counts.agents+work.counts.terminals,items=work.items.slice(0,shownItems),more=total-items.length;
 return <section className="chat-background" aria-label={backgroundLabel(work.counts)}>
  <strong>아직 실행 중</strong>
  {items.length?<ul>{items.map(item=><li key={item.id}>
   <span className="chat-background-kind">{kinds[item.kind]}</span>
   <span className="chat-background-name" title={item.label}>{item.label}</span>
   {backgroundElapsed(item,nowMs)&&<time>{backgroundElapsed(item,nowMs)}</time>}
   {item.attach&&<code title={'터미널 '+item.address+' · 다른 터미널에서 이 명령으로 붙습니다'}>{item.attach}</code>}
   {item.sessionId&&<button type="button" className="chat-link-button" aria-label={item.label+' 열기'} onClick={()=>onOpenSession(item.sessionId!)}>열기 ›</button>}
  </li>)}</ul>:<span>{backgroundText(work.counts)}</span>}
  {items.length>0&&more>0&&<span>외 {more}개</span>}
 </section>;
}

/** The composer's bottom row: how much still runs; opens the 태스크 panel, where it is listed. */
export function BackgroundChip({work,open,onOpen}:{work:BackgroundView|null;open:boolean;onOpen:()=>void}){
 if(!work)return null;
 const total=work.counts.jobs+work.counts.agents+work.counts.terminals,text=backgroundLabel(work.counts);
 return <button type="button" className="chat-background-chip" aria-controls="chat-side-panel" aria-pressed={open} aria-label={text+' · 태스크 열기'} title={text+' · 누르면 태스크'} onClick={onOpen}>
  <i className="chat-background-ring" aria-hidden="true"/><span>백그라운드</span><b>{total}</b>
 </button>;
}
