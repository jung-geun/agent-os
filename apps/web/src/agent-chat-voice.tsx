import {useMainVoice} from './voice-call.tsx';
import {useCallback,useEffect,useRef,useState,useSyncExternalStore,type ReactNode} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import type {NativeAttachment} from '@agent-os/contracts/native-agent';
import {api,ApiError} from './api.ts';
import './agent-chat-voice.css';

/*
 * Voice in the web chat: a microphone button in the composer (records with MediaRecorder as webm/opus and attaches the recording like a file),
 * a transcript under the owner's voice messages, the "음성으로 답하기" switch of a conversation with the player of the spoken answer, and
 * the voice settings. The server does the transcribing and the speaking (native-voice.ts); nothing here ever sees an API key.
 */

/** A recording stops by itself at the length the server accepts (10 minutes). */
export const recordingLimitSeconds=600;
const mmss=(seconds:number)=>String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');
export const clock=mmss;
const preferred=['audio/webm;codecs=opus','audio/webm','audio/ogg;codecs=opus','audio/mp4'];

export type Recorder=ReturnType<typeof useRecorder>;
/** Records the microphone. `onFile` gets the finished recording as a File (cancelled ones are dropped). */
export function useRecorder(onFile:(file:File)=>void){
 const [state,setState]=useState<'idle'|'starting'|'recording'>('idle'),[seconds,setSeconds]=useState(0),[error,setError]=useState('');
 const media=useRef<MediaRecorder|null>(null),stream=useRef<MediaStream|null>(null),chunks=useRef<Blob[]>([]),discard=useRef(false),timer=useRef<ReturnType<typeof setInterval>|null>(null),begun=useRef(0);
 const callback=useRef(onFile);callback.current=onFile;
 const release=useCallback(()=>{
  if(timer.current){clearInterval(timer.current);timer.current=null;}
  stream.current?.getTracks().forEach(track=>track.stop());stream.current=null;media.current=null;
 },[]);
 const supported=typeof navigator!=='undefined'&&!!navigator.mediaDevices?.getUserMedia&&typeof MediaRecorder!=='undefined';
 const start=useCallback(async()=>{
  if(state!=='idle')return;
  setError('');
  if(!supported){setError('이 브라우저는 마이크 녹음을 지원하지 않습니다.');return;}
  setState('starting');
  try{
   const audio=await navigator.mediaDevices.getUserMedia({audio:true});
   stream.current=audio;chunks.current=[];discard.current=false;
   const type=preferred.find(item=>typeof MediaRecorder.isTypeSupported!=='function'||MediaRecorder.isTypeSupported(item));
   const recorder=new MediaRecorder(audio,type?{mimeType:type}:undefined);
   media.current=recorder;
   recorder.ondataavailable=event=>{if(event.data&&event.data.size>0)chunks.current.push(event.data);};
   recorder.onerror=()=>{setError('녹음 중 오류가 발생했습니다.');discard.current=true;try{recorder.stop();}catch{release();setState('idle');}};
   recorder.onstop=()=>{
    const kept=discard.current?[]:chunks.current,mime=recorder.mimeType||type||'audio/webm';
    release();setState('idle');setSeconds(0);
    if(!kept.length)return;
    const extension=mime.includes('ogg')?'ogg':mime.includes('mp4')?'m4a':'webm';
    callback.current(new File(kept,'voice-'+new Date().toISOString().replace(/[:.]/g,'-').slice(0,19)+'.'+extension,{type:mime.split(';')[0]}));
   };
   recorder.start(1000);
   begun.current=Date.now();setSeconds(0);setState('recording');
   timer.current=setInterval(()=>{
    const elapsed=Math.floor((Date.now()-begun.current)/1000);
    setSeconds(elapsed);
    if(elapsed>=recordingLimitSeconds&&media.current?.state==='recording')media.current.stop();
   },250);
  }catch(reason){
   release();setState('idle');
   setError(reason instanceof DOMException&&reason.name==='NotAllowedError'?'마이크 사용이 허용되지 않았습니다. 브라우저의 마이크 권한을 확인하세요.':reason instanceof DOMException&&reason.name==='NotFoundError'?'사용할 수 있는 마이크가 없습니다.':'마이크를 시작하지 못했습니다.');
  }
 },[state,supported,release]);
 const stop=useCallback(()=>{if(media.current?.state==='recording'){discard.current=false;media.current.stop();}},[]);
 const cancel=useCallback(()=>{if(media.current?.state==='recording'){discard.current=true;media.current.stop();}},[]);
 // Leaving the page never leaves the microphone on.
 useEffect(()=>()=>{discard.current=true;try{if(media.current?.state==='recording')media.current.stop();}catch{/* already stopped */}release();},[release]);
 return {state,seconds,error,supported,start,stop,cancel,clearError:()=>setError('')};
}

