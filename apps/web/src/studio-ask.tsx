import {useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type FormEvent,type KeyboardEvent} from 'react';
import {nativeTerminalStates,NativeSession} from '@agent-os/contracts/native-agent';
import type {StudioArtifact,StudioSelection} from '@agent-os/contracts/studio';
import {api,ApiError} from './api.ts';
import {Markdown,StatePill} from './agent-chat-message.tsx';
import {useNativeSession} from './agent-chat-session.ts';
import {requestChatSession} from './agent-chat-open.ts';
import {buildRunTree,type RunView} from './task-console-model.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import {Outline,type Picked} from './studio-pick.tsx';
import {readConversation,readStudioQuestion,rememberConversation,studioCellRange,studioQuestion,studioQuestionChars} from './studio-model.ts';

/*
 * Asking about an artifact (docs/artifacts.md): a side conversation with the owner's agent, through the chat's own routes. A question is
 * sent only by the owner's press of 보내기 (or Enter in the question field); what an artifact says was picked is shown first and goes
 * along quoted as untrusted content.
 */
const problem=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
export type Conversation=ReturnType<typeof useStudioConversation>;

export function useStudioConversation(artifact:StudioArtifact,version:number,onChanged:()=>void){
 const {id}=artifact,[sessionId,setSessionId]=useState(()=>readConversation(id)),[sending,setSending]=useState(false),[error,setError]=useState('');
 const attempt=useRef<{message:string;key:string}|null>(null),busySending=useRef(false);
 const live=useNativeSession(sessionId,event=>{
  if(event.type==='artifact.saved'&&event.payload.artifactId===id||event.type==='run.finished')onChanged();
 });
 const remember=(next:string|null)=>{rememberConversation(id,next);setSessionId(next);};
 // The conversation was deleted in the chat: the next question starts a new one.
 useEffect(()=>{
  if(!live.error||!sessionId)return;
  let current=true;
  api('/api/native-agent/sessions/'+encodeURIComponent(sessionId)).catch((reason:unknown)=>{if(current&&reason instanceof ApiError&&reason.status===404)remember(null);});
  return()=>{current=false;};
 },[live.error,sessionId]);
 const send=async(question:string,selection:StudioSelection|null):Promise<boolean>=>{
  if(!question.trim()||busySending.current)return false;
  busySending.current=true;setSending(true);setError('');
  const message=studioQuestion(artifact,version,question,selection);
  // The same text sent again after an unclear failure is the same request, never a second one.
  if(attempt.current?.message!==message)attempt.current={message,key:crypto.randomUUID()};
  const {key}=attempt.current;
  try{
   const open=async()=>NativeSession.parse(await api('/api/native-agent/sessions',{title:('아티팩트: '+artifact.title).slice(0,200)})).id;
   const post=(target:string)=>api('/api/native-agent/sessions/'+encodeURIComponent(target)+'/messages',{message,idempotencyKey:key});
   let target=sessionId;
   if(target)try{await post(target);}catch(reason){if(!(reason instanceof ApiError&&reason.status===404))throw reason;target=null;}
   if(!target){target=await open();remember(target);await post(target);}
   attempt.current=null;
   return true;
  }catch(reason){
   if(reason instanceof ApiError&&reason.status<500)attempt.current=null;
   setError(problem(reason));
   return false;
  }finally{busySending.current=false;setSending(false);}
 };
 const turns=useMemo(()=>live.history?buildRunTree(live.history).filter(view=>view.run.sessionId===sessionId&&!view.run.rewoundAt):[],[live.history,sessionId]);
 return {sessionId,turns,sending,error,send,loading:!!sessionId&&!live.history&&!live.error,loadError:sessionId?live.error:'',working:turns.some(view=>!nativeTerminalStates.includes(view.run.state))};
}

