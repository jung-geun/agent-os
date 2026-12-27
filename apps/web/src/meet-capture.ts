import type {MeetLine,MeetSource} from '@agent-os/contracts/meet-listen';
import type {MeetEvent} from '@agent-os/contracts/meet-calendar';
import {api} from './api.ts';

export type MeetCaptureState='ready'|'starting'|'listening'|'stopped';
interface Hooks {state:(state:MeetCaptureState,message?:string)=>void;line:(line:MeetLine)=>void;session:(id:string)=>void;warning:(message:string)=>void;saved?:()=>void}
const audioHelp='데스크톱 Chrome 또는 Edge에서 Meet 탭을 고르고 탭 오디오 공유를 켜세요.';
const closeTracks=(stream:MediaStream)=>stream.getTracks().forEach(track=>track.stop());
const encode=(buffer:ArrayBuffer)=>{
 const bytes=new Uint8Array(buffer);let text='';
 for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));
 return btoa(text);
};
const endpoint=(id:string,operation:string)=>'/api/meet/listen/'+id+'/'+operation;
export class MeetCapture {
 #disposed=false;
 #stop:AbortController|null=null;
 #release:(()=>void)|undefined;
 #streams:MediaStream[]=[];
 #audio:AudioContext|null=null;
 #nodes:AudioWorkletNode[]=[];
 #id:string|null=null;
 #mic:MediaStream|null=null;
 #question:MediaRecorder|null=null;
 #timer:ReturnType<typeof setInterval>|undefined;
 #last=0;
 #sending=new Set<MeetSource>();
 constructor(private readonly hooks:Hooks){}
 private offline=()=>this.stop('연결이 끊겨 듣기를 멈췄습니다. 다시 시작해 주세요.');
 private leaving=()=>this.stop();
 private waking=()=>{if(Date.now()-this.#last>14_000&&this.#timer)this.stop('절전 또는 탭 중단으로 듣기를 멈췄습니다. 다시 시작해 주세요.');};
 async start(event:MeetEvent,consent:boolean){
  if(this.#stop||this.#disposed||!consent)return;
  if(!navigator.mediaDevices?.getDisplayMedia||!navigator.mediaDevices.getUserMedia||!window.AudioWorkletNode){this.hooks.state('stopped',audioHelp);return;}
  if(!navigator.onLine){this.hooks.state('stopped','인터넷 연결을 확인하세요.');return;}
  const active=new AbortController();this.#stop=active;const signal=active.signal;
  this.hooks.state('starting');
  window.addEventListener('offline',this.offline);window.addEventListener('pagehide',this.leaving);
  document.addEventListener('visibilitychange',this.waking);document.addEventListener('freeze',this.leaving);
  const pick=async()=>{
   let stage:'tab'|'mic'|'server'='tab';
   try{
    signal.throwIfAborted();
    // Standard picker; no access to Meet's DOM, no automated tab selection or entry.
    const capture={video:{displaySurface:'browser'},audio:true,preferCurrentTab:false,selfBrowserSurface:'exclude',surfaceSwitching:'exclude',monitorTypeSurfaces:'exclude',systemAudio:'exclude'} as DisplayMediaStreamOptions;
    const tab=await navigator.mediaDevices.getDisplayMedia(capture);
    this.track(tab,signal);
    if(tab.getVideoTracks()[0]?.getSettings().displaySurface!=='browser'||!tab.getAudioTracks().length)throw new Error('탭 소리가 공유되지 않았습니다. '+audioHelp);
    stage='mic';
    const mic=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true},video:false});
    this.track(mic,signal);
    if(!mic.getAudioTracks().length)throw new Error('마이크 소리를 받지 못했습니다.');
    stage='server';
    const audio=new AudioContext({sampleRate:24000});this.#audio=audio;
    await audio.audioWorklet.addModule('/meet-pcm.js');
    await audio.resume();signal.throwIfAborted();
    // If Stop wins while Start is in flight, stop that lease as soon as its id arrives.
    const started=await api<{id:string}>('/api/meet/listen',{consent:true,title:event.title,link:event.link},'POST',AbortSignal.timeout(12_000));
    if(signal.aborted){void api(endpoint(started.id,'stop'),{},'POST',AbortSignal.timeout(5000)).catch(()=>undefined);return;}
    this.#mic=mic;this.#id=started.id;this.hooks.session(started.id);
    this.connect('tab',tab,audio,signal);this.connect('mic',mic,audio,signal);
    this.#last=Date.now();
    this.#timer=setInterval(()=>{
     this.waking();if(signal.aborted)return;
     this.#last=Date.now();
     void api(endpoint(started.id,'heartbeat'),{},'POST',AbortSignal.any([signal,AbortSignal.timeout(4500)])).catch(()=>{if(!signal.aborted)this.offline();});
    },5000);
    this.hooks.state('listening');
    // Hold the browser lock for as long as either source is running.
    await new Promise<void>(resolve=>{this.#release=resolve;if(signal.aborted)resolve();});
   }catch(error){
    if(!signal.aborted)this.stop(error instanceof DOMException&&stage!=='server'?(stage==='tab'?'공유하지 않았습니다. '+audioHelp:'브라우저에서 마이크를 허용하세요.'):error instanceof Error?error.message:'듣기를 시작하지 못했습니다.');
   }
  };
  try{
   if(navigator.locks)await navigator.locks.request('agentos-meet-listen',{ifAvailable:true},lock=>lock?pick():this.stop('다른 AgentOS 탭에서 이미 듣고 있습니다.'));
   else await pick(); // The Control lease still prevents a second capture from sending anything.
  }catch{if(!signal.aborted)this.stop('이 탭에서 듣기를 시작하지 못했습니다.');}
 }
 private track(stream:MediaStream,signal:AbortSignal){
  if(signal.aborted){closeTracks(stream);signal.throwIfAborted();}
  this.#streams.push(stream);
  for(const track of stream.getTracks()){
   if(track.readyState==='ended'){this.stop('공유가 끝나 듣기를 멈췄습니다.');signal.throwIfAborted();}
   track.addEventListener('ended',()=>{if(!signal.aborted)this.stop('공유가 끝나 듣기를 멈췄습니다.');},{once:true,signal});
  }
 }
 private connect(source:MeetSource,stream:MediaStream,audio:AudioContext,signal:AbortSignal){
  const input=audio.createMediaStreamSource(new MediaStream(stream.getAudioTracks())),node=new AudioWorkletNode(audio,'meet-pcm'),quiet=audio.createGain();
  this.#nodes.push(node);quiet.gain.value=0;
  input.connect(node).connect(quiet).connect(audio.destination);
  node.onprocessorerror=()=>this.stop('음성 입력이 끊겨 듣기를 멈췄습니다.');
  node.port.onmessage=(event:MessageEvent<ArrayBuffer>)=>{
   const id=this.#id;
   if(!id||signal.aborted)return;
   this.waking();if(signal.aborted)return;
   if(this.#sending.has(source)){this.hooks.warning('전사가 늦어 일부 소리를 건너뛰었습니다.');return;}
   this.#sending.add(source);
   void api<{line:MeetLine|null}>(endpoint(id,'chunk'),{source,rate:audio.sampleRate,pcm:encode(event.data)},'POST',AbortSignal.any([signal,AbortSignal.timeout(17_000)])).then(result=>{
    if(!signal.aborted&&result.line)this.hooks.line(result.line);
   }).catch((error:unknown)=>{if(!signal.aborted)this.stop(error instanceof Error?error.message:'전사 연결이 끊겼습니다.');}).finally(()=>{if(!signal.aborted)this.#sending.delete(source);});
  };
 }
 /** Explicit button gesture only: a separate recording of the microphone; it never includes the tab. */
 recordQuestion():Promise<string>{
  const mic=this.#mic,id=this.#id,signal=this.#stop?.signal;
  if(!mic||!id||!signal||this.#question||typeof MediaRecorder==='undefined')return Promise.reject(new Error('마이크로 질문할 수 없습니다. 글로 질문해 주세요.'));
  return new Promise((resolve,reject)=>{
   const recorder=new MediaRecorder(new MediaStream(mic.getAudioTracks()),{audioBitsPerSecond:32000}),frames:Blob[]=[];
   this.#question=recorder;
   const timeout=setTimeout(()=>this.finishQuestion(),10_000);
   const abort=()=>{if(recorder.state!=='inactive')recorder.stop();};
   const clear=()=>{clearTimeout(timeout);signal.removeEventListener('abort',abort);if(this.#question===recorder)this.#question=null;};
   signal.addEventListener('abort',abort,{once:true});
   recorder.ondataavailable=event=>{if(event.data.size&&!signal.aborted)frames.push(event.data);};
   recorder.onerror=()=>{clear();reject(new Error('마이크 질문을 받지 못했습니다.'));};
   recorder.onstop=()=>{
    clear();
    if(signal.aborted||!frames.length){reject(new Error('마이크 질문을 받지 못했습니다.'));return;}
    void new Blob(frames).arrayBuffer().then(data=>api<{text:string}>(endpoint(id,'ptt'),{data:encode(data)},'POST',AbortSignal.any([signal,AbortSignal.timeout(17_000)]))).then(result=>resolve(result.text),reject);
   };
   try{recorder.start();}catch(error){clear();reject(error);}
  });
 }
 finishQuestion(){if(this.#question&&this.#question.state!=='inactive')this.#question.stop();}
 stop(message?:string){
  const active=this.#stop;if(!active)return;
  this.#stop=null;active.abort();this.#mic=null;this.#question=null;clearInterval(this.#timer);this.#timer=undefined;
  window.removeEventListener('offline',this.offline);window.removeEventListener('pagehide',this.leaving);
  document.removeEventListener('visibilitychange',this.waking);document.removeEventListener('freeze',this.leaving);
  this.#streams.splice(0).forEach(closeTracks);
  for(const node of this.#nodes.splice(0)){node.port.onmessage=null;node.port.close();node.disconnect();}
  if(this.#audio){void this.#audio.close().catch(()=>undefined);this.#audio=null;}
  this.#sending.clear();this.#release?.();this.#release=undefined;
  const id=this.#id;this.#id=null;
  if(id)void api(endpoint(id,'stop'),{},'POST',AbortSignal.timeout(5000)).then(()=>this.hooks.saved?.(),()=>{if(!this.#disposed)this.hooks.warning('연결이 돌아오면 지난 회의 전사를 확인하세요.');});
  if(!this.#disposed)this.hooks.state('stopped',message);
 }
 dispose(){this.#disposed=true;this.stop();}
}