/** The microphone button: icon only, or with its words in the voice menu (`labelled`; `onAction` runs after a press). */
export function MicButton({recorder,disabled,labelled=false,onAction}:{recorder:Recorder;disabled:boolean;labelled?:boolean;onAction?:()=>void}){
 const recording=recorder.state==='recording',text=recording?'녹음 끝내고 첨부':'음성 녹음';
 return <button type="button" className={'chat-voice-button chat-mic'+(labelled?' chat-voice-menu-item':'')} data-recording={recording||undefined} aria-pressed={recording} disabled={disabled||recorder.state==='starting'}
  aria-label={text} title={recording?'녹음 끝내고 첨부':'음성 메시지 녹음 (받아쓰기해서 에이전트에게 전달됩니다)'} onClick={()=>{if(recording)recorder.stop();else void recorder.start();onAction?.();}}>
  <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><rect x="7" y="2.5" width="6" height="10" rx="3" fill="none" stroke="currentColor" strokeWidth="1.6"/><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg>
  {labelled&&<span aria-hidden="true">{recording?'녹음 끝내고 첨부':'음성 메시지 녹음'}<small>받아쓰기해서 첨부</small></span>}
 </button>;
}

/** The bar shown while recording: a dot, the timer, cancel and finish; also the microphone error. */
export function RecordingBar({recorder}:{recorder:Recorder}){
 if(recorder.state!=='recording')return recorder.error?<p role="alert" className="chat-error chat-voice-error">{recorder.error} <button type="button" className="chat-link-button" onClick={recorder.clearError}>닫기</button></p>:null;
 return <div className="chat-voice-bar" role="group" aria-label="음성 녹음 중">
  <i className="chat-voice-dot" aria-hidden="true"/>
  <span className="chat-voice-time" role="timer" aria-label={'녹음 시간 '+mmss(recorder.seconds)}>{mmss(recorder.seconds)}</span>
  <span className="chat-voice-hint">녹음 중 · 최대 {recordingLimitSeconds/60}분</span>
  <button type="button" className="chat-voice-cancel" onClick={recorder.cancel}>취소</button>
  <button type="button" className="chat-voice-done" onClick={recorder.stop}>완료</button>
 </div>;
}

const ConversationVoice=z.object({enabled:z.boolean(),backend:z.enum(['openai','macos']).nullable()});
type ConversationVoice=z.infer<typeof ConversationVoice>;
/*
 * Whether answers of a conversation are spoken, shared by the switch and the answers. A small store of its own instead of react-query:
 * the message view renders without a query client in its tests and must stay usable there.
 */
const conversations=new Map<string,ConversationVoice>(),asked=new Set<string>(),listeners=new Set<()=>void>();
const publish=(sessionId:string,value:ConversationVoice)=>{conversations.set(sessionId,value);for(const listener of listeners)listener();};
const subscribe=(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener);};};
export function useConversationVoice(sessionId:string|null){
 const data=useSyncExternalStore(subscribe,()=>sessionId?conversations.get(sessionId):undefined,()=>undefined);
 useEffect(()=>{
  if(!sessionId||conversations.has(sessionId)||asked.has(sessionId))return;
  asked.add(sessionId);
  api('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/voice').then(value=>{publish(sessionId,ConversationVoice.parse(value));},()=>{/* shown as off */}).finally(()=>{asked.delete(sessionId);});
 },[sessionId]);
 return {data};
}

