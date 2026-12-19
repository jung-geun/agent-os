import {useEffect,useId,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {FsCategory,FsEntryKind,FsListResponse,FsPlacesResponse,FsPreview,FsScanResponse} from '@agent-os/contracts/disk-explorer';
import {ApiError,api} from './api.ts';
import {MacButton} from './mac-app/index.ts';
import './fs-explorer.css';

/*
 * Pieces shared by 파일 탐색기 (file-explorer.tsx) and 디스크 탐색기 (disk-explorer.tsx): the /api/fs calls, the size scan hook,
 * byte formatting, item icons, the context menu, the Trash confirmation and the hand-off that opens one app at a folder of the other.
 */

export const fsPlacesQuery={queryKey:['fs-places'],queryFn:()=>api<FsPlacesResponse>('/api/fs/places'),staleTime:30_000,retry:false} as const;
export const fsListQuery=(path:string,hidden:boolean)=>({queryKey:['fs-list',path,hidden],queryFn:()=>api<FsListResponse>('/api/fs/list?path='+encodeURIComponent(path)+(hidden?'&hidden=1':'')),retry:false,staleTime:5_000});
export const fsPreviewQuery=(path:string)=>({queryKey:['fs-preview',path],queryFn:()=>api<FsPreview>('/api/fs/preview?path='+encodeURIComponent(path)),retry:false,staleTime:30_000});
export const fsTrash=(path:string)=>api<{path:string;trashed:true}>('/api/fs/trash',{path});
export const fsReveal=(path:string)=>api<{path:string}>('/api/fs/reveal',{path});

/** Decimal units like Finder and mole: 84.16GB, 1.1TB, 512B. */
export function formatBytes(bytes:number|null|undefined){
 if(bytes==null||!Number.isFinite(bytes))return '—';
 if(bytes<1000)return Math.max(0,Math.round(bytes))+'B';
 const units=['KB','MB','GB','TB','PB'];let value=bytes/1000,unit=0;
 while(value>=1000&&unit<units.length-1){value/=1000;unit++;}
 return Number(value.toFixed(value>=100?1:2)).toString()+units[unit];
}
export const formatDate=(ms:number|null|undefined)=>ms?new Date(ms).toLocaleString('ko-KR',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'—';
export const fsErrorText=(error:unknown)=>error instanceof ApiError?error.message:error instanceof Error?error.message:'요청에 실패했습니다.';
export const parentOf=(path:string)=>path==='/'?null:path.slice(0,Math.max(1,path.lastIndexOf('/')));
export const baseName=(path:string)=>path==='/'?'/':path.slice(path.lastIndexOf('/')+1);

/** The segments of a path for a breadcrumb: "/" first, then each folder below it. */
export function pathCrumbs(path:string):{label:string;path:string}[]{
 const parts=path.split('/').filter(Boolean),crumbs=[{label:'/',path:'/'}];
 parts.forEach((part,index)=>crumbs.push({label:part,path:'/'+parts.slice(0,index+1).join('/')}));
 return crumbs;
}

/**
 * A size scan of one folder (POST /api/fs/scan reuses a running or recent scan whose tree holds it), polled while it runs.
 * `refresh()` counts again from the disk; a scan the server dropped (expired, or changed by a move to the Trash) starts again.
 */
export function useFsScan(path:string|null,{big=100,enabled=true}:{big?:number;enabled?:boolean}={}){
 const [force,setForce]=useState(0),client=useQueryClient();
 const start=useQuery({queryKey:['fs-scan-start',path,force],enabled:enabled&&!!path,staleTime:Infinity,gcTime:5*60_000,retry:false,
  queryFn:()=>api<{id:string;path:string;reused:boolean}>('/api/fs/scan',{path,...force?{force:true}:{}})});
 const id=start.data?.id;
 const scan=useQuery({queryKey:['fs-scan',id,path,big],enabled:!!id&&!!path,retry:false,placeholderData:previous=>previous&&previous.path===path?previous:undefined,
  queryFn:()=>api<FsScanResponse>('/api/fs/scan/'+encodeURIComponent(id!)+'?path='+encodeURIComponent(path!)+'&big='+big),
  refetchInterval:query=>query.state.data?.state==='running'?900:false});
 const gone=scan.error instanceof ApiError&&scan.error.status===404;
 useEffect(()=>{if(gone)void client.invalidateQueries({queryKey:['fs-scan-start',path]});},[gone,client,path]);
 return {
  data:scan.data,error:start.error??(gone?null:scan.error),pending:start.isPending||scan.isPending,
  refresh:()=>setForce(value=>value+1),
  reload:()=>void client.invalidateQueries({queryKey:['fs-scan',id]}),
  cancel:async()=>{if(id){await api('/api/fs/scan/'+encodeURIComponent(id),undefined,'DELETE');await client.invalidateQueries({queryKey:['fs-scan',id]});}},
 };
}

// ---- opening one app at a folder of the other ------------------------------------------------------------------------------------
// The desktop keeps only an app's canonical route (no query), so the folder travels here: set it, then open the app; an open window
// listening for it moves there, a new one reads it when it mounts.
type HandoffApp='file-explorer'|'disk-explorer';
const pending:Partial<Record<HandoffApp,{path:string;select?:string}>>={};
const listeners=new Set<(app:HandoffApp)=>void>();
export function handOff(app:HandoffApp,path:string,select?:string){pending[app]={path,...select?{select}:{}};for(const listener of listeners)listener(app);}
export function takeHandOff(app:HandoffApp){const value=pending[app];delete pending[app];return value;}
export function useHandOff(app:HandoffApp,open:(target:{path:string;select?:string})=>void){
 const current=useRef(open);current.current=open;
 useEffect(()=>{
  const first=takeHandOff(app);if(first)current.current(first);
  const listener=(target:HandoffApp)=>{if(target!==app)return;const value=takeHandOff(app);if(value)current.current(value);};
  listeners.add(listener);return()=>{listeners.delete(listener);};
 },[app]);
}

// ---- icons ------------------------------------------------------------------------------------------------------------------------
const glyphs:Record<string,ReactNode>={
 folder:<path d="M2 5.2V4a1.2 1.2 0 0 1 1.2-1.2h3.3l1.5 1.8h5A1.2 1.2 0 0 1 14.2 5.8v6.4a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 12.2Z"/>,
 file:<><path d="M4 1.8h5.2L12.6 5.2v9H4Z"/><path d="M9 1.8v3.6h3.6"/></>,
 media:<><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="m3.5 11.5 3-3.2 2.2 2.2 1.6-1.5 2.2 2.5"/><circle cx="10.6" cy="6" r="1"/></>,
 document:<><path d="M4 1.8h5.2L12.6 5.2v9H4Z"/><path d="M6 8h4.6M6 10.4h4.6M6 12.6h3"/></>,
 code:<><path d="M4 1.8h5.2L12.6 5.2v9H4Z"/><path d="m7 8.4-1.4 1.6L7 11.6m2.4-3.2 1.4 1.6-1.4 1.6"/></>,
 archive:<><rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path d="M8 2.5v2m0 1.4v1.4M8 8.7v1.4"/><rect x="7" y="10.4" width="2" height="2" rx=".5"/></>,
 app:<><rect x="2.5" y="2.5" width="11" height="11" rx="3"/><path d="M5.5 10.5 8 5l2.5 5.5M6.4 8.6h3.2"/></>,
 cache:<><path d="M2.5 4.5h11M5.5 4.5v-2h5v2M3.8 4.5l.8 9h6.8l.8-9"/><path d="M6.6 7v4M9.4 7v4"/></>,
 system:<><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v2m0 8.4v2M1.8 8h2m8.4 0h2M3.6 3.6l1.4 1.4m6 6 1.4 1.4m0-8.8L11 5m-6 6-1.4 1.4"/></>,
 symlink:<><path d="M4 1.8h5.2L12.6 5.2v9H4Z"/><path d="M6 11.5 9.6 8M7.4 8h2.2v2.2"/></>,
 lock:<><rect x="3.5" y="7" width="9" height="6.5" rx="1.2"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7"/></>,
 disk:<><rect x="2" y="4" width="12" height="8" rx="1.8"/><path d="M4.5 9.5h.01M7 9.5h4.5"/></>,
 group:<><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></>,
};
export function fsGlyph(kind:FsEntryKind,category:FsCategory|null,{protectedItem,mount}:{protectedItem?:boolean;mount?:boolean}={}):string{
 if(protectedItem)return 'lock';
 if(mount)return 'disk';
 if(kind==='symlink')return 'symlink';
 if(category==='app')return 'app';
 if(kind==='dir')return category==='cache'?'cache':category==='system'?'system':'folder';
 if(category&&category in glyphs&&category!=='folder'&&category!=='other')return category;
 return 'file';
}
export function FsGlyph({name,size=16}:{name:string;size?:number}){
 return <svg className="fsx-glyph" data-glyph={name} viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{glyphs[name]??glyphs.file}</svg>;
}

// ---- context menu -----------------------------------------------------------------------------------------------------------------
export interface FsMenuItem{label:string;onSelect:()=>void;danger?:boolean;disabled?:boolean}
export interface FsMenuState{x:number;y:number;title:string;items:FsMenuItem[]}
/** A small menu at the pointer (or under the … button): ↑/↓ move, Enter runs, Escape or a click elsewhere closes. */
export function FsContextMenu({menu,onClose}:{menu:FsMenuState;onClose:()=>void}){
 const ref=useRef<HTMLDivElement>(null),[place,setPlace]=useState({x:menu.x,y:menu.y});
 useLayoutEffect(()=>{
  const element=ref.current;if(!element)return;
  const box=element.getBoundingClientRect();
  setPlace({x:Math.max(4,Math.min(menu.x,window.innerWidth-box.width-4)),y:Math.max(4,Math.min(menu.y,window.innerHeight-box.height-4))});
  element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
 },[menu]);
 useEffect(()=>{
  const away=(event:Event)=>{if(!ref.current?.contains(event.target as Node))onClose();};
  const key=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();onClose();}};
  document.addEventListener('pointerdown',away,true);document.addEventListener('keydown',key,true);window.addEventListener('blur',onClose);
  return()=>{document.removeEventListener('pointerdown',away,true);document.removeEventListener('keydown',key,true);window.removeEventListener('blur',onClose);};
 },[onClose]);
 return <div ref={ref} className="fsx-menu" role="menu" aria-label={menu.title} style={{left:place.x,top:place.y}} onKeyDown={event=>{
  if(event.key!=='ArrowDown'&&event.key!=='ArrowUp')return;
  event.preventDefault();
  const items=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')],index=items.indexOf(document.activeElement as HTMLButtonElement);
  items[(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus();
 }}>
  <p className="fsx-menu-title">{menu.title}</p>
  {menu.items.map(item=><button key={item.label} type="button" role="menuitem" className={item.danger?'is-danger':undefined} disabled={item.disabled} onClick={()=>{onClose();item.onSelect();}}>{item.label}</button>)}
 </div>;
}

// ---- move to the Trash ------------------------------------------------------------------------------------------------------------
export interface FsTrashTarget{path:string;name:string;kind:FsEntryKind;bytes:number|null}
/** The confirmation before a move to the Trash (nothing is deleted for good; the server refuses protected paths). */
export function FsTrashDialog({target,onClose,onDone}:{target:FsTrashTarget;onClose:()=>void;onDone:(path:string)=>void}){
 const dialog=useRef<HTMLDialogElement>(null),id=useId(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{const previous=document.activeElement,element=dialog.current;element?.showModal();return()=>{element?.close();if(previous instanceof HTMLElement&&previous.isConnected)previous.focus();};},[]);
 async function confirm(){
  setBusy(true);setError('');
  try{await fsTrash(target.path);onDone(target.path);}catch(caught){setError(fsErrorText(caught));setBusy(false);}
 }
 return <dialog ref={dialog} className="fsx-dialog" aria-labelledby={id+'-title'} aria-describedby={id+'-text'} onCancel={event=>{event.preventDefault();if(!busy)onClose();}}>
  <form method="dialog" onSubmit={event=>{event.preventDefault();if(!busy)void confirm();}}>
   <h2 id={id+'-title'}>휴지통으로 옮길까요?</h2>
   <p id={id+'-text'}>“{target.name}”{target.kind==='dir'?' 폴더와 그 안의 모든 항목':''}을(를) macOS 휴지통으로 옮깁니다. 휴지통에서 되돌릴 수 있고, 여기서는 영구 삭제하지 않습니다.</p>
   <dl className="fsx-facts"><div><dt>위치</dt><dd>{target.path}</dd></div>{target.bytes!=null&&<div><dt>크기</dt><dd>{formatBytes(target.bytes)}</dd></div>}</dl>
   {error&&<p className="fsx-error" role="alert">{error}</p>}
   <div className="fsx-dialog-actions"><MacButton role="secondary" onClick={onClose} disabled={busy}>취소</MacButton><MacButton role="destructive" type="submit" disabled={busy}>{busy?'옮기는 중…':'휴지통으로 이동'}</MacButton></div>
  </form>
 </dialog>;
}
