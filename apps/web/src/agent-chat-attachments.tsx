import {useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent,type ReactNode,type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {isNativeImage,NativeAttachment,nativeAttachmentLimits} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';
import './agent-chat-attachments.css';

/*
 * Pictures and files for the next message: dropped anywhere on the chat window, picked with the clip button or pasted. Each one is
 * uploaded the moment it is added (with real progress) and the message is sent with the ids of the finished uploads.
 */

export interface Picked {
 key:string;file:File;kind:'image'|'file';
 /** An object URL of the picture itself (thumbnail and preview); null for other files. */
 url:string|null;status:'uploading'|'done'|'failed';progress:number;error:string;id:string|null;
 /** Where it was dropped (window coordinates): the card flies in from there. */
 from:{x:number;y:number}|null;/** Position within the batch added at once, for the stagger. */batch:number;
}
type Point={x:number;y:number};
const concurrent=2;
const imageOf=(file:File)=>isNativeImage(file.type);

export function formatSize(bytes:number){
 if(bytes<1024)return bytes+' B';
 if(bytes<1024*1024)return Math.ceil(bytes/1024)+' KB';
 return (bytes/1024/1024).toFixed(1)+' MB';
}

/** A file's bytes as base64, without the data-URL prefix. */
function base64Of(file:File){
 return new Promise<string>((resolve,reject)=>{
  const reader=new FileReader();
  reader.onerror=()=>reject(new Error('파일을 읽지 못했습니다.'));
  reader.onload=()=>resolve(String(reader.result).replace(/^data:[^,]*,/,''));
  reader.readAsDataURL(file);
 });
}

let csrf:string|null|undefined;
/** One upload with real progress: XMLHttpRequest reports how much of the request body has left. */
async function upload(file:File,progress:(value:number)=>void,hold:(abort:()=>void)=>void):Promise<NativeAttachment>{
 if(csrf===undefined)csrf=(await api<{csrfToken:string|null}>('/api/owner/session')).csrfToken;
 const data=await base64Of(file);
 return new Promise<NativeAttachment>((resolve,reject)=>{
  const xhr=new XMLHttpRequest();
  hold(()=>xhr.abort());
  xhr.open('POST','/api/native-agent/attachments');
  xhr.withCredentials=true;
  xhr.setRequestHeader('content-type','application/json');
  if(csrf)xhr.setRequestHeader('x-agent-os-csrf',csrf);
  xhr.upload.onprogress=event=>{if(event.lengthComputable&&event.total>0)progress(event.loaded/event.total);};
  xhr.onerror=()=>reject(new Error('네트워크 오류로 올리지 못했습니다. 다시 시도해 주세요.'));
  xhr.onabort=()=>reject(new DOMException('aborted','AbortError'));
  xhr.onload=()=>{
   let body:unknown=null;
   try{body=JSON.parse(xhr.responseText);}catch{/* not JSON */}
   if(xhr.status>=200&&xhr.status<300){
    const parsed=NativeAttachment.safeParse(body);
    return parsed.success?resolve(parsed.data):reject(new Error('서버 응답을 확인하지 못했습니다.'));
   }
   if(xhr.status===401)csrf=undefined;
   const message=(body as {error?:{message?:string};message?:string}|null)?.error?.message??(body as {message?:string}|null)?.message;
   reject(new Error(message??(xhr.status===413?'파일이 너무 큽니다.':'올리지 못했습니다 ('+xhr.status+').')));
  };
  xhr.send(JSON.stringify({name:file.name||'file',data}));
 });
}

/** What is picked for the next message and how far each upload is. */
export function useAttachments(){
 const [items,setItems]=useState<Picked[]>([]),[notice,setNotice]=useState(''),[announce,setAnnounce]=useState('');
 const latest=useRef(items);latest.current=items;
 const running=useRef(new Map<string,()=>void>());
 // Uploads that ended or were taken out: an effect of an older render still shows them as uploading and must not send them again.
 const ended=useRef(new Set<string>());
 const patch=(key:string,change:Partial<Picked>)=>setItems(current=>current.map(item=>item.key===key?{...item,...change}:item));
 // Starts waiting uploads, a few at a time (each holds its file as base64 while it goes).
 useEffect(()=>{
  for(const item of items){
   if(item.status!=='uploading'||ended.current.has(item.key)||running.current.has(item.key)||running.current.size>=concurrent)continue;
   const key=item.key;
   running.current.set(key,()=>undefined);
   void upload(item.file,value=>patch(key,{progress:value}),abort=>running.current.set(key,abort)).then(
    saved=>{ended.current.add(key);running.current.delete(key);patch(key,{status:'done',progress:1,id:saved.id,error:''});setAnnounce((item.file.name||'파일')+' 업로드 완료');},
    reason=>{
     ended.current.add(key);running.current.delete(key);
     if(reason instanceof DOMException&&reason.name==='AbortError')return;
     const message=reason instanceof Error?reason.message:'올리지 못했습니다.';
     patch(key,{status:'failed',error:message});setAnnounce((item.file.name||'파일')+' 업로드 실패: '+message);
    },
   );
  }
 },[items]);
 useEffect(()=>()=>{for(const item of latest.current)if(item.url)URL.revokeObjectURL(item.url);for(const abort of running.current.values())abort();},[]);

 const add=(files:Iterable<File>,from?:Point)=>{
  const room=nativeAttachmentLimits.perMessage-latest.current.length,kept:Picked[]=[],skipped:string[]=[];
  for(const file of files){
   const name=file.name||'파일',image=imageOf(file);
   if(!file.size){skipped.push(name+': 비어 있는 파일입니다.');continue;}
   if(image&&file.size>nativeAttachmentLimits.bytes){skipped.push(name+': 사진은 5MB까지 보낼 수 있습니다.');continue;}
   if(file.size>nativeAttachmentLimits.fileBytes){skipped.push(name+': 파일은 20MB까지 보낼 수 있습니다.');continue;}
   if(kept.length>=room){skipped.push('첨부는 한 번에 '+nativeAttachmentLimits.perMessage+'개까지 보낼 수 있습니다.');break;}
   kept.push({key:crypto.randomUUID(),file,kind:image?'image':'file',url:image?URL.createObjectURL(file):null,status:'uploading',progress:0,error:'',id:null,from:from??null,batch:kept.length});
  }
  setNotice(skipped.join(' '));
  if(kept.length){setItems(current=>[...current,...kept]);setAnnounce(kept.length+'개 첨부를 올리는 중');}
 };
 const remove=(key:string)=>{
  const item=latest.current.find(entry=>entry.key===key);
  if(!item)return;
  ended.current.add(key);running.current.get(key)?.();running.current.delete(key);
  if(item.url)URL.revokeObjectURL(item.url);
  setItems(current=>current.filter(entry=>entry.key!==key));setNotice('');setAnnounce((item.file.name||'파일')+' 뺐습니다');
 };
 const retry=(key:string)=>{ended.current.delete(key);patch(key,{status:'uploading',progress:0,error:'',from:null});};
 const clear=()=>{
  for(const abort of running.current.values())abort();
  running.current.clear();
  for(const item of latest.current)ended.current.add(item.key);
  for(const item of latest.current)if(item.url)URL.revokeObjectURL(item.url);
  setItems([]);setNotice('');
 };
 return {items,notice,announce,add,remove,retry,clear,
  /** Uploads still going: the message waits for them. */uploading:items.some(item=>item.status==='uploading'),
  failed:items.some(item=>item.status==='failed'),ids:items.flatMap(item=>item.id?[item.id]:[])};
}
export type Attachments=ReturnType<typeof useAttachments>;

/**
 * Dragging files over the chat window (not a text selection) shows an overlay on the whole pane; dropping anywhere in it adds the files.
 * Returns the overlay to render anywhere inside the form; it places itself on the window.
 */
export function useDropZone(anchor:RefObject<HTMLElement|null>,add:(files:File[],from:Point)=>void):ReactNode{
 const [host,setHost]=useState<HTMLElement|null>(null),[over,setOver]=useState(false);
 const addRef=useRef(add);addRef.current=add;
 useLayoutEffect(()=>{const el=anchor.current;setHost(el?.closest<HTMLElement>('.agent-chat-frame')??el?.closest<HTMLElement>('.chat-main')??el??null);},[anchor]);
 useEffect(()=>{
  if(!host)return;
  let depth=0;
  const hasFiles=(event:DragEvent)=>Array.from(event.dataTransfer?.types??[]).includes('Files');
  const enter=(event:DragEvent)=>{if(!hasFiles(event))return;event.preventDefault();depth+=1;setOver(true);};
  const hover=(event:DragEvent)=>{if(!hasFiles(event))return;event.preventDefault();if(event.dataTransfer)event.dataTransfer.dropEffect='copy';};
  const leave=(event:DragEvent)=>{if(!hasFiles(event))return;depth=Math.max(0,depth-1);if(!depth)setOver(false);};
  const drop=(event:DragEvent)=>{
   if(!hasFiles(event))return;
   event.preventDefault();depth=0;setOver(false);
   const files=Array.from(event.dataTransfer?.files??[]);
   if(files.length)addRef.current(files,{x:event.clientX,y:event.clientY});
  };
  const end=()=>{depth=0;setOver(false);};
  host.addEventListener('dragenter',enter);host.addEventListener('dragover',hover);host.addEventListener('dragleave',leave);host.addEventListener('drop',drop);
  window.addEventListener('dragend',end);window.addEventListener('blur',end);
  return ()=>{host.removeEventListener('dragenter',enter);host.removeEventListener('dragover',hover);host.removeEventListener('dragleave',leave);host.removeEventListener('drop',drop);window.removeEventListener('dragend',end);window.removeEventListener('blur',end);setOver(false);};
 },[host]);
 if(!host||!over)return null;
 return createPortal(<div className="chat-dropzone" role="status">
  <svg className="chat-dropzone-border" aria-hidden="true"><rect x="10" y="10" rx="14" ry="14" width="calc(100% - 20px)" height="calc(100% - 20px)"/></svg>
  <div className="chat-dropzone-box">
   <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path d="M12 16V5M7 10l5-5 5 5M5 19h14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
   <strong>여기에 놓아 첨부 · 최대 {nativeAttachmentLimits.perMessage}개</strong>
   <span>사진 5MB · 문서·코드·압축 파일 20MB까지</span>
  </div>
 </div>,host);
}

const codeTypes=new Set(['js','jsx','ts','tsx','mjs','cjs','py','rb','go','rs','java','kt','c','h','cpp','hpp','cs','php','swift','sh','zsh','bash','sql','html','css','scss','vue','svelte','yaml','yml','toml','xml','lua','pl','r']);
const archiveTypes=new Set(['zip','gz','tgz','tar','7z','rar','bz2','xz']);
const officeColors:Record<string,string>={hwp:'#1a6aa8',hwpx:'#1a6aa8',docx:'#2b579a',odt:'#2b579a',pptx:'#c43e1c',odp:'#c43e1c',xlsx:'#1d6f42',ods:'#1d6f42'};
/** Colour and short label of a file's type icon (white text on each: contrast above 4.5). */
export function fileKind(name:string,mimeType=''){
 const ext=(/\.([a-z0-9]{1,10})$/i.exec(name)?.[1]??'').toLowerCase();
 const label=(ext||'파일').slice(0,4).toUpperCase();
 if(ext==='pdf'||mimeType==='application/pdf')return {label:'PDF',color:'#b3261e'};
 // Documents the agent reads with read_document: 한글, Word, PowerPoint, Excel (and their OpenDocument kin) in their usual colours.
 const office=officeColors[ext];
 if(office)return {label,color:office};
 if(archiveTypes.has(ext)||/zip|gzip/.test(mimeType))return {label,color:'#8a4b00'};
 if(codeTypes.has(ext))return {label,color:'#1b5fa8'};
 if(['csv','tsv','json','log','txt','md','markdown'].includes(ext)||mimeType.startsWith('text/'))return {label,color:'#2f6b3a'};
 return {label,color:'#4a5a6b'};
}
export function FileIcon({name,mimeType,size=40}:{name:string;mimeType?:string;size?:number}){
 const {label,color}=fileKind(name,mimeType);
 return <svg className="chat-file-icon" viewBox="0 0 32 40" width={size*0.8} height={size} aria-hidden="true" data-label={label}>
  <path d="M4 2h16l8 8v28H4z" fill="#fff" stroke="#9aa7b5" strokeWidth="1.5" strokeLinejoin="round"/>
  <path d="M20 2v8h8" fill="#e8edf3" stroke="#9aa7b5" strokeWidth="1.5" strokeLinejoin="round"/>
  <rect x="4" y="22" width="24" height="12" fill={color}/>
  <text x="16" y="31" textAnchor="middle" fontSize={label.length>3?7:8.5} fontWeight="700" fill="#fff" fontFamily="system-ui,sans-serif">{label}</text>
 </svg>;
}

const reduced=()=>typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion: reduce)').matches;

