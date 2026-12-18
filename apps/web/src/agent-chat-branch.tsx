import {useEffect,useId,useRef,useState,type KeyboardEvent,type ReactNode} from 'react';
import {keepPreviousData,useQuery} from '@tanstack/react-query';
import type {NativeRun} from '@agent-os/contracts/native-agent';
import {NativeBranchSwitchResult,NativeBranchTree,NativeEditResult,NativeRewindResult,type NativeRewindFile} from '@agent-os/contracts/native-branch';
import {z} from 'zod';
import {api,ApiError} from './api.ts';
import {messageOf} from './agent-chat-settings.tsx';
import {branchPosition,rewindBody,rewindModes,type RewindMode} from './agent-chat-branch-model.ts';
import './agent-chat-branch.css';

/*
 * Conversation branches in the web chat (server: apps/control/src/native-branch.ts):
 * - under each message of the owner, a menu: "여기서 분기" (a new conversation up to here), "여기로 되감기…" (대화만 / 대화 + 파일 /
 *   파일만, with a preview of the files) and "고쳐 다시 보내기" (a new branch at this message; the original is kept);
 * - "< 1/2 >" moves between the branches that grew from the same place;
 * - messages a rewind hid are folded ("되감긴 메시지 n개"), readable, and can be brought back.
 * Rewind, edit and switching are refused while the conversation works (the server says so too): stop it first.
 */

export interface BranchActions {
 sessionId:string;
 /** The conversation has work in flight: rewind, edit and branch switch wait. */
 busy:boolean;
 tree:NativeBranchTree|undefined;
 /** After a change: read the conversation and the tree again. */
 changed:()=>void;
 /** A fork was made: open it. */
 forked:(sessionId:string)=>void;
 /** Put a message back into the composer (after a rewind of the conversation, like Claude Code). */
 draft:(text:string)=>void;
}

export function useBranchTree(sessionId:string|null,enabled:boolean,key:string){
 return useQuery({
  queryKey:['native-agent','branches',sessionId,key],
  queryFn:async()=>NativeBranchTree.parse(await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId!)+'/branches')),
  enabled:enabled&&sessionId!==null,retry:false,refetchOnWindowFocus:false,placeholderData:keepPreviousData,
 });
}

const busyNote='진행 중인 작업이 있어 지금은 할 수 없습니다. 먼저 멈추거나 끝나기를 기다리세요.';
const path=(sessionId:string,tail:string)=>'/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/'+tail;
const fileLabels:Record<NativeRewindFile['action'],string>={restore:'되돌림',delete:'지움 (에이전트가 만든 파일)',unchanged:'그대로',conflict:'충돌',skipped:'추적 안 됨'};

function FileList({files}:{files:NativeRewindFile[]}){
 const shown=files.filter(file=>file.action!=='unchanged');
 if(!shown.length)return <p className="chat-branch-muted">되돌릴 파일이 없습니다 (이 구간에서 에이전트가 write_file·edit_file로 바꾼 파일이 없습니다).</p>;
 return <ul className="chat-branch-files">{shown.slice(0,30).map(file=><li key={file.path} data-action={file.action}><b>{fileLabels[file.action]}</b> <code>{file.path}</code>{file.reason&&<small> — {file.reason}</small>}</li>)}{shown.length>30&&<li>… 외 {shown.length-30}개</li>}</ul>;
}

