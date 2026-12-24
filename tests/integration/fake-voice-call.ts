import {randomUUID} from 'node:crypto';
import {createServer,type Server} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocketServer,type WebSocket} from 'ws';
import type {VoiceCloseReason} from '@agent-os/contracts/voice-call';
import type {NativeCompletion} from '../../apps/control/src/native-channel.ts';
import type {AudioInput,Transcription} from '../../apps/control/src/native-voice.ts';
import type {VoiceCallSession,VoiceSessionHost,VoiceSubmit} from '../../apps/control/src/voice-call-session.ts';
import type {VoiceParticipant,VoicePlayable,VoicePlayback,VoicePlaybackResult,VoiceTransport,VoiceTransportEvents} from '../../apps/control/src/voice-transport.ts';

/** 20 ms of 24 kHz mono PCM whose every sample is `value` (loud enough to be speech). */
export const pcmFrame=(value:number,ms=20)=>{const data=Buffer.alloc(24*ms*2);for(let at=0;at<data.length;at+=2)data.writeInt16LE(value,at);return data;};

/** A call in memory: people join, speak PCM and hear what is played, in real time. */
export class FakeVoiceTransport implements VoiceTransport {
 readonly kind='fake' as const;readonly sessionId=randomUUID();readonly place='시험 통화';
 events:VoiceTransportEvents|undefined;
 readonly people=new Map<string,VoiceParticipant>();
 readonly receiving=new Set<string>();
 /** Every 20 ms chunk that reached the call: which playback it was of, its first sample, and when. */
 readonly sent:{playback:number;value:number;at:number}[]=[];
 playbacks=0;left:VoiceCloseReason|null=null;online=true;joinError='';
 private readonly clocks=new Map<string,number>();
 constructor(...ids:string[]){for(const id of ids)this.people.set(id,{id,name:id,bot:false});}
 async join(events:VoiceTransportEvents){if(this.joinError)throw new Error(this.joinError);this.events=events;}
 async leave(reason:VoiceCloseReason){this.left??=reason;}
 participants(){return [...this.people.values()];}
 setReceiving(id:string,on:boolean){if(on)this.receiving.add(id);else this.receiving.delete(id);}
 async canPlay(){return null;}
 /** Delivers one frame whether or not it is wanted: the session must refuse it by itself. */
 frame(id:string,value:number,at?:number){const next=at??this.clocks.get(id)??0;if(at===undefined)this.clocks.set(id,next+20);this.events?.audio({participantId:id,streamId:'s-'+id,timestampMs:next,durationMs:20,audio:{codec:'pcm16',sampleRate:24_000,data:pcmFrame(value)}});}
 /** `ms` of speech at once (faster than real time). */
 say(id:string,value:number,ms:number){for(let at=0;at<ms;at+=20)this.frame(id,value);}
 async drop(ms:number){this.online=false;this.events?.state('reconnecting');await delay(ms);this.online=true;this.events?.state('connected');}
 play(audio:VoicePlayable,{onStart}:{onStart?:()=>void}):VoicePlayback{
  const id=++this.playbacks;let playedMs=0,stopped=false,wake=()=>{};
  const halt=new Promise<void>(resolve=>{wake=resolve;});
  const run=async():Promise<VoicePlaybackResult>=>{
   const source=audio.kind==='pcm16'?audio.chunks[Symbol.asyncIterator]():(async function*(){yield Buffer.from(audio.data);})();
   let rest=Buffer.alloc(0);
   for(;;){
    const next=await Promise.race([source.next(),halt.then(()=>null)]);
    if(stopped)return {outcome:'interrupted',playedMs};
    if(!next||next.done)return {outcome:'completed',playedMs};
    rest=Buffer.concat([rest,next.value as Buffer]);
    while(rest.length>=960){
     while(!this.online&&!stopped)await delay(5);
     if(stopped)return {outcome:'interrupted',playedMs};
     this.sent.push({playback:id,value:rest.readInt16LE(0),at:Date.now()});playedMs+=20;
     if(playedMs===20)onStart?.();
     rest=rest.subarray(960);
     await Promise.race([delay(20),halt]);
    }
   }
  };
  return {positionMs:()=>playedMs,stop:()=>{stopped=true;wake();return playedMs;},done:run()};
 }
}

