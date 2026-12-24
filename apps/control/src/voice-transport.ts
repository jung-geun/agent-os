import type {VoiceCloseReason,VoiceTransportKind} from '@agent-os/contracts/voice-call';

/*
 * What a call transport gives the voice session layer (voice-call-session.ts) and takes from it. The layer knows nothing about
 * Discord, LiveKit, Teams or Zoom; docs/voice-calls.md says what each later transport needs to implement this.
 *
 * Rules every transport keeps:
 *  - audio arrives per participant and is never mixed. A transport that only offers mixed audio cannot be used: a speaker could not be
 *    told apart, and consent could not be kept;
 *  - `participantId` is the platform's own stable, authenticated user id (never a display name). Audio whose sender is not known yet is
 *    dropped by the transport, not guessed;
 *  - `timestampMs` is unwrapped and grows with the media time of its stream; late and repeated frames are allowed;
 *  - nothing is received from a participant until `setReceiving(id,true)`;
 *  - a playback pauses while the transport reconnects and goes on at the same place afterwards; its position counts audio handed to the
 *    call, not audio still waiting.
 */

export type VoiceFrameAudio=
 /** One Opus packet (RTP clock 48 kHz). */
 |{codec:'opus';data:Buffer}
 /** 16-bit little-endian mono samples. */
 |{codec:'pcm16';sampleRate:number;data:Buffer};

export interface VoiceFrame {
 participantId:string;
 /** One media stream of the participant; a new one starts its own timestamps (a rejoin, a new track). */
 streamId:string;
 timestampMs:number;durationMs:number;
 audio:VoiceFrameAudio;
}
export interface VoiceParticipant {id:string;name:string|null;bot:boolean}

export interface VoiceTransportEvents {
 participantJoined(participant:VoiceParticipant):void;
 participantLeft(participantId:string):void;
 audio(frame:VoiceFrame):void;
 /** `reconnecting` when the media connection broke and is being restored, `connected` when it works again. */
 state(state:'connected'|'reconnecting'):void;
 /** The call is over and the transport will not come back. */
 closed(reason:VoiceCloseReason,message:string):void;
}

/** Audio to play: a finished file (mp3, m4a, wav) or 16-bit mono PCM that is still being made. */
export type VoicePlayable=
 |{kind:'file';data:Uint8Array;name:string}
 |{kind:'pcm16';sampleRate:number;chunks:AsyncIterable<Buffer>};
export interface VoicePlaybackResult {outcome:'completed'|'interrupted'|'closed'|'failed';playedMs:number;error?:string}
export interface VoicePlayback {
 /** How much of this audio was handed to the call. */
 positionMs():number;
 /** Stops at once: nothing of this audio is sent afterwards. Returns the final position. */
 stop():number;
 readonly done:Promise<VoicePlaybackResult>;
}

export interface VoiceTransport {
 readonly kind:VoiceTransportKind;
 /** This call, unique per join. */
 readonly sessionId:string;
 /** Where the call is, for the owner's status view ("라운지"). */
 readonly place:string;
 /** Joins; rejects with a reason a person can read. Events may arrive before it resolves. */
 join(events:VoiceTransportEvents):Promise<void>;
 /** Leaves and releases every socket; safe to call twice. */
 leave(reason:VoiceCloseReason):Promise<void>;
 participants():VoiceParticipant[];
 /** Whether a participant's audio is wanted at all. Off is the start state. */
 setReceiving(participantId:string,on:boolean):void;
 /** Whether sound can be played, and why not (no encoder on this computer). */
 canPlay():Promise<string|null>;
 play(audio:VoicePlayable,options:{onStart?:()=>void}):VoicePlayback;
}

/** PCM that is written by one side and read by a transport; `end` finishes it, `cancel` also drops what was not read. */
export class PcmStream implements AsyncIterable<Buffer> {
 private chunks:Buffer[]=[];private ended=false;private wake:(()=>void)|null=null;
 /** Everything written so far. */
 bytes=0;
 write(chunk:Buffer){if(this.ended||!chunk.byteLength)return;this.chunks.push(chunk);this.bytes+=chunk.byteLength;this.poke();}
 end(){this.ended=true;this.poke();}
 cancel(){this.chunks=[];this.end();}
 private poke(){const wake=this.wake;this.wake=null;wake?.();}
 async *[Symbol.asyncIterator](){
  for(;;){
   const chunk=this.chunks.shift();
   if(chunk){yield chunk;continue;}
   if(this.ended)return;
   await new Promise<void>(resolve=>{this.wake=resolve;});
  }
 }
}
