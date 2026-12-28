import {microphoneConstraints,sinkSupported,speechRecognitionError,type BrowserSpeechSupport} from './voice-live-model.ts';

/*
 * Browser audio of the live voice mode: the microphone (chosen device, echo cancellation, a level meter and raw frames through an
 * AudioWorklet) and the speaker (chosen output with setSinkId, a queue of clips, a PCM stream, a remote WebRTC stream, a test tone).
 */

/** The AudioWorklet that hands the page blocks of raw microphone samples (inline: no extra file to serve). */
const tapSource=`class AgentosTap extends AudioWorkletProcessor{constructor(){super();this.buffer=new Float32Array(2048);this.count=0;}
process(inputs){const channel=inputs[0]&&inputs[0][0];if(channel){for(let i=0;i<channel.length;i++){this.buffer[this.count++]=channel[i];if(this.count===this.buffer.length){this.port.postMessage(this.buffer.slice(0));this.count=0;}}}return true;}}
registerProcessor('agentos-tap',AgentosTap);`;

type ContextClass=typeof AudioContext;
const contextClass=():ContextClass|undefined=>(globalThis as unknown as {AudioContext?:ContextClass;webkitAudioContext?:ContextClass}).AudioContext??(globalThis as unknown as {webkitAudioContext?:ContextClass}).webkitAudioContext;

export function microphoneError(reason:unknown):string{
 const name=reason instanceof DOMException?reason.name:'';
 if(name==='NotAllowedError'||name==='SecurityError')return '마이크 사용이 허용되지 않았습니다. 브라우저 주소창의 마이크 권한을 확인하세요.';
 if(name==='NotFoundError'||name==='OverconstrainedError')return '선택한 마이크를 찾지 못했습니다. 다른 마이크를 고르세요.';
 if(name==='NotReadableError')return '마이크를 다른 프로그램이 쓰고 있어 열 수 없습니다.';
 return '마이크를 시작하지 못했습니다'+(reason instanceof Error&&reason.message?': '+reason.message:'.');
}

// ---- The browser's own speech recognition and voice (Web Speech API) ----

interface RecognitionResultLike {isFinal:boolean;0:{transcript:string};length:number}
interface RecognitionLike {
 lang:string;continuous:boolean;interimResults:boolean;maxAlternatives:number;
 onresult:((event:{resultIndex:number;results:ArrayLike<RecognitionResultLike>})=>void)|null;
 onerror:((event:{error:string})=>void)|null;onend:(()=>void)|null;onstart:(()=>void)|null;
 start():void;stop():void;abort():void;
}
type RecognitionClass=new()=>RecognitionLike;
const recognitionClass=():RecognitionClass|undefined=>{const scope=globalThis as unknown as {SpeechRecognition?:RecognitionClass;webkitSpeechRecognition?:RecognitionClass};return scope.SpeechRecognition??scope.webkitSpeechRecognition;};
export function browserSpeechSupport():BrowserSpeechSupport{
 const scope=globalThis as unknown as {speechSynthesis?:unknown;SpeechSynthesisUtterance?:unknown};
 return {stt:!!recognitionClass(),tts:!!scope.speechSynthesis&&!!scope.SpeechSynthesisUtterance};
}
/** Chrome (and Edge) recognition is done by a cloud service: the speech leaves this computer. */
export const isChromium=()=>typeof navigator!=='undefined'&&/Chrome|Chromium|Edg\//.test(navigator.userAgent);

