import {useCallback,useEffect,useId,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {VoiceLiveStatus} from '@agent-os/contracts/voice-live';
import {api} from './api.ts';
import {browserSpeechSupport,isChromium,microphoneError,Speaker} from './voice-live-audio.ts';
import {createEngine,type LiveEngine,type LiveState} from './voice-live-engines.ts';
import {callEngine,deviceOptions,insecureNote,pickDevice,readDeviceChoice,speechLanguage,type DeviceInfo} from './voice-live-model.ts';
import {LiveOverlay} from './voice-live.tsx';
import {MicButton,VoiceToggle,type Recorder} from './agent-chat-voice.tsx';
import {placeAbove} from './agent-chat-status.tsx';
import './voice-call.css';

/*
 * The composer's voice call: the round button of an empty composer starts it at once and it runs like a phone call — listening all the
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
export function useVoiceCall({sessionId,onSession}:{sessionId:string|null;onSession:(id:string)=>void}){
 const [phase,setPhase]=useState<CallPhase>('idle'),[error,setError]=useState(''),[note,setNote]=useState(''),[muted,setMuted]=useState(false);
 const [agent,setAgent]=useState<string|null>(null),[caption,setCaption]=useState<CallCaption|null>(null),[pushToTalk,setPushToTalk]=useState(false),[talking,setTalking]=useState(false);
 const engine=useRef<LiveEngine|null>(null),speaker=useRef<Speaker|null>(null),current=useRef(sessionId),own=useRef<string|null>(null),starting=useRef(false);
 const callback=useRef(onSession);callback.current=onSession;
 const end=useCallback(()=>{
  engine.current?.stop();engine.current=null;speaker.current?.close();speaker.current=null;own.current=null;starting.current=false;
  setPhase('idle');setAgent(null);setMuted(false);setTalking(false);setCaption(null);
 },[]);
 // Picking another conversation ends the call; the conversation the call itself just created does not.
 useEffect(()=>{
  if(sessionId===current.current)return;
  const mine=sessionId!==null&&sessionId===own.current;
  current.current=sessionId;
  if((engine.current||starting.current)&&!mine)end();
 },[sessionId,end]);
 // Leaving never leaves the microphone on.
 useEffect(()=>()=>{engine.current?.stop();engine.current=null;speaker.current?.close();speaker.current=null;},[]);
 const start=useCallback(async()=>{
  if(engine.current||starting.current)return;
  starting.current=true;setError('');setNote('');setCaption(null);setMuted(false);
  const insecure=insecureNote(window.isSecureContext,location.hostname);
  if(insecure){starting.current=false;setError(insecure);return;}
  setPhase('connecting');
  const fail=(message:string)=>{end();setError(message);};
  let status:VoiceLiveStatus;
  try{status=VoiceLiveStatus.parse(await api('/api/native-agent/voice/live'));}
  catch(reason){fail(reason instanceof Error?reason.message:'음성 대화 설정을 불러오지 못했습니다.');return;}
  if(!starting.current)return;
  const choice=callEngine(status,browserSpeechSupport(),isChromium());
  if(!choice.engine){fail(choice.note??'음성 대화를 시작할 수 없습니다.');return;}
  if(choice.note)setNote(choice.note);
  // The microphone and speaker picked in the voice settings, when they are still there.
  let devices:DeviceInfo[]=[];
  try{devices=(await navigator.mediaDevices.enumerateDevices()).map(item=>({deviceId:item.deviceId,kind:item.kind,label:item.label,groupId:item.groupId}));}catch{/* the defaults */}
  const storage=typeof localStorage==='undefined'?null:localStorage;
  const input=pickDevice(deviceOptions(devices,'audioinput').options,readDeviceChoice(storage,'audioinput'))||'default';
  const output=pickDevice(deviceOptions(devices,'audiooutput').options,readDeviceChoice(storage,'audiooutput'))||'default';
  const out=new Speaker();speaker.current=out;void out.setSink(output);
  const settings={...status.settings,engine:choice.engine};
  setPushToTalk(settings.pushToTalk);
  const created=createEngine(choice.engine,{deviceId:input,speaker:out,settings,plan:choice.plan,language:speechLanguage(settings.language,document.documentElement.lang,navigator.language),hooks:{
   state:value=>{if(engine.current===created)setPhase(value);},
   caption:(who,text,how)=>{if(engine.current===created)setCaption(before=>nextCaption(before,who,text,how));},
   agent:value=>{if(engine.current===created)setAgent(value);},
   error:value=>{if(engine.current===created)setError(value);},
   session:id=>{own.current=id;callback.current(id);},
   sessionId:()=>own.current??current.current,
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
   if(event.code==='Space'&&state.pushToTalk){event.preventDefault();if(!event.repeat)state.talk(true);}
   else if(event.key==='m'||event.key==='M'){event.preventDefault();state.toggleMute();}
  };
  const up=(event:KeyboardEvent)=>{if(event.code==='Space'&&keys.current.pushToTalk&&!typing(event.target)){event.preventDefault();keys.current.talk(false);}};
  window.addEventListener('keydown',down);window.addEventListener('keyup',up);
  return ()=>{window.removeEventListener('keydown',down);window.removeEventListener('keyup',up);};
 },[active]);
 return {phase,active,error,note,muted,agent,caption,pushToTalk,talking,start,end,toggleMute,talk,level,clearError:()=>{setError('');setNote('');}};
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
export function VoiceCallBar({call}:{call:VoiceCall}){
 const said=call.caption?.text.trim()??'';
 return <div className="chat-call-bar" role="group" aria-label="음성 대화" data-state={call.phase} data-muted={call.muted||undefined}>
  <span className="chat-call-state" role="status" aria-live="polite"><i aria-hidden="true"/>{call.muted&&call.phase!=='speaking'?'음소거됨':callLabels[call.phase]}{call.phase==='working'&&call.agent?<span className="chat-call-agent"> · {call.agent}</span>:null}</span>
  <Wave level={call.level} phase={call.phase}/>
  <span className="chat-call-caption" title={said||undefined}>{said?(call.caption!.who==='user'?'나: ':'')+said:call.pushToTalk?'누르고 말하기 (Space)':'말씀하세요'}</span>
  {call.pushToTalk&&<button type="button" className="chat-call-talk" aria-pressed={call.talking} onPointerDown={()=>call.talk(true)} onPointerUp={()=>call.talk(false)} onPointerLeave={()=>{if(call.talking)call.talk(false);}}>{call.talking?'듣는 중':'누르고 말하기'}</button>}
  <button type="button" className="chat-call-mute" aria-pressed={call.muted} aria-label={call.muted?'음소거 해제':'음소거'} title={(call.muted?'음소거 해제':'음소거')+' (M)'} onClick={call.toggleMute}>
   <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><rect x="7" y="2.5" width="6" height="10" rx="3" fill="none" stroke="currentColor" strokeWidth="1.6"/><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>{call.muted&&<path d="M3.5 3.5l13 13" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>}</svg>
  </button>
  <button type="button" className="chat-call-end" aria-label="음성 대화 끝내기" title="끝내기" onClick={call.end}>
   <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M2.6 11.6c4.2-4 10.6-4 14.8 0l-1.7 2.1a.9.9 0 0 1-1.1.2l-2.3-1.2a.9.9 0 0 1-.5-.8V10a7.9 7.9 0 0 0-3.6 0v1.9a.9.9 0 0 1-.5.8l-2.3 1.2a.9.9 0 0 1-1.1-.2z" fill="currentColor"/></svg>
  </button>
 </div>;
}

