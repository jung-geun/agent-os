import {NamedShareForm} from './collaboration-settings.tsx';
import {useEffect,useRef,useState} from 'react';
import type React from 'react';
import {createPortal} from 'react-dom';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import type {NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';
import {messageOf} from './agent-chat-settings.tsx';
import {useVisualViewportInsets} from './visual-viewport-insets.ts';
import './agent-chat-session-menu.css';
import {trackOverlay,untrackOverlay} from './overlay-placement.ts';

/*
 * Session management in the web chat's list: a row menu (pin, archive, read-only share link, delete), the archive view and the import
 * dialog for Claude Code / Codex session files (control: native-session-admin.ts, native-share.ts). Files (also the redacted ones for
 * sharing) are exported from the conversation header's 내보내기 menu only (agent-chat-export.tsx), so there is one place for it.
 */
const Share=z.object({enabled:z.boolean(),links:z.array(z.object({id:z.string(),createdAt:z.string(),expiresAt:z.string(),revokedAt:z.string().nullable(),active:z.boolean()}))});
const Candidates=z.object({items:z.array(z.object({path:z.string(),source:z.enum(['claude-code','codex']),bytes:z.number(),modifiedAt:z.string(),imported:z.boolean()}))});
const Imported=z.object({items:z.array(z.object({path:z.string(),sessionId:z.string().optional(),skipped:z.string().optional(),turns:z.number().optional(),tools:z.number().optional()}))});
const base=(id:string)=>'/api/native-agent/sessions/'+encodeURIComponent(id);

/** Open synchronously for context-menu and keyboard focus, before the details toggle task runs. */
export function showSessionPanel(details:HTMLDetailsElement){
 const panel=details.querySelector<HTMLElement>(':scope > ul'),trigger=details.querySelector<HTMLElement>('summary');
 if(!panel||!trigger)return;
 if(!panel.matches(':popover-open'))panel.showPopover();
 const close=()=>{details.open=false;};
 trackOverlay(panel,trigger,{onHidden:close,closeOnOutsideScroll:close});
}

export function SessionMenu({item,archived,onChanged,onDeleted,project,copyOnly=false}:{copyOnly?:boolean;project?:{create?:()=>void;move:(()=>void)|undefined;remove:(()=>Promise<unknown>)|undefined}|undefined;item:NativeSessionSummary;archived:boolean;onChanged:()=>void;onDeleted:(id:string)=>void}){
 const menu=useRef<HTMLDetailsElement>(null),[confirming,setConfirming]=useState(false),[error,setError]=useState(''),[sharing,setSharing]=useState(false),[named,setNamed]=useState(false);
 useEffect(()=>{const panel=menu.current?.querySelector<HTMLElement>(':scope > ul');return()=>{if(panel)untrackOverlay(panel);};},[]);
 const [copied,setCopied]=useState(false),[copyFailed,setCopyFailed]=useState(false);
 const copy=async()=>{setCopied(false);setCopyFailed(false);try{await navigator.clipboard.writeText(item.id);setCopied(true);}catch{setCopyFailed(true);}};
 const close=()=>{if(menu.current)menu.current.open=false;setConfirming(false);};
 const run=async(action:()=>Promise<unknown>,after:()=>void=onChanged)=>{setError('');try{await action();after();close();}catch(reason){setError(messageOf(reason));}};
 const toggle=(event:React.SyntheticEvent<HTMLDetailsElement>)=>{
  if(event.target!==event.currentTarget)return;
  const details=event.currentTarget,panel=details.querySelector<HTMLElement>(':scope > ul'),trigger=details.querySelector<HTMLElement>('summary');
  if(!panel||!trigger)return;
  if(details.open){
   showSessionPanel(details);
  }else{untrackOverlay(panel);if(panel.matches(':popover-open'))panel.hidePopover();setConfirming(false);setError('');setCopied(false);setCopyFailed(false);}
 };
 return <details ref={menu} className="session-menu" onToggle={toggle} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget)&&!sharing&&!named)close();}}>
  <summary aria-label={item.title+' 메뉴'} title="대화 관리">⋯</summary>
  <ul popover="auto" role="menu" aria-label="대화 관리" onToggle={event=>{if(!event.currentTarget.matches(':popover-open')&&menu.current?.open)close();}}>
   <li role="none"><button type="button" role="menuitem" onClick={()=>void copy()}>세션 ID 복사</button></li>
   {copied&&<li role="status" className="session-menu-copy">복사했습니다.</li>}
   {!copyOnly&&<>
   {!archived&&<li role="none"><button type="button" role="menuitem" onClick={()=>void run(()=>api(base(item.id)+'/pin',{value:!item.pinnedAt},'PUT'))}>{item.pinnedAt?'고정 해제':'맨 위에 고정'}</button></li>}
   {!archived&&project?.create&&<li role="none"><button type="button" role="menuitem" onClick={()=>{close();menu.current?.querySelector('summary')?.focus();project.create?.();}}>이 대화로 프로젝트 만들기…</button></li>}
   {!archived&&project?.move&&<li role="none"><button type="button" role="menuitem" onClick={()=>{close();menu.current?.querySelector('summary')?.focus();project.move?.();}}>프로젝트로 옮기기</button></li>}
   {!archived&&project?.remove&&<li role="none"><button type="button" role="menuitem" onClick={()=>{if(project.remove)void run(project.remove);}}>프로젝트에서 빼기</button></li>}
   <li role="none"><button type="button" role="menuitem" onClick={()=>void run(()=>api(base(item.id)+'/archive',{value:!archived},'PUT'))}>{archived?'보관 해제':'보관함으로 옮기기'}</button></li>
   <li role="none"><button type="button" role="menuitem" onClick={()=>{setNamed(true);close();}}>멤버에게 공유…</button></li>
   <li role="none"><button type="button" role="menuitem" onClick={()=>{setSharing(true);close();}}>읽기 전용 공유 링크…</button></li>
   <li role="none">{confirming
    ?<span className="session-menu-confirm" role="alertdialog" aria-label="삭제 확인"><span>하위 세션·첨부·기록 파일까지 지우며 되돌릴 수 없습니다.</span>
      <button type="button" className="danger" onClick={()=>void run(()=>api(base(item.id)+'?confirm=1',undefined,'DELETE'),()=>onDeleted(item.id))}>삭제</button>
      <button type="button" onClick={()=>setConfirming(false)}>취소</button></span>
    :<button type="button" role="menuitem" className="danger" onClick={()=>setConfirming(true)}>삭제…</button>}</li>
   </>}
   {error&&<li role="alert" className="session-menu-error">{error}</li>}
   {copyFailed&&<li className="session-menu-error"><span role="alert">자동으로 복사하지 못했습니다. 아래 ID를 직접 복사하세요.</span><input readOnly aria-label="세션 ID" value={item.id} onFocus={event=>event.currentTarget.select()}/></li>}
  </ul>
  {sharing&&<ShareDialog item={item} onClose={()=>setSharing(false)}/>}
  {named&&createPortal(<DialogFrame label="멤버에게 공유" title="멤버에게 공유" onClose={()=>setNamed(false)}><NamedShareForm id={item.id}/></DialogFrame>,document.body)}
 </details>;
}

