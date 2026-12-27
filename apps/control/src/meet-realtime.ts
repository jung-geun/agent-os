import {WebSocket} from 'ws';
import {z} from 'zod';
import type {MeetSource} from '@agent-os/contracts/meet-listen';
import {resamplePcm16,type VoiceLive} from './native-voice-live.ts';

export interface MeetRealtime {
 transcribe(source:MeetSource,pcm:Buffer,rate:number,signal:AbortSignal):Promise<string>;
 close():void;
}
interface Socket {
 readonly readyState:number;
 on(event:'open'|'close'|'error',fn:()=>void):unknown;
 on(event:'message',fn:(event:{toString():string})=>void):unknown;
 send(data:string):void;
 terminate():void;
}
export type MeetSocketFactory=(key:string)=>Socket;
const dial:MeetSocketFactory=key=>new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription',{headers:{authorization:'Bearer '+key},handshakeTimeout:6000,maxPayload:128*1024});
const Event=z.object({type:z.string(),item_id:z.string().optional(),transcript:z.string().optional(),session:z.object({type:z.string().optional()}).optional()});
const failure=()=>new Error('Meet realtime transcription unavailable');

class SourceSocket {
 #socket:Socket;
 #ready:Promise<void>;
 #failReady:()=>void=()=>undefined;
 #result:{id?:string;resolve:(text:string)=>void;reject:(error:Error)=>void}|null=null;
 #closed=false;
 constructor(key:string,model:string,language:string,factory:MeetSocketFactory){
  const socket=this.#socket=factory(key);
  let ready=()=>{};
  this.#ready=new Promise<void>((resolve,reject)=>{ready=resolve;this.#failReady=()=>reject(failure());});
  void this.#ready.catch(()=>undefined);
  socket.on('open',()=>{
   try{this.send({type:'session.update',session:{type:'transcription',audio:{input:{format:{type:'audio/pcm',rate:24000},transcription:{model,...language?{language}:{}},turn_detection:null}}}});}catch{this.close();}
  });
  socket.on('message',input=>{
   let value:unknown;try{value=JSON.parse(input.toString());}catch{return;}
   const parsed=Event.safeParse(value);if(!parsed.success)return;
   const event=parsed.data;
   if(event.type==='session.updated'&&event.session?.type==='transcription'||event.type==='transcription_session.updated')ready();
   if(event.type==='error'||event.type==='conversation.item.input_audio_transcription.failed'){this.close();return;}
   const waiter=this.#result;if(!waiter||!event.item_id)return;
   if(event.type==='input_audio_buffer.committed')waiter.id=event.item_id;
   // Ignore response deltas, tool messages, and any unexpected output. A committed input item is the only accepted result.
   if(event.type==='conversation.item.input_audio_transcription.completed'&&event.item_id===waiter.id&&typeof event.transcript==='string')waiter.resolve(event.transcript);
  });
  socket.on('error',()=>this.close());socket.on('close',()=>this.close());
 }
 private send(value:unknown){if(this.#socket.readyState!==WebSocket.OPEN)throw failure();this.#socket.send(JSON.stringify(value));}
 async transcribe(pcm:Buffer,signal:AbortSignal){
  if(this.#closed)throw failure();signal.throwIfAborted();
  const stop=()=>this.close();signal.addEventListener('abort',stop,{once:true});
  try{
   await this.#ready;signal.throwIfAborted();
   return await new Promise<string>((resolve,reject)=>{
    this.#result={resolve,reject};
    this.send({type:'input_audio_buffer.append',audio:pcm.toString('base64')});
    this.send({type:'input_audio_buffer.commit'});
   });
  }finally{signal.removeEventListener('abort',stop);this.#result=null;}
 }
 close(){
  if(this.#closed)return;
  this.#closed=true;this.#failReady();this.#result?.reject(failure());
  if(this.#socket.readyState!==WebSocket.CLOSED)this.#socket.terminate();
 }
}
export function openAiMeetRealtime(key:string,language='',factory:MeetSocketFactory=dial):MeetRealtime{
 const sockets=new Map<MeetSource,SourceSocket>();
 return {
  async transcribe(source,pcm,rate,signal){
   const socket=sockets.get(source)??new SourceSocket(key,'gpt-live-transcribe',language.slice(0,2),factory);
   sockets.set(source,socket);
   try{return await socket.transcribe(resamplePcm16(pcm,rate,24000),signal);}catch(error){socket.close();throw error;}
  },
  close(){for(const socket of sockets.values())socket.close();sockets.clear();},
 };
}
/** A conversational VoiceLive session is never minted for a meeting. Reuse its selected connection, not its tool-bearing session. */
export async function meetRealtimeFor(voice:Pick<VoiceLive,'settings'|'options'>):Promise<MeetRealtime|null>{
 const settings=await voice.settings();
 if(settings.engine!=='realtime-openai'&&settings.engine!=='gpt-live')return null;
 const stt=(await voice.options.voice.settings()).stt;
 if(stt!=='auto'&&stt!=='openai')return null;
 const key=await voice.options.voice.options.keys.openai();
 return key?openAiMeetRealtime(key,settings.language):null;
}
