import {createContext,useContext,useCallback,useEffect,useRef,useState} from 'react';
import {VoiceCallTimings,VoiceLiveStatus,type VoiceCallTurn} from '@agent-os/contracts/voice-live';
import {api} from './api.ts';
import {browserSpeechSupport,isChromium,microphoneError,Speaker} from './voice-live-audio.ts';
import {createEngine,type LiveEngine,type LiveState} from './voice-live-engines.ts';
import {callEngine,callEngineNames,callMedian,deviceOptions,insecureNote,pickDevice,readDeviceChoice,speechLanguage,turnChanges,type DeviceInfo} from './voice-live-model.ts';
import './voice-call.css';

/*
 * The composer's voice call: the round button of an empty composer starts it at once (its settings are in the + menu) and it runs like a phone call — listening all the
 * time, sending what was said when the speaker stops (voice activity detection), reading the answer aloud, listening again; speaking over
 * the answer stops it (barge-in). It uses the engine saved in the live settings (voice-live-engines.ts): the pipeline (speech to text →
 * this conversation's agent → speech, any model, Claude subscriptions included), OpenAI Realtime or Gemini Live (API keys; the server
 * mints a short-lived credential). Every request reaches the conversation's agent through /voice/live/turn and is recorded in the chat.
 */

export type CallPhase=LiveState|'idle';
export const callLabels:Record<CallPhase,string>={idle:'',connecting:'연결 중…',listening:'듣는 중',hearing:'듣는 중',thinking:'생각 중',working:'작업 중',speaking:'말하는 중'};
export interface CallCaption {who:'user'|'ai';text:string;open:boolean}
/** The newest caption only (the whole conversation is in the chat): a delta adds to the open one of the same speaker. */
export function nextCaption(before:CallCaption|null,who:'user'|'ai',text:string,how:'delta'|'final'):CallCaption|null{
 const open=before?.who===who&&before.open;
 if(how==='delta')return open?{...before,text:before.text+text}:text.trim()?{who,text,open:true}:before;
 if(open)return {...before,text:text.trim()?text:before.text,open:false};
 return text.trim()?{who,text,open:false}:before;
}
const typing=(target:EventTarget|null)=>target instanceof HTMLElement&&(target.isContentEditable||['INPUT','TEXTAREA','SELECT'].includes(target.tagName));

