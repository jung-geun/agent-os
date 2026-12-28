import {useCallback,useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent,type ReactNode,type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {useMobileShell} from './mobile-shell.ts';
import {useVisualViewportInsets} from './visual-viewport-insets.ts';
import './ui-modal.css';

/*
 * A modal dialog for any app screen. It belongs to the app window it was opened from: it is drawn over that window's content
 * (`.desktop-window-content`), centred in the window rather than on the screen, and the rest of the window is inert while it is open
 * (other windows on the desktop stay usable, like a macOS sheet). Outside a desktop window (a bare page) it covers the viewport.
 * In the mobile shell the page layer dims both shell bars as well as the current app.
 *
 *  - Esc, the × button and a click on the dimmed background close it; with `confirmClose` set (the owner has typed something) they
 *    first ask inside the dialog. `busy` keeps it open while a request runs.
 *  - Focus moves into the dialog (`initialFocus`, else the dialog itself), Tab cycles inside it, and focus returns to the control
 *    that opened it when it closes.
 */

export interface UiModalProps {
 /** id of the dialog's title (aria-labelledby). */
 labelledBy:string;
 describedBy?:string;
 onClose:()=>void;
 /** A question asked before closing (unsaved input), or nothing to close at once. */
 confirmClose?:string|false|null;
 /** While true, Esc, × and the background do nothing. */
 busy?:boolean;
 /** md: 560px forms; lg: 960px two-column dialogs (default). */
 size?:'md'|'lg';
 className?:string;
 initialFocus?:RefObject<HTMLElement|null>;
 children:ReactNode;
}

const focusableSelector='a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';
/** Open modals, the last on top: only the top one answers Esc. */
const openModals:object[]=[];
const focusables=(root:HTMLElement)=>[...root.querySelectorAll<HTMLElement>(focusableSelector)].filter(element=>element.getClientRects().length>0&&!element.closest('[inert]'));

export function UiModal({labelledBy,describedBy,onClose,confirmClose,busy=false,size='lg',className,initialFocus,children}:UiModalProps){
 const anchor=useRef<HTMLSpanElement>(null),[layer,setLayer]=useState<HTMLDivElement|null>(null),dialog=useRef<HTMLDivElement>(null),keep=useRef<HTMLButtonElement>(null);
 const [host,setHost]=useState<HTMLElement|null>(null),[asking,setAsking]=useState(false);
 const [box,setBox]=useState<{top:number;left:number;width:number;height:number}|null>(null);
 // Keep desktop modality local to the app window; the mobile app and bars share one page.
 const mobile=useMobileShell();
 useLayoutEffect(()=>{setHost((mobile&&anchor.current?.closest('.web-desktop'))?document.body:anchor.current?.closest<HTMLElement>('.desktop-window-content')??document.body);},[mobile]);
 const inWindow=!!host&&host!==document.body;
 useVisualViewportInsets(inWindow?null:layer);
 // Over the window content: pinned to the part of it in view, the content's own scrolling held still while the modal is open.
 useLayoutEffect(()=>{
  if(!host||!inWindow)return;
  const previous=host.style.overflow;
  const place=()=>setBox({top:host.scrollTop,left:host.scrollLeft,width:host.clientWidth,height:host.clientHeight});
  place();host.style.overflow='hidden';
  const observer=new ResizeObserver(place);observer.observe(host);
  return()=>{observer.disconnect();host.style.overflow=previous;};
 },[host,inWindow]);
 // Everything else in the window (or page) is inert; focus comes back to the opener afterwards.
 useEffect(()=>{
  if(!host||!layer)return;
  const opener=document.activeElement instanceof HTMLElement?document.activeElement:null;
  const others=[...host.children].filter((element):element is HTMLElement=>element instanceof HTMLElement&&element!==layer&&!element.inert);
  for(const element of others)element.inert=true;
  (initialFocus?.current??dialog.current)?.focus({preventScroll:true});
  return()=>{for(const element of others)element.inert=false;if(opener?.isConnected&&!opener.matches(':disabled'))opener.focus({preventScroll:true});};
 },[host,layer]);
 const request=useCallback(()=>{if(busy)return;if(confirmClose&&!asking){setAsking(true);return;}onClose();},[busy,confirmClose,asking,onClose]);
 useEffect(()=>{if(asking)keep.current?.focus();},[asking]);
 useEffect(()=>{if(!confirmClose)setAsking(false);},[confirmClose]);
 const self=useRef({});
 useEffect(()=>{const me=self.current;openModals.push(me);return()=>{const at=openModals.indexOf(me);if(at>=0)openModals.splice(at,1);};},[]);
 // Esc, and Tab when focus has fallen out of the dialog (the focused button went away, e.g. a step that replaced its footer), are
 // handled on the document so they work wherever focus is; a control inside that handles Esc itself calls preventDefault.
 useEffect(()=>{
  const onKey=(event:globalThis.KeyboardEvent)=>{
   if(openModals[openModals.length-1]!==self.current||event.defaultPrevented||!dialog.current)return;
   if(event.key==='Escape'){event.preventDefault();if(asking)setAsking(false);else request();return;}
   if(event.key==='Tab'&&!dialog.current.contains(document.activeElement)){event.preventDefault();(focusables(dialog.current)[0]??dialog.current).focus();}
  };
  document.addEventListener('keydown',onKey);
  return()=>document.removeEventListener('keydown',onKey);
 },[asking,request]);
 const keydown=(event:KeyboardEvent<HTMLDivElement>)=>{
  if(event.key!=='Tab'||!dialog.current)return;
  const items=focusables(dialog.current);if(!items.length){event.preventDefault();dialog.current.focus();return;}
  const first=items[0]!,last=items[items.length-1]!,active=document.activeElement;
  if(event.shiftKey&&(active===first||active===dialog.current||!dialog.current.contains(active))){event.preventDefault();last.focus();}
  else if(!event.shiftKey&&(active===last||!dialog.current.contains(active))){event.preventDefault();first.focus();}
 };
 // A click that starts and ends on the background closes (not a text selection dragged out of the dialog).
 const pressed=useRef(false);
 const layerNode=<div ref={setLayer} className={'ui-modal-layer'+(inWindow?' is-in-window':' is-in-page')} style={inWindow&&box?{top:box.top,left:box.left,width:box.width,height:box.height}:undefined}
  onKeyDown={keydown} onPointerDown={event=>{pressed.current=event.target===event.currentTarget;}} onClick={event=>{if(pressed.current&&event.target===event.currentTarget)request();pressed.current=false;}}>
  <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={labelledBy} aria-describedby={describedBy} tabIndex={-1} className={'ui-modal is-'+size+(className?' '+className:'')}>
   <button type="button" className="ui-modal-close" aria-label="닫기" title="닫기 (Esc)" disabled={busy} onClick={request}>
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none"/></svg>
   </button>
   {asking&&confirmClose&&<div className="ui-modal-confirm" role="alert">
    <p>{confirmClose}</p>
    <div className="ui-modal-confirm-actions"><button ref={keep} type="button" className="secondary" onClick={()=>setAsking(false)}>계속 입력</button><button type="button" className="danger" onClick={onClose}>버리고 닫기</button></div>
   </div>}
   {children}
  </div>
 </div>;
 return <><span ref={anchor} hidden/>{host&&(!inWindow||box)?createPortal(layerNode,host):null}</>;
}
