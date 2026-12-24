import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {realtimePrices,voiceCallLimits,VoiceCallSettings,VoiceCallSettingsPatch,VoiceCallView,type VoiceCallConnection,type VoiceCallEngine,type VoiceCallsStatus} from '@agent-os/contracts/voice-call';
import type {MetricFamily} from './metrics-export.ts';
import type {NativeVoice} from './native-voice.ts';
import type {VoiceCallCodec} from './voice-call-codec.ts';
import {PipelineEngine} from './voice-call-pipeline.ts';
import {RealtimeEngine,type RealtimeOptions} from './voice-call-realtime.ts';
import {VoiceCallSession,type VoiceSessionHost,type VoiceSessionTiming} from './voice-call-session.ts';
import type {VoiceTransport} from './voice-transport.ts';

/*
 * The voice calls of this AgentOS: the owner's settings, which engine a call may use, the calls that run and the numbers of the ones
 * that ended. Off by default. Kept: settings and per-call metrics. Never kept: audio, transcripts, results.
 *
 * OpenAI Realtime costs money, so a call uses it only when the owner switched it on and chose the API-key connection that pays. A call
 * that cannot have its engine does not start; it never changes to another engine or connection by itself.
 */

const settingsKey='voice-call-settings',historyKey='voice-call-history';
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
/** The OpenAI API-key connections (native-voice.ts openAiApiConnections). `key` is read when a call starts and kept only by its engine. */
export interface VoiceCallConnections {list():Promise<VoiceCallConnection[]>;key(id:string):Promise<string|undefined>}
export interface VoiceCallsOptions {
 store:Store;
 voice:Pick<NativeVoice,'transcribe'|'speakOnce'|'backends'|'settings'|'ttsBackend'>;
 connections:VoiceCallConnections;
 /** Overrides of the realtime engine and the pipeline (tests). */
 realtime?:Partial<Pick<RealtimeOptions,'url'|'connectMs'|'responseMs'|'retryMs'>>;
 quickMs?:number;
 onError?:(error:unknown)=>void;
}
const providerNames:Record<string,string>={openai:'OpenAI',gemini:'Google Gemini'};

export class VoiceCalls {
 private readonly running=new Map<string,VoiceCallSession>();
 private saving:Promise<unknown>=Promise.resolve();
 constructor(private readonly options:VoiceCallsOptions){}

 async settings():Promise<VoiceCallSettings>{
  const raw=await this.options.store.get(settingsKey);
  if(!raw)return VoiceCallSettings.parse({});
  // Settings that cannot be read switch the layer off rather than guess at a paid engine.
  try{return VoiceCallSettings.parse(JSON.parse(raw));}catch{return VoiceCallSettings.parse({});}
 }
 async update(patch:unknown):Promise<VoiceCallSettings>{
  const parsed=VoiceCallSettingsPatch.safeParse(patch);
  if(!parsed.success)throw new AppError('invalid_input','음성 통화 설정 값이 올바르지 않습니다: '+parsed.error.issues.map(issue=>issue.path.join('.')||'설정').join(', '),422);
  const next=VoiceCallSettings.parse({...await this.settings(),...parsed.data});
  if(parsed.data.realtimeConnectionId&&!(await this.options.connections.list()).some(item=>item.id===parsed.data.realtimeConnectionId))throw new AppError('invalid_input','고른 연결이 없거나 OpenAI API 키 연결이 아닙니다.',422);
  await this.options.store.set(settingsKey,JSON.stringify(next));
  return next;
 }
 async enabled(){return (await this.settings()).enabled;}

 /** Why an engine cannot start a call now, or null. */
 async refusal(engine:VoiceCallEngine,settings:VoiceCallSettings):Promise<string|null>{
  if(!settings.enabled)return '음성 통화 기능이 꺼져 있습니다.';
  if(engine==='pipeline'){
   const {stt}=await this.options.voice.settings(),backends=await this.options.voice.backends();
   return stt==='off'||!(stt==='auto'?backends.length:(backends as readonly string[]).includes(stt))?'받아쓰기(음성 인식)를 쓸 수 없습니다. 설정 › 에이전트 › 기본 › 음성에서 정하세요.':null;
  }
  if(!settings.realtimeEnabled)return 'OpenAI Realtime 엔진이 꺼져 있습니다. 유료 API라서 소유자가 직접 켜야 합니다.';
  if(!settings.realtimeConnectionId)return 'OpenAI Realtime에 쓸 API 키 연결을 소유자가 고르지 않았습니다.';
  if(!Object.hasOwn(realtimePrices,settings.realtimeModel))return '모델 '+settings.realtimeModel+'의 단가를 몰라 비용 한도를 지킬 수 없습니다. 단가를 아는 모델: '+Object.keys(realtimePrices).join(', ');
  return (await this.options.connections.list()).some(item=>item.id===settings.realtimeConnectionId)?null:'OpenAI Realtime에 쓰기로 고른 연결을 찾을 수 없습니다. 다른 연결로 바꾸지 않았습니다.';
 }