const hours=[{value:1,label:'1시간'},{value:24,label:'24시간'},{value:168,label:'7일'},{value:720,label:'30일'}];
/**
 * The frame of a session dialog: a dimmed backdrop (a click on it closes), Esc closes, the title row with × stays at the top while
 * the body scrolls (a long list never pushes the close button out of view).
 */
function DialogFrame({label,title,onClose,busy=false,className='',children,actions,closeRef}:{label:string;title:string;onClose:()=>void;busy?:boolean;className?:string;children:React.ReactNode;actions?:React.ReactNode;closeRef?:React.Ref<HTMLButtonElement>}){
 const [layer,setLayer]=useState<HTMLDivElement|null>(null);
 useVisualViewportInsets(layer);
 useEffect(()=>{
  const key=(event:KeyboardEvent)=>{if(event.key==='Escape'&&!busy){event.preventDefault();onClose();}};
  window.addEventListener('keydown',key);return ()=>window.removeEventListener('keydown',key);
 },[onClose,busy]);
 return createPortal(<div ref={setLayer} className="session-dialog-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!busy)onClose();}}>
  <div className={'session-dialog '+className} role="dialog" aria-modal="true" aria-label={label}>
   <header><strong>{title}</strong><button type="button" ref={closeRef} onClick={onClose} aria-label="닫기" title={busy?'가져오는 중에도 닫을 수 있습니다(진행 중인 가져오기는 서버에서 끝까지 진행)':'닫기 (Esc)'}>×</button></header>
   <div className="session-dialog-body">{children}</div>
   {actions&&<footer className="session-dialog-actions">{actions}</footer>}
  </div>
 </div>,document.body);
}
function ShareDialog({item,onClose}:{item:NativeSessionSummary;onClose:()=>void}){
 const cache=useQueryClient(),[ttl,setTtl]=useState(24),[fresh,setFresh]=useState<{path:string;expiresAt:string}|null>(null),[error,setError]=useState('');
 const status=useQuery({queryKey:['native-agent','share',item.id],queryFn:async()=>Share.parse(await api(base(item.id)+'/share')),retry:false});
 const reload=()=>void cache.invalidateQueries({queryKey:['native-agent','share',item.id]});
 const create=async()=>{setError('');try{const made=z.object({path:z.string(),expiresAt:z.string()}).parse(await api(base(item.id)+'/share',{hours:ttl}));setFresh(made);reload();}catch(reason){setError(messageOf(reason));}};
 const revoke=async(id:string)=>{setError('');try{await api(base(item.id)+'/share/'+encodeURIComponent(id),undefined,'DELETE');setFresh(null);reload();}catch(reason){setError(messageOf(reason));}};
 const url=fresh?location.origin+fresh.path:'';
 return <DialogFrame label="공유 링크" title="읽기 전용 공유 링크" onClose={onClose}>
  <p className="session-dialog-note">링크를 아는 사람은 로그인 없이 이 대화(비밀값은 가림, 추론 과정 제외)를 읽을 수 있습니다. 만료되면 열리지 않고, 폐기할 수 있습니다.</p>
  {status.data&&!status.data.enabled&&<p role="status">공유 링크가 꺼져 있습니다. 설정 <code>agent.shareLinks</code>를 켜면 만들 수 있습니다(에이전트에게 부탁하거나 <code>agentos settings set agent.shareLinks true</code>).</p>}
  {status.data?.enabled&&<div className="session-dialog-row"><label>유효 기간 <select value={ttl} onChange={event=>setTtl(Number(event.target.value))}>{hours.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}</select></label><button type="button" onClick={()=>void create()}>링크 만들기</button></div>}
  {fresh&&<p className="session-dialog-link"><input readOnly value={url} aria-label="공유 링크 주소" onFocus={event=>event.currentTarget.select()}/><small>이 주소는 지금만 보입니다. 만료: {new Date(fresh.expiresAt).toLocaleString('ko-KR')}</small></p>}
  {status.data&&status.data.links.length>0&&<ul className="session-dialog-links" aria-label="만든 링크">{status.data.links.map(link=><li key={link.id}><span>{new Date(link.createdAt).toLocaleString('ko-KR')} → {new Date(link.expiresAt).toLocaleString('ko-KR')}</span> <em>{link.revokedAt?'폐기됨':link.active?'사용 중':'만료됨'}</em>{link.active&&<button type="button" onClick={()=>void revoke(link.id)}>폐기</button>}</li>)}</ul>}
  {error&&<p role="alert" className="session-menu-error">{error}</p>}
 </DialogFrame>;
}

