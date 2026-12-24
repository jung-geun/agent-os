import type {VoiceAudio,VoiceConnection} from './discord-voice-gateway.ts';
import {noEncoderMessage,opusPacketSamples,type VoiceOpusEncoder} from './discord-voice-opus.ts';
import type {VoiceCallCodec} from './voice-call-codec.ts';
import type {VoiceCloseReason} from '@agent-os/contracts/voice-call';
import type {VoiceParticipant,VoicePlayable,VoicePlayback,VoicePlaybackResult,VoiceTransport,VoiceTransportEvents} from './voice-transport.ts';

/*
 * A Discord voice channel as a VoiceTransport. Joining, leaving and the voice server's sockets stay with DiscordVoiceCalls
 * (discord-voice-call.ts, the driver); this maps what arrives (an SSRC's Opus packets with their user) to frames per participant, and
 * plays audio across a lost connection: a playback waits for the new connection and goes on with the next packet.
 */
export interface DiscordVoiceDriver {
 open():Promise<void>;
 leave():Promise<void>;
 participants():VoiceParticipant[];
 /** The set of participants whose audio is wanted changed. */
 receivingChanged():void;
}
interface Stream {id:string;last:number;samples:number}

export class DiscordVoiceTransport implements VoiceTransport {
 readonly kind='discord' as const;
 private events:VoiceTransportEvents|undefined;
 private connection:VoiceConnection|undefined;
 private readonly waiting=new Set<()=>void>();
 private readonly streams=new Map<number,Stream>();
 private readonly receiving=new Set<string>();
 private connections=0;private ended=false;
 constructor(readonly sessionId:string,readonly place:string,private readonly driver:DiscordVoiceDriver,private readonly encoder:VoiceOpusEncoder,private readonly codec:VoiceCallCodec){}

 async join(events:VoiceTransportEvents){this.events=events;await this.driver.open();}
 async leave(_reason:VoiceCloseReason){this.end();await this.driver.leave();}
 participants(){return this.driver.participants();}
 setReceiving(participantId:string,on:boolean){if(on)this.receiving.add(participantId);else this.receiving.delete(participantId);this.driver.receivingChanged();}
 wants(participantId:string){return this.receiving.has(participantId);}
 async canPlay(){return await this.encoder.tool().catch(()=>null)?null:noEncoderMessage;}

 // ---- What the driver tells ----

 /** The voice connection works (first, or again after a loss). */
 attach(connection:VoiceConnection){
  this.connection=connection;this.connections++;this.streams.clear();
  for(const wake of [...this.waiting])wake();
  this.events?.state('connected');
 }
 /** The voice connection is gone and a new one is being made. */
 lost(){if(!this.connection||this.ended)return;this.connection=undefined;this.events?.state('reconnecting');}
 /** The call is over: nothing plays or waits any more. */
 end(){this.ended=true;this.connection=undefined;this.receiving.clear();this.streams.clear();for(const wake of [...this.waiting])wake();}
 joined(participant:VoiceParticipant){this.events?.participantJoined(participant);}
 left(participantId:string){this.events?.participantLeft(participantId);}

 receive(audio:VoiceAudio){
  // The user of an SSRC is known once the server said so (op 5); without it, or without consent, the packet is dropped unread.
  if(this.ended||!audio.userId||!this.receiving.has(audio.userId))return;
  let stream=this.streams.get(audio.ssrc);
  if(!stream){stream={id:this.connections+':'+audio.ssrc,last:audio.timestamp,samples:0};this.streams.set(audio.ssrc,stream);}
  // The RTP clock is 32 bits wide and wraps; the distance to the newest packet is signed, so a late packet lies before it.
  const at=stream.samples+((audio.timestamp-stream.last)|0);
  if(at>stream.samples){stream.samples=at;stream.last=audio.timestamp;}
  this.events?.audio({participantId:audio.userId,streamId:stream.id,timestampMs:at/48,durationMs:(opusPacketSamples(audio.opus)||960)/48,audio:{codec:'opus',data:audio.opus}});
 }

 // ---- Playback ----

 private ready(signal:AbortSignal):Promise<VoiceConnection|null>{
  return new Promise(resolve=>{
   const check=()=>{
    if(!this.connection&&!this.ended&&!signal.aborted)return;
    this.waiting.delete(check);signal.removeEventListener('abort',check);
    resolve(this.ended||signal.aborted?null:this.connection??null);
   };
   this.waiting.add(check);signal.addEventListener('abort',check);check();
  });
 }

 play(audio:VoicePlayable,{onStart}:{onStart?:()=>void}):VoicePlayback{
  const controller=new AbortController(),{signal}=controller;
  let playedMs=0,started=false;
  const run=async():Promise<VoicePlaybackResult>=>{
   const source=audio.kind==='file'?(await this.encoder.encode({data:audio.data,name:audio.name},signal))[Symbol.iterator]():this.codec.encode(audio.chunks,audio.sampleRate,signal)[Symbol.asyncIterator]();
   const aborted=new Promise<IteratorResult<Uint8Array>>(resolve=>{signal.addEventListener('abort',()=>resolve({done:true,value:undefined}),{once:true});});
   let back:Uint8Array|undefined;
   // One reader over every connection: a packet taken for a connection that closed meanwhile goes out first on the next one.
   const packets:AsyncIterable<Uint8Array>={[Symbol.asyncIterator]:()=>({next:async()=>{
    if(back){const value=back;back=undefined;return {done:false,value};}
    return Promise.race([Promise.resolve(source.next()),aborted]);
   }})};
   try{
    for(;;){
     const connection=await this.ready(signal);
     if(!connection)return {outcome:this.ended?'closed':'interrupted',playedMs};
     const complete=await connection.play(packets,signal,ms=>{playedMs+=ms;if(!started){started=true;onStart?.();}},packet=>{back=packet;});
     if(signal.aborted)return {outcome:'interrupted',playedMs};
     if(complete)return {outcome:'completed',playedMs};
     // The connection closed under the playback; its loss may be reported a moment later than play() returns.
     if(this.connection===connection&&connection.isClosed)this.lost();
    }
   }finally{controller.abort();void source.return?.(undefined);}
  };
  const done=run().catch((error:unknown):VoicePlaybackResult=>signal.aborted?{outcome:'interrupted',playedMs}:{outcome:'failed',playedMs,error:error instanceof Error?error.message:String(error)});
  return {positionMs:()=>playedMs,stop:()=>{controller.abort();return playedMs;},done};
 }
}
