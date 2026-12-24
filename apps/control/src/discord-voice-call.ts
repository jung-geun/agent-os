import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {VoiceCallEngine,VoiceCloseReason} from '@agent-os/contracts/voice-call';
import type {NativeOrigin} from '@agent-os/contracts/native-agent';
import type {NativeChannelGateway} from './native-channel.ts';
import type {NativeVoice} from './native-voice.ts';
import {VoiceConnection,VoiceConnectError,type VoiceAudio,type VoiceConnectionOptions,type VoiceServerInfo} from './discord-voice-gateway.ts';
import {isSilentOpus,LocalOpusEncoder,noEncoderMessage,oggOpus,opusPacketSamples,type VoiceOpusEncoder} from './discord-voice-opus.ts';
import {sequenceDelta} from './discord-voice-rtp.ts';
import {DiscordVoiceTransport} from './discord-voice-transport.ts';
import {LocalVoiceCodec,type VoiceCallCodec} from './voice-call-codec.ts';
import type {VoiceCallSession,VoiceSessionHost,VoiceSessionTiming} from './voice-call-session.ts';
import type {VoiceTransport} from './voice-transport.ts';

/*
 * The agent in a Discord voice channel: `/voice join` (managers) brings the bot into the voice channel the asker is in, or a named
 * one; `/voice leave` takes it out. While in, it hears allowed users only (others' audio is refused by SSRC before it is read), cuts
 * each speaker's audio into utterances by silence, turns them into text (native-voice.ts transcribe), sends them to the conversation
 * of the text channel `/voice join` was typed in, and speaks the answer back (native-voice.ts speak → Opus → RTP). A new utterance
 * of an allowed user stops the answer being spoken (barge-in). The text channel gets what was heard and answered, and the state.
 * With nobody left in the voice channel the bot leaves after a few minutes.
 *
 * End-to-end encryption: the connection offers DAVE with the voice channel as the MLS group (discord-dave-session.ts), which
 * ordinary voice channels require since March 2026 (close code 4017 otherwise); Stage channels stay at protocol version 0. A
 * refusal is shown as it is, never as a success.
 *
 * With the owner's voice-call layer on (설정 › 음성 통화, voice-calls.ts) this class only drives the connection: the call itself is a
 * VoiceCallSession over DiscordVoiceTransport, with consent per person, a chosen engine, limits and metrics. A lost connection is then
 * joined again instead of ending the call. With the layer off everything below works as it always did.
 */

const Snowflake=z.string().regex(/^\d{5,25}$/);
const Member=z.object({nick:z.string().max(100).nullish(),user:z.object({id:Snowflake,bot:z.boolean().optional(),username:z.string().max(100).optional(),global_name:z.string().max(100).nullish()}).loose()}).loose();
const VoiceState=z.object({guild_id:Snowflake.optional(),channel_id:Snowflake.nullable(),user_id:Snowflake,session_id:z.string().max(200),member:Member.optional(),suppress:z.boolean().optional()}).loose();
const VoiceServer=z.object({guild_id:Snowflake,token:z.string().min(1).max(500),endpoint:z.string().max(300).nullable()});
const GuildCreate=z.object({id:Snowflake,voice_states:z.array(VoiceState).max(10_000).optional(),channels:z.array(z.object({id:Snowflake,type:z.number().int(),name:z.string().max(100).optional()}).loose()).max(1000).optional()}).loose();
const ChannelEvent=z.object({id:Snowflake,guild_id:Snowflake.optional(),type:z.number().int(),name:z.string().max(100).optional()}).loose();

/** Channel types a bot can talk in: GUILD_VOICE (2) and GUILD_STAGE_VOICE (13). */
export const voiceChannelTypes=[2,13] as const;
const stageType=13;
/** Close codes after which joining again is wrong or pointless: refused, removed, or the call itself is gone. */
const finalCodes=new Set([4004,4012,4014,4016,4017,4020,4021,4022]);

