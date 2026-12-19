import {createContext,useContext,useEffect,useId,useMemo,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {NativeQueueResults,NativeQuestionQueue,type NativeQueuedQuestion,type NativeQueueResult} from '@agent-os/contracts/native-agent';
import {api,ApiError} from './api.ts';
import {koreanAgo} from './agent-chat-panel-model.ts';
import {cardAnswers,draftAnswer,draftItem,draftReady,emptyDraft,kindLabels,resultSummary,sameAnswerFits,type Draft} from './agent-chat-questions-model.ts';
import './agent-chat-questions.css';

const queueKey=(scope:string)=>['native-agent','questions',scope] as const;
const scopeOf=(sessionId:string|null,all:boolean)=>all||!sessionId?'all':'session:'+sessionId;
const queueOf=async(scope:string)=>NativeQuestionQueue.parse(await api('/api/native-agent/questions?scope='+encodeURIComponent(scope)));

/** Opens the question queue: the "질문함 열기" of the line a final answer ends with. Null where no queue can open (a sub-session). */
export const OpenQuestionsContext=createContext<(()=>void)|null>(null);
export const useOpenQuestions=()=>useContext(OpenQuestionsContext);

/** How many questions of this conversation wait, for the chip; 0 for a sub-session or a conversation not created yet. */
export function useQuestionCount(sessionId:string|null,enabled:boolean):number{
 const query=useQuery({queryKey:queueKey(scopeOf(sessionId,false)),queryFn:()=>queueOf(scopeOf(sessionId,false)),enabled:enabled&&sessionId!==null,retry:false,refetchOnWindowFocus:true,refetchInterval:15_000});
 return enabled&&sessionId?query.data?.questions.length??0:0;
}

/** The conversations that have a question waiting (a ❓ on their rows in the session list); read once for all rows (the same query as 모든 대화). */
export function useQuestionSessions():ReadonlySet<string>{
 const query=useQuery({queryKey:queueKey('all'),queryFn:()=>queueOf('all'),retry:false,refetchOnWindowFocus:false,refetchInterval:15_000,staleTime:5000});
 return useMemo(()=>new Set(query.data?.questions.map(item=>item.sessionId)??[]),[query.data]);
}

/** The small chip in the composer's bottom row: "❓ 질문 3". Nothing when none waits. */
export function QuestionsChip({count,open,onOpen}:{count:number;open:boolean;onOpen:()=>void}){
 if(count<=0)return null;
 return <button type="button" className="chat-questions-chip" aria-controls="chat-side-panel" aria-pressed={open} onClick={onOpen}
  aria-label={`답을 기다리는 질문 ${count}개 · 질문함 열기`} title="답을 기다리는 질문 · 누르면 질문함">
  <span aria-hidden="true">❓</span><span>질문</span><b>{count}</b>
 </button>;
}

const errorText=(reason:unknown)=>reason instanceof ApiError&&reason.status===409?'이미 답했거나 닫힌 질문입니다. 목록을 새로 불러왔습니다.':reason instanceof Error?reason.message:'요청하지 못했습니다.';

function Row({item,nowMs,selected,onSelect,draft,onDraft,busy,onAnswer,onOpenSession}:{item:NativeQueuedQuestion;nowMs:number;selected:boolean;onSelect:(on:boolean)=>void;draft:Draft;onDraft:(next:Draft)=>void;busy:boolean;onAnswer:(items:{askId:string;answer?:string;values?:string[]}[])=>void;onOpenSession:(sessionId:string)=>void}){
 const [open,setOpen]=useState(false),id=useId(),question=item.question,multi=question.kind==='multi'||question.kind==='poll'&&question.multiple===true;
 const toggle=(label:string)=>onDraft({...draft,chosen:multi?draft.chosen.includes(label)?draft.chosen.filter(value=>value!==label):[...draft.chosen,label]:[label]});
 const source=[item.sessionTitle,...item.subAgent?['하위 에이전트 「'+item.subAgent+'」']:[],item.runId].join(' · ');
 const line=question.question.replace(/\s+/g,' ').trim();
 return <li className="chat-question-item" data-kind={item.kind} data-selected={selected||undefined}>
  <div className="chat-question-head">
   <input type="checkbox" className="chat-question-check" checked={selected} onChange={event=>onSelect(event.target.checked)} aria-label={`선택: ${line.slice(0,60)}`}/>
   <div className="chat-question-main">
    <div className="chat-question-badges">
     <span className="chat-question-badge" data-kind={item.kind}>{kindLabels[item.kind]}</span>
     <time dateTime={item.askedAt} title={new Date(item.askedAt).toLocaleString('ko-KR')}>{koreanAgo(item.askedAt,nowMs)}</time>
    </div>
    <button type="button" className="chat-question-source" title={'이 질문의 대화 열기 · '+source} onClick={()=>onOpenSession(item.sessionId)}>{source}</button>
    <button type="button" className="chat-question-line" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(value=>!value)}>
     <span className="chat-question-text" data-open={open||undefined}>{line}</span><span aria-hidden="true" className="chat-question-caret">{open?'▾':'▸'}</span>
     <span className="chat-sr-only">{open?'접기':'펼치기'}</span>
    </button>
   </div>
  </div>
  {open&&<div id={id} className="chat-question-detail">
   <p className="chat-question-full">{question.question}</p>
   {question.call&&<div className="chat-question-call"><strong>도구 {question.call.tool}</strong><pre>{question.call.input}</pre></div>}
   {item.kind!=='card'&&(question.options?.length??0)>0&&<ul className="chat-question-options">{question.options!.map(option=><li key={option.label}><strong>{option.label}</strong>{option.description&&<span> — {option.description}</span>}</li>)}</ul>}
   {item.kind==='card'&&<p className="chat-muted chat-question-note">"항상 허용"은 한꺼번에 고를 수 없습니다. <button type="button" className="chat-link-button" onClick={()=>onOpenSession(item.sessionId)}>대화의 카드</button>에서 하나씩 고르세요.</p>}
  </div>}
  <div className="chat-question-answer">
   {item.kind==='card'
    ?<div className="chat-question-card-buttons">
     <button type="button" className="chat-q-btn" disabled={busy} onClick={()=>onAnswer([{askId:item.askId,answer:cardAnswers.once}])}>한 번 허용</button>
     <button type="button" className="chat-q-btn" disabled={busy} onClick={()=>onAnswer([{askId:item.askId,answer:cardAnswers.refuse}])}>거절</button>
    </div>
    :<form className="chat-question-form" onSubmit={event=>{event.preventDefault();if(draftReady(item,draft))onAnswer([draftItem(item,draft)]);}}>
     {question.kind==='survey'
      ?(question.fields??[]).map((field,index)=><label key={index} className="chat-question-field"><span>{field.label}</span>
       <input type="text" value={draft.values[index]??''} maxLength={1000} onChange={event=>{const values=[...draft.values];values[index]=event.target.value;onDraft({...draft,values});}}/></label>)
      :<>
       {(question.options?.length??0)>0&&<div className="chat-question-choices" role={multi?'group':'radiogroup'} aria-label="선택지">{question.options!.map(option=>{const on=draft.chosen.includes(option.label);
        return <button key={option.label} type="button" role={multi?'checkbox':'radio'} aria-checked={on} className="chat-q-btn chat-question-choice" data-on={on||undefined} title={option.description} onClick={()=>toggle(option.label)}>{option.label}</button>;})}</div>}
       {(question.kind==='text'||question.allowOther===true)&&<input type="text" className="chat-question-input" aria-label={question.kind==='text'?'답':'직접 입력'} placeholder={question.placeholder??(question.kind==='text'?'답을 입력하세요':'직접 입력')} value={draft.other} maxLength={1000} onChange={event=>onDraft({...draft,other:event.target.value})}/>}
      </>}
     <button type="submit" className="chat-q-btn" disabled={busy||!draftReady(item,draft)}>답하기</button>
    </form>}
  </div>
 </li>;
}