/** "< 1/2 >": the branches that grew from the same place as this message. */
export function BranchSwitch({actions,runId}:{actions:BranchActions;runId:string}){
 const position=branchPosition(actions.tree,runId),[error,setError]=useState(''),[sending,setSending]=useState(false);
 if(!position)return null;
 async function go(rewindId:string|null){
  if(!rewindId||sending)return;
  setSending(true);setError('');
  try{NativeBranchSwitchResult.parse(await api(path(actions.sessionId,'branch'),{rewindId}));actions.changed();}
  catch(reason){setError(messageOf(reason));}
  finally{setSending(false);}
 }
 const why=actions.busy?busyNote:'';
 return <span className="chat-branch-switch" role="group" aria-label="고쳐 보낸 가지 사이 이동">
  <button type="button" aria-label="이전 가지" title={why||'이전 가지로 (대화만 바뀌고 파일은 그대로입니다)'} disabled={sending||actions.busy||!position.previous} onClick={()=>void go(position.previous)}>‹</button>
  <span aria-live="polite">{position.index+1}/{position.total}</span>
  <button type="button" aria-label="다음 가지" title={why||'다음 가지로 (대화만 바뀌고 파일은 그대로입니다)'} disabled={sending||actions.busy||!position.next} onClick={()=>void go(position.next)}>›</button>
  {error&&<span className="chat-error" role="alert">{error}</span>}
 </span>;
}

type Panel=null|'rewind'|'edit';

/** The menu under one of the owner's messages, and the rewind or edit panel it opens. */
export function MessageBranchMenu({actions,run}:{actions:BranchActions;run:NativeRun}){
 const [open,setOpen]=useState(false),[panel,setPanel]=useState<Panel>(null),[status,setStatus]=useState(''),[error,setError]=useState('');
 const menuId=useId(),toggle=useRef<HTMLButtonElement>(null);
 const terminal=run.state!=='queued'&&run.state!=='running';
 async function fork(){
  setOpen(false);setError('');setStatus('분기하는 중…');
  try{
   const forked=z.object({sessionId:z.uuid()}).loose().parse(await api(path(actions.sessionId,'fork'),{runId:run.id}));
   setStatus('');actions.forked(forked.sessionId);
  }catch(reason){setStatus('');setError(messageOf(reason));}
 }
 const choose=(next:Panel)=>{setOpen(false);setError('');setStatus('');setPanel(next);};
 const keys=(event:KeyboardEvent<HTMLDivElement>)=>{if(event.key==='Escape'){event.preventDefault();setOpen(false);toggle.current?.focus();}};
 return <div className="chat-branch">
  <div className="chat-branch-bar">
   <BranchSwitch actions={actions} runId={run.id}/>
   <span className="chat-branch-menu-wrap" onKeyDown={keys}>
    <button type="button" ref={toggle} className="chat-branch-toggle" aria-haspopup="menu" aria-expanded={open} aria-controls={open?menuId:undefined} disabled={!terminal} title={terminal?'분기 · 되감기 · 고쳐 다시 보내기':'이 메시지의 작업이 끝난 뒤 쓸 수 있습니다'} onClick={()=>setOpen(value=>!value)}>⋯<span className="chat-sr-only"> 이 메시지 메뉴</span></button>
    {open&&<div className="chat-branch-menu" role="menu" id={menuId}>
     <button type="button" role="menuitem" onClick={()=>void fork()} title="이 메시지(와 답)까지 새 대화로 복사합니다 · 모델 맥락 포함, 이 대화는 그대로">여기서 분기</button>
     <button type="button" role="menuitem" disabled={actions.busy} title={actions.busy?busyNote:'이 메시지 앞으로 되돌립니다 (뒤 메시지는 접혀 남습니다)'} onClick={()=>choose('rewind')}>여기로 되감기…</button>
     <button type="button" role="menuitem" disabled={actions.busy} title={actions.busy?busyNote:'이 메시지를 고쳐 새 가지로 다시 보냅니다 (원래 가지는 남습니다)'} onClick={()=>choose('edit')}>고쳐 다시 보내기</button>
    </div>}
   </span>
  </div>
  {status&&<p className="chat-branch-muted" role="status">{status}</p>}
  {error&&<p className="chat-error" role="alert">{error}</p>}
  {panel==='rewind'&&<RewindPanel actions={actions} run={run} close={()=>setPanel(null)}/>}
  {panel==='edit'&&<EditPanel actions={actions} run={run} close={()=>setPanel(null)}/>}
 </div>;
}