 async open(input:{transport:VoiceTransport;host:Omit<VoiceSessionHost,'closed'>;engine?:VoiceCallEngine;startedBy:string;timing:VoiceSessionTiming;codec:VoiceCallCodec}):Promise<{session:VoiceCallSession}|{refusal:string}>{
  const settings=await this.settings(),engine=input.engine??settings.engine,refusal=await this.refusal(engine,settings);
  if(refusal)return {refusal};
  const realtime=engine==='realtime-openai',apiKey=realtime?await this.options.connections.key(settings.realtimeConnectionId!):undefined;
  if(realtime&&!apiKey)return {refusal:'고른 연결의 API 키를 읽지 못했습니다. 다른 연결로 바꾸지 않았습니다.'};
  const {voice}=this.options,cloud=realtime?['OpenAI']:await this.pipelineProviders();
  const session=new VoiceCallSession(input.transport,{...input.host,closed:view=>{this.running.delete(view.id);void this.record(view);}},{
   ...input.timing,engine,providers:cloud,unpriced:!realtime&&cloud.length>0,maxMinutes:settings.maxMinutes,maxCostUsd:realtime?settings.maxCostUsd:null,captions:settings.captions,
   createEngine:host=>realtime
    ?new RealtimeEngine(host,{...this.options.realtime,apiKey:apiKey!,model:settings.realtimeModel,voice:settings.realtimeVoice,codec:input.codec,userId:input.startedBy})
    :new PipelineEngine(host,{voice,...this.options.quickMs?{quickMs:this.options.quickMs}:{}}),
  });
  this.running.set(session.id,session);
  return {session};
 }
 /** Companies the pipeline may send speech or answers to: every recogniser it may fall back to is named, not only the first. */
 private async pipelineProviders():Promise<string[]>{
  const {stt}=await this.options.voice.settings(),backends=await this.options.voice.backends(),tts=await this.options.voice.ttsBackend();
  const used=[...stt==='auto'?backends:backends.filter(item=>item===stt),...tts?[tts]:[]];
  return [...new Set(used.map(item=>providerNames[item]).filter((item):item is string=>!!item))];
 }

 /** Ends a running call (the owner's button). */
 async end(id:string):Promise<boolean>{
  const session=this.running.get(id);if(!session)return false;
  await session.close('hangup','-# 👋 소유자가 통화를 끝냈습니다.');
  return true;
 }
 async closeAll(){await Promise.all([...this.running.values()].map(session=>session.close('shutdown')));await this.saving;}

 // ---- Numbers ----

 async history():Promise<VoiceCallView[]>{
  try{return z.array(VoiceCallView).parse(JSON.parse(await this.options.store.get(historyKey)??'[]')).slice(0,voiceCallLimits.history);}catch{return [];}
 }
 private record(view:VoiceCallView){
  return this.saving=this.saving.then(async()=>{await this.options.store.set(historyKey,JSON.stringify([view,...await this.history()].slice(0,voiceCallLimits.history)));}).catch(error=>this.options.onError?.(error));
 }
 async status():Promise<VoiceCallsStatus>{
  const settings=await this.settings(),state=async(engine:VoiceCallEngine)=>{const reason=await this.refusal(engine,settings);return {ok:reason===null,reason};};
  const [connections,pipeline,realtime,history]=await Promise.all([this.options.connections.list(),state('pipeline'),state('realtime-openai'),this.history()]);
  return {settings,connections,engines:{pipeline,'realtime-openai':realtime},calls:[...this.running.values()].map(session=>session.view()),history};
 }
 /** Gauges for /metrics and the metrics history: counts only. */
 async families():Promise<MetricFamily[]>{
  const calls=[...this.running.values()].map(session=>session.view());
  if(!calls.length)return [];
  const labels=(call:VoiceCallView)=>({transport:call.transport,engine:call.engine});
  return [
   {name:'agentos_voice_call_active',help:'Voice calls the agent is in now.',type:'gauge',samples:calls.map(call=>({labels:labels(call),value:1}))},
   {name:'agentos_voice_call_consented',help:'Participants of running voice calls who consented.',type:'gauge',samples:calls.map(call=>({labels:labels(call),value:call.consented}))},
  ];
 }
}
