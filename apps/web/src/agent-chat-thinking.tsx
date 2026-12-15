import {useId,useState,useSyncExternalStore} from 'react';
import {thinkingHidden} from '@agent-os/contracts/native-activity';
import type {ThinkingStep} from './task-console-model.ts';

/**
 * The agent's reasoning in the conversation: a muted "💭 생각" block in the 작업 내역 timeline. The newest one of a running reply is
 * open and grows as it streams; older ones fold to their first line with "더 보기". Whether reasoning is shown at all is the
 * "생각 표시" switch (side panel → 세션 → 설정), kept in this browser (default on).
 */
const key='agentos.chat.showThinking';
const listeners=new Set<()=>void>();
function read(){try{return localStorage.getItem(key)!=='off';}catch{return true;}}
function subscribe(listener:()=>void){
 listeners.add(listener);
 // Another tab of the desktop changed it.
 const storage=(event:StorageEvent)=>{if(event.key===key)listener();};
 window.addEventListener('storage',storage);
 return ()=>{listeners.delete(listener);window.removeEventListener('storage',storage);};
}
export function setShowThinking(value:boolean){
 try{localStorage.setItem(key,value?'on':'off');}catch{/* private mode: this view only */}
 for(const listener of listeners)listener();
}
export const useShowThinking=()=>useSyncExternalStore(subscribe,read,()=>true);

const firstLine=(text:string)=>text.split('\n').map(line=>line.replace(/[*_`#>]+/g,'').trim()).find(Boolean)??'';
export function ThinkingBlock({step,expanded}:{step:ThinkingStep;expanded:boolean}){
 const [choice,setChoice]=useState<boolean>(),open=choice??expanded,id=useId(),text=step.text.trim();
 if(step.hidden)return <li className="chat-think" data-hidden="true">
  <span className="chat-think-head"><span aria-hidden="true">💭</span><strong>생각</strong><span className="chat-think-first">{thinkingHidden}</span></span>
 </li>;
 return <li className="chat-think" data-live={step.live||undefined} data-open={open||undefined}>
  <span className="chat-think-head">
   <span aria-hidden="true">💭</span><strong>생각</strong>{step.live&&<><i className="chat-dot" aria-hidden="true"/><span className="chat-sr">(생각하는 중)</span></>}
   {!open&&<span className="chat-think-first">{firstLine(text)}</span>}
   <button type="button" className="chat-link-button chat-think-toggle" aria-expanded={open} aria-controls={open?id:undefined} onClick={()=>setChoice(!open)}>{open?'접기':'더 보기'}</button>
  </span>
  {open&&<div id={id} className="chat-think-body" tabIndex={0} role="region" aria-label="에이전트의 생각">{text}</div>}
 </li>;
}