/** The picture itself, large, over the chat window; Esc, the close button or a click outside closes it. */
function Lightbox({src,name,host,onClose}:{src:string;name:string;host:HTMLElement;onClose:()=>void}){
 const close=useRef<HTMLButtonElement>(null);
 useEffect(()=>{close.current?.focus();},[]);
 return createPortal(<div className="chat-lightbox" role="dialog" aria-modal="true" aria-label={name+' 미리보기'} onClick={onClose}
  onKeyDown={event=>{if(event.key==='Escape'){event.stopPropagation();onClose();}else if(event.key==='Tab'){event.preventDefault();close.current?.focus();}}}>
  <img src={src} alt={name} onClick={event=>event.stopPropagation()}/>
  <p>{name}</p>
  <button ref={close} type="button" className="chat-lightbox-close" aria-label="미리보기 닫기" onClick={onClose}>×</button>
 </div>,host);
}

const ring=2*Math.PI*17;
function Card({item,disabled,onRemove,onRetry}:{item:Picked;disabled:boolean;onRemove:()=>void;onRetry:()=>void}){
 const card=useRef<HTMLLIElement>(null),thumb=useRef<HTMLButtonElement>(null),[preview,setPreview]=useState(false);
 // Arrival: the dropped file's thumbnail flies from the drop point to its place in the tray (a copy on the page, so the tray's own
 // scrolling cannot clip it), then the card is there. Without a drop point it rises in; with reduced motion it only fades in.
 useLayoutEffect(()=>{
  const el=card.current;
  if(!el||typeof el.animate!=='function')return;
  const delay=Math.min(item.batch,9)*70;
  if(reduced()){el.animate([{opacity:0},{opacity:1}],{duration:160,easing:'ease-out'});return;}
  const target=(thumb.current??el).getBoundingClientRect();
  if(!item.from){el.animate([{opacity:0,transform:'translateY(14px) scale(.96)'},{opacity:1,transform:'none'}],{duration:320,delay,easing:'cubic-bezier(.34,1.4,.5,1)',fill:'backwards'});return;}
  const duration=560,ghost=document.createElement('div');
  ghost.className='chat-attach-ghost';ghost.setAttribute('aria-hidden','true');
  Object.assign(ghost.style,{left:target.left+'px',top:target.top+'px',width:target.width+'px',height:target.height+'px'});
  if(item.url)ghost.style.backgroundImage='url("'+item.url+'")';else ghost.dataset.file=fileKind(item.file.name).label;
  document.body.append(ghost);
  const dx=item.from.x-(target.left+target.width/2),dy=item.from.y-(target.top+target.height/2),tilt=item.batch%2?5:-5;
  const flight=ghost.animate([
   {transform:`translate(${dx}px,${dy}px) scale(2.2) rotate(${tilt}deg)`,opacity:0},
   {opacity:1,offset:.2},
   {transform:'translate(0,0) scale(1) rotate(0)',opacity:1,offset:.92},
   {transform:'translate(0,0) scale(1) rotate(0)',opacity:0},
  ],{duration,delay,easing:'cubic-bezier(.34,1.3,.5,1)',fill:'both'});
  el.animate([{opacity:0},{opacity:0,offset:.85},{opacity:1}],{duration,delay,fill:'backwards'});
  flight.onfinish=()=>ghost.remove();flight.oncancel=()=>ghost.remove();
  return ()=>ghost.remove();
 },[]);
 const name=item.file.name||'파일',percent=Math.round(item.progress*100);
 const stateText=item.status==='uploading'?(percent>=100?'처리 중…':'올리는 중 '+percent+'%'):item.status==='done'?'올림 완료':item.error;
 const keys=(event:KeyboardEvent<HTMLLIElement>)=>{if((event.key==='Delete'||event.key==='Backspace')&&!disabled){event.preventDefault();onRemove();}};
 const mark=<>
  {item.status==='uploading'&&<svg className="chat-attach-ring" viewBox="0 0 44 44" role="progressbar" aria-label={name+' 업로드'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
   <circle cx="22" cy="22" r="17" className="track"/><circle cx="22" cy="22" r="17" className="bar" strokeDasharray={ring} strokeDashoffset={ring*(1-item.progress)} transform="rotate(-90 22 22)"/>
  </svg>}
  {item.status==='done'&&<span className="chat-attach-badge" data-state="done" aria-hidden="true"><svg viewBox="0 0 12 12" width="10" height="10"><path d="M2.5 6.5l2.3 2.3 4.7-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg></span>}
  {item.status==='failed'&&<span className="chat-attach-badge" data-state="failed" aria-hidden="true">!</span>}
 </>;
 const host=()=>card.current?.closest<HTMLElement>('.agent-chat-frame')??document.body;
 return <li ref={card} className="chat-attach-card" data-status={item.status} data-kind={item.kind} onKeyDown={keys}>
  {item.kind==='image'
   ?<button ref={thumb} type="button" className="chat-attach-thumb" aria-label={name+' 크게 보기'} title="크게 보기" onClick={()=>setPreview(true)}>
     <img src={item.url!} alt={name} draggable={false}/>{mark}
    </button>
   :<span ref={thumb as unknown as RefObject<HTMLSpanElement>} className="chat-attach-thumb" data-file="true"><FileIcon name={name} size={40}/>{mark}</span>}
  <span className="chat-attach-info"><strong title={name}>{name}</strong><span className="chat-attach-state" data-status={item.status}>{item.status==='failed'?stateText:formatSize(item.file.size)+' · '+stateText}</span></span>
  {item.status==='failed'&&<button type="button" className="chat-attach-retry" disabled={disabled} onClick={onRetry} aria-label={name+' 다시 올리기'}>다시</button>}
  <button type="button" className="chat-attach-remove" aria-label={name+' 빼기'} title="빼기 (Delete)" disabled={disabled} onClick={onRemove}>×</button>
  {preview&&item.url&&<Lightbox src={item.url} name={name} host={host()} onClose={()=>{setPreview(false);thumb.current?.focus();}}/>}
 </li>;
}

/** The pictures and files picked for the message: cards with a thumbnail or type icon and the state of each upload. */
export function AttachmentTray({attach,disabled,returnFocus}:{attach:Attachments;disabled:boolean;/** Where the keyboard goes when the last card is removed. */returnFocus:()=>void}){
 const list=useRef<HTMLUListElement>(null),{items}=attach;
 const remove=(key:string)=>{
  const index=items.findIndex(item=>item.key===key);
  attach.remove(key);
  requestAnimationFrame(()=>{const buttons=list.current?.querySelectorAll<HTMLButtonElement>('.chat-attach-remove:not(:disabled)')??[];if(buttons.length)buttons[Math.min(index,buttons.length-1)]!.focus();else returnFocus();});
 };
 return <>
  <p className="chat-sr-only" role="status" aria-live="polite">{attach.announce}</p>
  {attach.notice&&<p role="status" className="chat-error">{attach.notice}</p>}
  {items.length>0&&<ul ref={list} className="chat-attach-tray" aria-label={'보낼 첨부 '+items.length+'개'}>
   {items.map(item=><Card key={item.key} item={item} disabled={disabled} onRemove={()=>remove(item.key)} onRetry={()=>attach.retry(item.key)}/>)}
   <li className="chat-attach-count" aria-hidden="true">{items.length}/{nativeAttachmentLimits.perMessage}</li>
  </ul>}
 </>;
}

/** Attachments sent with a message, in the conversation: the same thumbnails (pictures open full size) and type icons (files download). */
export function Pictures({items}:{items:readonly NativeAttachment[]|undefined}){
 if(!items?.length)return null;
 const pictures=items.filter(item=>isNativeImage(item.mimeType)).length;
 return <ul className="chat-pictures" aria-label={pictures===items.length?'첨부 사진 '+items.length+'장':'첨부 '+items.length+'개'}>
  {items.map(item=>{
   const src='/api/native-agent/attachments/'+encodeURIComponent(item.id),image=isNativeImage(item.mimeType);
   return <li key={item.id}><a href={src} {...image?{target:'_blank',rel:'noopener noreferrer'}:{download:item.name}} title={item.name+' · '+formatSize(item.bytes)}>
    {image?<img src={src} alt={item.name} loading="lazy" decoding="async"/>:<span className="chat-file-tile"><FileIcon name={item.name} mimeType={item.mimeType} size={52}/></span>}
    <span>{item.name}</span>{!image&&<small>{formatSize(item.bytes)}</small>}
   </a></li>;
  })}
 </ul>;
}