const waveIcon=<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M3 10h.5M6.2 7v6M9.4 4v12M12.6 6.5v7M15.8 8.5v3M17 10h.1" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>;
const pressMs=550;

/**
 * The round voice button of an empty composer and the small ⌄ beside it. A press starts the call; a long press or the ⌄ opens the voice
 * menu: record a voice message (attached like a file), "음성으로 답하기" of this conversation, and the call settings (engine, microphone,
 * speaker, voice, detection) in the live voice panel.
 */
export function VoiceCallButton({call,recorder,sessionId,disabled,recordDisabled,onSession}:{call:VoiceCall;recorder:Recorder;sessionId:string|null;disabled:boolean;recordDisabled:boolean;onSession:(id:string)=>void}){
 const base=useId(),menu=useRef<HTMLDivElement>(null),timer=useRef<ReturnType<typeof setTimeout>|null>(null),held=useRef(false),button=useRef<HTMLButtonElement>(null);
 const [settings,setSettings]=useState(false);
 // Releasing a long press can light-dismiss the menu it opened (the release lands on the button), so the click after it opens it again.
 const openMenu=()=>{const panel=menu.current;if(panel&&!panel.matches(':popover-open'))panel.showPopover();};
 const closeMenu=()=>{const panel=menu.current;if(panel?.matches(':popover-open'))panel.hidePopover();};
 const cancelHold=()=>{if(timer.current){clearTimeout(timer.current);timer.current=null;}};
 useEffect(()=>cancelHold,[]);
 return <>
  <span className="chat-call-group">
   <button type="button" id={base+'more'} className="chat-call-more" popoverTarget={base+'menu'} aria-haspopup="dialog" aria-label="음성 메뉴" title="음성 메뉴 (녹음 · 음성 답변 · 설정)">
    <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M3 7.5l3-3 3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
   </button>
   <button ref={button} type="button" className="chat-call" disabled={disabled||call.phase==='connecting'} aria-label="음성 대화 시작" title="음성 대화 — 말하면 듣고 답을 읽어 줍니다 (길게 누르면 음성 메뉴)"
    onPointerDown={event=>{if(event.button!==0)return;held.current=false;cancelHold();timer.current=setTimeout(()=>{held.current=true;timer.current=null;openMenu();},pressMs);}}
    onPointerUp={cancelHold} onPointerLeave={cancelHold} onPointerCancel={cancelHold}
    onContextMenu={event=>{event.preventDefault();cancelHold();held.current=true;openMenu();}}
    onClick={()=>{if(held.current){held.current=false;openMenu();return;}void call.start();}}>
    {call.phase==='connecting'?<span className="chat-send-spinner" aria-hidden="true"/>:waveIcon}
   </button>
  </span>
  <div ref={menu} id={base+'menu'} popover="auto" className="chat-popover chat-voice-menu" role="dialog" aria-label="음성" onToggle={event=>placeAbove(event,base+'more')}>
   <ul>
    <li><MicButton recorder={recorder} disabled={recordDisabled} labelled onAction={closeMenu}/></li>
    <li><VoiceToggle sessionId={sessionId} labelled/></li>
    <li><button type="button" className="chat-voice-menu-item" onClick={()=>{closeMenu();setSettings(true);}}>
     <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M4 6h7M15 6h1M4 14h1M9 14h7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/><circle cx="13" cy="6" r="2" fill="none" stroke="currentColor" strokeWidth="1.6"/><circle cx="7" cy="14" r="2" fill="none" stroke="currentColor" strokeWidth="1.6"/></svg>
     <span>음성 대화 설정<small>엔진 · 마이크 · 스피커</small></span>
    </button></li>
   </ul>
  </div>
  {settings&&typeof document!=='undefined'&&createPortal(<LiveOverlay sessionId={sessionId} onSession={onSession} onClose={()=>{setSettings(false);button.current?.focus();}}/>,document.body)}
 </>;
}