/** The "음성으로 답하기" switch of a conversation as state: on/off, the request in flight, the last error and the toggle itself. */
export function useVoiceReply(sessionId:string|null){
 const voice=useConversationVoice(sessionId),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const on=voice.data?.enabled===true;
 async function toggle(){
  if(!sessionId||busy)return;
  setBusy(true);setError('');
  try{
   const next=ConversationVoice.parse(await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/voice',{enabled:!on},'PUT'));
   publish(sessionId,next);
   if(next.enabled&&!next.backend)setError('음성 답변 백엔드가 설정되어 있지 않습니다. 설정의 음성 항목에서 정하세요.');
  }catch(reason){setError(reason instanceof Error?reason.message:'바꾸지 못했습니다.');}
  finally{setBusy(false);}
 }
 return {on,busy,error,toggle,available:sessionId!==null};
}

/** "음성으로 답하기": the switch of the conversation (the composer's + menu has its own row for it; see composer-plus-menu.tsx). */
export function VoiceToggle({sessionId,labelled=false}:{sessionId:string|null;/** With its words, in the voice menu. */labelled?:boolean}){
 const {on,busy,error,toggle}=useVoiceReply(sessionId);
 return <>
  <button type="button" className={'chat-voice-button chat-voice-toggle'+(labelled?' chat-voice-menu-item':'')} aria-pressed={on} data-on={on||undefined} disabled={!sessionId||busy}
   aria-label="음성으로 답하기" title={sessionId?(on?'음성으로 답하기 켜짐 — 눌러서 끄기':'음성으로 답하기 (답변을 소리로도 만듭니다)'):'대화를 시작하면 음성 답변을 켤 수 있습니다'} onClick={()=>void toggle()}>
   <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M3.5 8v4h3l4 3.5v-11L6.5 8z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>{on?<path d="M13.5 7a4 4 0 0 1 0 6M15.5 5a7 7 0 0 1 0 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>:<path d="M13.5 8l4 4M17.5 8l-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>}</svg>
   {labelled&&<span aria-hidden="true">음성으로 답하기<small>{sessionId?(on?'켜짐 · 답을 소리로도 만듭니다':'꺼짐'):'대화를 시작한 뒤 켤 수 있습니다'}</small></span>}
  </button>
  {error&&<span className={labelled?'chat-voice-menu-error':'chat-sr-only'} role="status">{error}</span>}
 </>;
}

const Spoken=z.object({state:z.enum(['ready','failed','skipped','none']),note:z.string().optional()});
type SpokenState={state:'pending'}|{state:'error';message:string}|{state:z.infer<typeof Spoken>['state'];note?:string};
/**
 * The spoken version of a finished answer: a player when it exists. The newest answer of a conversation with voice on is made when it is
 * first seen (right after the text, never before it); older answers only show audio that already exists. A failure is a small note.
 */
export function SpokenAnswer({runId,sessionId,newest,finishedAt}:{runId:string;sessionId:string;newest:boolean;finishedAt:string|null}){
 const call=useMainVoice(),voice=useConversationVoice(sessionId),on=voice.data?.enabled===true&&!(call?.active&&call.mainId===sessionId);
 const recent=finishedAt!==null&&Date.now()-Date.parse(finishedAt)<5*60_000,create=newest&&recent;
 const [spoken,setSpoken]=useState<SpokenState>({state:'pending'});
 useEffect(()=>{
  if(!on)return;
  let live=true;
  setSpoken({state:'pending'});
  api('/api/native-agent/runs/'+encodeURIComponent(runId)+'/speech',{create}).then(
   value=>{if(live)setSpoken(Spoken.parse(value));},
   reason=>{if(live)setSpoken({state:'error',message:reason instanceof ApiError?reason.message:'음성 답변을 만들지 못했습니다.'});},
  );
  return ()=>{live=false;};
 },[on,runId,create]);
 if(!on)return null;
 if(spoken.state==='pending')return create?<p className="chat-voice-note" role="status">🔊 음성으로 만드는 중…</p>:null;
 if(spoken.state==='error')return <p className="chat-voice-note">🔇 {spoken.message}</p>;
 if(spoken.state==='failed')return <p className="chat-voice-note">🔇 {spoken.note??'음성 답변을 만들지 못했습니다.'}</p>;
 if(spoken.state!=='ready')return null;
 return <audio className="chat-voice-player" controls preload="none" src={'/api/native-agent/runs/'+encodeURIComponent(runId)+'/speech'} aria-label="답변 음성"/>;
}

const voiceLine=/^🎤 음성 메시지(?: \((\d+)초\))?: ([\s\S]*)$/;
/**
 * The text of a message that carried voice messages: what was typed, and for each voice message its player and transcript ("받아쓰기").
 * Without audio attachments (a transcript quoted by hand) the text is shown as it is.
 */
export function OwnerText({prompt,attachments}:{prompt:string;attachments:readonly NativeAttachment[]|undefined}):ReactNode{
 const audio=(attachments??[]).filter(item=>item.mimeType.startsWith('audio/'));
 if(!audio.length)return <p className="chat-owner-text">{prompt}</p>;
 const parts=prompt.split('\n\n'),typed:string[]=[],voices:{seconds:string|undefined;text:string}[]=[];
 for(const part of parts){const match=voiceLine.exec(part);if(match)voices.push({seconds:match[1],text:match[2]!});else typed.push(part);}
 const failed=voices.length===0;
 return <>
  {typed.length>0&&<p className="chat-owner-text">{typed.join('\n\n')}</p>}
  {audio.map((item,index)=><figure className="chat-voice-message" key={item.id}>
   <audio controls preload="none" src={'/api/native-agent/attachments/'+encodeURIComponent(item.id)} aria-label={'음성 메시지 '+item.name}/>
   {!failed&&voices[index]&&<figcaption><strong>🎤 받아쓰기{voices[index]!.seconds?' · '+voices[index]!.seconds+'초':''}</strong><span className="chat-voice-transcript">{voices[index]!.text}</span></figcaption>}
  </figure>)}
 </>;
}

const VoiceStatus=z.object({
 settings:z.object({stt:z.string(),tts:z.string(),voice:z.string()}),
 stt:z.array(z.string()),tts:z.object({openai:z.boolean(),macos:z.boolean()}),openAiVoices:z.array(z.string()),
});
const sttLabels:Record<string,string>={auto:'자동 (OpenAI → Gemini → 로컬 whisper)',off:'끄기',openai:'OpenAI',gemini:'Gemini',local:'로컬 whisper'};
const ttsLabels:Record<string,string>={off:'끄기',openai:'OpenAI',macos:'macOS 음성 (Linux: espeak-ng/piper)'};
/** The voice settings of the settings panel: speech recognition, spoken answers and the voice. Keys are never shown. */
export function VoicePanel(){
 const cache=useQueryClient(),status=useQuery({queryKey:['native-agent','voice-settings'],retry:false,refetchOnWindowFocus:false,queryFn:async()=>VoiceStatus.parse(await api('/api/native-agent/voice'))});
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),data=status.data;
 const [name,setName]=useState('');
 useEffect(()=>{if(data)setName(data.settings.voice);},[data?.settings.voice]);
 async function save(patch:Record<string,string>){
  setBusy(true);setError('');
  try{cache.setQueryData(['native-agent','voice-settings'],VoiceStatus.parse(await api('/api/native-agent/voice',patch,'PUT')));}
  catch(reason){setError(reason instanceof Error?reason.message:'저장하지 못했습니다.');}
  finally{setBusy(false);}
 }
 return <details className="chat-panel">
  <summary>음성{data&&' · 인식 '+(sttLabels[data.settings.stt]?.split(' ')[0]??data.settings.stt)+' · 답변 '+(ttsLabels[data.settings.tts]??data.settings.tts)}</summary>
  {status.error&&<p role="alert" className="error">음성 설정을 불러오지 못했습니다.</p>}
  {data&&<div className="chat-voice-settings">
   <label>음성 인식(받아쓰기)
    <select value={data.settings.stt} disabled={busy} onChange={event=>void save({stt:event.target.value})}>
     {Object.entries(sttLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
    </select></label>
   <p className="muted">쓸 수 있는 백엔드: {data.stt.length?data.stt.map(item=>sttLabels[item]??item).join(', '):'없음 — OpenAI 또는 Gemini API 키 연결(구독 로그인 제외)을 추가하거나 로컬 whisper를 설치하세요.'}</p>
   <label>음성 답변
    <select value={data.settings.tts} disabled={busy} onChange={event=>void save({tts:event.target.value})}>
     {Object.entries(ttsLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
    </select></label>
   <p className="muted">OpenAI {data.tts.openai?'사용 가능':'API 키 없음'} · 시스템 음성(macOS say · Linux espeak-ng/piper) {data.tts.macos?'사용 가능':'사용 불가'}. 대화마다 입력창 음성 메뉴의 "음성으로 답하기"(Discord는 /voice on)로 켜야 음성이 만들어집니다.</p>
   <label>목소리 이름
    <input list="chat-voice-names" value={name} maxLength={60} disabled={busy} placeholder="비우면 기본" onChange={event=>setName(event.target.value)} onBlur={()=>{if(name!==data.settings.voice)void save({voice:name});}}/>
    <datalist id="chat-voice-names">{data.openAiVoices.map(item=><option key={item} value={item}/>)}</datalist></label>
  </div>}
  {error&&<p role="alert" className="error">{error}</p>}
 </details>;
}
