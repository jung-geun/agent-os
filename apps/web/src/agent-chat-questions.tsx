import {createContext,useContext,useEffect,useId,useMemo,useState,type ReactNode} from 'react';
import {AutomationApprovalCard,approvalAnswer} from './automation-approval-card.tsx';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {NativeQueueResults,NativeQuestionQueue,type NativeQueuedQuestion} from '@agent-os/contracts/native-agent';
import {api,ApiError} from './api.ts';
import {koreanAgo} from './agent-chat-panel-model.ts';
import {cardAnswers,draftAnswer,draftItem,draftReady,emptyDraft,kindLabels,resultSummary,sameAnswerFits,type Draft} from './agent-chat-questions-model.ts';
import {permissionCardChoices} from '@agent-os/contracts/tool-permissions';
import {PermissionCard} from './permission-card.tsx';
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

function Row({item,nowMs,selected,onSelect,draft,onDraft,busy,onAnswer,onOpenSession,onCard,onClose}:{item:NativeQueuedQuestion;nowMs:number;selected:boolean;onSelect:(on:boolean)=>void;draft:Draft;onDraft:(next:Draft)=>void;busy:boolean;onAnswer:(items:{askId:string;answer?:string;values?:string[]}[])=>void;onOpenSession:(sessionId:string)=>void;onCard?:((text:string)=>void)|undefined;onClose?:(()=>void)|undefined}){
 const [open,setOpen]=useState(false),id=useId(),question=item.question,multi=question.kind==='multi'||question.kind==='poll'&&question.multiple===true;
 const toggle=(label:string)=>onDraft({...draft,chosen:multi?draft.chosen.includes(label)?draft.chosen.filter(value=>value!==label):[...draft.chosen,label]:[label]});
 const source=[item.sessionTitle,...item.subAgent?['하위 에이전트 「'+item.subAgent+'」']:[],item.runId].join(' · ');
 const permission=onCard?permissionCardChoices(question):null,plan=question.call?.tool==='plan';
 const line=question.question.replace(/\s+/g,' ').trim();
 return <li className="chat-question-item" data-kind={item.kind} data-selected={selected||undefined}>
  <div className="chat-question-head">
   <input type="checkbox" className="chat-question-check" checked={selected} onChange={event=>onSelect(event.target.checked)} aria-label={`선택: ${line.slice(0,60)}`}/>
   <div className="chat-question-main">
    <div className="chat-question-badges">
     <span className="chat-question-badge" data-kind={item.kind}>{question.automation?'자동화 승인':plan?'계획 승인':kindLabels[item.kind]}</span>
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
   {question.call&&<div className="chat-question-call"><strong>도구 {question.call.tool}</strong><pre>{question.call.input}</pre>{question.call.impact&&<><strong>삭제 영향 (서버 확인)</strong><pre>{question.call.impact}</pre></>}</div>}
   {(plan||item.kind!=='card')&&(question.options?.length??0)>0&&<ul className="chat-question-options">{question.options!.map(option=><li key={option.label}><strong>{option.label}</strong>{option.description&&<span> — {option.description}</span>}</li>)}</ul>}
   {item.kind==='card'&&!plan&&!question.automation&&<p className="chat-muted chat-question-note">"항상 허용"은 한꺼번에 고를 수 없습니다. <button type="button" className="chat-link-button" onClick={()=>onOpenSession(item.sessionId)}>대화의 카드</button>에서 하나씩 고르세요.</p>}
  </div>}
  <div className="chat-question-answer">
   {question.automation?<AutomationApprovalCard card={question.automation} disabled={busy} onDecision={(decision,reason)=>onAnswer([{askId:item.askId,answer:approvalAnswer(question.automation!,decision,reason)}])}/>:permission?<PermissionCard question={question} choices={permission} onAnswer={onCard!} sending={busy} error="" source={source}/>:item.kind==='card'&&!plan
    ?<div className="chat-question-card-buttons">
     <button type="button" className="chat-q-btn" disabled={busy} onClick={()=>onAnswer([{askId:item.askId,answer:cardAnswers.once}])}>한 번 허용</button>
     <button type="button" className="chat-q-btn" disabled={busy} onClick={()=>onAnswer([{askId:item.askId,answer:cardAnswers.refuse}])}>거절</button>
    </div>
    :<form className="chat-question-form" onSubmit={event=>{event.preventDefault();if(draftReady(plan?{...item,kind:'question'}:item,draft))onAnswer([draftItem(item,draft)]);}}>
     {question.kind==='survey'
      ?(question.fields??[]).map((field,index)=><label key={index} className="chat-question-field"><span>{field.label}</span>
       <input type="text" value={draft.values[index]??''} maxLength={1000} onChange={event=>{const values=[...draft.values];values[index]=event.target.value;onDraft({...draft,values});}}/></label>)
      :<>
       {(question.options?.length??0)>0&&<div className="chat-question-choices" role={multi?'group':'radiogroup'} aria-label="선택지">{question.options!.map(option=>{const on=draft.chosen.includes(option.label);
        return <button key={option.label} type="button" role={multi?'checkbox':'radio'} aria-checked={on} className="chat-q-btn chat-question-choice" data-on={on||undefined} title={option.description} onClick={()=>toggle(option.label)}>{option.label}</button>;})}</div>}
       {(question.kind==='text'||question.allowOther===true)&&<input type="text" className="chat-question-input" aria-label={question.kind==='text'?'답':'직접 입력'} placeholder={question.placeholder??(question.kind==='text'?'답을 입력하세요':'직접 입력')} value={draft.other} maxLength={1000} onChange={event=>onDraft({...draft,other:event.target.value})}/>}
      </>}
     <button type="submit" className="chat-q-btn" disabled={busy||!draftReady(plan?{...item,kind:'question'}:item,draft)}>답하기</button>
    </form>}
   {onClose&&!question.automation&&<button type="button" className="chat-q-btn" disabled={busy} onClick={onClose}>닫기</button>}
  </div>
 </li>;
}

