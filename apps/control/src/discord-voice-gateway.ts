import {createSocket,type Socket} from 'node:dgram';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {chooseMode,ipDiscoveryRequest,opusPayloadType,opusSilence,readIpDiscovery,readRtpHeader,rtpHeader,VoiceCrypto,type VoiceEncryptionMode} from './discord-voice-rtp.ts';
import {opusPacketSamples} from './discord-voice-opus.ts';
import {DAVE_PROTOCOL_VERSION,DaveSession} from './discord-dave-session.ts';

/*
 * One Discord voice connection (https://discord.com/developers/docs/topics/voice-connections): the voice WebSocket (gateway v8) and
 * its UDP socket. Identify → Hello/Ready → IP discovery → Select Protocol → Session Description; heartbeats carry seq_ack (v8);
 * a dropped socket is resumed (op 7) a few times. Received RTP is decrypted and handed on with the user its SSRC belongs to (op 5
 * Speaking from the server); answers are sent as paced Opus packets with op 5 Speaking around them.
 *
 * DAVE (end-to-end encryption, https://github.com/discord/dave-protocol/blob/main/protocol.md) runs when the server info names the
 * voice channel (the MLS group id): Identify says max_dave_protocol_version 1, Session Description's dave_protocol_version starts a
 * DaveSession (discord-dave-session.ts), binary messages (uint16 seq, uint8 opcode, payload) and JSON opcodes 11, 13, 21, 22 and 24
 * go to it, and our binary replies are sent as uint8 opcode + payload. Media: each Opus frame is DAVE-encrypted first and then
 * sealed with the transport cipher (RTP); received packets are opened with the transport cipher and then DAVE-decrypted with the
 * sender's key (the SSRC's user from op 5). While a transition is pending our frames are dropped rather than sent in the clear;
 * protocol version 0 (Stage channels, downgraded calls) passes frames through unchanged. Without a channel id DAVE is not offered
 * (max_dave_protocol_version 0) and close code 4017 is reported as `dave`.
 */

const Frame=z.object({op:z.number().int(),d:z.unknown(),seq:z.number().int().optional()});
const Hello=z.object({heartbeat_interval:z.number().positive().max(600_000)});
const Ready=z.object({ssrc:z.number().int().nonnegative(),ip:z.string().min(1).max(100),port:z.number().int().min(1).max(65535),modes:z.array(z.string()).max(50)});
const Description=z.object({mode:z.string(),secret_key:z.array(z.number().int().min(0).max(255)).length(32),dave_protocol_version:z.number().int().nonnegative().optional()});
const Speaking=z.object({user_id:z.string().regex(/^\d{5,25}$/),ssrc:z.number().int().nonnegative(),speaking:z.number().int().optional()});
const ClientsConnect=z.object({user_ids:z.array(z.string()).max(1000)});
const ClientDisconnect=z.object({user_id:z.string()});

/** Close codes after which Discord says not to reconnect or resume, with what they mean. */
export const voiceCloseReasons:Readonly<Record<number,string>>={
 4004:'음성 서버 인증에 실패했습니다.',4006:'음성 세션이 더 이상 유효하지 않습니다.',4011:'음성 서버를 찾지 못했습니다.',4012:'음성 프로토콜을 인식하지 못했습니다.',
 4014:'음성 채널에서 연결이 끊겼습니다(추방되었거나 채널이 바뀌었습니다).',4016:'암호화 방식을 인식하지 못했습니다.',
 4017:'이 채널은 종단간 암호화(DAVE)를 요구하는데 DAVE 연결을 맺지 못했습니다.',
 4020:'음성 서버에 잘못된 요청을 보냈습니다.',4021:'음성 서버 요청 제한으로 끊겼습니다.',4022:'통화가 종료되었습니다(채널 삭제 또는 음성 서버 변경).',
};
const resumable=new Set([1000,1001,1005,1006,4015,4009]);

