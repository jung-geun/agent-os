import {useEffect,useId,useRef,useState,type KeyboardEvent} from 'react';
import {NativeResumeAccepted} from '@agent-os/contracts/native-resume';
import {api,ApiError} from './api.ts';
import {messageOf} from './agent-chat-settings.tsx';
import './agent-chat-resume.css';

type ResumeState={kind:'idle'}|{kind:'sending'}|{kind:'done';text:string}|{kind:'failed';text:string;uncertain:boolean};

/**
 * "이어서 진행" for a conversation or a sub-agent whose newest run ended interrupted, failed or cancelled: a new run continues in the
 * same session from its saved transcript (POST /api/native-agent/sessions/:id/resume). "메모" opens a small field for a note to the
 * agent. A press keeps its request key until it is answered, so pressing again after an unclear failure never starts a second run.
 * Once started, the new run shows itself in the conversation (or the sub-agent's card turns live); this line says it was started.
 */
export function ResumeControl({sessionId,runId,label='이어서 진행',subject='이 작업',onResumed}:{sessionId:string;runId:string;label?:string;/** What is continued, for screen readers ("하위 에이전트 …"). */subject?:string;onResumed?:(accepted:NativeResumeAccepted)=>void}){
 const [open,setOpen]=useState(false),[note,setNote]=useState(''),[state,setState]=useState<ResumeState>({kind:'idle'});
 const attempt=useRef<{note:string;key:string}|null>(null),field=useRef<HTMLTextAreaElement>(null),toggle=useRef<HTMLButtonElement>(null);
 const noteId=useId(),panelId=useId();
 // Another run or session is another request.
 useEffect(()=>{attempt.current=null;setState({kind:'idle'});setOpen(false);setNote('');},[sessionId,runId]);
 useEffect(()=>{if(open)field.current?.focus();},[open]);
 const sending=state.kind==='sending';
 async function resume(){
  if(sending)return;
  const text=note.trim(),next=attempt.current?.note===text?attempt.current:{note:text,key:crypto.randomUUID()};
  attempt.current=next;setState({kind:'sending'});
  try{
   const accepted=NativeResumeAccepted.parse(await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/resume',{...text?{note:text}:{},idempotencyKey:next.key,expectedRunId:runId}));
   attempt.current=null;setOpen(false);setState({kind:'done',text:accepted.text});onResumed?.(accepted);
  }catch(reason){
   // A 4xx answer proves nothing started; anything else may have, so the next press reuses the key.
   const refused=reason instanceof ApiError&&reason.status>=400&&reason.status<500;
   if(refused)attempt.current=null;
   setState({kind:'failed',text:messageOf(reason),uncertain:!refused});
  }
 }
 const close=()=>{setOpen(false);toggle.current?.focus();};
 const keys=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(event.key==='Escape'&&!event.nativeEvent.isComposing){event.preventDefault();close();}
  // Cmd/Ctrl+Enter in the note sends it.
  if(event.key==='Enter'&&(event.metaKey||event.ctrlKey)&&!event.nativeEvent.isComposing){event.preventDefault();void resume();}
 };
 if(state.kind==='done')return <p className="chat-resume-status" role="status" data-tone="ok">{state.text}</p>;
 return <div className="chat-resume">
  <div className="chat-resume-actions" role="group" aria-label={subject+' 이어서 진행'}>
   <button type="button" className="chat-resume-button" disabled={sending} onClick={()=>void resume()} title="멈춘 곳부터 같은 세션에서 이어서 진행합니다 (대화 기록·할 일 목록을 이어받습니다)">
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M4 3.2v9.6L12.5 8z" fill="currentColor"/></svg>{sending?'요청 중…':label}
   </button>
   <button type="button" ref={toggle} className="chat-resume-note-toggle" aria-expanded={open} aria-controls={open?panelId:undefined} disabled={sending} onClick={()=>setOpen(value=>!value)}>메모 추가</button>
  </div>
  {open&&<div className="chat-resume-note" id={panelId} role="group" aria-label="이어서 진행할 때 남길 메모" onKeyDown={keys}>
   <label htmlFor={noteId}>에이전트에게 남길 메모 <small>(선택 · ⌘/Ctrl+Enter 보내기 · Esc 닫기)</small></label>
   <textarea id={noteId} ref={field} rows={2} maxLength={2000} value={note} placeholder="예: 테스트만 다시 돌리고 마무리해 줘" onChange={event=>setNote(event.target.value)}/>
   <div className="chat-resume-note-actions">
    <button type="button" className="chat-resume-button" disabled={sending} onClick={()=>void resume()}>메모와 함께 이어서 진행</button>
    <button type="button" className="chat-resume-note-toggle" onClick={close}>닫기</button>
   </div>
  </div>}
  {sending&&<p className="chat-resume-status" role="status">이어서 진행을 요청하는 중…</p>}
  {state.kind==='failed'&&<p className="chat-error chat-resume-error" role="alert">{state.text}{state.uncertain&&' 요청이 전달됐는지 확인하지 못했습니다. 다시 누르면 같은 요청으로 처리되어 두 번 시작되지 않습니다.'}</p>}
 </div>;
}