export type VoiceCall=ReturnType<typeof useVoiceCall>;
export const MainVoiceContext=createContext<VoiceCall|null>(null);
export const useMainVoice=()=>useContext(MainVoiceContext);
export function useVoiceCall({onSession}:{sessionId?:string|null;onSession:(id:string)=>void}){
 const [phase,setPhase]=useState<CallPhase>('idle'),[error,setError]=useState(''),[note,setNote]=useState(''),[muted,setMuted]=useState(false);
 const [agent,setAgent]=useState<string|null>(null),[caption,setCaption]=useState<CallCaption|null>(null),[pushToTalk,setPushToTalk]=useState(false),[talking,setTalking]=useState(false);
 const [mainId,setMainId]=useState<string|null>(null),[turns,setTurns]=useState<VoiceCallTurn[]>([]);
 const recording=useRef<{id:string;turns:Map<number,VoiceCallTurn>}|null>(null);
 const engine=useRef<LiveEngine|null>(null),speaker=useRef<Speaker|null>(null),own=useRef<string|null>(null),starting=useRef(false),generation=useRef(0);
 const callback=useRef(onSession);callback.current=onSession;
 const end=useCallback(()=>{
  generation.current++;engine.current?.stop();engine.current=null;speaker.current?.close();speaker.current=null;starting.current=false;
  const report=recording.current;recording.current=null;
  if(report?.turns.size)void api('/api/native-agent/voice/live/timing',{id:report.id,turns:[...report.turns.values()].slice(-100)}).catch(()=>undefined);
  setPhase('idle');setAgent(null);setMuted(false);setTalking(false);setCaption(null);
 },[]);
 // Leaving never leaves the microphone on.
 useEffect(()=>()=>{engine.current?.stop();engine.current=null;speaker.current?.close();speaker.current=null;},[]);
 const start=useCallback(async()=>{
  if(engine.current||starting.current)return;
  const attempt=++generation.current;starting.current=true;setError('');setNote('');setCaption(null);setMuted(false);
  const insecure=insecureNote(window.isSecureContext,location.hostname);
  if(insecure){starting.current=false;setError(insecure);return;}
  setPhase('connecting');
  const fail=(message:string)=>{if(generation.current===attempt){end();setError(message);}};
  let status:VoiceLiveStatus;
  let id:string;
  try{const [value,main]=await Promise.all([api('/api/native-agent/voice/live'),api<{id:string}>('/api/native-agent/voice/live/main',{})]);status=VoiceLiveStatus.parse(value);id=main.id;}
  catch(reason){fail(reason instanceof Error?reason.message:'음성 대화 설정을 불러오지 못했습니다.');return;}
  if(!starting.current||generation.current!==attempt)return;
  const choice=callEngine(status,browserSpeechSupport(),isChromium());
  if(!choice.engine){fail(choice.note??'음성 대화를 시작할 수 없습니다.');return;}
  if(choice.note)setNote(choice.note);
  own.current=id;setMainId(id);callback.current(id);setTurns([]);
  const callId=crypto.randomUUID();recording.current={id:callId,turns:new Map()};
  // The microphone and speaker picked in the voice settings, when they are still there.
  let devices:DeviceInfo[]=[];
  try{devices=(await navigator.mediaDevices.enumerateDevices()).map(item=>({deviceId:item.deviceId,kind:item.kind,label:item.label,groupId:item.groupId}));}catch{/* the defaults */}
  const storage=typeof localStorage==='undefined'?null:localStorage;
  const input=pickDevice(deviceOptions(devices,'audioinput').options,readDeviceChoice(storage,'audioinput'))||'default';
  const output=pickDevice(deviceOptions(devices,'audiooutput').options,readDeviceChoice(storage,'audiooutput'))||'default';
  if(generation.current!==attempt)return;
  const out=new Speaker();speaker.current=out;void out.setSink(output);
  const settings={...status.settings,engine:choice.engine,earlyStart:false};
  setPushToTalk(settings.pushToTalk);
  const created=createEngine(choice.engine,{callId,deviceId:input,speaker:out,settings,plan:choice.plan,language:speechLanguage(settings.language,document.documentElement.lang,navigator.language),hooks:{
   state:value=>{if(engine.current===created)setPhase(value);},
   caption:(who,text,how)=>{if(engine.current===created)setCaption(before=>nextCaption(before,who,text,how));},
   agent:value=>{if(engine.current===created)setAgent(value);},
   error:value=>{if(engine.current===created)setError(value);},
   session:id=>{own.current=id;callback.current(id);},
   sessionId:()=>own.current,
   notice:text=>{if(engine.current===created)setNote(text);},
   turn:(n,turn)=>{const report=recording.current;if(report?.id===callId){report.turns.set(n,turn);setTurns([...report.turns.values()]);}},
  }});
  if(!starting.current){out.close();return;}
  engine.current=created;starting.current=false;
  try{await created.start();}
  catch(reason){if(engine.current===created)fail(reason instanceof DOMException?microphoneError(reason):reason instanceof Error?reason.message:'음성 대화를 시작하지 못했습니다.');}
 },[end]);
 const toggleMute=useCallback(()=>{setMuted(value=>{const next=!value;engine.current?.setMuted(next);return next;});},[]);
 const talk=useCallback((down:boolean)=>{setTalking(down);engine.current?.setTalking(down);},[]);
 const level=useCallback(()=>engine.current?.level()??0,[]);
 const active=phase!=='idle';
 // During a call: M mutes, Space is push-to-talk when that is on (never while typing in a field).
 const keys=useRef({active,pushToTalk,toggleMute,talk});keys.current={active,pushToTalk,toggleMute,talk};
 useEffect(()=>{
  if(!active)return;
  const down=(event:KeyboardEvent)=>{
   const state=keys.current;
   if(typing(event.target)||event.metaKey||event.ctrlKey||event.altKey)return;
   if(event.code==='Space'&&state.pushToTalk&&!(event.target instanceof HTMLButtonElement)){event.preventDefault();if(!event.repeat)state.talk(true);}
   else if(event.key==='m'||event.key==='M'){event.preventDefault();state.toggleMute();}
  };
  const up=(event:KeyboardEvent)=>{if(event.code==='Space'&&keys.current.pushToTalk){if(!typing(event.target)&&!(event.target instanceof HTMLButtonElement))event.preventDefault();keys.current.talk(false);}};
  const blur=()=>keys.current.talk(false);
  window.addEventListener('keydown',down);window.addEventListener('keyup',up);window.addEventListener('blur',blur);
  return ()=>{window.removeEventListener('keydown',down);window.removeEventListener('keyup',up);window.removeEventListener('blur',blur);};
 },[active]);
 return {phase,active,error,note,muted,agent,caption,pushToTalk,talking,mainId,turns,start,end,toggleMute,talk,level,clearError:()=>{setError('');setNote('');}};
}