export interface VoiceServerInfo {endpoint:string;token:string;guildId:string;userId:string;sessionId:string;/** The voice channel: DAVE's MLS group id. Without it DAVE is not offered. */channelId?:string}
export interface VoiceAudio {ssrc:number;userId:string|null;sequence:number;timestamp:number;opus:Buffer}
export class VoiceConnectError extends Error {
 constructor(message:string,readonly code:number|null,readonly dave=false){super(message);this.name='VoiceConnectError';}
}
export interface VoiceConnectionOptions {
 WebSocket?:typeof WebSocket;
 /** The voice WebSocket URL for an endpoint (tests point it at ws://127.0.0.1). Default wss://<endpoint>/?v=8. */
 url?:(endpoint:string)=>string;
 /** Gives up the handshake after this long (default 15 s). */
 handshakeMs?:number;
 /** Resumes tried after a dropped socket before giving up (default 3). */
 resumes?:number;
 /** Offer DAVE when the channel is known (default true). */
 dave?:boolean;
 /** How long play() waits for DAVE keys before dropping frames (default 5 s). */
 daveWaitMs?:number;
 /** DAVE diagnostics. */
 daveLog?:(message:string)=>void;
}
export interface VoiceConnectionEvents {
 onAudio?:(audio:VoiceAudio)=>void;
 onSpeaking?:(event:{userId:string;ssrc:number;speaking:number})=>void;
 onClientDisconnect?:(userId:string)=>void;
 /** The connection ended for good (not after a successful resume); `error` says why when it was not closed by us. */
 onClose?:(error:VoiceConnectError|null)=>void;
}

/** The default URL: the endpoint as Discord gives it (host[:port], no scheme), refused when it is anything else. */
export function voiceUrl(endpoint:string){
 if(!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(endpoint))throw new VoiceConnectError('음성 서버 주소가 올바르지 않습니다.',null);
 return 'wss://'+endpoint+'/?v=8';
}

export class VoiceConnection {
 private socket?:WebSocket;
 private udp?:Socket;
 private crypto?:VoiceCrypto;
 private ready?:z.infer<typeof Ready>;
 private heartbeat?:NodeJS.Timeout;
 private awaitingAck=false;
 private seq=-1;
 private closed=false;
 private resumesLeft:number;
 private selected=false;
 private readonly users=new Map<number,string>();
 /** Users the voice server said are in the call (op 11/13): the only ones DAVE accepts in Add proposals. */
 private readonly connected=new Set<string>();
 private sequence=Math.floor(Math.random()*0xffff);
 private timestamp=Math.floor(Math.random()*0xffffffff)>>>0;
 private speaking=false;
 /** Frames not sent because DAVE had no key yet. */
 daveDropped=0;
 private settle?:{resolve:()=>void;reject:(error:VoiceConnectError)=>void};
 /** Set when the server sent DAVE binary opcodes or asked for DAVE. */
 daveSeen=false;
 /** The DAVE state once Session Description arrived (when DAVE was offered). */
 dave:DaveSession|null=null;
 mode:VoiceEncryptionMode|null=null;

 constructor(readonly server:VoiceServerInfo,readonly events:VoiceConnectionEvents={},readonly options:VoiceConnectionOptions={}){this.resumesLeft=options.resumes??3;}

 get ssrc(){return this.ready?.ssrc??null;}
 /** Whether this connection offers DAVE (Identify max_dave_protocol_version 1). */
 get daveOffered(){return this.options.dave!==false&&!!this.server.channelId&&/^\d{5,25}$/.test(this.server.channelId);}
 /** The user a received SSRC belongs to, as the server said with op 5. */
 userOf(ssrc:number){return this.users.get(ssrc)??null;}
 /** Every SSRC whose user is known. */
 speakers(){return [...this.users];}

 /** Opens the connection; resolves once audio can flow both ways, rejects with the reason it cannot. */
 connect():Promise<void>{
  return new Promise<void>((resolve,reject)=>{
   const timer=setTimeout(()=>this.fail(new VoiceConnectError('음성 서버 연결 시간이 초과되었습니다.',null)),this.options.handshakeMs??15_000);
   this.settle={resolve:()=>{clearTimeout(timer);resolve();},reject:error=>{clearTimeout(timer);reject(error);}};
   try{this.open(false);}catch(error){this.fail(error instanceof VoiceConnectError?error:new VoiceConnectError(error instanceof Error?error.message:String(error),null));}
  });
 }