function RewindPanel({actions,run,close}:{actions:BranchActions;run:NativeRun;close:()=>void}){
 const [mode,setMode]=useState<RewindMode>('conversation'),[plan,setPlan]=useState<NativeRewindResult|null>(null),[error,setError]=useState(''),[sending,setSending]=useState(false);
 const name=useId();
 // The preview of what would happen (files included) is read again for each choice.
 useEffect(()=>{
  let gone=false;setPlan(null);setError('');
  api(path(actions.sessionId,'rewind'),rewindBody(run.id,mode,{dryRun:true})).then(value=>{if(!gone)setPlan(NativeRewindResult.parse(value));},reason=>{if(!gone)setError(messageOf(reason));});
  return ()=>{gone=true;};
 },[actions.sessionId,run.id,mode]);
 async function rewind(force:boolean){
  if(sending)return;
  setSending(true);setError('');
  try{
   const result=NativeRewindResult.parse(await api(path(actions.sessionId,'rewind'),rewindBody(run.id,mode,{force})));
   if(!result.done){setPlan(result);return;}
   if(result.conversation)actions.draft(result.prompt);
   actions.changed();close();
  }catch(reason){setError(messageOf(reason));}
  finally{setSending(false);}
 }
 const conflicts=plan?.files.some(file=>file.action==='conflict')??false;
 return <div className="chat-branch-panel" role="group" aria-label="이 메시지 앞으로 되감기">
  <fieldset>
   <legend>무엇을 되돌릴까요?</legend>
   {rewindModes.map(item=><label key={item.value}><input type="radio" name={name} value={item.value} checked={mode===item.value} onChange={()=>setMode(item.value)}/> <b>{item.label}</b> <small>{item.help}</small></label>)}
  </fieldset>
  {!plan&&!error&&<p className="chat-branch-muted" role="status">미리 보는 중…</p>}
  {plan&&<div className="chat-branch-plan">
   {plan.conversation&&<p>메시지 {plan.hidden}개를 접어 두고, 에이전트는 이 메시지 앞까지만 기억합니다. 접힌 메시지는 다시 펼치거나 되돌릴 수 있습니다.</p>}
   {plan.code&&<FileList files={plan.files}/>}
   {plan.notes.map(note=><p key={note} className="chat-branch-note">※ {note}</p>)}
  </div>}
  {error&&<p className="chat-error" role="alert">{error}</p>}
  <div className="chat-branch-actions">
   <button type="button" className="chat-branch-primary" disabled={sending||!plan||actions.busy} onClick={()=>void rewind(false)}>{sending?'되감는 중…':'되감기'}</button>
   {conflicts&&<button type="button" className="chat-branch-danger" disabled={sending||actions.busy} onClick={()=>void rewind(true)}>충돌 무시하고 되돌리기</button>}
   <button type="button" onClick={close}>닫기</button>
  </div>
  {actions.busy&&<p className="chat-branch-muted">{busyNote}</p>}
 </div>;
}

