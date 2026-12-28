import {useEffect,useId,useLayoutEffect,useRef,useState,type FocusEvent,type PointerEvent,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import './chat-toolbar-tooltip.css';

/** Only explicitly annotated chat toolbar buttons participate; the rest retain their native titles. */
export function ChatToolbarTools({children}:{children:ReactNode}){
 const id=useId(),group=useRef<HTMLDivElement>(null),tip=useRef<HTMLDivElement>(null);
 const [active,setActive]=useState<HTMLButtonElement|null>(null),[position,setPosition]=useState({left:16,top:16});
 const activeRef=useRef<HTMLButtonElement|null>(null),warm=useRef(false),showTimer=useRef<ReturnType<typeof setTimeout>|null>(null),graceTimer=useRef<ReturnType<typeof setTimeout>|null>(null),hideTimer=useRef<ReturnType<typeof setTimeout>|null>(null),pointerDown=useRef(false);
 const clear=(timer:typeof showTimer)=>{if(timer.current!==null)clearTimeout(timer.current);timer.current=null;};
 const hide=()=>{clear(showTimer);clear(hideTimer);activeRef.current=null;setActive(null);};
 const leave=()=>{clear(showTimer);clear(hideTimer);hideTimer.current=setTimeout(hide,100);clear(graceTimer);graceTimer.current=setTimeout(()=>{warm.current=false;},400);};
 const show=(button:HTMLButtonElement,delay:number)=>{clear(showTimer);clear(hideTimer);clear(graceTimer);showTimer.current=setTimeout(()=>{showTimer.current=null;warm.current=true;activeRef.current=button;setActive(button);},delay);};
 const buttonFor=(target:EventTarget|null)=>target instanceof Element?target.closest<HTMLButtonElement>('button[data-chat-tooltip]'):null;
 useEffect(()=>{
  const key=(event:KeyboardEvent)=>{if(event.key==='Escape'&&(activeRef.current||showTimer.current)){if(activeRef.current){event.preventDefault();event.stopPropagation();}hide();warm.current=false;}};
  document.addEventListener('keydown',key,true);
  return()=>{document.removeEventListener('keydown',key,true);clear(showTimer);clear(graceTimer);clear(hideTimer);};
 },[]);
 useEffect(()=>{if(!active)return;const old=active.getAttribute('aria-describedby');active.setAttribute('aria-describedby',[old,id].filter(Boolean).join(' '));return()=>{if(old)active.setAttribute('aria-describedby',old);else active.removeAttribute('aria-describedby');};},[active,id]);
 useLayoutEffect(()=>{
  if(!active||!tip.current)return;
  const place=()=>{if(!tip.current)return;const rect=active.getBoundingClientRect(),w=document.documentElement.clientWidth,h=window.innerHeight;
   let topLimit=16,bottomLimit=h-16;
   document.querySelectorAll<HTMLElement>('.desktop-topbar,.desktop-taskbar,.mobile-tabbar-area').forEach(bar=>{const style=getComputedStyle(bar),r=bar.getBoundingClientRect();if(style.display==='none'||style.visibility==='hidden'||r.width===0||r.height===0)return;if(r.top<=16)topLimit=Math.max(topLimit,r.bottom+16);if(r.top>h/2)bottomLimit=Math.min(bottomLimit,r.top-16);});
   tip.current.style.maxHeight=Math.max(0,bottomLimit-topLimit)+'px';
   const box=tip.current.getBoundingClientRect(),below=rect.bottom+8,above=rect.top-box.height-8,top=below+box.height<=bottomLimit?below:above>=topLimit?above:Math.max(topLimit,Math.min(below,bottomLimit-box.height));
   setPosition({left:Math.max(16,Math.min(rect.left+rect.width/2-box.width/2,w-box.width-16)),top});};
  place();window.addEventListener('resize',place);window.addEventListener('scroll',place,true);return()=>{window.removeEventListener('resize',place);window.removeEventListener('scroll',place,true);};
 },[active]);
 const enter=(event:PointerEvent<HTMLDivElement>)=>{const button=buttonFor(event.target);if(event.pointerType==='mouse'&&button&&button!==buttonFor(event.relatedTarget)&&group.current?.contains(button))show(button,warm.current?0:500);};
 const exit=(event:PointerEvent<HTMLDivElement>)=>{const button=buttonFor(event.target),next=buttonFor(event.relatedTarget);if(button&&button!==next&&button!==document.activeElement)leave();};
 const focus=(event:FocusEvent<HTMLDivElement>)=>{const button=buttonFor(event.target);if(button&&!pointerDown.current){clear(showTimer);clear(hideTimer);clear(graceTimer);warm.current=true;activeRef.current=button;setActive(button);}};
 return <><div ref={group} className="chat-main-tools" onPointerOver={enter} onPointerOut={exit} onFocus={focus} onBlur={event=>{if(buttonFor(event.target))leave();}} onPointerDown={event=>{pointerDown.current=true;hide();warm.current=false;const button=buttonFor(event.target);if(event.pointerType==='touch'&&button)show(button,500);}} onPointerUp={()=>{pointerDown.current=false;hide();}} onPointerCancel={()=>{pointerDown.current=false;hide();}} onClick={()=>{hide();warm.current=false;}}>{children}</div>
 {active&&createPortal(<div ref={tip} id={id} role="tooltip" className="chat-toolbar-tooltip" style={{left:position.left,top:position.top}} onPointerEnter={()=>{clear(hideTimer);clear(graceTimer);}} onPointerLeave={leave}>{active.dataset.chatTooltip}</div>,document.body)}</>;
}