/** "가져오기": the other tools' session files on this computer, one click each; nothing is written to the originals. */
export function ImportDialog({onClose,onImported}:{onClose:()=>void;onImported:(sessionId:string|null)=>void}){
 const cache=useQueryClient(),[busy,setBusy]=useState<string|null>(null),[message,setMessage]=useState(''),[path,setPath]=useState('');
 const list=useQuery({queryKey:['native-agent','import-candidates'],queryFn:async()=>Candidates.parse(await api('/api/native-agent/import/candidates')),retry:false,refetchOnWindowFocus:false});
 const first=useRef<HTMLButtonElement>(null);
 useEffect(()=>{first.current?.focus();},[]);
 const importPath=async(target:string)=>{
  setBusy(target);setMessage('');
  try{
   const {items}=Imported.parse(await api('/api/native-agent/import',{path:target}));
   const done=items.filter(entry=>entry.sessionId&&!entry.skipped);
   setMessage(done.length?'대화 '+done.length+'개를 가져왔습니다.'+(items.length>done.length?' '+items.filter(entry=>entry.skipped).map(entry=>entry.skipped).join(' · '):''):items.map(entry=>entry.skipped).filter(Boolean).join(' · ')||'가져올 대화가 없습니다.');
   void cache.invalidateQueries({queryKey:['native-agent','sessions']});
   void cache.invalidateQueries({queryKey:['native-agent','import-candidates']});
   if(done[0]?.sessionId)onImported(done[0].sessionId);
  }catch(reason){setMessage(messageOf(reason));}
  finally{setBusy(null);}
 };
 return <DialogFrame label="세션 가져오기" title="세션 가져오기" className="import" onClose={onClose} closeRef={first} actions={<button type="button" className="secondary" onClick={onClose}>{busy?'닫기':'취소'}</button>}>
  <p className="session-dialog-note">Claude Code(<code>~/.claude/projects</code>)와 Codex(<code>~/.codex/sessions</code>)의 세션 파일을 새 대화로 가져옵니다. 메시지와 도구 호출 요약만 옮기며 원본은 읽기만 합니다.</p>
  {list.isPending&&<p className="chat-muted">찾는 중…</p>}
  {list.error&&<p role="alert" className="session-menu-error">{messageOf(list.error)}</p>}
  {list.data&&!list.data.items.length&&<p className="chat-muted">이 컴퓨터에서 가져올 세션 파일을 찾지 못했습니다. 다른 위치의 파일은 <code>agentos session import 파일</code>로 가져오세요.</p>}
  {list.data&&list.data.items.length>0&&<ul className="session-dialog-list" aria-label="가져올 수 있는 세션">
   {list.data.items.map(entry=><li key={entry.path}>
    <span className="session-import-source" data-source={entry.source}>{entry.source==='codex'?'Codex':'Claude Code'}</span>
    <span className="session-import-path" title={entry.path}>{entry.path.split('/').slice(-2).join('/')}<small>{new Date(entry.modifiedAt).toLocaleDateString('ko-KR')} · {Math.max(1,Math.round(entry.bytes/1024)).toLocaleString('ko-KR')}KB</small></span>
    <button type="button" disabled={busy!==null} onClick={()=>void importPath(entry.path)}>{busy===entry.path?'가져오는 중…':entry.imported?'다시 가져오기':'가져오기'}</button>
   </li>)}
  </ul>}
  <form className="session-dialog-row" onSubmit={event=>{event.preventDefault();if(path.trim())void importPath(path.trim());}}>
   <input value={path} onChange={event=>setPath(event.target.value)} placeholder="파일이나 폴더의 전체 경로" aria-label="가져올 파일 또는 폴더 경로"/><button type="submit" disabled={busy!==null||!path.trim()}>가져오기</button>
  </form>
  {message&&<p role="status">{message}</p>}
 </DialogFrame>;
}