/** The AgentOS side: allow list, conversation, runs that end when the test says so, and the text channel. */
export class FakeCallHost implements VoiceSessionHost {
 allowed=new Map<string,{userId:string;name:string}>();
 readonly submits:VoiceSubmit[]=[];readonly posts:{text:string;kind:string}[]=[];
 /** Completion callbacks per run; `auto` ends runs at once with this answer. */
 private readonly waiting=new Map<string,(result:NativeCompletion)=>void>();private readonly ended=new Map<string,NativeCompletion>();
 auto:string|null=null;polls=0;sameRun='';
 constructor(...ids:string[]){for(const id of ids)this.allowed.set(id,{userId:'user-'+id,name:id});}
 identify(id:string){return this.allowed.get(id)??null;}
 mention(speaker:{userId:string}){return '<'+speaker.userId+'>';}
 async submit(input:VoiceSubmit){this.submits.push(input);const runId=this.sameRun||'run-'+this.submits.length;if(this.auto!==null)this.finish(runId,this.auto);return {runId};}
 completion(runId:string){this.polls++;const ended=this.ended.get(runId);return ended?Promise.resolve(ended):new Promise<NativeCompletion>(resolve=>{this.waiting.set(runId,resolve);});}
 finish(runId:string,finalText:string,state:NativeCompletion['state']='succeeded'){const result={state,finalText,errorMessage:null,question:null};this.ended.set(runId,result);this.waiting.get(runId)?.(result);}
 async post(text:string,kind:string){this.posts.push({text,kind});}
 has(text:string){return this.posts.filter(item=>item.text.includes(text)).length;}
}

/** Speech recognition and synthesis: the transcript names the loudness of the speech, an answer is 24 kHz PCM of `answerMs`. */
export class FakeSpeech {
 readonly heard:AudioInput[]=[];readonly spoken:string[]=[];
 answerMs=200;sttDelayMs=0;
 async transcribe(audio:AudioInput,signal?:AbortSignal):Promise<Transcription>{
  this.heard.push(audio);
  if(this.sttDelayMs)await delay(this.sttDelayMs,undefined,{...signal?{signal}:{}}).catch(()=>undefined);
  return {ok:true,text:'말 '+Buffer.from(audio.data).readInt16LE(60),backend:'fake'};
 }
 async speakOnce(text:string){this.spoken.push(text);return {ok:true as const,data:pcmFrame(1000+this.spoken.length,this.answerMs),name:'answer.wav'};}
}

/** Answers of the fake realtime server for one response.create. */
export interface FakeAnswer {
 /** Milliseconds of audio and its sample value. */
 audioMs?:number;value?:number;transcript?:string;
 calls?:{name:string;arguments:string}[];
 /** Leaves the response open after its audio (the test ends it, or an interruption does). */
 hold?:boolean;
 status?:string;error?:{code:string;message:string};
 /** Closes the socket: before anything (`start`), or after the audio (`audio`). */
 drop?:'start'|'audio';
 usage?:unknown;
}
export const realtimeUsage={total_tokens:400,input_tokens:300,output_tokens:100,input_token_details:{text_tokens:100,audio_tokens:200,cached_tokens:0},output_token_details:{text_tokens:20,audio_tokens:80}};