type Action='once'|'refuse'|'close';
export interface InboxApproval {id:string;kind:'mcp'|'plan';at:string;sessionId:string;title:string;summary:string;version?:string;decide:(action:Action)=>Promise<unknown>;card:ReactNode}
const noApprovals:InboxApproval[]=[];
const kindOf=(item:NativeQueuedQuestion)=>item.question.automation?'automation':item.question.call?.tool==='plan'?'plan':item.kind;
const cardSummary=(item:NativeQueuedQuestion)=>{
 const {call,question}=item.question;
 return [item.sessionTitle,item.subAgent?'하위 에이전트 '+item.subAgent:null,item.runId,question].filter(Boolean).join(' · ')+(call?`\n${call.tool}: ${call.input}${call.redacted?'\n비밀값 가림':''}${call.truncated?'\n입력 일부 생략':''}`:'');
};
type ReviewedItem={id:string;summary:string;version?:string};
type Review={action:'once'|'approve'|'refuse';items:ReviewedItem[];reason?:string};
type Entry={askId:string;answer?:string;values?:string[]};

/** Shared question queue and existing answer API; the dashboard also includes other approval cards. */
export function QuestionsPanel({sessionId,nowMs,onOpenSession,dashboard=false,approvals=noApprovals}:{sessionId:string|null;nowMs:number;onOpenSession:(sessionId:string)=>void;dashboard?:boolean;approvals?:InboxApproval[]}){
 const cache=useQueryClient(),[all,setAll]=useState(sessionId===null),scope=scopeOf(sessionId,all);
 const query=useQuery({queryKey:queueKey(scope),queryFn:()=>queueOf(scope),retry:false,refetchOnWindowFocus:true,refetchInterval:5000,refetchIntervalInBackground:false});
 const [picked,setPicked]=useState<ReadonlySet<string>>(new Set()),[drafts,setDrafts]=useState<ReadonlyMap<string,Draft>>(new Map()),[same,setSame]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');
 const [kind,setKind]=useState(''),[conversation,setConversation]=useState(''),[newest,setNewest]=useState(true),[review,setReview]=useState<Review|null>(null),[batchReason,setBatchReason]=useState('');
 const questions=query.data?.questions??[];
 const ident=(item:{kind:string;sessionId:string})=>(!kind||item.kind===kind)&&(!conversation||item.sessionId===conversation);
 const items=questions.filter(item=>ident({kind:kindOf(item),sessionId:item.sessionId})),extras=approvals.filter(ident);
 const sessions=new Map([...approvals.filter(item=>item.sessionId).map(item=>[item.sessionId,item.title] as const),...questions.map(item=>[item.sessionId,item.sessionTitle] as const)]);
 const rows=[...items.map(item=>({id:item.askId,at:item.askedAt,item})),...extras.map(extra=>({id:extra.id,at:extra.at,extra}))];
 if(dashboard)rows.sort((a,b)=>(newest?-1:1)*a.at.localeCompare(b.at)||a.id.localeCompare(b.id));
 const selected=items.filter(item=>picked.has(item.askId)),chosenExtras=extras.filter(item=>picked.has(item.id));
 const ordinary=items.filter(item=>!item.question.automation),dismissible=selected.filter(item=>!item.question.automation);
 const schedules=selected.filter(item=>item.question.automation),cards=selected.filter(item=>kindOf(item)==='card'&&item.batchable),plans=selected.filter(item=>kindOf(item)==='plan'),fits=dismissible.filter(item=>kindOf(item)!=='plan'&&sameAnswerFits(item,same));
 const safe=ordinary.filter(item=>kindOf(item)!=='plan'&&(item.kind!=='card'||!dashboard&&item.batchable));
 const selectedPlanAnswer=(item:NativeQueuedQuestion)=>{
  const option=drafts.get(item.askId)?.chosen[0];
  return option?.startsWith('승인')&&item.question.options?.some(item=>item.label===option)?option:null;
 };
 const allowingPlans=plans.flatMap(item=>{const answer=selectedPlanAnswer(item);return answer?[{item,answer}]:[];});
 const onceItems:ReviewedItem[]=[...cards.map(item=>({id:item.askId,summary:cardSummary(item)})),...allowingPlans.map(({item,answer})=>({id:item.askId,summary:cardSummary(item)+'\n'+answer})),...chosenExtras.map(item=>({id:item.id,summary:item.summary,...item.version?{version:item.version}:{}}))];
 const scheduleItems:ReviewedItem[]=schedules.map(item=>{
  const card=item.question.automation!;
  return {id:item.askId,summary:`${cardSummary(item)} · ${card.operation==='delete'?'삭제':card.operation==='change'?'변경':'켜기'}\n${card.details}`,version:card.hash};
 });
 const reviewed=(review?(review.action==='once'?onceItems:scheduleItems):[]).filter(item=>review?.items.some(saved=>saved.id===item.id&&saved.summary===item.summary&&saved.version===item.version));
 useEffect(()=>{setPicked(before=>{const live=new Set(rows.map(row=>row.id)),next=new Set([...before].filter(id=>live.has(id)));return next.size===before.size?before:next;});},[rows]);
 // Another filter starts without a selection, in the same paint: cleared in an effect, a row picked right after the change was unpicked again.
 const filter=JSON.stringify([scope,kind,conversation]),[shownFilter,setShownFilter]=useState(filter);
 if(filter!==shownFilter){setShownFilter(filter);setPicked(new Set());setReview(null);setBatchReason('');setNotice('');setError('');}
 const toggle=(id:string,on:boolean)=>setPicked(before=>{const next=new Set(before);if(on)next.add(id);else next.delete(id);return next;});
 async function send(path:'answer'|'dismiss'|'close-all',entries:Entry[],verb:string,options:{skipped?:number;singleCard?:true;external?:InboxApproval[];action?:Action}={}){
  // The selection ends when it is sent, not when the answer comes: a row picked meanwhile stays picked.
  setBusy(true);setPicked(new Set());setError('');setNotice('');setReview(null);
  const results:{ok:boolean;message?:string|undefined}[]=[];
  try{
   if(path==='close-all')results.push(...NativeQueueResults.parse(await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId??'')+'/questions/close',{})).results);
   else for(let i=0;i<entries.length;i+=50){
    const batch=entries.slice(i,i+50);
    try{results.push(...NativeQueueResults.parse(await api('/api/native-agent/questions/'+path,{items:batch,...options.singleCard?{singleCard:true}:{}})).results);}
    catch(reason){if(entries.length===1&&!options.external?.length)throw reason;results.push(...batch.map(()=>({ok:false,message:errorText(reason)})));}
   }
   for(const item of options.external??[])try{await item.decide(options.action!);results.push({ok:true});}catch(reason){results.push({ok:false,message:errorText(reason)});}
   setNotice(resultSummary(verb,results,options.skipped)+(results.length===1&&results[0]?.ok&&results[0].message?' · '+results[0].message:''));
  }catch(reason){setError(errorText(reason));}
  finally{setBusy(false);await Promise.all([cache.invalidateQueries({queryKey:['native-agent','questions']}),cache.invalidateQueries({queryKey:['mcp-approvals']}),cache.invalidateQueries({queryKey:['native-agent','dashboard-plans']}),cache.invalidateQueries({queryKey:['native-agent','neon']}),cache.invalidateQueries({queryKey:['automations']})]);}
 }
 const answer=(entries:Entry[])=>send('answer',entries,'답함');
 const batch=(action:Action)=>{
  const ids=new Set(reviewed.map(item=>item.id));
  const targets=action==='once'?cards.filter(item=>ids.has(item.askId)):action==='refuse'?[...cards,...plans]:dismissible;
  const external=chosenExtras.filter(item=>action!=='once'||ids.has(item.id));
  const entries:Entry[]=targets.map(item=>action==='close'?{askId:item.askId}:{askId:item.askId,answer:action==='once'?cardAnswers.once:cardAnswers.refuse});
  if(action==='once')for(const {item,answer} of allowingPlans)if(ids.has(item.askId))entries.push({askId:item.askId,answer});
  return send(action==='close'?'dismiss':'answer',entries,action==='once'?'허용':action==='refuse'?'거절':'닫음',{external,action});
 };
 const confirmReview=()=>{
  if(!review||!reviewed.length)return;
  if(review.action==='once')return batch('once');
  const action=review.action,ids=new Set(reviewed.map(item=>item.id));
  return send('answer',schedules.filter(item=>ids.has(item.askId)).map(item=>({askId:item.askId,answer:approvalAnswer(item.question.automation!,action,review.reason)})),action==='approve'?'승인':'거절');
 };
 return <section className="chat-questions" aria-label="질문함">
  {dashboard?<div className="dash-controls">
   <label>종류 <select value={kind} onChange={event=>setKind(event.target.value)}><option value="">전체</option><option value="card">도구 확인</option><option value="question">질문</option><option value="form">설문·투표</option><option value="mcp">MCP 승인</option><option value="plan">계획 승인</option><option value="automation">자동화 승인</option></select></label>
   <label>대화 <select value={conversation} onChange={event=>setConversation(event.target.value)}><option value="">모든 대화</option>{[...sessions].map(([id,title])=><option key={id} value={id}>{title}</option>)}</select></label>
   <label>순서 <select value={newest?'new':'old'} onChange={event=>setNewest(event.target.value==='new')}><option value="new">최신순</option><option value="old">오래된순</option></select></label>
  </div>:<div className="chat-questions-scope" role="group" aria-label="범위">
   <button type="button" aria-pressed={!all&&sessionId!==null} disabled={sessionId===null} onClick={()=>setAll(false)}>이 대화</button>
   <button type="button" aria-pressed={all||sessionId===null} onClick={()=>setAll(true)}>모든 대화</button>
  </div>}
  {!all&&sessionId!==null&&ordinary.length>0&&<button type="button" className="chat-q-btn chat-questions-close-all" disabled={busy} onClick={()=>void send('close-all',[],'닫음')}>이 대화의 열린 질문 {ordinary.length}개 모두 닫기</button>}
  {rows.length>0&&<div className="chat-questions-bar" role="toolbar" aria-label="선택한 질문 처리">
   <label className="chat-questions-all"><input type="checkbox" disabled={busy||!safe.length} checked={safe.length>0&&safe.every(item=>picked.has(item.askId))} onChange={event=>setPicked(event.target.checked?new Set(safe.map(item=>item.askId)):new Set())}/><span>{dashboard?'질문 일괄 선택':'전체 선택'}</span><b aria-live="polite">{selected.length+chosenExtras.length}/{rows.length}</b></label>
   <div className="chat-questions-actions">
    <button type="button" className="chat-q-btn" disabled={busy||!onceItems.length} onClick={()=>setReview({action:'once',items:onceItems})}>한 번 허용{onceItems.length>0&&` ${onceItems.length}`}</button>
    <button type="button" className="chat-q-btn" disabled={busy||!(cards.length+plans.length+chosenExtras.length)} onClick={()=>void batch('refuse')}>거절{cards.length+plans.length+chosenExtras.length>0&&` ${cards.length+plans.length+chosenExtras.length}`}</button>
    <button type="button" className="chat-q-btn" disabled={busy||!(dismissible.length+chosenExtras.length)} onClick={()=>void batch('close')}>닫기{dismissible.length+chosenExtras.length>0&&` ${dismissible.length+chosenExtras.length}`}</button>
   </div>
   {schedules.length>0&&<div className="automation-approval-actions" role="group" aria-label="선택한 자동화 승인">
    <button type="button" className="chat-q-btn" disabled={busy} onClick={()=>setReview({action:'approve',items:scheduleItems})}>선택한 자동화 {schedules.length}개 승인</button>
    <input type="text" className="chat-question-input" aria-label="선택한 자동화의 거절 이유" placeholder="일괄 거절 이유" value={batchReason} maxLength={2000} onChange={event=>setBatchReason(event.target.value)}/>
    <button type="button" className="chat-q-btn" disabled={busy||!batchReason.trim()} onClick={()=>setReview({action:'refuse',items:scheduleItems,reason:batchReason.trim()})}>선택한 자동화 거절</button>
   </div>}
   <form className="chat-questions-same" onSubmit={event=>{event.preventDefault();if(fits.length)void send('answer',fits.map(item=>({askId:item.askId,answer:same.trim()})),'답함',{skipped:selected.length-fits.length});}}>
    <input type="text" aria-label="선택한 질문에 보낼 같은 답" placeholder="같은 답" value={same} maxLength={1000} onChange={event=>setSame(event.target.value)}/>
    <button type="submit" className="chat-q-btn" disabled={busy||!fits.length}>같은 답 보내기{fits.length>0&&` ${fits.length}`}</button>
   </form>
  </div>}
  {review&&<section className="chat-question-item" aria-label={review.action==='once'?'일괄 허용 확인':'자동화 일괄 결정 확인'}>
   <h4 tabIndex={-1} ref={node=>{node?.focus();}}>{review.action==='once'?'다음 요청을 한 번 허용합니다':review.action==='approve'?'다음 자동화를 승인합니다':'다음 자동화를 거절합니다'}</h4>
   {review.reason&&<p className="chat-question-full">거절 이유: {review.reason}</p>}
   {reviewed.length<review.items.length&&<p role="status">이미 처리되었거나 내용이 달라진 요청은 제외했습니다.</p>}
   <ul>{reviewed.map(item=><li key={item.id}><pre className="perm-card-input chat-question-review-input" tabIndex={0}>{item.summary}</pre></li>)}</ul>
   <button type="button" className="chat-q-btn" disabled={busy||!reviewed.length} onClick={()=>void confirmReview()}>{review.action==='once'?'확인 후 허용':review.action==='approve'?'확인 후 승인':'확인 후 거절'}</button> <button type="button" className="chat-q-btn" onClick={()=>setReview(null)}>취소</button>
  </section>}
  {error&&<p role="alert" className="chat-error">{error}</p>}
  {notice&&<p role="status" className="chat-questions-notice">{notice}</p>}
  {query.error&&<p role="alert" className="chat-error">질문함을 불러오지 못했습니다: {errorText(query.error)}</p>}
  {query.isPending&&<p className="chat-muted">불러오는 중…</p>}
  {!query.isPending&&!rows.length&&<p className="chat-muted chat-questions-empty">답을 기다리는 질문이 없습니다.</p>}
  <ul className="chat-question-list">
   {rows.map(row=>'item' in row?<Row key={row.id} item={row.item} nowMs={nowMs} selected={picked.has(row.id)} onSelect={on=>toggle(row.id,on)}
    draft={drafts.get(row.id)??emptyDraft} onDraft={next=>setDrafts(before=>new Map(before).set(row.id,next))} busy={busy} onAnswer={answer} onOpenSession={onOpenSession}
    onCard={dashboard?text=>void send('answer',[{askId:row.id,answer:text}],'답함',{singleCard:true}):undefined}
    onClose={dashboard?()=>void send('dismiss',[{askId:row.id}],'닫음'):undefined}/>:<li key={row.id} className="chat-question-item">
     <label><input type="checkbox" checked={picked.has(row.id)} disabled={busy} onChange={event=>toggle(row.id,event.target.checked)}/> 선택</label>
     {row.extra.sessionId&&<button type="button" className="chat-question-source" onClick={()=>onOpenSession(row.extra.sessionId)}>{row.extra.title}</button>}
     {row.extra.card}
    </li>)}
  </ul>
 </section>;
}

/** The text of a "⏳ 답을 기다리는 질문 N개" line with its link: `· 질문함 열기` (a plain label where no queue opens). */
export function WaitingLine({count}:{count:number}){
 const open=useOpenQuestions();
 return <p className="chat-waiting-line"><span>⏳ 답을 기다리는 질문 {count}개</span> · {open?<button type="button" className="chat-link-button" onClick={open}>질문함 열기</button>:<span>질문함 열기</span>}</p>;
}