/** Continuous browser speech recognition that restarts itself after the browser ends a run, until `stop`. */
export class BrowserListener {
 private recognition:RecognitionLike|null=null;
 private wanted=false;
 constructor(private readonly lang:string,private readonly handlers:{interim(text:string):void;final(text:string):void;error(message:string):void}){}
 get active(){return this.wanted;}
 start(){
  if(this.wanted)return;
  const Class=recognitionClass();
  if(!Class){this.handlers.error('이 브라우저에는 음성 인식(Web Speech API)이 없습니다.');return;}
  this.wanted=true;this.begin(Class);
 }
 private begin(Class:RecognitionClass){
  const recognition=new Class();this.recognition=recognition;
  recognition.lang=this.lang;recognition.continuous=true;recognition.interimResults=true;recognition.maxAlternatives=1;
  recognition.onresult=event=>{
   for(let index=event.resultIndex;index<event.results.length;index++){
    const result=event.results[index]!,text=result[0].transcript.trim();
    if(!text)continue;
    if(result.isFinal)this.handlers.final(text);else this.handlers.interim(text);
   }
  };
  recognition.onerror=event=>{
   const message=speechRecognitionError(event.error);
   if(message){this.wanted=false;this.handlers.error(message);}
  };
  recognition.onend=()=>{
   if(this.recognition!==recognition)return;
   this.recognition=null;
   if(this.wanted)setTimeout(()=>{if(this.wanted&&!this.recognition)try{this.begin(Class);}catch{this.wanted=false;}},150);
  };
  try{recognition.start();}catch{this.wanted=false;this.handlers.error('브라우저 음성 인식을 시작하지 못했습니다.');}
 }
 /** Stops listening; the words said so far still arrive as a final result. */
 stop(){this.wanted=false;const current=this.recognition;this.recognition=null;try{current?.stop();}catch{/* stopped */}}
 abort(){this.wanted=false;const current=this.recognition;this.recognition=null;if(current){current.onresult=null;current.onend=null;try{current.abort();}catch{/* stopped */}}}
}

export class MicInput {
 private analyser:AnalyserNode|null=null;
 private samples=new Float32Array(1024);
 private nodes:AudioNode[]=[];
 private frameListener:((frame:Float32Array,rate:number)=>void)|null=null;
 muted=false;
 private constructor(readonly stream:MediaStream,readonly context:AudioContext|null){}
 /** Opens the chosen microphone. `frames` turns on raw sample blocks (pipeline and Gemini need them; WebRTC does not). */
 static async open(deviceId:string,frames=false):Promise<MicInput>{
  const stream=await navigator.mediaDevices.getUserMedia({audio:microphoneConstraints(deviceId)});
  const Context=contextClass();
  const mic=new MicInput(stream,Context?new Context():null);
  try{await mic.wire(frames);}catch{/* the meter is optional; audio still flows */}
  return mic;
 }
 private async wire(frames:boolean){
  const context=this.context;if(!context)return;
  if(context.state==='suspended')await context.resume().catch(()=>undefined);
  const source=context.createMediaStreamSource(this.stream);
  this.analyser=context.createAnalyser();this.analyser.fftSize=1024;
  source.connect(this.analyser);this.nodes.push(source,this.analyser);
  if(!frames)return;
  const deliver=(frame:Float32Array)=>{if(!this.muted)this.frameListener?.(frame,context.sampleRate);};
  if(context.audioWorklet&&typeof AudioWorkletNode!=='undefined'){
   const url=URL.createObjectURL(new Blob([tapSource],{type:'application/javascript'}));
   try{await context.audioWorklet.addModule(url);}finally{URL.revokeObjectURL(url);}
   const tap=new AudioWorkletNode(context,'agentos-tap');
   tap.port.onmessage=event=>deliver(event.data as Float32Array);
   // A silent sink keeps the graph pulling samples without sending the microphone to the speakers.
   const mute=context.createGain();mute.gain.value=0;
   source.connect(tap);tap.connect(mute);mute.connect(context.destination);
   this.nodes.push(tap,mute);
  }else{
   const processor=context.createScriptProcessor(2048,1,1);
   processor.onaudioprocess=event=>deliver(new Float32Array(event.inputBuffer.getChannelData(0)));
   const mute=context.createGain();mute.gain.value=0;
   source.connect(processor);processor.connect(mute);mute.connect(context.destination);
   this.nodes.push(processor,mute);
  }
 }
 onFrame(listener:((frame:Float32Array,rate:number)=>void)|null){this.frameListener=listener;}
 /** The current input level, 0..1 (RMS of the latest samples); 0 while muted. */
 level():number{
  if(!this.analyser||this.muted)return 0;
  this.analyser.getFloatTimeDomainData(this.samples);
  let sum=0;for(const value of this.samples)sum+=value*value;
  return Math.sqrt(sum/this.samples.length);
 }
 setMuted(muted:boolean){this.muted=muted;for(const track of this.stream.getAudioTracks())track.enabled=!muted;}
 close(){
  this.frameListener=null;
  for(const node of this.nodes){try{node.disconnect();}catch{/* gone */}}
  for(const track of this.stream.getTracks())track.stop();
  void this.context?.close().catch(()=>undefined);
 }
}

