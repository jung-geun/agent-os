import {useCallback,useEffect,useRef,useState,type KeyboardEvent,type PointerEvent,type ReactNode} from 'react';
import {readStudioFrameMessage,studioChannel,studioProtocol,type StudioRect,type StudioSelection,type StudioViewerMessage} from '@agent-os/contracts/studio';
import {fitSelection} from './studio-model.ts';

/*
 * "부분 선택" (docs/artifacts.md): what the owner points at, from the sandboxed frame (StudioFrame, by its checked messages) or from what
 * our own renderers draw (PickArea, elements marked with part()). Both report the same thing: a selection and where it is on the stage.
 */
export interface Picked {selection:StudioSelection;rect:StudioRect}

/** Marks an element as something to ask about: what it is, where it is in the content, and its text when that is not its own text. */
export const part=(tag:string,path:string,text?:string):Record<string,string>=>({'data-part':path.slice(0,512),'data-part-tag':tag,...text === undefined?{}:{'data-part-text':text.slice(0,2048)}});

const selectionOf=(element:Element)=>fitSelection({text:element.getAttribute('data-part-text')??element.textContent??'',tag:element.getAttribute('data-part-tag')??element.localName,selector:element.getAttribute('data-part')??''});
const within=(element:Element,area:Element):StudioRect=>{const box=element.getBoundingClientRect(),origin=area.getBoundingClientRect();return {x:box.x-origin.x,y:box.y-origin.y,width:box.width,height:box.height};};

/** The scrolling content of our own renderers. While picking, a pointer or the arrow keys choose a marked part and a click or Enter reports it. */
export function PickArea({picking,onPick,onCancel,label,className,still=false,children}:{/** The content scrolls inside itself: this area is no tab stop of its own. */still?:boolean;picking:boolean;onPick:(picked:Picked)=>void;onCancel:()=>void;label:string;className?:string;children:ReactNode}){
 const area=useRef<HTMLDivElement>(null),current=useRef<Element|null>(null),[outline,setOutline]=useState<StudioRect|null>(null),[said,setSaid]=useState('');
 const show=(element:Element|null)=>{current.current=element;setOutline(element&&area.current?within(element,area.current):null);};
 useEffect(()=>{
  if(picking)area.current?.focus({preventScroll:true});
  else{show(null);setSaid('');}
 },[picking]);
 const partAt=(target:EventTarget|null)=>{const found=target instanceof Element?target.closest('[data-part]'):null;return found&&area.current?.contains(found)?found:null;};
 const pick=(element:Element|null)=>{if(element&&area.current)onPick({selection:selectionOf(element),rect:within(element,area.current)});};
 const stop=(event:{preventDefault():void;stopPropagation():void})=>{event.preventDefault();event.stopPropagation();};
 const keys=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(!picking||event.nativeEvent.isComposing)return;
  if(event.key==='Escape'){stop(event);onCancel();return;}
  if(event.key==='Enter'){stop(event);pick(current.current);return;}
  const by=event.key==='ArrowDown'||event.key==='ArrowRight'?1:event.key==='ArrowUp'||event.key==='ArrowLeft'?-1:0;
  if(!by)return;
  stop(event);
  const all=[...area.current!.querySelectorAll('[data-part]')].filter(element=>element.getClientRects().length>0),at=current.current?all.indexOf(current.current):-1;
  const next=all[at<0?by>0?0:all.length-1:Math.min(all.length-1,Math.max(0,at+by))];
  if(!next)return;
  next.scrollIntoView({block:'nearest',inline:'nearest'});show(next);
  setSaid(all.indexOf(next)+1+'/'+all.length+' '+selectionOf(next).text.slice(0,120));
 };
 return <>
  <div ref={area} className={'studio-area'+(className?' '+className:'')} role="region" aria-label={label} tabIndex={still&&!picking?-1:0} data-picking={picking||undefined} onKeyDownCapture={keys}
   onPointerMove={picking?(event:PointerEvent)=>{const found=partAt(event.target);if(found!==current.current)show(found);}:undefined} onPointerLeave={picking?()=>show(null):undefined} onScrollCapture={picking?()=>{if(current.current)show(current.current);}:undefined}
   onPointerDownCapture={picking?event=>{if(partAt(event.target))event.preventDefault();}:undefined} onClickCapture={picking?event=>{stop(event);pick(partAt(event.target));}:undefined}>{children}</div>
  {outline&&<Outline rect={outline}/>}
  <span className="mac-sr-only" role="status">{said}</span>
 </>;
}
export const Outline=({rect}:{rect:StudioRect})=><div className="studio-outline" aria-hidden="true" style={{left:rect.x,top:rect.y,width:rect.width,height:rect.height}}/>;

/**
 * Firefox lets a sandboxed frame close the tab it is shown in while the tab has a single history entry (top.close()): a second entry, the
 * same page again, takes that away. The other engines never allow it.
 */
export function keepTabOpen(){if(window.history.length<2)window.history.pushState(window.history.state,'');}

/**
 * An artifact's own page. Its code only ever runs in here: `sandbox="allow-scripts"` and nothing more, a new nonce for each load, and
 * no message is read that readStudioFrameMessage refuses. A pick counts only while the owner has picking switched on.
 */
export function StudioFrame({src,title,picking,onPick,onError}:{/** The frame route of the console or of the viewers' page. */src:string;title:string;picking:boolean;onPick:(picked:Picked)=>void;onError:(message:string)=>void}){
 const frame=useRef<HTMLIFrameElement>(null),nonce=useRef(''),on=useRef(picking),handlers=useRef({onPick,onError}),[ready,setReady]=useState(false);
 on.current=picking;handlers.current={onPick,onError};
 useState(keepTabOpen);
 const send=useCallback((message:{type:'init'}|{type:'pick';enabled:boolean})=>{
  // The frame's origin is opaque, so there is no origin to name; the nonce and event.source are the check.
  if(nonce.current)frame.current?.contentWindow?.postMessage({channel:studioChannel,v:studioProtocol,nonce:nonce.current,...message} satisfies StudioViewerMessage,'*');
 },[]);
 useEffect(()=>{
  const listen=(event:MessageEvent)=>{
   const message=readStudioFrameMessage(event,frame.current?.contentWindow,nonce.current);
   if(!message)return;
   if(message.type==='ready')setReady(true);
   else if(message.type==='picked'){if(on.current)handlers.current.onPick({selection:message.selection,rect:message.rect});}
   else if(message.type==='error')handlers.current.onError(message.message);
  };
  window.addEventListener('message',listen);
  return()=>window.removeEventListener('message',listen);
 },[]);
 useEffect(()=>{if(ready)send({type:'pick',enabled:picking});},[ready,picking,send]);
 return <iframe ref={frame} className="studio-frame" title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" src={src}
  onLoad={()=>{setReady(false);nonce.current=crypto.randomUUID();send({type:'init'});}}/>;
}
