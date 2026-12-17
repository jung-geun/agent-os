import {useEffect,useRef,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api} from './api.ts';
import './next-input-suggestions.css';

/*
 * Next-input chips (server: next-input.ts). Shown above the chat input while the input is empty and no run is going; a chip puts its
 * text into the input (onPick) and never sends it. Tab in the empty input fills the first suggestion.
 */
export interface NextInputItem {text:string;kind:'next'|'verify'|'ask'}
export interface NextInputAnswer {items:NextInputItem[];model:string|null;generatedAt:string|null}
const kindLabel:Record<NextInputItem['kind'],string>={next:'다음 단계',verify:'확인',ask:'질문'};

/** Whether Tab in this element should fill the first suggestion: an empty text input or textarea, no modifier keys. */
export function tabFills(event:{key:string;shiftKey:boolean;altKey:boolean;ctrlKey:boolean;metaKey:boolean;isComposing?:boolean},target:{tagName?:string;value?:string}|null,visible:boolean):boolean{
 if(!visible||event.key!=='Tab'||event.shiftKey||event.altKey||event.ctrlKey||event.metaKey||event.isComposing)return false;
 return (target?.tagName==='TEXTAREA'||target?.tagName==='INPUT')&&(target.value??'')==='';
}

export function NextInputSuggestions({sessionId,busy,draft,onPick}:{sessionId:string|null|undefined;busy:boolean;draft:string;onPick:(text:string)=>void}){
 // A new answer: each time a run ends the suggestions are asked for again.
 const [round,setRound]=useState(0),was=useRef(busy);
 useEffect(()=>{if(was.current&&!busy)setRound(value=>value+1);was.current=busy;},[busy]);
 const empty=draft.trim()==='';
 const query=useQuery({queryKey:['next-input',sessionId,round],enabled:!!sessionId&&!busy,retry:false,staleTime:60_000,refetchOnWindowFocus:false,queryFn:()=>api<NextInputAnswer>('/api/native-agent/sessions/'+sessionId+'/suggestions')});
 const items=query.data?.items.slice(0,3)??[];
 const visible=!!sessionId&&!busy&&empty&&items.length>0;
 const pick=useRef(onPick);pick.current=onPick;
 const first=items[0]?.text;
 useEffect(()=>{
  if(!visible||!first)return;
  const listener=(event:KeyboardEvent)=>{if(!tabFills(event,event.target as HTMLInputElement|null,true))return;event.preventDefault();pick.current(first);};
  document.addEventListener('keydown',listener);
  return ()=>document.removeEventListener('keydown',listener);
 },[visible,first]);
 if(!visible)return null;
 return <div className="next-input" role="group" aria-label="다음 입력 추천">
  {items.map(item=><button key={item.text} type="button" className="next-input-chip" data-kind={item.kind} title={kindLabel[item.kind]+': '+item.text} onClick={()=>onPick(item.text)}><svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><path d="M8 1l1.6 4.4L14 7l-4.4 1.6L8 13l-1.6-4.4L2 7l4.4-1.6z"/></svg><span>{item.text}</span></button>)}
  <span className="next-input-hint"><kbd>Tab</kbd> 첫 추천 채우기</span>
 </div>;
}
