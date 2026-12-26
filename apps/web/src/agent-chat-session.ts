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

export type OlderHistory={before:string|null;loading:boolean;error:string;load:(beforeCommit:()=>void)=>Promise<void>};

/** One conversation: load its recent page once, merge earlier pages, and resume the stream from what this client processed. */
export function useNativeSession(sessionId:string|null,onEvent:(event:ConsoleEvent)=>void){
 const [history,dispatch]=useReducer(consoleHistoryReducer,null);
 const [live,setLive]=useState<keyof typeof liveLabels>('off'),[error,setError]=useState(''),[attempt,setAttempt]=useState(0),[session,setSession]=useState<NativeSession|null>(null);
 const [olderState,setOlderState]=useState<{id:string;cursor:string;error:string}|null>(null);
 const handler=useRef(onEvent),retries=useRef(0);
 const open=useRef({id:sessionId,streamSeq:null as number|null,titleSeq:0,request:0,applied:0,older:null as string|null});
 if(open.current.id!==sessionId)open.current={id:sessionId,streamSeq:null,titleSeq:0,request:0,applied:0,older:null};
 handler.current=onEvent;
 const load=useCallback(async(id:string,include?:string[])=>{
  const view=open.current,request=++view.request;
  const detail=parseSessionDetail(await api('/api/native-agent/sessions/'+encodeURIComponent(id)+'?history=1&waitReasons=1'+(include?.length?'&include='+encodeURIComponent(include.join(',')):'')));
  // Older responses may fill gaps but must not replace current state or reset the stream watermark.
  if(open.current===view&&view.id===id){
   dispatch({type:'snapshot',detail});
   if(request>=view.applied){
    view.applied=request;
    setSession(current=>detail.lastSeq<view.titleSeq&&current?.id===id?{...detail.session,title:current.title}:detail.session);
   }
  }
  return detail;
 },[]);
 const shown=history&&history.sessionId===sessionId?history:null,before=shown?.page?.before??null;
 const loadOlder=useCallback(async(beforeCommit:()=>void)=>{
  const view=open.current,id=sessionId;
  if(!id||!before||view.id!==id||view.older)return;
  view.older=before;setOlderState({id,cursor:before,error:''});
  try{
   const detail=parseSessionDetail(await api('/api/native-agent/sessions/'+encodeURIComponent(id)+'?history=1&before='+encodeURIComponent(before)));
   if(detail.before===undefined)throw new Error('서버가 이전 메시지 페이지를 지원하지 않습니다.');
   if(open.current===view){beforeCommit();dispatch({type:'older',detail,requested:before});setOlderState(null);}
  }catch(reason){if(open.current===view)setOlderState({id,cursor:before,error:messageOf(reason)});}
  finally{view.older=null;}
 },[sessionId,before]);
 useEffect(()=>{dispatch({type:'reset'});retries.current=0;setOlderState(null);},[sessionId]);
 useEffect(()=>{
  if(!sessionId){setLive('off');return;}
  const view=open.current;
  let disposed=false,source:EventSource|undefined,timer:ReturnType<typeof setTimeout>|undefined;
  setLive('connecting');setError('');
  const again=()=>{if(disposed||timer)return;timer=setTimeout(()=>{if(!disposed)setAttempt(value=>value+1);},reconnectDelayMs(retries.current++));};
  load(sessionId).then(detail=>{
   if(disposed||open.current!==view)return;
   const paged=detail.before!==undefined;
   const after=paged?view.streamSeq??detail.lastSeq:detail.lastSeq;
   view.streamSeq=after;
   source=new EventSource('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/events?after='+after+(paged?'&history=1':''));
   source.addEventListener('ready',()=>{setLive('live');retries.current=0;});
   source.addEventListener('native',message=>{
    if(disposed||open.current!==view||!(message instanceof MessageEvent)||typeof message.data!=='string')return;
    try{
     const parsed=ConsoleEvent.safeParse(JSON.parse(message.data));
     if(!parsed.success||parsed.data.seq<=(view.streamSeq??0))return;
     view.streamSeq=parsed.data.seq;
     dispatch({type:'event',event:parsed.data});
     if(parsed.data.type==='session.titled'&&parsed.data.sessionId===sessionId&&parsed.data.seq>view.titleSeq){
      view.titleSeq=parsed.data.seq;setSession(current=>withTitle(current,parsed.data));
     }
     handler.current(parsed.data);
     applyThemeResult(parsed.data);
    }catch{/* Unreadable events may be from a newer generation. */}
   });
   source.onerror=()=>{
    if(disposed)return;
    // EventSource's automatic retry would replay from the original URL (these frames have no Last-Event-ID).
    source?.close();setLive('lost');again();
   };
  }).catch(reason=>{if(!disposed){setError(messageOf(reason));setLive('lost');again();}});
  return ()=>{disposed=true;clearTimeout(timer);source?.close();};
 },[sessionId,attempt,load]);
 const unread=unreadRunsKey(shown);
 useEffect(()=>{
  if(unread&&sessionId){const ids=unread.split(',');for(let at=0;at<ids.length;at+=64)void load(sessionId,ids.slice(at,at+64)).catch(()=>undefined);}
 },[unread,sessionId,load]);
 const older:OlderHistory|null=shown?.page?{before,loading:!!(olderState&&olderState.id===sessionId&&olderState.cursor===before&&!olderState.error),
  error:olderState&&olderState.id===sessionId&&olderState.cursor===before?olderState.error:'',load:loadOlder}:null;
 return {history:shown,older,session:session?.id===sessionId?session:null,live,error,reconnect:()=>{retries.current=0;setAttempt(value=>value+1);},load};
}