function QuestionForm({label,busy,error,autoFocus,onSend,onCancel,onAgain}:{label:string;busy:boolean;error:string;autoFocus?:boolean;onSend:(question:string)=>Promise<boolean>;onCancel?:()=>void;onAgain?:()=>void}){
 const [text,setText]=useState(''),field=useRef<HTMLTextAreaElement>(null),name=useId();
 useEffect(()=>{if(autoFocus)field.current?.focus({preventScroll:true});},[autoFocus]);
 const submit=async(event?:FormEvent)=>{event?.preventDefault();if(!busy&&text.trim()&&await onSend(text))setText('');};
 const keys=(event:KeyboardEvent<HTMLTextAreaElement>)=>{if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();void submit();}};
 return <form className="studio-question" onSubmit={event=>void submit(event)}>
  <label htmlFor={name}>{label}</label>
  <textarea ref={field} id={name} rows={3} maxLength={studioQuestionChars} value={text} onChange={event=>setText(event.target.value)} onKeyDown={keys} placeholder="예: 이 숫자는 어디서 왔나요? / 제목을 더 크게 바꿔 주세요"/>
  {error&&<p role="alert" className="error">{error}</p>}
  <div className="studio-question-actions">
   {onAgain&&<button type="button" className="secondary" onClick={onAgain}>다시 선택</button>}
   {onCancel&&<button type="button" className="secondary" onClick={onCancel}>취소</button>}
   <button type="submit" disabled={busy||!text.trim()}>{busy?'보내는 중…':'보내기'}</button>
  </div>
 </form>;
}

/**
 * The box beside a picked part. While it is open the content underneath cannot be pointed at or scrolled, so the outline stays on what
 * was picked and a later message of the artifact cannot swap the selection under a question being typed.
 */
export function QuestionBox({picked,conversation,onClose,onAgain,onSent,allowCellRange=false}:{picked:Picked;conversation:Conversation;onClose:()=>void;onAgain:()=>void;onSent:()=>void;allowCellRange?:boolean}){
 const box=useRef<HTMLDivElement>(null),title=useId(),[place,setPlace]=useState<{left:number;top:number}|null>(null),{rect,selection}=picked;
 const hasRange=allowCellRange&&selection.tag==='cell',[range,setRange]=useState(()=>hasRange?selection.selector.slice(selection.selector.lastIndexOf('!')+1):''),chosen=hasRange?studioCellRange(selection,range):selection,rangeId=useId();
 useLayoutEffect(()=>{
  const element=box.current,stage=element?.parentElement;
  if(!element||!stage)return;
  const set=()=>{
   const width=stage.clientWidth,height=stage.clientHeight,gap=10,clamp=(value:number,max:number)=>Math.max(gap,Math.min(value,Math.max(gap,max-gap)));
   if(width<560){setPlace(null);return;}
   const own=element.offsetWidth,tall=element.offsetHeight,right=rect.x+rect.width+gap,below=rect.y+rect.height+gap;
   // Beside the part when there is room, else under it, else over it; always inside the stage.
   setPlace(right+own+gap<=width?{left:right,top:clamp(rect.y,height-tall)}:rect.x-own-gap>=gap?{left:rect.x-own-gap,top:clamp(rect.y,height-tall)}:below+tall+gap<=height?{left:clamp(rect.x,width-own),top:below}:{left:clamp(rect.x,width-own),top:clamp(rect.y-tall-gap,height-tall)});
  };
  set();
  const observer=new ResizeObserver(set);observer.observe(stage);observer.observe(element);
  return()=>observer.disconnect();
 },[rect]);
 return <div className="studio-ask-layer">
  <Outline rect={rect}/>
  <div ref={box} className="studio-ask-box" role="dialog" aria-labelledby={title} data-docked={place?undefined:''} style={place??undefined} onKeyDown={event=>{if(event.key==='Escape'&&!event.nativeEvent.isComposing){event.preventDefault();event.stopPropagation();onClose();}}}>
   <strong id={title}>이 부분에 대해 질문</strong>
   <blockquote><code>{'<'+selection.tag+'>'}</code> {selection.text||'(글자 없음)'}</blockquote>
   {hasRange&&<div><label htmlFor={rangeId}>셀 범위 (같은 시트)</label><input id={rangeId} value={range} maxLength={32} onChange={event=>setRange(event.target.value)} placeholder="A1:B5"/>
    <p className="muted studio-note">선택한 칸에 테두리가 표시됩니다. 범위는 주소로 지정하며 각 셀의 내용은 에이전트가 해당 버전에서 읽습니다 (최대 50,000칸).</p>
    {!chosen&&<p role="alert" className="error">올바른 셀 또는 범위를 입력하세요 (예: A1:B5, 최대 50,000칸).</p>}</div>}
   <p className="muted studio-note">아티팩트가 알려 준 내용입니다. 신뢰할 수 없는 인용으로 표시해 질문과 함께 보냅니다.</p>
   <QuestionForm label="질문" autoFocus busy={conversation.sending} error={conversation.error} onCancel={onClose} onAgain={onAgain} onSend={async question=>{if(!chosen)return false;const sent=await conversation.send(question,chosen);if(sent)onSent();return sent;}}/>
  </div>
 </div>;
}