const bars=13;
/** The microphone level as moving bars (newest on the right); while the assistant speaks they move on their own. */
function Wave({level,phase}:{level:()=>number;phase:CallPhase}){
 const [heights,setHeights]=useState<number[]>(()=>Array.from({length:bars},()=>0));
 useEffect(()=>{
  const timer=setInterval(()=>setHeights(list=>[...list.slice(1),Math.min(1,level()*7)]),90);
  return ()=>clearInterval(timer);
 },[level]);
 return <span className="chat-call-wave" aria-hidden="true" data-state={phase}>{heights.map((value,index)=><i key={index} style={{height:Math.round(3+value*19)+'px'}}/>)}</span>;
}

/** The composer while a call is on: what is happening, the level, the newest words, mute and the red end button. */
export function VoiceCallDetails({call}:{call:VoiceCall}){
 return <details className="chat-call-details"><summary>통화 상세</summary><VoiceTurns turns={call.turns}/></details>;
}
const ms=(value:number|null|undefined)=>value===undefined||value===null?'—':value.toLocaleString('ko-KR')+' ms',khz=(value:number)=>value/1000+' kHz';
/** What each turn was made with and how long it took: numbers and names only, to find where a delay or a changed voice comes from. */
export function VoiceTurns({turns}:{turns:readonly VoiceCallTurn[]}){
 if(!turns.length)return <p>아직 말한 차례가 없습니다.</p>;
 return <>
  <p>첫 소리 중앙값 {ms(callMedian(turns.map(turn=>turn.firstAudioMs)))} · 메인 전달 중앙값 {ms(callMedian(turns.map(turn=>turn.handoverMs)))} · 재연결 {turns.at(-1)!.reconnects}번</p>
  <p>받아쓰기 확정 중앙값 {ms(callMedian(turns.map(turn=>turn.transcriptMs??null)))} · 확정 후 메인 수락 중앙값 {ms(callMedian(turns.map(turn=>turn.acceptanceMs??null)))}</p>
  <ol>{turns.map((turn,index)=>{
   const changes=turnChanges(turns[index-1],turn);
   return <li key={index}>
    <b>첫 소리 {ms(turn.firstAudioMs)} · 메인 전달 {ms(turn.handoverMs)}</b>
    <span>말 끝 → 확정 {ms(turn.transcriptMs)} · 확정 → 수락 {ms(turn.acceptanceMs)} · 수락 → 첫 소리 {ms(turn.acceptedToAudioMs)}{turn.queueMs!=null?' · 전송 대기 '+ms(turn.queueMs):''}</span>
    <span>{[callEngineNames[turn.engine],turn.model??'모델 모름','목소리 '+(turn.voice||'모름'),'소리 '+(turn.sampleRate?khz(turn.sampleRate):'모름'),'장치 '+(turn.deviceRate?khz(turn.deviceRate):'모름'),'재연결 '+turn.reconnects+'번'].join(' · ')}</span>
    {changes.length>0&&<strong>앞 차례와 다름: {changes.join(', ')}</strong>}
   </li>;
  })}</ol>
 </>;
}
/** The calls before this page was opened (통화 설정): loaded when it is unfolded. */
export function PastCalls(){
 const [calls,setCalls]=useState<VoiceCallTimings['calls']|null>(null),[error,setError]=useState('');
 const load=()=>{setError('');api('/api/native-agent/voice/live/timing').then(value=>setCalls(VoiceCallTimings.parse(value).calls),()=>setError('통화 기록을 불러오지 못했습니다.'));};
 return <details className="chat-call-details" onToggle={event=>{if(event.currentTarget.open)load();}}><summary>지난 통화 상세</summary>
  {error?<p role="alert">{error}</p>:!calls?<p role="status">불러오는 중…</p>:!calls.length?<p>기록된 통화가 없습니다.</p>
   :calls.slice(0,5).map(item=><section key={item.id}><h3>{new Date(item.endedAt).toLocaleString('ko-KR',{dateStyle:'medium',timeStyle:'short'})}</h3><VoiceTurns turns={item.turns}/></section>)}
 </details>;
}