 private open(resume:boolean){
  const Socket=this.options.WebSocket??WebSocket;
  const socket=new Socket((this.options.url??voiceUrl)(this.server.endpoint));
  socket.binaryType='arraybuffer';
  this.socket=socket;
  const send=(op:number,d:unknown)=>{if(this.socket===socket&&socket.readyState===1)socket.send(JSON.stringify({op,d}));};
  socket.addEventListener('open',()=>{
   if(resume)send(7,{server_id:this.server.guildId,session_id:this.server.sessionId,token:this.server.token,seq_ack:this.seq});
   else send(0,{server_id:this.server.guildId,user_id:this.server.userId,session_id:this.server.sessionId,token:this.server.token,max_dave_protocol_version:this.daveOffered?DAVE_PROTOCOL_VERSION:0});
  });
  socket.addEventListener('message',event=>{
   if(this.socket!==socket)return;
   // Binary messages are DAVE (MLS) opcodes: a sequence number, the opcode and its payload.
   if(typeof event.data!=='string'){
    const bytes=Buffer.from(event.data as ArrayBuffer);
    if(bytes.byteLength>=3)this.seq=(bytes[0]!<<8)|bytes[1]!;
    this.daveSeen=true;
    this.dave?.handleBinary(bytes);
    return;
   }
   let frame:z.infer<typeof Frame>;
   try{frame=Frame.parse(JSON.parse(event.data));}catch{return;}
   if(frame.seq!==undefined)this.seq=frame.seq;
   try{this.handle(frame,send);}catch(error){this.fail(new VoiceConnectError('음성 서버의 응답을 읽지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,160),null));}
  });
  socket.addEventListener('close',event=>{
   if(this.socket!==socket)return;
   clearTimeout(this.heartbeat);
   if(this.closed)return;
   const known=voiceCloseReasons[event.code];
   if(event.code===4017){this.fail(new VoiceConnectError(known!,4017,true));return;}
   // Resumable only once the session is up (Select Protocol was sent); before that the handshake simply failed.
   if(this.selected&&this.crypto&&!known&&(resumable.has(event.code)||event.code>=4000)&&this.resumesLeft>0){
    this.resumesLeft--;
    setTimeout(()=>{if(!this.closed)try{this.open(true);}catch{this.fail(new VoiceConnectError('음성 서버에 다시 연결하지 못했습니다.',event.code));}},250).unref?.();
    return;
   }
   this.fail(new VoiceConnectError(known??'음성 서버 연결이 끊겼습니다(코드 '+event.code+').',event.code,this.daveSeen&&!known));
  });
 }

 private handle(frame:z.infer<typeof Frame>,send:(op:number,d:unknown)=>void){
  const {op,d}=frame;
  if(op===8){
   const {heartbeat_interval:interval}=Hello.parse(d);
   clearTimeout(this.heartbeat);this.awaitingAck=false;
   const beat=()=>{
    if(this.closed)return;
    if(this.awaitingAck){this.socket?.close(4000);return;}
    this.awaitingAck=true;
    send(3,{t:Date.now(),seq_ack:this.seq});
    this.heartbeat=setTimeout(beat,interval);this.heartbeat.unref?.();
   };
   this.heartbeat=setTimeout(beat,Math.min(interval,5_000)*Math.random());this.heartbeat.unref?.();
  }else if(op===6)this.awaitingAck=false;
  else if(op===2){
   this.ready=Ready.parse(d);
   const mode=chooseMode(this.ready.modes);
   if(!mode)throw new Error('지원하는 암호화 방식이 없습니다('+this.ready.modes.join(', ')+')');
   this.mode=mode;
   void this.discover(mode,send);
  }else if(op===4){
   const description=Description.parse(d);
   const version=description.dave_protocol_version??0;
   if(version>0&&!this.daveOffered){this.daveSeen=true;this.fail(new VoiceConnectError(voiceCloseReasons[4017]!,4017,true));return;}
   if(version>DAVE_PROTOCOL_VERSION)throw new Error('지원하지 않는 DAVE 버전입니다: '+version);
   if(description.mode!==this.mode)throw new Error('선택하지 않은 암호화 방식입니다: '+description.mode);
   this.crypto=new VoiceCrypto(this.mode,Uint8Array.from(description.secret_key));
   if(this.daveOffered&&!this.dave){
    if(version>0)this.daveSeen=true;
    // Always the current socket (a resumed connection keeps the DAVE state). Client binary messages: uint8 opcode, payload.
    this.dave=new DaveSession(this.server.userId,this.server.channelId!,{
     sendJson:(op,data)=>{if(this.socket?.readyState===1)this.socket.send(JSON.stringify({op,d:data}));},
     sendBinary:(op,payload)=>{if(this.socket?.readyState===1)this.socket.send(Buffer.concat([Buffer.from([op]),payload]));},
    },this.options.daveLog?{log:this.options.daveLog}:{});
    this.dave.addUsers([...this.connected]);
    this.dave.start(version);
   }
   this.settle?.resolve();this.settle=undefined;
  }else if(op===9){this.resumesLeft=this.options.resumes??3;}
  else if(op===5){
   const speaking=Speaking.parse(d);
   this.users.set(speaking.ssrc,speaking.user_id);
   this.events.onSpeaking?.({userId:speaking.user_id,ssrc:speaking.ssrc,speaking:speaking.speaking??0});
  }else if(op===11){
   const {user_ids:ids}=ClientsConnect.parse(d);
   for(const id of ids)this.connected.add(id);
   this.dave?.addUsers(ids);
  }else if(op===13){
   const {user_id:userId}=ClientDisconnect.parse(d);
   this.connected.delete(userId);
   for(const [ssrc,user] of this.users)if(user===userId)this.users.delete(ssrc);
   this.dave?.removeUser(userId);
   this.events.onClientDisconnect?.(userId);
  }else if(op>=21&&op<=31){
   this.daveSeen=true;
   this.dave?.handleJson(op,d);
  }
 }

 /** IP discovery on a fresh UDP socket (three tries), then Select Protocol with the address the server saw. */
 private async discover(mode:VoiceEncryptionMode,send:(op:number,d:unknown)=>void){
  const ready=this.ready!;
  const udp=createSocket(ready.ip.includes(':')?'udp6':'udp4');
  this.udp=udp;
  let found:((value:{address:string;port:number})=>void)|undefined;
  const answer=new Promise<{address:string;port:number}>(resolve=>{found=resolve;});
  udp.on('message',packet=>{
   if(!this.crypto){const discovered=readIpDiscovery(packet);if(discovered){found?.(discovered);return;}}
   this.receive(packet);
  });
  udp.on('error',()=>{if(!this.closed)this.fail(new VoiceConnectError('음성 UDP 소켓 오류가 났습니다.',null));});
  try{
   await new Promise<void>((resolve,reject)=>{udp.once('error',reject);udp.bind(0,()=>{udp.off('error',reject);resolve();});});
   let address:{address:string;port:number}|undefined;
   for(let attempt=0;attempt<3&&!address&&!this.closed;attempt++){
    udp.send(ipDiscoveryRequest(ready.ssrc),ready.port,ready.ip);
    address=await Promise.race([answer,delay(1_500,undefined,{ref:false})]);
   }
   if(this.closed)return;
   if(!address){this.fail(new VoiceConnectError('음성 서버의 UDP 주소 확인(IP discovery)에 응답이 없습니다. 방화벽에서 UDP를 막고 있지 않은지 확인하세요.',null));return;}
   this.selected=true;
   send(1,{protocol:'udp',data:{address:address.address,port:address.port,mode}});
  }catch(error){
   if(!this.closed)this.fail(new VoiceConnectError('음성 UDP 소켓을 열지 못했습니다: '+(error instanceof Error?error.message:String(error)),null));
  }
 }

 private receive(packet:Buffer){
  const header=readRtpHeader(packet);
  if(!this.crypto||!header||header.payloadType!==opusPayloadType||header.ssrc===this.ready?.ssrc)return;
  // A caller may refuse an SSRC before it is decrypted (someone not allowed): checked by onAudio's userId, the payload is still needed.
  const opened=this.crypto.open(packet);
  if(!opened)return;
  const userId=this.users.get(header.ssrc)??null;
  // Transport decryption first, then the sender's end-to-end layer.
  const opus=this.dave?this.dave.decrypt(userId,opened.payload):opened.payload;
  if(!opus)return;
  this.events.onAudio?.({ssrc:header.ssrc,userId,sequence:header.sequence,timestamp:header.timestamp,opus});
 }

 /** op 15: which SSRCs to receive (0 = none, 100 = all); `any` for the rest. */
 sinkWants(wants:Record<string,number>){
  if(this.socket?.readyState===1)this.socket.send(JSON.stringify({op:15,d:wants}));
 }

 private setSpeaking(on:boolean){
  if(this.speaking===on||!this.ready||this.socket?.readyState!==1)return;
  this.speaking=on;
  this.socket.send(JSON.stringify({op:5,d:{speaking:on?1:0,delay:0,ssrc:this.ready.ssrc}}));
 }
 private sendPacket(opus:Uint8Array,samples:number){
  if(!this.crypto||!this.udp||!this.ready)return;
  // End-to-end layer first (null: no key yet, the frame is dropped rather than sent in the clear), then transport encryption.
  const frame=this.dave?this.dave.encrypt(Buffer.from(opus)):opus;
  if(!frame){this.timestamp=(this.timestamp+samples)>>>0;this.daveDropped++;return;}
  const packet=this.crypto.seal(rtpHeader(this.sequence,this.timestamp,this.ready.ssrc),frame);
  this.sequence=(this.sequence+1)&0xffff;
  this.timestamp=(this.timestamp+samples)>>>0;
  this.udp.send(packet,this.ready.port,this.ready.ip);
 }

 /**
  * Sends Opus packets in real time (each after the previous one's duration, drift-corrected), then five silence frames and
  * Speaking off. Stops early when `signal` aborts (barge-in). Resolves true when every packet was sent. `packets` may still be in the
  * making; `sent` is told the length of each packet as it goes out, `unsent` a packet taken from the source that no longer went out.
  */
 async play(packets:Iterable<Uint8Array>|AsyncIterable<Uint8Array>,signal?:AbortSignal,sent?:(ms:number)=>void,unsent?:(packet:Uint8Array)=>void):Promise<boolean>{
  if(!this.crypto)throw new VoiceConnectError('음성 연결이 준비되지 않았습니다.',null);
  // An end-to-end encrypted call whose group is still forming: wait a little for our key instead of dropping the start.
  const waitUntil=performance.now()+(this.options.daveWaitMs??5_000);
  while(this.dave&&this.dave.protocolVersion>0&&!this.dave.encrypting&&!this.closed&&!signal?.aborted&&performance.now()<waitUntil)await delay(50,undefined,{ref:false});
  this.setSpeaking(true);
  let start=performance.now(),elapsedMs=0,completed=true;
  const iterator=Symbol.asyncIterator in packets?packets[Symbol.asyncIterator]():null,list=iterator?null:(packets as Iterable<Uint8Array>)[Symbol.iterator]();
  try{
   for(;;){
    if(signal?.aborted||this.closed){completed=false;break;}
    let next:IteratorResult<Uint8Array>;
    if(iterator){
     // Audio that is still being made may come late: the clock waits for it instead of catching up in a burst.
     const asked=performance.now();
     next=await iterator.next();
     start+=Math.max(0,performance.now()-Math.max(asked,start+elapsedMs));
     if(signal?.aborted||this.closed){completed=false;if(!next.done)unsent?.(next.value);break;}
    }else next=list!.next();
    if(next.done)break;
    const packet=next.value,samples=opusPacketSamples(packet)||960;
    this.sendPacket(packet,samples);
    sent?.(samples/48);
    elapsedMs+=samples/48;
    const wait=start+elapsedMs-performance.now();
    if(wait>1)await delay(wait,undefined,{ref:false});
   }
  }finally{
   for(let index=0;index<5&&!this.closed;index++){this.sendPacket(opusSilence,960);if(index<4)await delay(20,undefined,{ref:false});}
   this.setSpeaking(false);
  }
  return completed;
 }

 private fail(error:VoiceConnectError){
  if(this.closed)return;
  if(this.settle){this.settle.reject(error);this.settle=undefined;}
  this.shutdown();
  this.events.onClose?.(error);
 }
 private shutdown(){
  this.closed=true;
  clearTimeout(this.heartbeat);
  const socket=this.socket;this.socket=undefined;
  if(socket&&socket.readyState<2)socket.close(1000);
  try{this.udp?.close();}catch{/* already closed */}
  this.udp=undefined;
 }
 /** Ends the connection (no onClose error). */
 close(){
  if(this.closed)return;
  if(this.settle){this.settle.reject(new VoiceConnectError('연결을 취소했습니다.',null));this.settle=undefined;}
  this.shutdown();
  this.events.onClose?.(null);
 }
 get isClosed(){return this.closed;}
}