type QueuedClip={url:string;resolve:()=>void;onStart:(()=>void)|undefined};
/**
 * Where the assistant's voice goes. One <audio> element carries everything (clips, the PCM stream through a MediaStream, or the WebRTC
 * track), so `setSinkId` on it picks the speaker for every engine. Without setSinkId (Safari) the system output is used.
 */
export class Speaker {
 readonly element:HTMLAudioElement;
 private queue:QueuedClip[]=[];
 private current:QueuedClip|null=null;
 private pcm:{context:AudioContext;destination:MediaStreamAudioDestinationNode;next:number;sources:Set<AudioBufferSourceNode>}|null=null;
 private sink='default';
 onSpeaking:((on:boolean)=>void)|null=null;
 constructor(){
  this.element=document.createElement('audio');
  this.element.autoplay=true;
  this.element.setAttribute('data-voice-live-output','');
  this.element.onended=()=>this.advance();
  this.element.onerror=()=>{if(this.current)this.advance();};
 }
 get canChooseOutput(){return sinkSupported(globalThis as unknown as {HTMLMediaElement?:{prototype:object}});}
 async setSink(id:string):Promise<boolean>{
  this.sink=id;
  const element=this.element as HTMLAudioElement&{setSinkId?:(id:string)=>Promise<void>};
  if(!element.setSinkId)return false;
  try{await element.setSinkId(id==='default'?'':id);return true;}catch{return false;}
 }
 get sinkId(){return this.sink;}
 get speaking(){return this.current!==null||this.queue.length>0||(this.pcm?.sources.size??0)>0||this.utterances.size>0;}
 private readonly utterances=new Set<SpeechSynthesisUtterance>();
 private browserVoice:SpeechSynthesisVoice|null|undefined;
 /** The browser voice in use, once it has spoken. */
 get browserVoiceName(){return this.browserVoice?.name??null;}
 /** Speaks with the browser's voice (always the system output: setSinkId does not apply to speechSynthesis). */
 speakBrowser(text:string,lang:string,onStart?:()=>void):Promise<void>{
  return new Promise(resolve=>{
   const synthesis=globalThis.speechSynthesis;
   if(!synthesis||typeof SpeechSynthesisUtterance==='undefined'){resolve();return;}
   if(this.browserVoice===undefined){
    const voices=synthesis.getVoices?.()??[];
    this.browserVoice=voices.find(voice=>voice.lang===lang)??voices.find(voice=>voice.lang.split('-')[0]===lang.split('-')[0])??voices.find(voice=>voice.default)??null;
   }
   const utterance=new SpeechSynthesisUtterance(text);utterance.lang=lang;
   if(this.browserVoice)utterance.voice=this.browserVoice;
   const done=()=>{if(this.utterances.delete(utterance)){if(!this.utterances.size)this.onSpeaking?.(this.speaking);}resolve();};
   utterance.onstart=()=>{if(this.utterances.has(utterance))onStart?.();};
   utterance.onend=done;utterance.onerror=done;
   this.utterances.add(utterance);this.onSpeaking?.(true);
   synthesis.speak(utterance);
  });
 }
 /** Plays a clip after the ones before it; resolves when it ended or was stopped. */
 enqueue(blob:Blob,onStart?:()=>void):Promise<void>{
  return new Promise(resolve=>{
   this.queue.push({url:URL.createObjectURL(blob),resolve,onStart});
   if(!this.current)this.advance();
  });
 }
 private advance(){
  if(this.current){URL.revokeObjectURL(this.current.url);this.current.resolve();this.current=null;}
  const next=this.queue.shift();
  if(!next){this.onSpeaking?.(this.speaking);return;}
  this.current=next;
  this.element.srcObject=null;
  this.element.src=next.url;
  this.onSpeaking?.(true);
  void this.element.play().then(()=>{if(this.current===next)next.onStart?.();},()=>{if(this.current===next)this.advance();});
 }
 /** Stops everything at once (barge-in, mute of the assistant, end). */
 stop(){
  if(this.utterances.size){this.utterances.clear();try{globalThis.speechSynthesis?.cancel();}catch{/* none */}}
  const pending=[...this.queue];this.queue=[];
  for(const item of pending){URL.revokeObjectURL(item.url);item.resolve();}
  if(this.current){this.element.pause();this.element.removeAttribute('src');const item=this.current;this.current=null;URL.revokeObjectURL(item.url);item.resolve();}
  if(this.pcm){for(const source of this.pcm.sources){try{source.stop();}catch{/* ended */}}this.pcm.sources.clear();this.pcm.next=0;}
  this.onSpeaking?.(false);
 }
 /** The remote audio of a WebRTC call. */
 attachStream(stream:MediaStream){
  this.element.removeAttribute('src');
  this.element.srcObject=stream;
  void this.element.play().catch(()=>undefined);
 }
 /** Streams float PCM (Gemini Live output) with no gaps between chunks. */
 playPcm(samples:Float32Array,rate:number){
  if(!this.pcm){
   const Context=contextClass();if(!Context)return;
   const context=new Context();
   const destination=context.createMediaStreamDestination();
   this.pcm={context,destination,next:0,sources:new Set()};
   this.element.removeAttribute('src');
   this.element.srcObject=destination.stream;
   void this.element.play().catch(()=>undefined);
  }
  const {context,destination}=this.pcm;
  if(context.state==='suspended')void context.resume();
  const buffer=context.createBuffer(1,samples.length,rate);
  buffer.copyToChannel(samples as Float32Array<ArrayBuffer>,0);
  const source=context.createBufferSource();
  source.buffer=buffer;source.connect(destination);
  const at=Math.max(context.currentTime+0.03,this.pcm.next);
  source.start(at);this.pcm.next=at+buffer.duration;
  const pcm=this.pcm;
  pcm.sources.add(source);this.onSpeaking?.(true);
  source.onended=()=>{pcm.sources.delete(source);if(!pcm.sources.size)this.onSpeaking?.(this.speaking);};
 }
 /** A short two-note chime on the chosen output. */
 async testTone(){
  const Context=contextClass();if(!Context)return;
  const context=new Context(),destination=context.createMediaStreamDestination(),gain=context.createGain();
  gain.gain.value=0.15;gain.connect(destination);
  for(const [index,frequency] of [660,880].entries()){
   const tone=context.createOscillator();tone.frequency.value=frequency;tone.connect(gain);
   tone.start(context.currentTime+index*0.22);tone.stop(context.currentTime+index*0.22+0.18);
  }
  const probe=document.createElement('audio') as HTMLAudioElement&{setSinkId?:(id:string)=>Promise<void>};
  if(probe.setSinkId&&this.sink!=='default')await probe.setSinkId(this.sink).catch(()=>undefined);
  probe.srcObject=destination.stream;
  await probe.play().catch(()=>undefined);
  await new Promise(resolve=>setTimeout(resolve,600));
  probe.pause();probe.srcObject=null;await context.close().catch(()=>undefined);
 }
 close(){
  this.stop();
  this.element.pause();this.element.srcObject=null;this.element.removeAttribute('src');
  if(this.pcm){void this.pcm.context.close().catch(()=>undefined);this.pcm=null;}
 }
}