export type VoiceCallCommand={action:'join';channelId:string|null;engine?:VoiceCallEngine}|{action:'leave'}|{action:'consent'}|{action:'withdraw'};
const engineWords:Record<string,VoiceCallEngine>={pipeline:'pipeline','기본':'pipeline',realtime:'realtime-openai','실시간':'realtime-openai'};
/** `/voice join [channel] [engine]`, `leave`, `consent`, `withdraw`, also in Korean; null for anything else (on/off/status stay with discord-voice.ts). */
export function parseVoiceCallCommand(text:string):VoiceCallCommand|null{
 // A channel alone ("/voice 123", the channel option without a value) means joining it.
 const only=/^\/voice\s+<?#?(\d{5,25})>?\s*$/.exec(text.trim());
 if(only)return {action:'join',channelId:only[1]!};
 if(/^\/voice\s+(consent|동의)\s*$/i.test(text.trim()))return {action:'consent'};
 if(/^\/voice\s+(withdraw|동의취소)\s*$/i.test(text.trim()))return {action:'withdraw'};
 const match=/^\/voice\s+(join|leave|참여|나가기)(?:\s+<?#?(\d{5,25})>?)?(?:\s+(pipeline|realtime|기본|실시간))?\s*$/i.exec(text.trim());
 if(!match)return null;
 const action=match[1]!.toLowerCase(),engine=match[3]?engineWords[match[3].toLowerCase()]:undefined;
 return action==='join'||action==='참여'?{action:'join',channelId:match[2]??null,...engine?{engine}:{}}:{action:'leave'};
}
/** The buttons under a call's announcement: consent to this call, or take it back. */
export const consentButtonId=(action:'y'|'n',callId:string)=>'vcall:'+action+':'+callId;
export const readConsentButton=(customId:string):{consent:boolean;callId:string}|null=>{const match=/^vcall:([yn]):([0-9a-f-]{36})$/.exec(customId);return match?{consent:match[1]==='y',callId:match[2]!}:null;};
const consentButtons=(callId:string)=>[{type:1,components:[
 {type:2,style:3,label:'이 통화에서 내 말 듣기에 동의',custom_id:consentButtonId('y',callId)},
 {type:2,style:2,label:'동의 거두기',custom_id:consentButtonId('n',callId)},
]}];

/** Orders one speaker's packets by RTP sequence (late and duplicate packets included once), wrap-around aware. */
export class JitterBuffer {
 private first:number|null=null;
 private readonly packets=new Map<number,Buffer>();
 /** Packets that arrived after the gap they belong to was already counted, or twice. */
 duplicates=0;
 push(sequence:number,opus:Buffer){
  if(this.first===null)this.first=sequence;
  const index=sequenceDelta(this.first,sequence);
  if(this.packets.has(index)){this.duplicates++;return;}
  this.packets.set(index,opus);
 }
 get size(){return this.packets.size;}
 /** The packets in order, and how many sequence numbers were missing between the first and the last. */
 drain():{packets:Buffer[];missing:number}{
  const order=[...this.packets.keys()].sort((a,b)=>a-b);
  const missing=order.length?order.at(-1)!-order[0]!+1-order.length:0;
  const packets=order.map(index=>this.packets.get(index)!);
  this.packets.clear();this.first=null;
  return {packets,missing};
 }
}

/** What the call needs from the Discord channel that hosts it (discord-channel.ts). */
export interface VoiceCallHost {
 botId():string|null;
 /** Sends a payload on the main gateway (op 4 Voice State Update); false when not connected. */
 gatewaySend(payload:{op:number;d:unknown}):boolean;
 /** Posts a plain message to a text channel, with buttons when given. */
 post(channelId:string,content:string,components?:readonly unknown[]):Promise<void>;
 /** The owner's voice-call layer (voice-calls.ts); absent or off: calls work without it. */
 sessions?:VoiceSessionGate|undefined;
 /** A REST call (Stage channels: speaking permission). */
 rest?(method:'PATCH',path:string,body:object):Promise<{ok:boolean;status:number}>;
 isAllowed(userId:string):boolean;
 isManager(userId:string):boolean;
 agent:Pick<NativeChannelGateway,'submitExternal'|'completion'>;
 voice?:Pick<NativeVoice,'transcribe'|'speak'|'audioFile'>|undefined;
 report?(message:string):void;
}
export interface VoiceSessionGate {
 enabled():Promise<boolean>;
 /** A call ready to start, or why it may not. */
 open(input:{transport:VoiceTransport;host:Omit<VoiceSessionHost,'closed'>;engine?:VoiceCallEngine;startedBy:string;timing:VoiceSessionTiming;codec:VoiceCallCodec}):Promise<{session:VoiceCallSession}|{refusal:string}>;
}
export interface VoiceCallOptions {
 codec?:VoiceCallCodec;
 /** Length of a "minute" of the call limit (tests). */
 minuteMs?:number;
 encoder?:VoiceOpusEncoder;
 connection?:VoiceConnectionOptions;
 /** Silence that ends an utterance (default 900 ms). */
 silenceMs?:number;
 /** Shorter speech is noise and ignored (default 400 ms of voiced audio). */
 minSpeechMs?:number;
 /** Longer speech is cut and sent (default 30 s). */
 maxSpeechMs?:number;
 /** Voiced audio of an allowed user that stops a spoken answer (default 300 ms). */
 bargeInMs?:number;
 /** Leaves after the voice channel has been without people this long (default 3 minutes). */
 idleMs?:number;
 /** Waits this long for Discord's voice state and server events after asking to join (default 10 s). */
 joinTimeoutMs?:number;
 /** Utterances waiting for their turn at most (default 3; more are dropped with a note). */
 maxQueue?:number;
}

interface Speaker {userId:string;buffer:JitterBuffer;voicedMs:number;startedAt:number;timer?:NodeJS.Timeout|undefined;count:number}
interface Call {
 guildId:string;channelId:string;textChannelId:string;by:string;
 state:'joining'|'connected'|'leaving';
 stage:boolean;
 controller:AbortController;
 session?:string;server?:{token:string;endpoint:string};
 joined?:{resolve:()=>void};
 connection?:VoiceConnection;
 speakers:Map<number,Speaker>;
 blocked:Set<number>;
 queue:Promise<void>;queued:number;
 playing?:AbortController|undefined;
 idle?:NodeJS.Timeout|undefined;
 notes:Set<string>;
 turns:number;
 /** The call as the voice-call layer runs it. */
 layer?:{session:VoiceCallSession;transport:DiscordVoiceTransport}|undefined;
 rejoins:number;
}

export type VoiceCallStatus={guildId:string;channelId:string;textChannelId:string;state:Call['state'];stage:boolean;speaking:boolean;queued:number};

export class DiscordVoiceCalls {
 private readonly calls=new Map<string,Call>();
 /** Who is in which voice channel, per server (from GUILD_CREATE and VOICE_STATE_UPDATE), and whether they are bots. */
 private readonly states=new Map<string,Map<string,{channelId:string;bot:boolean;name:string|null}>>();
 private readonly channels=new Map<string,{guildId:string;type:number;name:string|null}>();
 readonly encoder:VoiceOpusEncoder;
 constructor(readonly host:VoiceCallHost,readonly options:VoiceCallOptions={}){this.encoder=options.encoder??new LocalOpusEncoder();}

 // ---- Main gateway events ----

 /** GUILD_CREATE, CHANNEL_CREATE/UPDATE, VOICE_STATE_UPDATE and VOICE_SERVER_UPDATE from the main gateway; anything else is ignored. */
 gatewayEvent(type:string,data:unknown){
  try{
   if(type==='GUILD_CREATE'){
    const guild=GuildCreate.safeParse(data);if(!guild.success)return;
    for(const channel of guild.data.channels??[])this.channels.set(channel.id,{guildId:guild.data.id,type:channel.type,name:channel.name??null});
    const people=new Map<string,{channelId:string;bot:boolean;name:string|null}>();
    for(const state of guild.data.voice_states??[])if(state.channel_id)people.set(state.user_id,{channelId:state.channel_id,bot:state.member?.user.bot===true,name:nameOf(state.member)});
    this.states.set(guild.data.id,people);
   }else if(type==='CHANNEL_CREATE'||type==='CHANNEL_UPDATE'){
    const channel=ChannelEvent.safeParse(data);
    if(channel.success&&channel.data.guild_id)this.channels.set(channel.data.id,{guildId:channel.data.guild_id,type:channel.data.type,name:channel.data.name??null});
   }else if(type==='VOICE_STATE_UPDATE'){
    const state=VoiceState.safeParse(data);if(!state.success||!state.data.guild_id)return;
    this.voiceState(state.data.guild_id,state.data);
   }else if(type==='VOICE_SERVER_UPDATE'){
    const server=VoiceServer.safeParse(data);if(!server.success)return;
    const call=this.calls.get(server.data.guild_id);if(!call)return;
    if(!server.data.endpoint){this.note(call,'server-gone','-# 🎙️ 음성 서버를 기다리는 중입니다…');return;}
    const moved=call.state==='connected';
    call.server={token:server.data.token,endpoint:server.data.endpoint};
    if(moved)void this.connect(call,true);else this.maybeJoined(call);
   }
  }catch{this.host.report?.('Discord 음성 이벤트를 처리하지 못했습니다.');}
 }

 private voiceState(guildId:string,state:z.infer<typeof VoiceState>){
  const people=this.states.get(guildId)??new Map();this.states.set(guildId,people);
  if(state.channel_id)people.set(state.user_id,{channelId:state.channel_id,bot:state.member?.user.bot===true,name:nameOf(state.member)??people.get(state.user_id)?.name??null});
  else people.delete(state.user_id);
  const call=this.calls.get(guildId);
  if(!call)return;
  if(call.layer&&state.user_id!==this.host.botId()&&state.member?.user.bot!==true){
   if(state.channel_id===call.channelId)call.layer.transport.joined({id:state.user_id,name:this.nameOf(guildId,state.user_id),bot:false});else call.layer.transport.left(state.user_id);
  }
  if(state.user_id===this.host.botId()){
   if(!state.channel_id){if(call.state!=='leaving')void this.end(call,'-# 🎙️ 음성 채널에서 연결이 끊겼습니다.',false,'removed');return;}
   if(state.channel_id!==call.channelId)call.channelId=state.channel_id;
   call.session=state.session_id;
   if(state.suppress&&call.stage&&call.state==='connected')void this.unsuppress(call);
   this.maybeJoined(call);
  }
  this.checkIdle(call);
 }

 private maybeJoined(call:Call){if(call.session&&call.server)call.joined?.resolve();}

 /** People (not bots, not this bot) in a voice channel. */
 private people(guildId:string,channelId:string){
  const botId=this.host.botId();
  return [...this.states.get(guildId)??[]].filter(([id,state])=>state.channelId===channelId&&id!==botId&&!state.bot).map(([id])=>id);
 }
 private nameOf(guildId:string,userId:string){return this.states.get(guildId)?.get(userId)?.name??null;}

 // ---- Commands ----

 /**
  * `/voice join [channel]` and `/voice leave` from a slash command (already checked: allowed user, allowed channel). Answers at once
  * with what happens; the result of joining is posted to the text channel.
  */
 async command(input:{guildId:string|undefined;textChannelId:string;userId:string;text:string}):Promise<string|null>{
  const command=parseVoiceCallCommand(input.text);
  if(!command)return null;
  if(!input.guildId)return '음성 채널은 서버 채널에서만 쓸 수 있습니다. 서버의 텍스트 채널에서 `/voice join`을 써 주세요.';
  if(command.action==='consent'||command.action==='withdraw')return this.consent(this.calls.get(input.guildId),input.userId,command.action==='consent');
  if(!this.host.isManager(input.userId))return '🎙️ 음성 채널 참여·퇴장은 관리자만 할 수 있습니다.';
  if(command.action==='leave'){
   const call=this.calls.get(input.guildId);
   if(!call)return '🎙️ 이 서버의 음성 채널에 들어가 있지 않습니다.';
   await this.end(call,'-# 👋 <@'+input.userId+'> 요청으로 음성 채널 <#'+call.channelId+'>에서 나왔습니다.');
   return '👋 음성 채널에서 나왔습니다.';
  }
  if(!this.host.voice)return '🎙️ 음성 기능(native-voice)이 설정되어 있지 않아 음성 채널에 들어갈 수 없습니다.';
  const channelId=command.channelId??this.states.get(input.guildId)?.get(input.userId)?.channelId??null;
  if(!channelId)return '🎙️ 먼저 음성 채널에 들어간 뒤 `/voice join`을 쓰거나, 들어갈 채널을 지정하세요: `/voice join channel:#채널`.';
  const known=this.channels.get(channelId);
  if(known&&(known.guildId!==input.guildId||!(voiceChannelTypes as readonly number[]).includes(known.type)))return '🎙️ <#'+channelId+'>은(는) 이 서버의 음성 채널이 아닙니다.';
  const layered=await this.host.sessions?.enabled()??false;
  const existing=this.calls.get(input.guildId);
  if(existing?.channelId===channelId&&existing.state!=='leaving')return '🎙️ 이미 <#'+channelId+'>에 '+(existing.state==='connected'?'들어가 있습니다.':'들어가는 중입니다.');
  if(command.engine&&!layered)return '🎙️ 엔진은 새 음성 통화 기능에서만 고를 수 있습니다. 소유자가 설정 › 에이전트 › 기본 › 음성 통화에서 켜야 합니다.';
  if(existing)await this.end(existing,'-# 🎙️ <#'+channelId+'>(으)로 옮깁니다.');
  if(!this.host.botId())return '🎙️ Discord에 아직 연결되지 않았습니다. 잠시 뒤 다시 시도하세요.';
  const stage=known?.type===stageType;
  const call:Call={guildId:input.guildId,channelId,textChannelId:input.textChannelId,by:input.userId,state:'joining',stage,controller:new AbortController(),speakers:new Map(),blocked:new Set(),queue:Promise.resolve(),queued:0,notes:new Set(),turns:0,rejoins:0};
  if(layered){
   // Taken before the call is opened: a second join at the same moment finds this one instead of opening a call nobody holds.
   if(this.calls.has(input.guildId))return '🎙️ 이미 다른 통화에 들어가는 중입니다.';
   this.calls.set(input.guildId,call);
   const free=()=>{if(this.calls.get(call.guildId)===call)this.calls.delete(call.guildId);};
   let refusal:string|null;
   try{refusal=await this.openLayer(call,known?.name??null,command.engine);}catch(error){free();throw error;}
   if(refusal){free();return '🎙️ '+refusal;}
   // Ended meanwhile (leave, or a join of another channel): the call that was just opened is closed again.
   if(call.controller.signal.aborted){await call.layer!.session.close('hangup');return '🎙️ <#'+channelId+'>에 들어가기 전에 통화가 끝났습니다.';}
   void call.layer!.session.start().catch(error=>{this.host.report?.('음성 통화 시작 실패: '+(error instanceof Error?error.message:String(error)));});
   return '🎙️ <#'+channelId+'>에 들어가는 중입니다. 들어가면 <#'+input.textChannelId+'>에 동의 안내를 올립니다. 동의한 사람의 말만 듣습니다.';
  }
  this.calls.set(input.guildId,call);
  void this.join(call).catch(error=>{this.host.report?.('음성 채널 참여 실패: '+(error instanceof Error?error.message:String(error)));});
  const tool=await this.encoder.tool().catch(()=>null);
  return '🎙️ <#'+channelId+'>에 들어가는 중입니다. 결과는 <#'+input.textChannelId+'>에 알립니다.'+(tool?'':'\n-# ⚠️ '+noEncoderMessage+' 지금은 듣기만 하고 답은 글로만 올립니다.');
 }

 /** One line per call, for `/voice status`. */
 describe(guildId:string|undefined):string|null{
  const call=guildId?this.calls.get(guildId):undefined;
  if(!call)return null;
  const dave=call.connection?.dave;
  const e2ee=dave&&dave.protocolVersion>0?(dave.encrypting?' · 🔒 종단간 암호화(DAVE) 에포크 '+String(dave.epoch)+(dave.privacyCode?' · 확인 코드 '+dave.privacyCode.replace(/(\d{5})(?=\d)/g,'$1 '):''):' · 🔒 종단간 암호화 준비 중'):'';
  const view=call.layer?.session.view();
  if(view)return '🎙️ 음성 채널 <#'+call.channelId+'>: '+({connecting:'들어가는 중',connected:'참여 중',reconnecting:'다시 연결하는 중',closed:'나가는 중'} as const)[view.state]+' · '+(view.engine==='pipeline'?'기본 엔진':'OpenAI Realtime')+e2ee
   +' · 동의 '+view.consented+'/'+view.participants+'명 · '+view.metrics.minutes.toFixed(1)+'/'+view.maxMinutes+'분'+(view.working?' · 작업 '+view.working+'개':'')
   +(view.metrics.cost.kind==='estimated'?' · 추정 $'+view.metrics.cost.usd!.toFixed(3):view.metrics.cost.kind==='unknown'?' · 비용 알 수 없음':'')+' · 기록 채널 <#'+call.textChannelId+'>\n-# `/voice consent` 동의 · `/voice withdraw` 동의 거두기';
  return '🎙️ 음성 채널 <#'+call.channelId+'>: '+(call.state==='connected'?'참여 중':call.state==='joining'?'들어가는 중':'나가는 중')+e2ee+(call.playing?' · 말하는 중':'')+(call.queued?' · 대기 '+call.queued+'개':'')+' · 기록 채널 <#'+call.textChannelId+'>';
 }
 status():VoiceCallStatus[]{return [...this.calls.values()].map(call=>({guildId:call.guildId,channelId:call.channelId,textChannelId:call.textChannelId,state:call.state,stage:call.stage,speaking:!!call.playing,queued:call.queued}));}

 // ---- Joining and leaving ----

 /** A call of the voice-call layer; returns why it may not start. */
 private async openLayer(call:Call,name:string|null,engine?:VoiceCallEngine):Promise<string|null>{
  const codec=this.options.codec??new LocalVoiceCodec();
  const transport=new DiscordVoiceTransport(randomUUID(),name??'음성 채널 '+call.channelId,{
   open:async()=>{await this.join(call);if(call.state!=='connected')throw new Error('Discord 음성 채널에 연결하지 못했습니다.');},
   leave:()=>this.end(call,''),
   participants:()=>this.people(call.guildId,call.channelId).map(id=>({id,name:this.nameOf(call.guildId,id),bot:false})),
   receivingChanged:()=>{if(call.connection)this.refreshWants(call,call.connection);},
  },this.encoder,codec);
  const {silenceMs,minSpeechMs,maxSpeechMs,bargeInMs,maxQueue,minuteMs}=this.options;
  const opened=await this.host.sessions!.open({transport,codec,startedBy:call.by,...engine?{engine}:{},
   timing:{...typeof silenceMs==='number'?{silenceMs}:{},...typeof minSpeechMs==='number'?{minSpeechMs}:{},...typeof maxSpeechMs==='number'?{maxSpeechMs}:{},...typeof bargeInMs==='number'?{bargeInMs}:{},...typeof maxQueue==='number'?{maxQueue}:{},...typeof minuteMs==='number'?{minuteMs}:{}},
   host:{
    // The platform's user id, authenticated by Discord, against the allow list as it is now.
    identify:id=>this.host.isAllowed(id)?{userId:id,name:this.nameOf(call.guildId,id)}:null,
    mention:speaker=>'<@'+speaker.userId+'>',
    submit:({key,message,title,speaker})=>this.host.agent.submitExternal({channel:'discord',externalRef:call.textChannelId,title,message,idempotencyKey:key,spoken:true,...speaker.name?{sender:speaker.name.slice(0,100)}:{},
     origin:{kind:'guild',channelId:call.textChannelId,guildId:call.guildId,userId:speaker.userId,...speaker.name?{userName:speaker.name.slice(0,100)}:{}}}),
    completion:runId=>this.host.agent.completion(runId),
    post:async(text,kind)=>{for(const [index,chunk] of chunks(text).entries())await this.host.post(call.textChannelId,chunk,kind==='consent'&&index===0?consentButtons(transport.sessionId):undefined);},
    report:message=>this.host.report?.(message),
   }});
  if('refusal' in opened)return opened.refusal;
  call.layer={session:opened.session,transport};
  return null;
 }
 private consent(call:Call|undefined,userId:string,yes:boolean):string{
  if(!call)return '🎙️ 이 서버에서 진행 중인 음성 통화가 없습니다.';
  if(!call.layer)return '🎙️ 이 통화는 동의 기능 없이 시작했습니다. 허용된 사용자의 말을 듣고 있습니다.';
  return (yes?call.layer.session.consent(userId):call.layer.session.withdraw(userId)).message;
 }
 /** A press of the consent buttons; null when it is about a call that is over. */
 consentButton(button:{consent:boolean;callId:string},userId:string):string{
  const call=[...this.calls.values()].find(item=>item.layer?.session.id===button.callId);
  return call?this.consent(call,userId,button.consent):'🎙️ 이미 끝난 통화의 버튼입니다.';
 }

 private async join(call:Call){
  if(!this.requestJoin(call)){await this.end(call,'-# ⚠️ Discord 게이트웨이에 연결되어 있지 않아 음성 채널에 들어가지 못했습니다.',false,'transport-error');return;}
  const joined=await this.awaitJoin(call);
  if(call.controller.signal.aborted)return;
  if(!joined){await this.end(call,'-# ⚠️ 음성 채널 <#'+call.channelId+'>에 들어가지 못했습니다. 봇에 "연결(Connect)"·"말하기(Speak)" 권한이 있는지, 채널 인원이 가득 차지 않았는지 확인하세요.',true,'transport-error');return;}
  await this.connect(call,false);
 }
 private requestJoin(call:Call){return this.host.gatewaySend({op:4,d:{guild_id:call.guildId,channel_id:call.channelId,self_mute:false,self_deaf:false}});}
 private async awaitJoin(call:Call):Promise<boolean>{
  const joined=await new Promise<boolean>(resolve=>{
   const timer=setTimeout(()=>resolve(false),this.options.joinTimeoutMs??10_000);
   call.joined={resolve:()=>{clearTimeout(timer);resolve(true);}};
   call.controller.signal.addEventListener('abort',()=>{clearTimeout(timer);resolve(false);},{once:true});
   this.maybeJoined(call);
  });
  call.joined=undefined;
  return joined;
 }
 /** The voice connection of a layered call broke for good: the channel is joined again (a new voice session), and the call goes on. */
 private async rejoin(call:Call,error:VoiceConnectError){
  call.layer!.transport.lost();
  call.state='joining';call.session=undefined;call.server=undefined;
  const failed='-# ⚠️ 음성 연결이 끊겼고 다시 들어가지 못했습니다: '+error.message;
  if(++call.rejoins>5||!this.requestJoin(call)){await this.end(call,failed,true,'transport-error');return;}
  const joined=await this.awaitJoin(call);
  if(call.controller.signal.aborted)return;
  if(!joined){await this.end(call,failed,true,'transport-error');return;}
  await this.connect(call,true);
 }

 private async connect(call:Call,again:boolean){
  const botId=this.host.botId();
  if(!botId||!call.session||!call.server)return;
  call.layer?.transport.lost();
  call.connection?.close();
  const info:VoiceServerInfo={endpoint:call.server.endpoint,token:call.server.token,guildId:call.guildId,userId:botId,sessionId:call.session,channelId:call.channelId};
  const connection=new VoiceConnection(info,{
   onAudio:audio=>this.audio(call,connection,audio),
   onSpeaking:event=>this.speakingUser(call,connection,event.userId,event.ssrc),
   onClientDisconnect:userId=>{for(const [ssrc,speaker] of call.speakers)if(speaker.userId===userId){clearTimeout(speaker.timer);call.speakers.delete(ssrc);}},
   // A failed handshake is reported by connect() below; this is a connection that worked and then ended.
   onClose:error=>{
    if(!error||call.connection!==connection||call.state!=='connected')return;
    if(call.layer&&!(error.code!==null&&finalCodes.has(error.code))){void this.rejoin(call,error);return;}
    void this.end(call,'-# ⚠️ 음성 연결이 끊겼습니다: '+error.message,true,'transport-error');
   },
  },this.options.connection);
  call.connection=connection;
  try{
   await connection.connect();
  }catch(error){
   if(call.connection!==connection||call.controller.signal.aborted)return;
   const failure=error instanceof VoiceConnectError?error:new VoiceConnectError(String(error),null);
   await this.end(call,'-# ⚠️ 음성 채널 <#'+call.channelId+'>에 연결하지 못했습니다: '+failure.message+(failure.dave?'\n-# Discord는 2026년 3월부터 일반 음성 채널에 종단간 암호화(DAVE)를 요구합니다. AgentOS는 DAVE로 접속하지만 이번 종단간 암호화 협상(MLS)은 실패했습니다. 종단간 암호화가 없는 Stage 채널에서는 DAVE 없이도 쓸 수 있습니다.':''),true,'transport-error');
   return;
  }
  if(call.controller.signal.aborted){connection.close();return;}
  call.state='connected';
  call.layer?.transport.attach(connection);
  if(call.stage)await this.unsuppress(call);
  if(!again&&!call.layer){
   const tool=await this.encoder.tool().catch(()=>null);
   const people=this.people(call.guildId,call.channelId);
   const listening=people.filter(id=>this.host.isAllowed(id));
   await this.post(call,'-# 🎙️ 음성 채널 <#'+call.channelId+'>에 들어왔습니다. '+(listening.length?'듣는 사람: '+listening.map(id=>'<@'+id+'>').join(' '):'허용된 사용자의 말만 듣습니다.')+(tool?'':' · ⚠️ Opus 인코더가 없어 답은 글로만 올립니다.')+' 나가려면 `/voice leave`.');
  }
  this.checkIdle(call);
 }

 /** A Stage channel: the bot joins as audience; asks to become a speaker (needs the Mute Members permission, else a request). */
 private async unsuppress(call:Call){
  if(!this.host.rest)return;
  try{
   const response=await this.host.rest('PATCH','/guilds/'+call.guildId+'/voice-states/@me',{channel_id:call.channelId,suppress:false});
   if(response.ok)return;
   const asked=await this.host.rest('PATCH','/guilds/'+call.guildId+'/voice-states/@me',{channel_id:call.channelId,request_to_speak_timestamp:new Date().toISOString()});
   this.note(call,'stage','-# 🎙️ Stage 채널에서 발언 권한이 없어 발언 요청을 '+(asked.ok?'보냈습니다. 진행자가 수락하면 말할 수 있습니다.':'보내지 못했습니다(HTTP '+asked.status+').'));
  }catch{this.note(call,'stage','-# 🎙️ Stage 채널 발언 권한을 요청하지 못했습니다.');}
 }

 private checkIdle(call:Call){
  if(call.state!=='connected')return;
  const anyone=this.people(call.guildId,call.channelId).length>0;
  if(anyone){clearTimeout(call.idle);call.idle=undefined;return;}
  if(call.idle)return;
  call.idle=setTimeout(()=>{call.idle=undefined;if(!this.people(call.guildId,call.channelId).length)void this.end(call,'-# 👋 음성 채널 <#'+call.channelId+'>에 아무도 없어 나왔습니다.',true,'idle');},this.options.idleMs??180_000);
  call.idle.unref?.();
 }

 /** Leaves a call: Voice State Update without a channel (unless Discord already took the bot out), the connection closed, the state posted. */
 private async end(call:Call,message:string,update=true,reason:VoiceCloseReason='hangup'){
  if(call.state==='leaving'&&this.calls.get(call.guildId)!==call)return;
  call.state='leaving';
  if(this.calls.get(call.guildId)===call)this.calls.delete(call.guildId);
  call.controller.abort();
  call.playing?.abort();
  clearTimeout(call.idle);
  // Not awaited: closing the session leaves the transport, which comes back here.
  if(call.layer){call.layer.transport.end();void call.layer.session.close(reason);}
  for(const speaker of call.speakers.values())clearTimeout(speaker.timer);
  call.speakers.clear();
  const connection=call.connection;call.connection=undefined;
  connection?.close();
  if(update)this.host.gatewaySend({op:4,d:{guild_id:call.guildId,channel_id:null,self_mute:false,self_deaf:false}});
  if(message)await this.post(call,message);
 }
 /** Every call ends (the Discord channel stopped or was switched off). */
 closeAll(){
  for(const call of [...this.calls.values()]){
   call.state='leaving';this.calls.delete(call.guildId);
   call.controller.abort();call.playing?.abort();clearTimeout(call.idle);
   if(call.layer){call.layer.transport.end();void call.layer.session.close('shutdown');}
   for(const speaker of call.speakers.values())clearTimeout(speaker.timer);
   call.connection?.close();
  }
 }

 // ---- Listening ----

 private speakingUser(call:Call,connection:VoiceConnection,userId:string,ssrc:number){
  if(userId===this.host.botId())return;
  if(call.layer){this.refreshWants(call,connection);return;}
  if(this.host.isAllowed(userId)){if(call.blocked.delete(ssrc))this.sinkWants(call,connection);return;}
  // Someone not allowed: the voice server stops sending their audio at all.
  if(!call.blocked.has(ssrc)){call.blocked.add(ssrc);this.sinkWants(call,connection);}
 }
 /** A layered call: the voice server stops sending everybody who has not consented. */
 private refreshWants(call:Call,connection:VoiceConnection){
  const blocked=new Set(connection.speakers().filter(([,userId])=>userId!==this.host.botId()&&!call.layer!.transport.wants(userId)).map(([ssrc])=>ssrc));
  if(blocked.size===call.blocked.size&&[...blocked].every(ssrc=>call.blocked.has(ssrc)))return;
  call.blocked=blocked;this.sinkWants(call,connection);
 }
 private sinkWants(call:Call,connection:VoiceConnection){
  const wants:Record<string,number>={any:100};
  for(const ssrc of call.blocked)wants[String(ssrc)]=0;
  connection.sinkWants(wants);
 }

 private audio(call:Call,connection:VoiceConnection,audio:VoiceAudio){
  if(call.state!=='connected'||call.connection!==connection)return;
  if(call.layer){call.layer.transport.receive(audio);return;}
  const userId=audio.userId;
  // Unknown (no op 5 yet) or not allowed: dropped unread.
  if(!userId||userId===this.host.botId()||!this.host.isAllowed(userId))return;
  let speaker=call.speakers.get(audio.ssrc);
  if(!speaker||speaker.userId!==userId){speaker={userId,buffer:new JitterBuffer(),voicedMs:0,startedAt:Date.now(),count:0};call.speakers.set(audio.ssrc,speaker);}
  const silent=isSilentOpus(audio.opus);
  if(silent&&!speaker.buffer.size)return;
  if(!speaker.buffer.size)speaker.startedAt=Date.now();
  speaker.buffer.push(audio.sequence,audio.opus);
  if(silent)return;
  speaker.voicedMs+=(opusPacketSamples(audio.opus)||960)/48;
  // Barge-in: someone allowed talks over the answer.
  if(call.playing&&speaker.voicedMs>=(this.options.bargeInMs??300)){call.playing.abort();call.playing=undefined;}
  clearTimeout(speaker.timer);
  if(Date.now()-speaker.startedAt>=(this.options.maxSpeechMs??30_000)){this.utterance(call,audio.ssrc,speaker);return;}
  speaker.timer=setTimeout(()=>this.utterance(call,audio.ssrc,speaker),this.options.silenceMs??900);
  speaker.timer.unref?.();
 }

 /** The end of an utterance: its packets in order become an Ogg Opus file and wait their turn. */
 private utterance(call:Call,ssrc:number,speaker:Speaker){
  clearTimeout(speaker.timer);speaker.timer=undefined;
  const voicedMs=speaker.voicedMs;
  const {packets}=speaker.buffer.drain();
  speaker.voicedMs=0;
  if(call.state!=='connected'||voicedMs<(this.options.minSpeechMs??400))return;
  while(packets.length&&isSilentOpus(packets.at(-1)!))packets.pop();
  const samples=packets.reduce((sum,packet)=>sum+(opusPacketSamples(packet)||960),0);
  if(call.queued>=(this.options.maxQueue??3)){this.note(call,'queue','-# ⚠️ 처리할 말이 밀려 있어 일부를 건너뛰었습니다.');return;}
  call.queued++;
  const turn=++speaker.count;
  call.queue=call.queue.then(()=>this.turn(call,{ssrc,userId:speaker.userId,turn,audio:oggOpus(packets),seconds:Math.max(1,Math.round(samples/48000))})).catch(error=>{if(!call.controller.signal.aborted)this.host.report?.('음성 대화 처리 실패: '+(error instanceof Error?error.message:String(error)));}).finally(()=>{call.queued--;});
 }

 /** One utterance: speech to text, the conversation's answer, and the answer spoken back. */
 private async turn(call:Call,input:{ssrc:number;userId:string;turn:number;audio:Buffer;seconds:number}){
  const signal=call.controller.signal,voice=this.host.voice;
  if(signal.aborted||!voice)return;
  const heard=await voice.transcribe({data:input.audio,name:'voice-'+input.userId+'.ogg',mimeType:'audio/ogg',seconds:input.seconds},signal);
  if(signal.aborted)return;
  if(!heard.ok){this.note(call,'stt:'+heard.code,'-# ⚠️ 음성을 글자로 바꾸지 못했습니다: '+heard.message);return;}
  const text=heard.text.trim();
  if(!text)return;
  const name=this.nameOf(call.guildId,input.userId);
  await this.post(call,'🎤 <@'+input.userId+'>: '+clip(text,1800));
  const origin:NativeOrigin={kind:'guild',channelId:call.textChannelId,guildId:call.guildId,userId:input.userId,...name?{userName:name.slice(0,100)}:{}};
  let runId:string;
  try{
   ({runId}=await this.host.agent.submitExternal({channel:'discord',externalRef:call.textChannelId,title:clip(text,60),message:'🎙️ 음성 채널 <#'+call.channelId+'>에서 말함 ('+input.seconds+'초): '+text+'\n(음성으로 읽어 줄 답변입니다. 짧게 말하듯 답하세요.)',idempotencyKey:'discord:voice:'+call.guildId+':'+input.ssrc+':'+Date.now()+':'+(++call.turns),...name?{sender:name}:{},origin}));
  }catch(error){await this.post(call,'-# ⚠️ '+clip(error instanceof Error?error.message:String(error),400));return;}
  const result=await this.host.agent.completion(runId,signal);
  if(signal.aborted)return;
  const answer=result.state==='succeeded'?[result.finalText?.trim(),result.question].filter(Boolean).join('\n\n'):'';
  if(!answer){await this.post(call,'-# ⚠️ 에이전트 실행 '+(result.state==='succeeded'?'완료(빈 답변)':result.state)+(result.errorMessage?': '+clip(result.errorMessage,300):''));return;}
  for(const chunk of chunks('🔊 '+answer))await this.post(call,chunk);
  await this.say(call,runId,answer);
 }

 /** Speaks an answer into the channel: native-voice's TTS file, encoded to Opus, sent until done or interrupted. */
 private async say(call:Call,runId:string,answer:string){
  const voice=this.host.voice,connection=call.connection;
  if(!voice||!connection||call.state!=='connected')return;
  if(!await this.encoder.tool().catch(()=>null)){this.note(call,'encoder','-# ⚠️ '+noEncoderMessage);return;}
  const spoken=await voice.speak(runId,answer);
  if(spoken.state!=='ready'){this.note(call,'tts:'+spoken.state,'-# ⚠️ 음성 답변을 만들지 못했습니다'+(spoken.note?': '+spoken.note:'.'));return;}
  const file=await voice.audioFile(runId);
  if(!file){this.note(call,'tts:file','-# ⚠️ 음성 답변 파일을 읽지 못했습니다.');return;}
  const playing=new AbortController();
  call.playing=playing;
  try{
   const packets=await this.encoder.encode({data:file.data,name:file.name},AbortSignal.any([call.controller.signal,playing.signal]));
   if(playing.signal.aborted||call.connection!==connection)return;
   const done=await connection.play(packets,AbortSignal.any([call.controller.signal,playing.signal]));
   if(!done&&!call.controller.signal.aborted)await this.post(call,'-# ✋ 말하는 중에 끼어들어 답변 읽기를 멈췄습니다.');
  }catch(error){
   if(!playing.signal.aborted&&!call.controller.signal.aborted)this.note(call,'encode','-# ⚠️ 음성 답변을 보내지 못했습니다: '+clip(error instanceof Error?error.message:String(error),300));
  }finally{if(call.playing===playing)call.playing=undefined;}
 }

 // ---- Text channel ----

 private async post(call:Call,content:string){
  try{await this.host.post(call.textChannelId,content);}catch{this.host.report?.('음성 채널 상태를 텍스트 채널에 올리지 못했습니다.');}
 }
 /** A note shown once per call (repeated failures do not flood the channel). */
 private note(call:Call,key:string,content:string){
  if(call.notes.has(key))return;
  call.notes.add(key);
  void this.post(call,content);
 }
}

function nameOf(member:z.infer<typeof Member>|undefined){return member?.nick||member?.user.global_name||member?.user.username||null;}
const clip=(value:string,max:number)=>value.length<=max?value:value.slice(0,max-1)+'…';
/** Splits text into Discord-sized messages (at a line or space when it can). */
function chunks(text:string,max=1900):string[]{
 const out:string[]=[];
 let rest=text;
 while(rest.length>max){
  let cut=rest.lastIndexOf('\n',max);if(cut<max/2)cut=rest.lastIndexOf(' ',max);if(cut<max/2)cut=max;
  out.push(rest.slice(0,cut));rest=rest.slice(cut).replace(/^\s+/,'');
 }
 if(rest)out.push(rest);
 return out;
}
