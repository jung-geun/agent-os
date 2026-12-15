import {useCallback,useEffect,useReducer,useRef,useState} from 'react';
import type {NativeSession} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';
import {consoleHistoryReducer,ConsoleEvent,parseSessionDetail,unreadRunsKey} from './task-console-model.ts';
import {messageOf} from './agent-chat-settings.tsx';

/** The session with the title a `session.titled` event of its own conversation carries; any other event leaves it as it is. */
export function withTitle(session:NativeSession|null,event:ConsoleEvent):NativeSession|null{
 return session&&event.type==='session.titled'&&event.sessionId===session.id&&event.payload.title!==session.title?{...session,title:event.payload.title}:session;
}

export const liveLabels={off:'세션 없음',connecting:'연결 중',live:'실시간',lost:'연결 끊김'} as const;

/** One conversation: loads its snapshot, then follows its event stream from the snapshot's last sequence number. */
export function useNativeSession(sessionId:string|null,onEvent:(event:ConsoleEvent)=>void){
 const [history,dispatch]=useReducer(consoleHistoryReducer,null);
 const [live,setLive]=useState<keyof typeof liveLabels>('off'),[error,setError]=useState(''),[attempt,setAttempt]=useState(0),[session,setSession]=useState<NativeSession|null>(null);
 const handler=useRef(onEvent),open=useRef(sessionId);
 handler.current=onEvent;open.current=sessionId;
 const load=useCallback(async(id:string)=>{
  // An event type this web does not know yet is dropped, not a reason to fail the whole snapshot.
  const detail=parseSessionDetail(await api('/api/native-agent/sessions/'+encodeURIComponent(id)));
  // A reload that returns after the reader moved to another session must not replace that session's history.
  if(open.current===id){dispatch({type:'snapshot',detail});setSession(detail.session);}
  return detail;
 },[]);
 useEffect(()=>{
  if(!sessionId){setLive('off');return;}
  let disposed=false,source:EventSource|undefined;
  setLive('connecting');setError('');
  load(sessionId).then(detail=>{
   if(disposed)return;
   source=new EventSource('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/events?after='+detail.lastSeq);
   source.addEventListener('ready',()=>setLive('live'));
   source.addEventListener('native',message=>{
    if(!(message instanceof MessageEvent)||typeof message.data!=='string')return;
    try{
     const parsed=ConsoleEvent.safeParse(JSON.parse(message.data));
     if(!parsed.success)return;
     dispatch({type:'event',event:parsed.data});
     // The header shows the new title at once; the sidebar follows when its list is read again.
     setSession(current=>withTitle(current,parsed.data));
     handler.current(parsed.data);
    }catch{/* An unreadable frame is skipped; the next snapshot restores anything it carried. */}
   });
   source.onerror=()=>{if(!disposed)setLive(source?.readyState===EventSource.CLOSED?'lost':'connecting');};
  }).catch(reason=>{if(!disposed){setError(messageOf(reason));setLive('lost');}});
  return ()=>{disposed=true;source?.close();};
 },[sessionId,attempt,load]);
 const shown=history&&history.sessionId===sessionId?history:null;
 // A run that only the stream has mentioned (a message sent from another window or Discord) has no prompt yet.
 // Keyed on which runs lack it, so a run that joins them while a reload is in flight asks for another one.
 const unread=unreadRunsKey(shown);
 useEffect(()=>{if(unread&&sessionId)void load(sessionId).catch(()=>undefined);},[unread,sessionId,load]);
 // The session as the server last described it: known before the sidebar list catches up, or when it is not listed at all.
 return {history:shown,session:session?.id===sessionId?session:null,live,error,reconnect:()=>setAttempt(value=>value+1),load};
}
