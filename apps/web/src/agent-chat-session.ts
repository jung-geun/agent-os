import {useCallback,useEffect,useReducer,useRef,useState} from 'react';
import type {NativeSession} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';
import {consoleHistoryReducer,ConsoleEvent,parseSessionDetail,unreadRunsKey} from './task-console-model.ts';
import {messageOf} from './agent-chat-settings.tsx';
import {parseColorSchemePreference,setColorSchemePreference,type ColorSchemePreference} from './color-scheme.ts';

/** The session with the title a `session.titled` event of its own conversation carries; any other event leaves it as it is. */
export function withTitle(session:NativeSession|null,event:ConsoleEvent):NativeSession|null{
 return session&&event.type==='session.titled'&&event.sessionId===session.id&&event.payload.title!==session.title?{...session,title:event.payload.title}:session;
}

/** A theme tool result seen live (apps/control/src/native-tools-openclaw/run-tools.ts themeResultLine): this browser's console theme follows it. */
export function themeFromEvent(event:ConsoleEvent):ColorSchemePreference|null{
 if(event.type!=='tool.result')return null;
 const payload=event.payload as {name?:unknown;isError?:unknown;summary?:unknown};
 if(payload.name!=='theme'||payload.isError===true||typeof payload.summary!=='string')return null;
 const mode=/^Console theme: (light|dark|system)\./.exec(payload.summary)?.[1];
 return mode?parseColorSchemePreference(mode):null;
}
function applyThemeResult(event:ConsoleEvent){const mode=themeFromEvent(event);if(mode)setColorSchemePreference(mode);}

export const liveLabels={off:'세션 없음',connecting:'연결 중',live:'실시간',lost:'연결 끊김'} as const;
/** How long a lost stream waits before it connects again by itself: 2 s, then longer, at most 30 s (the reader can still press 다시 연결). */
export const reconnectDelayMs=(tries:number)=>Math.min(30_000,2_000*2**Math.max(0,tries));

/** One conversation: loads its snapshot, then follows its event stream from the snapshot's last sequence number. */
export function useNativeSession(sessionId:string|null,onEvent:(event:ConsoleEvent)=>void){
 const [history,dispatch]=useReducer(consoleHistoryReducer,null);
 const [live,setLive]=useState<keyof typeof liveLabels>('off'),[error,setError]=useState(''),[attempt,setAttempt]=useState(0),[session,setSession]=useState<NativeSession|null>(null);
 const handler=useRef(onEvent),open=useRef(sessionId),retries=useRef(0);
 handler.current=onEvent;open.current=sessionId;
 const load=useCallback(async(id:string)=>{
  // An event type this web does not know yet is dropped, not a reason to fail the whole snapshot.
  const detail=parseSessionDetail(await api('/api/native-agent/sessions/'+encodeURIComponent(id)+'?waitReasons=1'));
  // A reload that returns after the reader moved to another session must not replace that session's history.
  if(open.current===id){dispatch({type:'snapshot',detail});setSession(detail.session);}
  return detail;
 },[]);
 useEffect(()=>{
  if(!sessionId){setLive('off');return;}
  let disposed=false,source:EventSource|undefined,timer:ReturnType<typeof setTimeout>|undefined,dropped=false;
  setLive('connecting');setError('');
  // A stream that ended for good (Control restarted, an update moved the work to another generation, the network went away) comes
  // back by itself with a fresh snapshot: a view left on its last state showed runs that had long ended as still waiting or working.
  const again=()=>{if(disposed||timer)return;timer=setTimeout(()=>{if(!disposed)setAttempt(value=>value+1);},reconnectDelayMs(retries.current++));};
  load(sessionId).then(detail=>{
   if(disposed)return;
   source=new EventSource('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/events?after='+detail.lastSeq);
   source.addEventListener('ready',()=>{
    setLive('live');retries.current=0;
    // Back after the browser connected again on its own: the snapshot is read again, so nothing that changed meanwhile is missed.
    if(dropped){dropped=false;void load(sessionId).catch(()=>undefined);}
   });
   source.addEventListener('native',message=>{
    if(!(message instanceof MessageEvent)||typeof message.data!=='string')return;
    try{
     const parsed=ConsoleEvent.safeParse(JSON.parse(message.data));
     if(!parsed.success)return;
     dispatch({type:'event',event:parsed.data});
     // The header shows the new title at once; the sidebar follows when its list is read again.
     setSession(current=>withTitle(current,parsed.data));
     handler.current(parsed.data);
     // The theme tool (OpenClaw parity): a live result switches this browser's console theme, like 설정 › 외형 › 테마.
     applyThemeResult(parsed.data);
    }catch{/* An unreadable frame is skipped; the next snapshot restores anything it carried. */}
   });
   source.onerror=()=>{
    if(disposed)return;
    dropped=true;
    const closed=source?.readyState===EventSource.CLOSED;
    setLive(closed?'lost':'connecting');
    if(closed)again();
   };
  }).catch(reason=>{if(!disposed){setError(messageOf(reason));setLive('lost');again();}});
  return ()=>{disposed=true;clearTimeout(timer);source?.close();};
 },[sessionId,attempt,load]);
 const shown=history&&history.sessionId===sessionId?history:null;
 // A run that only the stream has mentioned (a message sent from another window or Discord) has no prompt yet.
 // Keyed on which runs lack it, so a run that joins them while a reload is in flight asks for another one.
 const unread=unreadRunsKey(shown);
 useEffect(()=>{if(unread&&sessionId)void load(sessionId).catch(()=>undefined);},[unread,sessionId,load]);
 // The session as the server last described it: known before the sidebar list catches up, or when it is not listed at all.
 return {history:shown,session:session?.id===sessionId?session:null,live,error,reconnect:()=>{retries.current=0;setAttempt(value=>value+1);},load};
}
