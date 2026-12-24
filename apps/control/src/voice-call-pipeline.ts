import type {NativeVoice,Transcription} from './native-voice.ts';
import {utteranceFile} from './voice-call-codec.ts';
import {reasonOf,type VoiceEngine,type VoiceEngineHost,type VoiceTurn} from './voice-call-session.ts';
import type {VoicePlaybackResult} from './voice-transport.ts';

/*
 * The default engine: speech to text (native-voice.ts) → the AgentOS conversation → text to speech. Recognition of an utterance starts
 * as soon as it ends, also while an earlier one is still answered. An answer that is there within a few seconds is spoken as it is; a
 * longer run gets one short notice and goes on by itself (VoiceCallSession delivers its result).
 */

export type PipelineVoice=Pick<NativeVoice,'transcribe'|'speakOnce'>;
export interface PipelineOptions {voice:PipelineVoice;/** An answer within this time is spoken directly (default 12 s). */quickMs?:number}

export class PipelineEngine implements VoiceEngine {
 readonly kind='pipeline' as const;
 private readonly heard=new Map<string,Promise<Transcription>>();
 constructor(private readonly host:VoiceEngineHost,private readonly options:PipelineOptions){}
 async start(){/* nothing to connect */}
 prepare(turn:VoiceTurn,signal:AbortSignal){
  const file=utteranceFile(turn.frames);
  this.heard.set(turn.key,this.options.voice.transcribe(file,signal).catch((error:unknown):Transcription=>({ok:false,code:'failed',message:reasonOf(error)})));
  signal.addEventListener('abort',()=>this.heard.delete(turn.key),{once:true});
 }
 async turn(turn:VoiceTurn,signal:AbortSignal){
  if(!this.heard.has(turn.key))this.prepare(turn,signal);
  const heard=await this.heard.get(turn.key)!;
  this.heard.delete(turn.key);
  if(signal.aborted)return;
  if(!heard.ok){this.host.note('stt:'+heard.code,'-# ⚠️ 음성을 글자로 바꾸지 못했습니다: '+heard.message);return;}
  const text=heard.text.trim();
  if(!text)return;
  this.host.heard(turn,text);
  const {work,joined}=await this.host.startWork(turn,text,{index:0,composed:false,follow:true});
  // Words that went into a run already followed: its one result answers them too.
  if(joined)return;
  const answer=await this.host.quick(work,this.options.quickMs??12_000,signal);
  if(answer===null){
   if(!signal.aborted&&work.state==='running')await this.say('확인하고 있습니다. 끝나면 알려 드릴게요.',{turn,signal});
   return;
  }
  this.host.said(answer,work);
  this.host.settle(work,await this.say(answer,{turn,signal}));
 }
 private async say(text:string,options:{turn?:VoiceTurn;signal:AbortSignal}):Promise<VoicePlaybackResult>{
  const spoken=await this.options.voice.speakOnce(text);
  if(options.signal.aborted)return {outcome:'closed',playedMs:0};
  if(!spoken.ok){this.host.note('tts','-# ⚠️ 음성 답변을 만들지 못했습니다: '+spoken.message);return {outcome:'failed',playedMs:0,error:spoken.message};}
  const result=await this.host.speak({kind:'file',data:spoken.data,name:spoken.name},options);
  if(result.outcome==='failed')this.host.note('play','-# ⚠️ 음성 답변을 보내지 못했습니다: '+(result.error??'알 수 없는 오류').slice(0,300));
  return result;
 }
 interrupted(){/* the playback is stopped by the session; nothing is left here */}
 deliver(text:string,signal:AbortSignal){return this.say(text,{signal});}
 forget(){/* waiting recognitions end with the participant's signal */}
 close(){this.heard.clear();}
}