/** OpenAI Realtime as far as this client goes: strict about the documented event names; records everything it is sent. */
export class FakeRealtime {
 readonly events:any[]=[];readonly sessions:any[]=[];readonly authorizations:(string|undefined)[]=[];
 answers:FakeAnswer[]=[];refuse=0;refuseSessions=0;
 private readonly http:Server;private readonly sockets:WebSocketServer;private socket:WebSocket|undefined;
 private active:string|null=null;private count=0;private readonly audioMs=new Map<string,number>();
 /** Protocol mistakes of the client (an unknown event, a second response while one is active, a truncation past the audio). */
 readonly mistakes:string[]=[];
 constructor(){
  this.http=createServer();this.sockets=new WebSocketServer({noServer:true});
  this.http.on('upgrade',(request,socket,head)=>{
   this.authorizations.push(request.headers.authorization);
   if(this.refuse){socket.end('HTTP/1.1 '+this.refuse+' Refused\r\nConnection: close\r\n\r\n');return;}
   this.sockets.handleUpgrade(request,socket,head,client=>this.accept(client));
  });
 }
 async listen(){await new Promise<void>(resolve=>this.http.listen(0,'127.0.0.1',resolve));return this;}
 get url(){return 'ws://127.0.0.1:'+(this.http.address() as {port:number}).port+'/v1/realtime';}
 get clients(){return this.sockets.clients.size;}
 async close(){for(const client of this.sockets.clients)client.terminate();await new Promise(resolve=>this.http.close(resolve));}
 drop(){this.socket?.terminate();}
 of(type:string){return this.events.filter(event=>event.type===type);}
 private send(event:Record<string,unknown>){if(this.socket?.readyState===1)this.socket.send(JSON.stringify({event_id:'event_'+(++this.count),...event}));}
 private accept(socket:WebSocket){
  this.socket=socket;this.active=null;
  this.send({type:'session.created',session:{type:'realtime'}});
  socket.on('message',raw=>{const event=JSON.parse(String(raw));this.events.push(event);this.handle(event);});
 }
 private handle(event:any){
  if(event.type==='session.update'){
   if(this.refuseSessions-->0){this.send({type:'error',error:{type:'invalid_request_error',code:'model_not_found',message:'no such model'}});return;}
   this.sessions.push(event.session);this.send({type:'session.updated',session:event.session});
  }else if(event.type==='conversation.item.create')this.send({type:'conversation.item.added',item:event.item});
  else if(event.type==='conversation.item.truncate'){const have=this.audioMs.get(event.item_id);if(have===undefined||event.audio_end_ms>have)this.mistakes.push('truncate '+event.audio_end_ms+' of '+have);else this.send({type:'conversation.item.truncated',item_id:event.item_id,audio_end_ms:event.audio_end_ms,content_index:0});}
  else if(event.type==='conversation.item.delete')this.send({type:'conversation.item.deleted',item_id:event.item_id});
  else if(event.type==='response.cancel'){
   if(!this.active)this.send({type:'error',error:{type:'invalid_request_error',code:'response_cancel_not_active',message:'nothing to cancel',event_id:event.event_id}});
   else{const id=this.active;this.active=null;this.send({type:'response.done',response:{id,status:'cancelled',output:[],usage:realtimeUsage}});}
  }else if(event.type==='response.create'){
   if(this.active){this.mistakes.push('second response');this.send({type:'error',error:{type:'invalid_request_error',code:'conversation_already_has_active_response',message:'active',event_id:event.event_id}});return;}
   this.answer(event.response??{});
  }else this.mistakes.push('unknown event '+event.type);
 }
 private answer(request:any){
  const answer=this.answers.shift()??{audioMs:100,transcript:'네.'},id='resp_'+(++this.count);
  if(answer.drop==='start'){this.drop();return;}
  this.active=id;
  this.send({type:'response.created',response:{id,status:'in_progress',metadata:request.metadata??null}});
  if(answer.audioMs){
   const item='item_'+(++this.count);this.audioMs.set(item,answer.audioMs);
   this.send({type:'response.output_item.added',response_id:id,item:{id:item,type:'message'}});
   for(let at=0;at<answer.audioMs;at+=100)this.send({type:'response.output_audio.delta',response_id:id,item_id:item,output_index:0,content_index:0,delta:pcmFrame(answer.value??2000,Math.min(100,answer.audioMs-at)).toString('base64')});
   if(answer.transcript)this.send({type:'response.output_audio_transcript.delta',response_id:id,item_id:item,delta:answer.transcript});
   if(!answer.hold)this.send({type:'response.output_audio.done',response_id:id,item_id:item});
  }
  if(answer.drop==='audio'){setTimeout(()=>this.drop(),30);return;}
  if(answer.hold)return;
  this.active=null;
  const output=(answer.calls??[]).map((call,index)=>({id:'fc_'+index+'_'+id,type:'function_call',status:'completed',call_id:'call_'+index+'_'+id,...call}));
  this.send({type:'response.done',response:{id,status:answer.status??'completed',...answer.error?{status_details:{type:'failed',error:answer.error}}:{},output,...'usage' in answer?{usage:answer.usage}:{usage:realtimeUsage}}});
 }
 /** Late audio of an answer that was cancelled, as a network may still deliver it. */
 late(responseId:string,value:number){this.send({type:'response.output_audio.delta',response_id:responseId,item_id:'item_late',output_index:0,content_index:0,delta:pcmFrame(value,200).toString('base64')});}
}

export const until=async(check:()=>unknown,what:string,ms=5000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await delay(5);}throw new Error('timed out waiting for '+what);};

/**
 * Twenty turns of two people who alternate, with one transport reconnect; every fourth answer is long and cut off by the other person.
 * Prints the numbers the call itself counted. They are of fakes: recognition, model, synthesis and network take no time, so what is left
 * is the silence that ends an utterance plus the time of this layer.
 */
export async function measure(label:string,{transport,session}:{transport:FakeVoiceTransport;session:VoiceCallSession},silenceMs:number,answer:(ms:number)=>void){
 const people=['ann','bob'],cuts:{playback:number;at:number}[]=[];
 for(let index=0;index<20;index++){
  const long=index%4===1;answer(long?2000:200);
  if(index===10)await transport.drop(50);
  if(index%4===2)cuts.push({playback:index,at:transport.sent.length});
  transport.say(people[index%2]!,5000+index,200);
  const of=()=>transport.sent.filter(item=>item.playback===index+1).length;
  await until(()=>of()>=(long?5:10),'answer '+(index+1));
  if(!long)await until(()=>!session.view().speaking,'the end of answer '+(index+1));
 }
 const leftover=cuts.reduce((sum,cut)=>sum+transport.sent.slice(cut.at).filter(item=>item.playback===cut.playback).length*20,0),{metrics}=session.view();
 console.info('[fake, '+label+'] turns '+metrics.turns+', end of speech to first audio p50 '+metrics.latencyP50Ms+' ms / p95 '+metrics.latencyP95Ms+' ms (of which '+silenceMs+' ms are the silence that ends an utterance), interruptions '+metrics.interruptions+' with '+leftover+' ms played afterwards, reconnects '+metrics.reconnects+', cost '+metrics.cost.kind+' '+metrics.cost.usd);
 return {metrics,leftover};
}