function Turn({view,onOpenChat}:{view:RunView;onOpenChat:()=>void}){
 const {question,quote}=readStudioQuestion(view.run.prompt),texts=view.timeline.filter(step=>step.kind==='text'),steps=view.timeline.filter(step=>step.kind==='tool').length,done=nativeTerminalStates.includes(view.run.state);
 const waiting=Object.values(view.asks??{}).some(ask=>ask.state==='waiting');
 return <li className="studio-turn">
  <div className="studio-turn-question">{quote&&<blockquote>{quote}</blockquote>}<p>{question||'…'}</p></div>
  <div className="studio-turn-answer">
   <header><StatePill state={view.run.state}/>{steps>0&&<small>작업 {steps}단계</small>}</header>
   {/* While it works: what it says as it goes. Afterwards: its answer. */}
   {(done?texts.slice(-1):texts).map(step=>step.kind==='text'&&<Markdown key={step.id} text={step.text}/>)}
   {view.streaming&&<Markdown text={view.streaming}/>}
   {view.run.state==='failed'&&<p role="alert" className="error">{view.run.errorMessage??'답하지 못했습니다.'}</p>}
   {waiting&&<p className="studio-turn-wait" role="status">확인이나 답을 기다립니다. <button type="button" className="link" onClick={onOpenChat}>채팅에서 답하기</button></p>}
  </div>
 </li>;
}

/** The side conversation beside the artifact, with a field for a question about all of it. */
export function AskPanel({conversation}:{conversation:Conversation}){
 const desktop=useWebDesktop(),list=useRef<HTMLOListElement>(null),{turns,sessionId}=conversation;
 const openChat=()=>{if(!sessionId)return;requestChatSession(sessionId);desktop?.openApp('task-console');};
 const last=turns.at(-1);
 useEffect(()=>{list.current?.lastElementChild?.scrollIntoView({block:'nearest'});},[turns.length,last?.timeline.length,last?.run.state]);
 return <section className="studio-ask" aria-label="아티팩트 질문">
  <header><h2>질문</h2>{sessionId&&desktop&&<button type="button" className="secondary mac-small mac-button" onClick={openChat}>채팅에서 열기</button>}</header>
  {conversation.loadError&&<p role="alert" className="error">대화를 불러오지 못했습니다: {conversation.loadError}</p>}
  {conversation.loading?<p role="status" className="muted studio-note">대화를 불러오는 중…</p>
   :turns.length?<ol ref={list} className="studio-turns" aria-live="polite">{turns.map(view=><Turn key={view.run.id} view={view} onOpenChat={openChat}/>)}</ol>
   :<p className="muted studio-note">아티팩트 전체에 대해 묻거나, 위의 “부분 선택”을 켜고 화면의 한 부분을 골라 질문하세요. 고쳐 달라고 하면 새 버전으로 저장됩니다.</p>}
  <QuestionForm label="전체에 대한 질문" busy={conversation.sending} error={conversation.error} onSend={question=>conversation.send(question,null)}/>
 </section>;
}
