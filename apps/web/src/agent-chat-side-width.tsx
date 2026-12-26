import {useEffect,useRef,useState,type KeyboardEvent,type PointerEvent,type RefObject} from 'react';

/**
 * The width of the chat's side panel beside the conversation. Without a choice it follows the chat (agent-chat.css --chat-side-w); the
 * line between them can be dragged or moved with the arrow keys, and the choice is kept in this browser. The style sheet holds the
 * limits too, so a kept width gives way when the window gets narrower and comes back when it is wide again.
 */
export const sideWidths={min:320,max:640,step:16,list:272,conversation:400} as const;
const key='agentos.chat.side-width';
export const clampSide=(value:number,chat:number)=>Math.round(Math.max(sideWidths.min,Math.min(value,sideWidths.max,chat-sideWidths.list-sideWidths.conversation)));
const read=():number|null=>{try{const value=Number(localStorage.getItem(key));return value>=sideWidths.min&&value<=sideWidths.max?value:null;}catch{return null;}};

export function useSideWidth(){
 const [width,setWidth]=useState<number|null>(read);
 return {width,keep:(value:number|null)=>{setWidth(value);try{if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,String(value));}catch{/* private mode: kept for this view */}}};
}

/** The line between the conversation and the panel: a separator that can be dragged, moved with ← → Home End, and reset with a double click. */
export function SideSeparator({panel,onWidth}:{panel:RefObject<HTMLElement|null>;onWidth:(width:number|null)=>void}){
 const drag=useRef<{x:number;width:number}|null>(null),line=useRef<HTMLDivElement>(null);
 const chat=()=>panel.current?.parentElement?.clientWidth??0,now=()=>panel.current?.getBoundingClientRect().width??sideWidths.min;
 // The width is the style sheet's (it follows the window): what the separator says is read from the panel whenever that changes.
 useEffect(()=>{
  const side=panel.current;if(!side)return;
  const observer=new ResizeObserver(()=>{const node=line.current;if(!node)return;node.setAttribute('aria-valuenow',String(Math.round(now())));node.setAttribute('aria-valuemax',String(clampSide(sideWidths.max,chat())));});
  observer.observe(side);return ()=>observer.disconnect();
 },[]);
 const move=(width:number)=>onWidth(clampSide(width,chat()));
 const keys=(event:KeyboardEvent)=>{
  const to={ArrowLeft:now()+sideWidths.step,ArrowRight:now()-sideWidths.step,Home:sideWidths.min,End:sideWidths.max}[event.key];
  if(to===undefined)return;
  event.preventDefault();move(to);
 };
 const end=(event:PointerEvent)=>{drag.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);};
 return <div ref={line} className="chat-side-separator" role="separator" aria-orientation="vertical" aria-label="사이드 패널 너비" aria-controls="chat-side-panel" aria-valuemin={sideWidths.min} aria-valuemax={sideWidths.max} aria-valuenow={sideWidths.min} tabIndex={0} title="끌어서 너비 조절 · 두 번 누르면 기본 너비"
  onKeyDown={keys} onDoubleClick={()=>onWidth(null)}
  onPointerDown={event=>{if(event.button!==0)return;event.preventDefault();event.currentTarget.focus({preventScroll:true});event.currentTarget.setPointerCapture(event.pointerId);drag.current={x:event.clientX,width:now()};}}
  onPointerMove={event=>{const from=drag.current;if(from&&event.clientX!==from.x)move(from.width+from.x-event.clientX);}} onPointerUp={end} onPointerCancel={end}/>;
}