function EditPanel({actions,run,close}:{actions:BranchActions;run:NativeRun;close:()=>void}){
 const [text,setText]=useState(run.prompt),[code,setCode]=useState(false),[error,setError]=useState(''),[sending,setSending]=useState(false),[conflict,setConflict]=useState<NativeRewindResult|null>(null);
 const field=useRef<HTMLTextAreaElement>(null),attempt=useRef<{text:string;code:boolean;key:string}|null>(null),id=useId();
 useEffect(()=>{field.current?.focus();},[]);
 async function send(force:boolean){
  const message=text.trim();
  if(!message||sending)return;
  // A press keeps its request key until it is answered, so a retry after an unclear failure never sends twice.
  const next=attempt.current&&attempt.current.text===message&&attempt.current.code===code?attempt.current:{text:message,code,key:crypto.randomUUID()};
  attempt.current=next;setSending(true);setError('');
  try{
   const result=NativeEditResult.parse(await api(path(actions.sessionId,'edit'),{runId:run.id,message,code,...force?{force:true}:{},idempotencyKey:next.key}));
   if(result.rewind&&!result.rewind.done){attempt.current=null;setConflict(result.rewind);return;}
   attempt.current=null;actions.changed();close();
  }catch(reason){
   if(reason instanceof ApiError&&reason.status>=400&&reason.status<500)attempt.current=null;
   setError(messageOf(reason));
  }finally{setSending(false);}
 }
 const keys=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(event.key==='Escape'&&!event.nativeEvent.isComposing){event.preventDefault();close();}
  if(event.key==='Enter'&&(event.metaKey||event.ctrlKey)&&!event.nativeEvent.isComposing){event.preventDefault();void send(false);}
 };
 return <div className="chat-branch-panel" role="group" aria-label="고쳐 다시 보내기" onKeyDown={keys}>
  <label htmlFor={id}>고친 메시지 <small>(⌘/Ctrl+Enter 보내기 · Esc 닫기) — 이 메시지 자리에 새 가지로 보내고, 원래 가지는 ‹ › 로 다시 볼 수 있습니다.</small></label>
  <textarea id={id} ref={field} rows={3} maxLength={32000} value={text} onChange={event=>setText(event.target.value)}/>
  <label className="chat-branch-check"><input type="checkbox" checked={code} onChange={event=>setCode(event.target.checked)}/> 파일도 이 메시지 전으로 되돌리기 <small>(에이전트가 write_file·edit_file로 바꾼 것만 · exec로 바꾼 파일은 되돌릴 수 없습니다)</small></label>
  {conflict&&<div className="chat-branch-plan"><FileList files={conflict.files}/>{conflict.notes.map(note=><p key={note} className="chat-branch-note">※ {note}</p>)}</div>}
  {error&&<p className="chat-error" role="alert">{error}</p>}
  <div className="chat-branch-actions">
   <button type="button" className="chat-branch-primary" disabled={sending||!text.trim()||actions.busy} onClick={()=>void send(false)}>{sending?'보내는 중…':'다시 보내기'}</button>
   {conflict&&<button type="button" className="chat-branch-danger" disabled={sending||actions.busy} onClick={()=>void send(true)}>충돌 무시하고 보내기</button>}
   <button type="button" onClick={close}>닫기</button>
  </div>
  {actions.busy&&<p className="chat-branch-muted">{busyNote}</p>}
 </div>;
}

/** Messages a rewind hid: folded, readable when opened, and their branch can be brought back. */
export function RewoundFold({actions,rewindId,count,children}:{actions:BranchActions|null;rewindId:string|null;count:number;children:ReactNode}){
 const [open,setOpen]=useState(false),[error,setError]=useState(''),[sending,setSending]=useState(false),bodyId=useId();
 async function restore(){
  if(!actions||!rewindId||sending)return;
  setSending(true);setError('');
  try{NativeBranchSwitchResult.parse(await api(path(actions.sessionId,'branch'),{rewindId}));actions.changed();}
  catch(reason){setError(messageOf(reason));}
  finally{setSending(false);}
 }
 return <section className="chat-rewound" aria-label={'되감긴 메시지 '+count+'개'}>
  <div className="chat-rewound-bar">
   <button type="button" className="chat-link-button" aria-expanded={open} aria-controls={open?bodyId:undefined} onClick={()=>setOpen(value=>!value)}>⤺ 되감긴 메시지 {count}개 {open?'접기':'펼치기'}</button>
   {actions&&rewindId&&<button type="button" className="chat-link-button" disabled={sending||actions.busy} title={actions.busy?busyNote:'이 가지로 돌아갑니다 (지금 이 자리의 메시지는 대신 접힙니다 · 파일은 그대로)'} onClick={()=>void restore()}>{sending?'되돌리는 중…':'이 가지로 돌아가기'}</button>}
   <small className="chat-branch-muted">에이전트는 이 메시지들을 기억하지 않습니다.</small>
  </div>
  {error&&<p className="chat-error" role="alert">{error}</p>}
  {open&&<div className="chat-rewound-body" id={bodyId}>{children}</div>}
 </section>;
}
