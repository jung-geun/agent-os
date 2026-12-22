import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {VoiceLiveStatus,type VoiceLiveEngine,type VoiceLiveSettings} from '@agent-os/contracts/voice-live';
import {api} from './api.ts';
import {browserSpeechSupport,isChromium,microphoneError,MicInput,Speaker} from './voice-live-audio.ts';
import {createEngine,type LiveEngine,type LiveState} from './voice-live-engines.ts';
import {deviceOptions,insecureNote,pickDevice,pipelinePlan,readDeviceChoice,sinkSupported,speechLanguage,writeDeviceChoice,type DeviceInfo,type DeviceKind,type DeviceOption} from './voice-live-model.ts';
import './voice-live.css';

/*
 * "라이브": a real-time spoken conversation from the web chat. One overlay picks the engine (OpenAI Realtime, Gemini Live, or the
 * pipeline that works with any agent model), the microphone and the speaker, shows what is happening (듣는 중 / 생각 중 / 말하는 중 /
 * 에이전트 작업 중), live captions, mute and end. Requests the agent handles are recorded in the chat session like typed messages.
 */

const engineLabels:Record<VoiceLiveEngine,{title:string;note:string}>={
 pipeline:{title:'일반 (모든 모델)',note:'말 → 받아쓰기 → 이 대화의 에이전트 → 문장마다 음성. 구독 모델(Claude 등)로도 동작합니다.'},
 'realtime-openai':{title:'OpenAI Realtime',note:'음성 모델과 직접 대화합니다. 실제 작업은 에이전트에게 맡깁니다(ask_agent).'},
 'realtime-gemini':{title:'Gemini Live',note:'음성 모델과 직접 대화합니다. 실제 작업은 에이전트에게 맡깁니다(ask_agent).'},
 'gpt-live':{title:'GPT-Live',note:'말하는 동안에도 듣는 동시 양방향 음성 모델(gpt-live-1.1). 실제 작업은 이 대화의 에이전트에게 맡기고 결과를 말해 줍니다.'},
};
const stateLabels:Record<LiveState|'idle',string>={idle:'대기 중',connecting:'연결 중…',listening:'듣는 중',hearing:'말씀 듣는 중',thinking:'생각 중',working:'에이전트 작업 중',speaking:'말하는 중'};
const sensitivityLabels={low:'낮음 (시끄러운 곳)',medium:'보통',high:'높음 (작은 목소리)'} as const;

interface Caption {id:number;who:'user'|'ai';text:string;open:boolean}
/** Captions: a delta adds to the speaker's open caption; a final one sets and closes it. */
export function nextCaptions(list:readonly Caption[],who:'user'|'ai',text:string,how:'delta'|'final',id:number):Caption[]{
 const at=list.findLastIndex(item=>item.who===who&&item.open);
 const next=[...list];
 if(how==='delta'){
  if(at>=0)next[at]={...next[at]!,text:next[at]!.text+text};
  else if(text.trim())next.push({id,who,text,open:true});
 }else if(at>=0)next[at]={...next[at]!,text:text.trim()?text:next[at]!.text,open:false};
 else if(text.trim())next.push({id,who,text,open:false});
 return next.slice(-60);
}

function useDevices(){
 const [devices,setDevices]=useState<DeviceInfo[]>([]),[error,setError]=useState('');
 const supported=typeof navigator!=='undefined'&&!!navigator.mediaDevices?.enumerateDevices;
 const refresh=useCallback(async()=>{
  if(!supported)return;
  try{setDevices((await navigator.mediaDevices.enumerateDevices()).map(item=>({deviceId:item.deviceId,kind:item.kind,label:item.label,groupId:item.groupId})));}
  catch{setError('장치 목록을 읽지 못했습니다.');}
 },[supported]);
 useEffect(()=>{
  if(!supported)return;
  void refresh();
  const media=navigator.mediaDevices;
  media.addEventListener?.('devicechange',refresh);
  return ()=>media.removeEventListener?.('devicechange',refresh);
 },[refresh,supported]);
 return {devices,error,supported,refresh};
}

function useChoice(kind:DeviceKind,options:readonly DeviceOption[]){
 const [saved,setSaved]=useState(()=>readDeviceChoice(typeof localStorage==='undefined'?null:localStorage,kind));
 const value=pickDevice(options,saved);
 const choose=(id:string)=>{setSaved(id);writeDeviceChoice(typeof localStorage==='undefined'?null:localStorage,kind,id);};
 return [value,choose] as const;
}