export function VoiceCallBar({call}:{call:VoiceCall}){
 const said=call.caption?.text.trim()??'';
 return <div className="chat-call-bar" role="group" aria-label="음성 대화" data-state={call.phase} data-muted={call.muted||undefined}>
  <span className="chat-call-state" role="status" aria-live="polite"><i aria-hidden="true"/>{call.muted&&call.phase!=='speaking'?'음소거됨':callLabels[call.phase]}{call.agent?<span className="chat-call-agent"> · {call.agent}</span>:null}</span>
  <Wave level={call.level} phase={call.phase}/>
  <span className="chat-call-caption" title={said||undefined}>{said?(call.caption!.who==='user'?'나: ':'')+said:call.pushToTalk?'누르고 말하기 (Space)':'말씀하세요'}</span>
  {call.pushToTalk&&<button type="button" className="chat-call-talk" aria-pressed={call.talking} onPointerDown={()=>call.talk(true)} onPointerUp={()=>call.talk(false)} onPointerCancel={()=>call.talk(false)} onKeyDown={event=>{if(event.code==='Space'&&!event.repeat){event.preventDefault();call.talk(true);}}} onKeyUp={event=>{if(event.code==='Space'){event.preventDefault();call.talk(false);}}} onPointerLeave={()=>{if(call.talking)call.talk(false);}}>{call.talking?'듣는 중':'누르고 말하기'}</button>}
  <button type="button" className="chat-call-mute" aria-pressed={call.muted} aria-label={call.muted?'음소거 해제':'음소거'} title={(call.muted?'음소거 해제':'음소거')+' (M)'} onClick={call.toggleMute}>
   <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><rect x="7" y="2.5" width="6" height="10" rx="3" fill="none" stroke="currentColor" strokeWidth="1.6"/><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>{call.muted&&<path d="M3.5 3.5l13 13" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>}</svg>
  </button>
  <button type="button" className="chat-call-end" aria-label="음성 대화 끝내기" title="끝내기" onClick={call.end}>
   <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M2.6 11.6c4.2-4 10.6-4 14.8 0l-1.7 2.1a.9.9 0 0 1-1.1.2l-2.3-1.2a.9.9 0 0 1-.5-.8V10a7.9 7.9 0 0 0-3.6 0v1.9a.9.9 0 0 1-.5.8l-2.3 1.2a.9.9 0 0 1-1.1-.2z" fill="currentColor"/></svg>
  </button>
 </div>;
}

const waveIcon=<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M3 10h.5M6.2 7v6M9.4 4v12M12.6 6.5v7M15.8 8.5v3M17 10h.1" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>;

/**
 * The round voice button of an empty composer: a press starts the call. (Recording a voice message, "음성으로 답하기" and the call
 * settings are in the composer's + menu: composer-plus-menu.tsx.)
 */
export function VoiceCallButton({call,disabled}:{call:VoiceCall;disabled:boolean}){
 return <button type="button" className="chat-call" disabled={disabled||call.active} aria-label="음성 대화 시작" title="메인에 전화하기" onClick={()=>void call.start()}>
  {call.phase==='connecting'?<span className="chat-send-spinner" aria-hidden="true"/>:waveIcon}
 </button>;
}