/**
 * The side panel's 질문함: the questions waiting for an answer (this conversation's or every conversation's), each with where it comes
 * from, and a batch bar to allow once / refuse confirmation cards, close, or send one answer to the selected ones.
 */
export function QuestionsPanel({sessionId,nowMs,onOpenSession}:{sessionId:string|null;nowMs:number;onOpenSession:(sessionId:string)=>void}){
 const cache=useQueryClient(),[all,setAll]=useState(sessionId===null),scope=scopeOf(sessionId,all);
 const query=useQuery({queryKey:queueKey(scope),queryFn:()=>queueOf(scope),retry:false,refetchOnWindowFocus:true,refetchInterval:5000});
 const items=query.data?.questions??[];
 const [picked,setPicked]=useState<ReadonlySet<string>>(new Set()),[drafts,setDrafts]=useState<ReadonlyMap<string,Draft>>(new Map()),[same,setSame]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');
 // A row that left the list (answered, closed, ended) is no longer selected.
 useEffect(()=>{setPicked(before=>{const live=new Set(items.map(item=>item.askId)),next=new Set([...before].filter(id=>live.has(id)));return next.size===before.size?before:next;});},[items]);
 useEffect(()=>{setPicked(new Set());setNotice('');setError('');},[scope]);
 const selected=useMemo(()=>items.filter(item=>picked.has(item.askId)),[items,picked]);
 const cards=selected.filter(item=>item.kind==='card'),fits=selected.filter(item=>sameAnswerFits(item,same));
 const draftOf=(id:string)=>drafts.get(id)??emptyDraft;
 async function send(path:'answer'|'dismiss'|'close-all',body:unknown,verb:string,skipped=0){
  setBusy(true);setError('');setNotice('');
  try{
   const url=path==='close-all'?'/api/native-agent/sessions/'+encodeURIComponent(sessionId??'')+'/questions/close':'/api/native-agent/questions/'+path;
   const {results}=NativeQueueResults.parse(await api(url,body));
   const summary:NativeQueueResult[]=results;
   setNotice(resultSummary(verb,summary,skipped));
  }catch(reason){setError(errorText(reason));}
  finally{setBusy(false);await cache.invalidateQueries({queryKey:['native-agent','questions']});}
 }
 const answer=(entries:{askId:string;answer?:string;values?:string[]}[])=>send('answer',{items:entries},'답함');
 const allChecked=items.length>0&&selected.length===items.length;
 return <section className="chat-questions" aria-label="질문함">
  <div className="chat-questions-scope" role="group" aria-label="범위">
   <button type="button" aria-pressed={!all&&sessionId!==null} disabled={sessionId===null} onClick={()=>setAll(false)}>이 대화</button>
   <button type="button" aria-pressed={all||sessionId===null} onClick={()=>setAll(true)}>모든 대화</button>
  </div>
  {/* Every open question of this conversation at once, without an answer: declined or ignored (a confirmation card is refused). */}
  {!all&&sessionId!==null&&items.length>0&&<button type="button" className="chat-q-btn chat-questions-close-all" disabled={busy} title="이 대화에서 답을 기다리는 질문을 모두 답 없이 닫습니다(거절·무시). 확인 카드는 거절로 답합니다. 에이전트에게 알립니다." onClick={()=>void send('close-all',{},'닫음')}>이 대화의 열린 질문 {items.length}개 모두 닫기</button>}
  {items.length>0&&<div className="chat-questions-bar" role="toolbar" aria-label="선택한 질문 처리">
   <label className="chat-questions-all"><input type="checkbox" checked={allChecked} onChange={event=>setPicked(event.target.checked?new Set(items.map(item=>item.askId)):new Set())}/><span>전체 선택</span><b aria-live="polite">{selected.length}/{items.length}</b></label>
   <div className="chat-questions-actions">
    <button type="button" className="chat-q-btn" disabled={busy||!cards.length} title="선택한 확인 카드를 한 번만 허용합니다" onClick={()=>void send('answer',{items:cards.map(item=>({askId:item.askId,answer:cardAnswers.once}))},'허용')}>한 번 허용{cards.length>0&&` ${cards.length}`}</button>
    <button type="button" className="chat-q-btn" disabled={busy||!cards.length} title="선택한 확인 카드를 거절합니다" onClick={()=>void send('answer',{items:cards.map(item=>({askId:item.askId,answer:cardAnswers.refuse}))},'거절')}>거절{cards.length>0&&` ${cards.length}`}</button>
    <button type="button" className="chat-q-btn" disabled={busy||!selected.length} title="선택한 질문을 답 없이 닫습니다(거절·무시, 확인 카드는 거절). 에이전트에게 알립니다." onClick={()=>void send('dismiss',{items:selected.map(item=>({askId:item.askId}))},'닫음')}>닫기{selected.length>0&&` ${selected.length}`}</button>
   </div>
   <form className="chat-questions-same" onSubmit={event=>{event.preventDefault();if(fits.length)void send('answer',{items:fits.map(item=>({askId:item.askId,answer:same.trim()}))},'답함',selected.length-fits.length);}}>
    <input type="text" aria-label="선택한 질문에 보낼 같은 답" placeholder="같은 답" value={same} maxLength={1000} onChange={event=>setSame(event.target.value)}/>
    <button type="submit" className="chat-q-btn" disabled={busy||!fits.length} title="선택한 질문 중 이 답이 맞는 것에만 보냅니다(확인 카드·설문 제외)">같은 답 보내기{fits.length>0&&` ${fits.length}`}</button>
   </form>
  </div>}
  {error&&<p role="alert" className="chat-error">{error}</p>}
  {notice&&<p role="status" className="chat-questions-notice">{notice}</p>}
  {query.error&&<p role="alert" className="chat-error">질문함을 불러오지 못했습니다: {errorText(query.error)}</p>}
  {query.isPending&&<p className="chat-muted">불러오는 중…</p>}
  {!query.isPending&&!items.length&&<p className="chat-muted chat-questions-empty">{all||sessionId===null?'답을 기다리는 질문이 없습니다.':'이 대화에는 답을 기다리는 질문이 없습니다.'}</p>}
  <ul className="chat-question-list">
   {items.map(item=><Row key={item.askId} item={item} nowMs={nowMs} selected={picked.has(item.askId)} onSelect={on=>setPicked(before=>{const next=new Set(before);if(on)next.add(item.askId);else next.delete(item.askId);return next;})}
    draft={draftOf(item.askId)} onDraft={next=>setDrafts(before=>new Map(before).set(item.askId,next))} busy={busy} onAnswer={answer} onOpenSession={onOpenSession}/>)}
  </ul>
 </section>;
}

/** The text of a "⏳ 답을 기다리는 질문 N개" line with its link: `· 질문함 열기` (a plain label where no queue opens). */
export function WaitingLine({count}:{count:number}){
 const open=useOpenQuestions();
 return <p className="chat-waiting-line"><span>⏳ 답을 기다리는 질문 {count}개</span> · {open?<button type="button" className="chat-link-button" onClick={open}>질문함 열기</button>:<span>질문함 열기</span>}</p>;
}