/** The composer's "라이브" button and its overlay. */
export function LiveVoiceButton({sessionId,onSession,disabled}:{sessionId:string|null;onSession:(id:string)=>void;disabled?:boolean}){
 const [open,setOpen]=useState(false),button=useRef<HTMLButtonElement>(null),returning=useRef(false);
 // Back to the button once the dialog is gone (its own pending focus could still take it before).
 useLayoutEffect(()=>{if(!open&&returning.current){returning.current=false;button.current?.focus();}},[open]);
 return <>
  <button ref={button} type="button" className="chat-voice-button chat-live-button" aria-haspopup="dialog" aria-expanded={open} disabled={disabled}
   aria-label="라이브 음성 대화" title="라이브 음성 대화 — 실시간으로 말하고 들으며 에이전트에게 일을 맡깁니다" onClick={()=>setOpen(true)}>
   <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M3 10h1.5M6.5 6.5v7M10 3.5v13M13.5 6.5v7M16.5 10H17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg>
  </button>
  {open&&typeof document!=='undefined'&&createPortal(<LiveOverlay sessionId={sessionId} onSession={onSession} onClose={()=>{returning.current=true;setOpen(false);}}/>,document.body)}
 </>;
}

export function LiveOverlay({sessionId,onSession,onClose}:{sessionId:string|null;onSession:(id:string)=>void;onClose:()=>void}){
 const titleId=useId();
 const [status,setStatus]=useState<VoiceLiveStatus|null>(null),[loadError,setLoadError]=useState(''),[saving,setSaving]=useState(false);
 const devices=useDevices();
 const inputs=deviceOptions(devices.devices,'audioinput'),outputs=deviceOptions(devices.devices,'audiooutput');
 const [input,setInput]=useChoice('audioinput',inputs.options),[output,setOutput]=useChoice('audiooutput',outputs.options);
 const canChooseOutput=typeof window!=='undefined'&&sinkSupported(window as unknown as {HTMLMediaElement?:{prototype:object}});
 const speaker=useRef<Speaker|null>(null);
 const engine=useRef<LiveEngine|null>(null),preview=useRef<MicInput|null>(null);
 const [live,setLive]=useState<LiveState|'idle'>('idle'),[agent,setAgent]=useState<string|null>(null),[error,setError]=useState(''),[muted,setMuted]=useState(false),[talking,setTalking]=useState(false);
 const [captions,setCaptions]=useState<Caption[]>([]),captionId=useRef(0),[level,setLevel]=useState(0),[previewing,setPreviewing]=useState(false);
 const [current,setCurrent]=useState(sessionId);
 const currentRef=useRef(current);currentRef.current=current;
 useEffect(()=>{if(engine.current===null)setCurrent(sessionId);},[sessionId]);
 const insecure=typeof window!=='undefined'?insecureNote(window.isSecureContext,window.location.hostname):null;

 const speakerOf=()=>speaker.current??=new Speaker();
 useEffect(()=>{void speakerOf().setSink(output);},[output]);
 useEffect(()=>{
  let alive=true;
  api('/api/native-agent/voice/live').then(value=>{if(alive)setStatus(VoiceLiveStatus.parse(value));},reason=>{if(alive)setLoadError(reason instanceof Error?reason.message:'라이브 음성 설정을 불러오지 못했습니다.');});
  return ()=>{alive=false;};
 },[]);
 // The level meter: the session's microphone, or the preview one.
 useEffect(()=>{
  let frame=0;
  const tick=()=>{setLevel(Math.min(1,(engine.current?.level()??preview.current?.level()??0)*6));frame=requestAnimationFrame(tick);};
  frame=requestAnimationFrame(tick);
  return ()=>cancelAnimationFrame(frame);
 },[]);
 const stopPreview=()=>{preview.current?.close();preview.current=null;setPreviewing(false);};
 const end=useCallback(()=>{engine.current?.stop();engine.current=null;setLive('idle');setAgent(null);setTalking(false);},[]);
 // Leaving never leaves the microphone on.
 useEffect(()=>()=>{engine.current?.stop();engine.current=null;preview.current?.close();preview.current=null;speaker.current?.close();},[]);

 const settings=status?.settings;
 async function save(patch:Partial<VoiceLiveSettings>){
  if(!status)return;
  setSaving(true);setError('');
  setStatus({...status,settings:{...status.settings,...patch}});
  try{setStatus(VoiceLiveStatus.parse(await api('/api/native-agent/voice/live',patch,'PUT')));}
  catch(reason){setError(reason instanceof Error?reason.message:'설정을 저장하지 못했습니다.');}
  finally{setSaving(false);}
 }
 async function allowMicrophone(){
  setError('');
  try{const stream=await navigator.mediaDevices.getUserMedia({audio:true});stream.getTracks().forEach(track=>track.stop());await devices.refresh();}
  catch(reason){setError(microphoneError(reason));}
 }
 async function togglePreview(){
  if(preview.current){stopPreview();return;}
  setError('');
  try{preview.current=await MicInput.open(input,false);setPreviewing(true);await devices.refresh();}
  catch(reason){setError(microphoneError(reason));}
 }
 async function start(){
  if(!settings||engine.current)return;
  stopPreview();setError('');setCaptions([]);setMuted(false);
  const created=createEngine(settings.engine,{deviceId:input,speaker:speakerOf(),settings:{...settings},plan:{stt:plan?.stt??'server',tts:plan?.tts??'server'},language:speechLanguage(settings.language,document.documentElement.lang,navigator.language),hooks:{
   state:value=>{if(engine.current===created)setLive(value);},
   caption:(who,text,how)=>setCaptions(list=>nextCaptions(list,who,text,how,++captionId.current)),
   agent:value=>setAgent(value),
   error:value=>setError(value),
   // At once, not on the next render: a transcript record or an early start that created the conversation is followed by a turn for it.
   session:id=>{currentRef.current=id;setCurrent(id);onSession(id);},
   sessionId:()=>currentRef.current,
  }});
  engine.current=created;setLive('connecting');
  try{await created.start();await devices.refresh();}
  catch(reason){
   if(engine.current===created){created.stop();engine.current=null;setLive('idle');}
   setError(reason instanceof DOMException?microphoneError(reason):reason instanceof Error?reason.message:'라이브 연결을 시작하지 못했습니다.');
  }
 }
 const toggleMute=()=>{const next=!muted;setMuted(next);engine.current?.setMuted(next);};
 const talk=(down:boolean)=>{setTalking(down);engine.current?.setTalking(down);};

 // Keyboard: Space held = push-to-talk (when on), M = mute, Escape = close.
 const keys=useRef({live,settings,toggleMute,talk,close:()=>{end();onClose();}});
 keys.current={live,settings,toggleMute,talk,close:()=>{end();onClose();}};
 useEffect(()=>{
  const typing=(target:EventTarget|null)=>target instanceof HTMLElement&&(target.isContentEditable||['INPUT','TEXTAREA','SELECT'].includes(target.tagName));
  const down=(event:KeyboardEvent)=>{
   const state=keys.current;
   if(event.key==='Escape'){event.preventDefault();state.close();return;}
   if(state.live==='idle'||typing(event.target))return;
   if(event.code==='Space'&&state.settings?.pushToTalk){event.preventDefault();if(!event.repeat)state.talk(true);}
   else if((event.key==='m'||event.key==='M')&&!event.metaKey&&!event.ctrlKey&&!event.altKey){event.preventDefault();state.toggleMute();}
  };
  const up=(event:KeyboardEvent)=>{if(event.code==='Space'&&keys.current.settings?.pushToTalk&&keys.current.live!=='idle'){event.preventDefault();keys.current.talk(false);}};
  window.addEventListener('keydown',down,true);window.addEventListener('keyup',up,true);
  return ()=>{window.removeEventListener('keydown',down,true);window.removeEventListener('keyup',up,true);};
 },[]);
 const dialog=useRef<HTMLDivElement>(null);
 useEffect(()=>{dialog.current?.querySelector<HTMLElement>('button,select,input')?.focus();},[status!==null]);

 // "일반": the server's speech when it has some, else the browser's (Web Speech API) — see pipelinePlan.
 const plan=status?pipelinePlan({ok:status.engines.pipeline.ok,reason:status.engines.pipeline.reason,stt:status.pipeline.stt,tts:status.pipeline.tts},browserSpeechSupport(),isChromium()):null;
 const engineState=(item:VoiceLiveEngine)=>item==='pipeline'&&plan?{ok:plan.ok,reason:plan.reason,note:plan.note}:{ok:status?.engines[item].ok??false,reason:status?.engines[item].reason,note:engineLabels[item].note};
 const engineKey=settings?.engine??'pipeline',availability=status?engineState(engineKey):undefined;
 const browserVoice=engineKey==='pipeline'&&plan?.tts==='browser';
 const voiceField=engineKey==='realtime-openai'?'openaiVoice':engineKey==='realtime-gemini'?'geminiVoice':engineKey==='gpt-live'?'gptLiveVoice':'pipelineVoice';
 const voices=engineKey==='realtime-openai'?status?.voices.openai:engineKey==='realtime-gemini'?status?.voices.gemini:engineKey==='gpt-live'?status?.voices.gptLive:status?.voices.pipeline;
 // Realtime voice is billed by time: the minutes recorded for the chosen engine (all its models).
 const usedSeconds=status?.usage?.filter(item=>item.engine===engineKey).reduce((total,item)=>total+item.seconds,0);
 const usedMinutes=usedSeconds?Math.round(usedSeconds/60*10)/10:null;
 const running=live!=='idle';
 const log=useRef<HTMLOListElement>(null);
 useEffect(()=>{const el=log.current;if(el)el.scrollTop=el.scrollHeight;},[captions]);

 return <div className="voice-live-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!running)onClose();}}>
  <div ref={dialog} className="voice-live" role="dialog" aria-modal="true" aria-labelledby={titleId} data-state={live}>
   <header className="voice-live-head">
    <h2 id={titleId}>라이브 음성 대화</h2>
    <span className="voice-live-state" role="status" aria-live="polite" data-state={live}><i aria-hidden="true"/>{stateLabels[live]}{live==='working'&&agent?' · '+agent:''}</span>
    <button type="button" className="voice-live-close" aria-label="라이브 닫기" title="닫기 (Esc)" onClick={()=>{end();onClose();}}>
     <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 3.5l9 9m0-9l-9 9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
    </button>
   </header>
   {insecure&&<p className="voice-live-warn" role="alert">{insecure}</p>}
   {loadError&&<p className="voice-live-error" role="alert">{loadError}</p>}
   {!status&&!loadError&&<p className="voice-live-muted" role="status">불러오는 중…</p>}
   {status&&settings&&<>
    <fieldset className="voice-live-engines" disabled={running}>
     <legend>엔진</legend>
     {(['pipeline','gpt-live','realtime-openai','realtime-gemini'] as const).map(item=><label key={item} className="voice-live-engine" data-off={!engineState(item).ok||undefined}>
      <input type="radio" name={titleId+'-engine'} value={item} checked={settings.engine===item} onChange={()=>void save({engine:item})}/>
      <span><strong>{engineLabels[item].title}</strong><small>{engineState(item).ok?engineState(item).note:engineState(item).reason}</small></span>
     </label>)}
    </fieldset>
    {settings.engine!=='pipeline'&&<p className="voice-live-cost">💸 실시간 모드는 연결된 동안 분 단위로 과금되어 일반 채팅보다 훨씬 비쌉니다. 쓰지 않을 때는 종료하세요.{usedMinutes!==null?' (지금까지 이 엔진 '+usedMinutes+'분 사용)':''}</p>}
    <div className="voice-live-devices">
     <label>마이크
      <select aria-label="마이크 장치" value={input} disabled={running||!inputs.options.length} onChange={event=>setInput(event.target.value)}>
       {inputs.options.length?inputs.options.map(option=><option key={option.id} value={option.id}>{option.label}</option>):<option value="">{devices.supported?'마이크가 없습니다':'장치 목록을 지원하지 않는 브라우저'}</option>}
      </select>
     </label>
     <label>스피커
      {canChooseOutput
       ?<select aria-label="스피커 장치" value={output} disabled={!outputs.options.length} onChange={event=>setOutput(event.target.value)}>{outputs.options.map(option=><option key={option.id} value={option.id}>{option.label}</option>)}</select>
       :<span className="voice-live-fixed">시스템 출력만 가능 (이 브라우저는 출력 장치 선택을 지원하지 않습니다)</span>}
      {canChooseOutput&&browserVoice&&<span className="voice-live-fixed" data-sink-note>브라우저 음성 읽기는 선택한 출력 장치가 아니라 시스템 출력으로 나옵니다.</span>}
     </label>
     <div className="voice-live-meter" role="meter" aria-label="입력 레벨" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level*100)}><i style={{width:Math.round(level*100)+'%'}}/></div>
     <div className="voice-live-device-tools">
      {!running&&<button type="button" onClick={()=>void togglePreview()} aria-pressed={previewing}>{previewing?'마이크 확인 끄기':'마이크 확인'}</button>}
      <button type="button" onClick={()=>void speakerOf().testTone()}>출력 테스트 소리</button>
      {inputs.labelsHidden&&<button type="button" onClick={()=>void allowMicrophone()}>마이크 권한 허용</button>}
     </div>
     {inputs.labelsHidden&&<p className="voice-live-muted">권한 허용 후 장치 이름이 보입니다.</p>}
     {engineKey==='pipeline'&&plan?.stt==='browser'&&<p className="voice-live-muted" data-browser-stt>브라우저 음성 인식은 선택한 마이크가 아니라 브라우저의 기본 마이크로 듣습니다(위 마이크는 레벨 표시용).</p>}
     {devices.error&&<p className="voice-live-error">{devices.error}</p>}
    </div>
    <details className="voice-live-settings">
     <summary>음성 · 감지 설정</summary>
     <div>
      <label>목소리
       <select value={settings[voiceField]} disabled={saving} onChange={event=>void save({[voiceField]:event.target.value})}>
        {voiceField==='pipelineVoice'&&<option value="">기본 (음성 설정의 목소리)</option>}
        {(voices??[]).map(name=><option key={name} value={name}>{name}</option>)}
       </select>
      </label>
      <label>말소리 감지 민감도
       <select value={settings.vadSensitivity} disabled={saving} onChange={event=>void save({vadSensitivity:event.target.value as VoiceLiveSettings['vadSensitivity']})}>
        {Object.entries(sensitivityLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
       </select>
      </label>
      <label className="voice-live-check"><input type="checkbox" checked={settings.pushToTalk} disabled={saving} onChange={event=>void save({pushToTalk:event.target.checked})}/> 누르고 말하기 (스페이스바를 누르는 동안만 듣기)</label>
      {settings.engine==='pipeline'&&<label className="voice-live-check"><input type="checkbox" checked={settings.earlyStart} disabled={saving} onChange={event=>void save({earlyStart:event.target.checked})}/> 말하는 도중 시작 (말이 끝나기 전에 에이전트가 읽기만 하며 미리 준비)</label>}
      {settings.engine!=='pipeline'&&<label className="voice-live-check"><input type="checkbox" checked={settings.recordTranscripts} disabled={saving} onChange={event=>void save({recordTranscripts:event.target.checked})}/> 음성 대화를 채팅 기록에 텍스트로 남기기</label>}
      {running&&<p className="voice-live-muted">바꾼 설정은 다음 연결부터 적용됩니다.</p>}
      {settings.engine==='pipeline'&&<p className="voice-live-muted">받아쓰기: {plan?.stt==='browser'?'브라우저 음성 인식':status.pipeline.stt.join(', ')||'없음'} · 음성: {plan?.tts==='browser'?'브라우저 음성':status.pipeline.tts??'없음'}</p>}
     </div>
    </details>
    <ol ref={log} className="voice-live-captions" aria-label="실시간 자막" aria-live="polite">
     {!captions.length&&<li className="voice-live-muted">{running?'말씀하세요. 자막이 여기에 나옵니다.':'시작을 누르고 말하면 자막이 여기에 나옵니다.'}</li>}
     {captions.map(item=><li key={item.id} data-who={item.who} data-open={item.open||undefined}><b>{item.who==='user'?'나':'AI'}</b><span>{item.text}</span></li>)}
    </ol>
    {agent&&<p className="voice-live-agent" role="status"><i aria-hidden="true"/>에이전트: {agent}</p>}
    {error&&<p className="voice-live-error" role="alert">{error}</p>}
    <footer className="voice-live-actions">
     {!running
      ?<button type="button" className="voice-live-start" disabled={!availability?.ok||!!insecure} onClick={()=>void start()}>시작</button>
      :<>
       <button type="button" className="voice-live-mute" aria-pressed={muted} onClick={toggleMute} title="음소거 (M)">{muted?'음소거 해제':'음소거'}</button>
       {settings.pushToTalk&&<button type="button" className="voice-live-talk" aria-pressed={talking} onPointerDown={()=>talk(true)} onPointerUp={()=>talk(false)} onPointerLeave={()=>{if(talking)talk(false);}}>{talking?'듣는 중… (떼면 보냄)':'누르고 말하기 (Space)'}</button>}
       <button type="button" className="voice-live-end" onClick={end}>종료</button>
      </>}
    </footer>
    <p className="voice-live-foot">{settings.engine==='pipeline'?'말한 내용과 답변은 이 대화의 채팅 기록에도 남습니다.':settings.recordTranscripts?'에이전트에게 맡긴 요청과 결과, 음성 모델과 나눈 말이 채팅 기록에 남습니다.':'에이전트에게 맡긴 요청과 결과는 채팅 기록에 남습니다(음성 모델과의 잡담은 남지 않음).'} 단축키: M 음소거{settings.pushToTalk?' · Space 누르고 말하기':''} · Esc 닫기</p>
   </>}
  </div>
 </div>;
}
