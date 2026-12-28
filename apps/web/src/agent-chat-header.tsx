import {useEffect,useRef} from 'react';
import type {NativeOrigin,NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {useWebDesktop} from './web-desktop-context.tsx';
import {StatePill} from './agent-chat-message.tsx';
import {BackgroundPill} from './agent-chat-background.tsx';
import type {NativeBackgroundCounts} from '@agent-os/contracts/native-agent';
import {originDetails,originLabel} from './agent-chat-model.ts';
import {liveLabels} from './agent-chat-session.ts';
import {ExportMenu} from './agent-chat-export.tsx';
import type {SideView} from './agent-chat-panel.tsx';
import './agent-chat-header.css';
import {ChatToolbarTools} from './chat-toolbar-tooltip.tsx';

/** Where a chat-channel conversation lives, as a small badge; the tooltip gives the server, channel, user and their ids. */
export function OriginBadge({origin}:{origin:NativeOrigin|null|undefined}){
 const details=originDetails(origin);
 return <span className="chat-origin" title={details}>{originLabel(origin)}</span>;
}

export interface ChatHeaderProps {
 /** The conversation title as shown (a sub-agent's role and task, 세션, 새 세션). */
 title:string;
 /** The listed session (its state pill); undefined before the list has it. */
 state:NativeSessionSummary['lastState']|undefined;
 /** Work the conversation started that still runs although its last run ended; null while a run works or nothing does. */
 background?:NativeBackgroundCounts|null;
 /** A chat-channel conversation (Discord, Telegram, Slack): where it lives. null for a web conversation. */
 channel:{origin:NativeOrigin|null|undefined}|null;
 /** A sub-session's way back to its main session. */
 crumb:{title:string;open:()=>void}|null;
 sessionId:string|null;subsession:boolean;
 live:string;reconnect:()=>void;
 sideView:SideView|null;sources:number;tasks:{total:number;live:number};
 changes?:number;onChanges?:()=>void;onSources:()=>void;onTasks:()=>void;onSession:()=>void;
 listOpen:boolean;setListOpen:(open:boolean)=>void;
}

function SourcesIcon(){return <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c-2.5 2.5-2.5 9.5 0 12M8 2c2.5 2.5 2.5 6 1.8 8"/><circle cx="13.5" cy="13.5" r="3"/><path d="m15.7 15.7 2.3 2.3"/></svg>;}
function TasksIcon(){return <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3.5" y="3" width="13" height="15" rx="2"/><path d="M7 3V2h6v1M6.5 8l1.1 1.1 2-2M11.5 8.5H14M6.5 13l1.1 1.1 2-2M11.5 13.5H14"/></svg>;}
function ChangesIcon(){return <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4 2.5h8l4 4V17a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM12 2.5v4h4M6.5 10h4M8.5 8v4M10 14.5h4"/></svg>;}
function PanelIcon({open}:{open:boolean}){return <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="2.5" y="3.5" width="15" height="13" rx="2"/><path d="M12.5 3.5v13"/>{open&&<path d="M13 4h3.5v12H13z" fill="currentColor" stroke="none" opacity=".35"/>}</svg>;}

/**
 * The conversation header. On the desktop: one row with the title, state pill and channel badge, then the tools (export, 출처,
 * 태스크, side panel). On the mobile shell: the title on its own line with the channel it lives in (Discord · 서버 #채널, Telegram,
 * Slack) and the state below it, icon tools with counts, no export; the session list opens as a dimmed sheet.
 */
export function ChatHeader({title,state,background=null,channel,crumb,sessionId,subsession,live,reconnect,sideView,sources,tasks,changes=0,onChanges,onSources,onTasks,onSession,listOpen,setListOpen}:ChatHeaderProps){
 const mobile=useWebDesktop()?.mobile===true,header=useRef<HTMLElement>(null),toggle=useRef<HTMLButtonElement>(null),wasOpen=useRef(false);
 // The mobile sheet takes the keyboard while it is open and gives it back to ☰; Escape closes it.
 useEffect(()=>{
  if(!mobile){wasOpen.current=listOpen;return;}
  const list=header.current?.closest('.agent-chat')?.querySelector<HTMLElement>('.chat-sidebar');
  if(listOpen&&!wasOpen.current)list?.querySelector<HTMLElement>('button')?.focus({preventScroll:true});
  if(!listOpen&&wasOpen.current&&list?.contains(document.activeElement))toggle.current?.focus({preventScroll:true});
  wasOpen.current=listOpen;
  if(!listOpen)return;
  const escape=(event:KeyboardEvent)=>{if(event.key==='Escape'&&!event.defaultPrevented){event.preventDefault();setListOpen(false);}};
  document.addEventListener('keydown',escape);return()=>document.removeEventListener('keydown',escape);
 },[mobile,listOpen,setListOpen]);
 const pill=background?<BackgroundPill counts={background} last={state??null}/>:state?<StatePill state={state}/>:null;
 const source=channel?<span className="chat-main-source" title={originDetails(channel.origin)}>{originLabel(channel.origin)}</span>:null;
 const reconnectButton=sessionId&&live==='lost'&&<button type="button" className="chat-link-button" title="실시간 연결이 끊겼습니다" onClick={reconnect}>다시 연결</button>;
 const tasksTitle=tasks.total?`하위 에이전트 ${tasks.total}개${tasks.live?` · ${tasks.live}개 작업 중`:''}`:'하위 에이전트 작업 목록';
 const changesButton=sessionId&&onChanges&&<button type="button" className={mobile?'chat-tool-icon':'chat-icon-button chat-header-symbol'} aria-label={'변경 사항'+(changes?' '+changes+'개':'')} data-chat-tooltip="작업 폴더 변경 사항" aria-pressed={sideView==='changes'} aria-controls="chat-side-panel" onClick={onChanges}>
  <ChangesIcon/>{changes>0&&<span className={mobile?'chat-tool-count':'chat-count'} aria-hidden="true">{changes}</span>}
 </button>;
 if(mobile)return <>
  <header ref={header} className="chat-main-head" data-layout="mobile">
   <button ref={toggle} type="button" className="chat-icon-button chat-list-toggle" aria-label="세션 목록" aria-expanded={listOpen} onClick={()=>setListOpen(!listOpen)}>☰</button>
   <div className="chat-main-title">
    {crumb&&<button type="button" className="chat-crumb" onClick={crumb.open}>‹ {crumb.title}</button>}
    <h1 title={title}>{title}</h1>
    {(pill||source)&&<div className="chat-main-meta">{pill}{source}</div>}
   </div>
   <ChatToolbarTools>
    {sessionId&&<span className="chat-sr" role="status">{live==='lost'?liveLabels.lost:''}</span>}
    {reconnectButton}
    <button type="button" className="chat-tool-icon" aria-controls="chat-side-panel" aria-pressed={sideView==='sources'} aria-label={'출처'+(sources?` ${sources}개`:'')} data-chat-tooltip="이 대화의 모든 출처 (답변마다의 출처는 각 답변 아래 「출처 N개 보기」)" onClick={onSources}><SourcesIcon/>{sources>0&&<span className="chat-tool-count" aria-hidden="true">{sources>999?'999+':sources}</span>}</button>
    <button type="button" className="chat-tool-icon chat-tasks-button" aria-controls="chat-side-panel" aria-pressed={sideView==='tasks'} data-live={tasks.live>0||undefined} aria-label={'태스크 · '+tasksTitle} data-chat-tooltip={tasksTitle} onClick={onTasks}>{tasks.live>0&&<i className="chat-dot" aria-hidden="true"/>}<TasksIcon/>{tasks.total>0&&<span className="chat-tool-count" aria-hidden="true">{tasks.total>999?'999+':tasks.total}</span>}</button>
    {changesButton}
    <button type="button" className="chat-tool-icon chat-side-toggle-button" aria-label="세션 정보" aria-pressed={sideView==='session'} aria-controls="chat-side-panel" data-chat-tooltip="세션 정보 (환경·설정·도구·변경 사항)" onClick={onSession}><PanelIcon open={sideView==='session'}/></button>
   </ChatToolbarTools>
  </header>
  {listOpen&&<button type="button" className="chat-list-backdrop" aria-label="세션 목록 닫기" tabIndex={-1} onClick={()=>setListOpen(false)}/>}
 </>;
 return <header className="chat-main-head">
  <button type="button" className="chat-icon-button chat-list-toggle" aria-label="세션 목록" onClick={()=>setListOpen(!listOpen)}>☰</button>
  <div className="chat-main-title">
   {crumb&&<button type="button" className="chat-crumb" onClick={crumb.open}>‹ {crumb.title}</button>}
   <h1>{title}</h1>{pill}{channel&&<OriginBadge origin={channel.origin}/>}
  </div>
  <ChatToolbarTools>
   {/* The live connection is not labelled (a working stream is the normal state); a lost one is announced and offers a reconnect. */}
   {sessionId&&<span className="chat-sr" role="status">{live==='lost'?liveLabels.lost:''}</span>}
   {reconnectButton}
   {sessionId&&!subsession&&<ExportMenu sessionId={sessionId}/>}
   {/* Each button shows its own view in the side panel, pressed while it is shown; pressed again it closes the panel. */}
   <button type="button" className="chat-icon-button chat-header-symbol" aria-controls="chat-side-panel" aria-pressed={sideView==='sources'} aria-label={'출처'+(sources?` ${sources}개`:'')} data-chat-tooltip="이 대화의 모든 출처 (답변마다의 출처는 각 답변 아래 「출처 N개 보기」)" onClick={onSources}><SourcesIcon/>{sources>0&&<span className="chat-count" aria-hidden="true">{sources}</span>}</button>
   <button type="button" className="chat-icon-button chat-header-symbol chat-tasks-button" aria-label={'태스크 · '+tasksTitle} aria-controls="chat-side-panel" aria-pressed={sideView==='tasks'} data-live={tasks.live>0||undefined} data-chat-tooltip={tasksTitle} onClick={onTasks}>
    {tasks.live>0&&<i className="chat-dot" aria-hidden="true"/>}<TasksIcon/>{tasks.total>0&&<span className="chat-count" aria-hidden="true">{tasks.total}</span>}
   </button>
   {changesButton}
   <button type="button" className="chat-icon-button chat-side-toggle-button" aria-label="세션 정보" aria-pressed={sideView==='session'} aria-controls="chat-side-panel" data-chat-tooltip="세션 정보 (환경·설정·도구·변경 사항)" onClick={onSession}><PanelIcon open={sideView==='session'}/></button>
  </ChatToolbarTools>
 </header>;
}
