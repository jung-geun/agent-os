import {useEffect,useRef,useState,type KeyboardEvent} from 'react';
import {useQuery} from '@tanstack/react-query';
import {FsGlyph,fsErrorText,fsListQuery,fsPlacesQuery,parentOf} from './fs-explorer-shared.tsx';
import './folder-tools.css';

/*
 * Choosing a folder of the AgentOS computer (새 프로젝트): the file explorer's own places and listing (/api/fs), folders only. AgentOS's
 * private folders are shown but cannot be opened; whether a folder may be a project is decided by the server when it is made.
 */
export function FolderPicker({start,onPick,onBack}:{start:string;onPick:(path:string)=>void;onBack:()=>void}){
 const places=useQuery(fsPlacesQuery),[asked,setAsked]=useState(start),want=asked||places.data?.home||'';
 const list=useQuery({...fsListQuery(want,false),enabled:Boolean(want)}),ref=useRef<HTMLDivElement>(null);
 const path=list.data?.path??want,up=path.startsWith('/')?parentOf(path):null,folders=list.data?.entries.filter(entry=>entry.kind==='dir')??[];
 const home=places.data?.home,holdsPrivate=folders.some(entry=>entry.protected);
 const refusal=!list.data?'':path==='/'||path===home?'이 안의 폴더를 고르세요.':holdsPrivate?'AgentOS 비공개 폴더가 들어 있어 고를 수 없습니다.':'';
 // The opened folder's rows replace the focused one: the keyboard goes on from the first of them.
 const shown=list.data?.path;
 useEffect(()=>{if(shown)(ref.current?.querySelector<HTMLElement>('.folder-list button:enabled')??ref.current?.querySelector<HTMLElement>('.folder-up:enabled'))?.focus();},[shown]);
 const keys=(event:KeyboardEvent<HTMLElement>)=>{
  if(event.key==='Backspace'&&up){event.preventDefault();setAsked(up);return;}
  const step=event.key==='ArrowDown'?1:event.key==='ArrowUp'?-1:0;
  if(!step)return;
  const rows=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')],index=rows.indexOf(document.activeElement as HTMLButtonElement);
  event.preventDefault();rows[Math.min(rows.length-1,Math.max(0,index+step))]?.focus();
 };
 return <div ref={ref} className="folder-picker">
  <div className="folder-places" role="group" aria-label="자주 쓰는 곳">
   {places.data?.places.filter(place=>place.id!=='applications').map(place=><button key={place.id} type="button" aria-pressed={place.path===path} onClick={()=>setAsked(place.path)}>{place.label}</button>)}
  </div>
  <div className="folder-here"><button type="button" className="folder-up" disabled={!up} onClick={()=>{if(up)setAsked(up);}}>↑ 상위</button><span role="status" title={path}>{path||'불러오는 중…'}</span></div>
  {list.error?<p className="session-menu-error" role="alert">{fsErrorText(list.error)}</p>
   :places.error&&!want?<p className="session-menu-error" role="alert">{fsErrorText(places.error)}</p>
   :!list.data?<p className="session-dialog-note">불러오는 중…</p>
   :!folders.length?<p className="session-dialog-note">안에 폴더가 없습니다.</p>
   :<ul className="folder-list" aria-label="폴더 목록" onKeyDown={keys}>{folders.map(entry=><li key={entry.path}>
     <button type="button" disabled={entry.protected} title={entry.protected?'AgentOS 비공개 폴더':entry.name} onClick={()=>setAsked(entry.path)}><FsGlyph name="folder" size={16}/><span>{entry.name}</span></button>
    </li>)}</ul>}
  {list.data?.truncated&&<p className="session-dialog-note">폴더가 많아 일부만 보입니다. 경로를 직접 입력할 수도 있습니다.</p>}
  {refusal&&<p className="session-dialog-note">{refusal}</p>}
  <div className="session-dialog-actions"><button type="button" onClick={onBack}>뒤로</button><button type="button" disabled={!list.data||Boolean(refusal)} onClick={()=>onPick(path)}>이 폴더 사용</button></div>
 </div>;
}
