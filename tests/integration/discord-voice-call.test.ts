import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {WebSocket as ServerSocket} from 'ws';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {NativeVoice,type AudioInput,type SpokenAnswer,type Transcription} from '../../apps/control/src/native-voice.ts';
import {oggPackets} from '../../apps/control/src/discord-voice-opus.ts';
import type {VoiceOpusEncoder} from '../../apps/control/src/discord-voice-opus.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';
import {FakeVoiceServer,opusFrame} from './fake-discord-voice.ts';

const FRIEND='555000555',STRANGER='666000666',VC='7070707070',STAGE='8080808080';
const silence=Buffer.from([0xf8,0xff,0xfe]);

/** Speech to text and text to speech without any backend: what was heard is recorded, the transcript and the audio are fixed. */
class FakeVoice extends NativeVoice {
 readonly heard:AudioInput[]=[];
 readonly said:{runId:string;answer:string}[]=[];
 transcript='안녕하세요 에이전트';
 override async transcribe(audio:AudioInput):Promise<Transcription>{this.heard.push(audio);return {ok:true,text:this.transcript+(this.heard.length>1?' '+this.heard.length:''),backend:'fake',seconds:audio.seconds};}
 override async speak(runId:string,answer:string):Promise<SpokenAnswer>{this.said.push({runId,answer});return {state:'ready',file:runId+'.m4a',mimeType:'audio/mp4',backend:'fake'};}
 override async audioFile(runId:string){return {data:Buffer.from('fake m4a of '+runId),mimeType:'audio/mp4',name:runId+'.m4a'};}
}
class FakeAgent implements NativeChannelGateway {
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 answer='반가워요. 무엇을 도와드릴까요?';
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input);return {runId:randomUUID(),state:'queued' as const,position:0};}
 async completion(){return {state:'succeeded' as const,finalText:this.answer,errorMessage:null,question:null};}
}

describe('the agent in a Discord voice channel',()=>{
 let discord:FakeDiscord,server:FakeVoiceServer,directory:string,store:PrivateStore,agent:FakeAgent,voice:FakeVoice,service:DiscordChannelService;
 let spoken:Buffer[];let encoded:{name:string}[];
 /** Voice State Updates (op 4) the bot sent on the main gateway; `answerJoin` makes the fake Discord answer them like Discord does. */
 let updates:{guild_id:string;channel_id:string|null;self_mute:boolean;self_deaf:boolean}[];let answerJoin:boolean;
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  server=new FakeVoiceServer();await server.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-voice-call-'));store=new PrivateStore(directory);await store.initialize();
  agent=new FakeAgent();updates=[];answerJoin=true;spoken=Array.from({length:10},(_,index)=>opusFrame(500+index));encoded=[];
  const values=new Map<string,string>();
  voice=new FakeVoice({store:{get:async name=>values.get(name),set:async(name,value)=>{values.set(name,value);}},root:join(directory,'voice'),keys:{openai:async()=>undefined,gemini:async()=>undefined}});
  const encoder:VoiceOpusEncoder={tool:async()=>({kind:'ffmpeg',file:'/fake/ffmpeg'}),encode:async audio=>{encoded.push({name:audio.name});return spoken;}};
  const watch=(socket:ServerSocket)=>socket.on('message',raw=>{
   const frame=JSON.parse(String(raw)) as {op:number;d:any};
   if(frame.op!==4)return;
   updates.push(frame.d);
   if(!answerJoin)return;
   discord.send(0,'VOICE_STATE_UPDATE',{guild_id:frame.d.guild_id,channel_id:frame.d.channel_id,user_id:BOT,session_id:'voice-session-1',member:{user:{id:BOT,bot:true}}});
   if(frame.d.channel_id)discord.send(0,'VOICE_SERVER_UPDATE',{guild_id:frame.d.guild_id,token:'voice-token',endpoint:server.endpoint});
  });
  discord.sockets.on('connection',watch);
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,voice,voiceCalls:{encoder,connection:{url:endpoint=>'ws://'+endpoint+'/?v=8',handshakeMs:5000},silenceMs:150,minSpeechMs:100,bargeInMs:60,idleMs:300,joinTimeoutMs:1500}});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,FRIEND],managerUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
  // The server as Discord describes it after READY: its channels and who is in which voice channel.
  discord.send(0,'GUILD_CREATE',{id:GUILD,channels:[{id:VC,type:2,name:'라운지'},{id:STAGE,type:13,name:'무대'},{id:CHANNEL,type:0,name:'general'}],voice_states:[
   {user_id:OWNER,channel_id:VC,session_id:'s-owner',member:{nick:'소유자',user:{id:OWNER,username:'alex'}}},
   {user_id:STRANGER,channel_id:VC,session_id:'s-stranger',member:{user:{id:STRANGER,username:'someone'}}},
  ]});
  await new Promise(resolve=>setTimeout(resolve,50));
 },30000);
 afterEach(async()=>{await service.close();await server.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});},30000);
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=300)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const guild={guild_id:GUILD,member:{user:{id:OWNER,username:'alex'}}};
 const command=async(value:string|null,user=OWNER,extra:Record<string,unknown>=guild,channel?:string)=>{
  const id=discord.command('voice',[...value?[{name:'value',value}]:[],...channel?[{name:'channel',type:7,value:channel}]:[]],extra,user);
  await until(()=>discord.callbacks.some(item=>item.id===id),'answer to /voice '+value);
  return String(discord.callbacks.find(item=>item.id===id)!.body.data?.content);
 };
 const posted=(text:string)=>discord.in(CHANNEL).some(message=>message.content.includes(text));
 const enter=async()=>{
  expect(await command('join')).toContain('들어가는 중');
  await until(()=>posted('들어왔습니다'),'joined');
  await until(()=>server.ready,'voice ready');
 };
 /** `count` 20 ms packets of an allowed speaker, in a shuffled order as a jittery network delivers them. */
 const say=(ssrc:number,first:number,count:number)=>{
  const order=Array.from({length:count},(_,index)=>first+index);
  for(let index=0;index+1<order.length;index+=3)[order[index],order[index+1]]=[order[index+1]!,order[index]!];
  for(const sequence of order)server.audio(ssrc,sequence,sequence*960,opusFrame(sequence));
  // Discord's clients end with silence frames.
  for(let index=0;index<5;index++)server.audio(ssrc,first+count+index,(first+count+index)*960,silence);
 };

 it('asks for the voice-state intent and lets only managers in a server bring it into a voice channel',async()=>{
  expect(discord.identifies.at(-1)!&(1<<7)).toBe(1<<7);
  expect(await command('join',FRIEND,{guild_id:GUILD,member:{user:{id:FRIEND,username:'friend'}}})).toContain('관리자만');
  expect(await command('join',STRANGER,{guild_id:GUILD,member:{user:{id:STRANGER,username:'someone'}}})).toContain('권한이 없습니다');
  expect(await command('join',OWNER,{})).toContain('서버 채널에서만');
  expect(await command('leave')).toContain('들어가 있지 않습니다');
  // A text channel is no voice channel.
  expect(await command('join',OWNER,guild,CHANNEL)).toContain('음성 채널이 아닙니다');
  expect(updates).toEqual([]);
  // The spoken-answer switch is untouched.
  expect(await command('on')).toContain('음성');
 });

 it('joins the asker\'s voice channel, hears an allowed user, answers in text and speaks the answer back; leaves on /voice leave',async()=>{
  await enter();
  expect(updates[0]).toEqual({guild_id:GUILD,channel_id:VC,self_mute:false,self_deaf:false});
  expect(server.frames.find(frame=>frame.op===0)!.d).toMatchObject({server_id:GUILD,user_id:BOT,session_id:'voice-session-1',token:'voice-token',max_dave_protocol_version:1});
  const joined=discord.in(CHANNEL).find(message=>message.content.includes('들어왔습니다'))!.content;
  expect(joined).toContain('<#'+VC+'>');expect(joined).toContain('<@'+OWNER+'>');expect(joined).not.toContain(STRANGER);
  // Someone not allowed: their SSRC is switched off with Media Sink Wants and what still arrives is never transcribed.
  server.speaking(STRANGER,88);
  await until(()=>server.frames.some(frame=>frame.op===15),'sink wants');
  expect(server.frames.find(frame=>frame.op===15)!.d).toEqual({any:100,'88':0});
  say(88,1,30);
  // The owner speaks 600 ms in shuffled order.
  server.speaking(OWNER,77);
  await new Promise(resolve=>setTimeout(resolve,30));
  say(77,1000,30);
  await until(()=>voice.heard.length===1,'transcription');
  await new Promise(resolve=>setTimeout(resolve,300));
  expect(voice.heard).toHaveLength(1);
  const heard=voice.heard[0]!;
  expect(heard).toMatchObject({mimeType:'audio/ogg',name:'voice-'+OWNER+'.ogg',seconds:1});
  // The utterance is the 30 voiced packets in sequence order, trailing silence trimmed.
  const packets=oggPackets(heard.data);
  expect(packets.map(packet=>packet.readUInt16LE(1))).toEqual(Array.from({length:30},(_,index)=>1000+index));
  await until(()=>posted('🎤 <@'+OWNER+'>: 안녕하세요 에이전트'),'caption');
  expect(agent.submits).toHaveLength(1);
  expect(agent.submits[0]).toMatchObject({channel:'discord',externalRef:CHANNEL,sender:'소유자',origin:{kind:'guild',channelId:CHANNEL,guildId:GUILD,userId:OWNER,userName:'소유자'}});
  expect(agent.submits[0]!.message).toContain('안녕하세요 에이전트');
  await until(()=>posted('🔊 반가워요. 무엇을 도와드릴까요?'),'answer in text');
  // The answer is spoken: TTS of that run, encoded, sent as RTP between Speaking on and off.
  await until(()=>server.received.length>=15,'spoken packets');
  expect(voice.said[0]!.answer).toBe('반가워요. 무엇을 도와드릴까요?');
  expect(encoded[0]!.name).toBe(voice.said[0]!.runId+'.m4a');
  const sent=[...server.received].sort((a,b)=>a.nonce-b.nonce);
  expect(sent.slice(0,10).map(item=>item.opus.readUInt16LE(1))).toEqual(Array.from({length:10},(_,index)=>500+index));
  expect(sent.slice(10,15).every(item=>item.opus.equals(silence))).toBe(true);
  await until(()=>server.frames.filter(frame=>frame.op===5).length===2,'speaking off');
  expect(server.frames.filter(frame=>frame.op===5).map(frame=>frame.d.speaking)).toEqual([1,0]);
  // `/voice` (status) tells about the call too.
  expect(await command(null)).toContain('참여 중');
  expect(await command('leave')).toContain('나왔습니다');
  expect(updates.at(-1)).toEqual({guild_id:GUILD,channel_id:null,self_mute:false,self_deaf:false});
  await until(()=>posted('요청으로 음성 채널'),'left message');
  expect(service.calls!.status()).toEqual([]);
 },30000);

 it('stops speaking when an allowed user talks over the answer (barge-in) and takes that as the next turn',async()=>{
  spoken=Array.from({length:150},(_,index)=>opusFrame(index));// three seconds of answer
  await enter();
  server.speaking(OWNER,77);
  await new Promise(resolve=>setTimeout(resolve,30));
  say(77,1,20);
  await until(()=>server.received.length>=8,'answer being spoken');
  say(77,100,8);// 160 ms over the answer
  await until(()=>posted('끼어들어'),'barge-in note');
  await until(()=>server.frames.filter(frame=>frame.op===5).at(-1)?.d.speaking===0,'speaking off');
  expect(server.received.filter(item=>!item.opus.equals(silence)).length).toBeLessThan(100);
  await until(()=>voice.heard.length===2,'second turn');
  expect(oggPackets(voice.heard[1]!.data).map(packet=>packet.readUInt16LE(1))).toEqual(Array.from({length:8},(_,index)=>100+index));
 },30000);

 it('ignores speech shorter than the minimum and leaves by itself when nobody is left',async()=>{
  await enter();
  server.speaking(OWNER,77);
  await new Promise(resolve=>setTimeout(resolve,30));
  say(77,1,3);// 60 ms: noise
  await new Promise(resolve=>setTimeout(resolve,400));
  expect(voice.heard).toHaveLength(0);
  discord.send(0,'VOICE_STATE_UPDATE',{guild_id:GUILD,channel_id:null,user_id:OWNER,session_id:'s-owner'});
  discord.send(0,'VOICE_STATE_UPDATE',{guild_id:GUILD,channel_id:null,user_id:STRANGER,session_id:'s-stranger'});
  await until(()=>posted('아무도 없어'),'idle leave');
  expect(updates.at(-1)).toMatchObject({channel_id:null});
  expect(service.calls!.status()).toEqual([]);
 },30000);

 it('says plainly that the channel requires DAVE when the voice server refuses with 4017, and leaves',async()=>{
  server.requireDave=true;
  expect(await command('join')).toContain('들어가는 중');
  await until(()=>posted('연결하지 못했습니다'),'failure');
  const failure=discord.in(CHANNEL).find(message=>message.content.includes('연결하지 못했습니다'))!.content;
  expect(failure).toContain('DAVE');
  expect(failure).toContain('Stage');
  expect(posted('들어왔습니다')).toBe(false);
  expect(updates.at(-1)).toMatchObject({channel_id:null});
  expect(service.calls!.status()).toEqual([]);
 },30000);

 it('reports a join Discord never confirms (no permission or a full channel) and joins a named Stage channel as a speaker',async()=>{
  answerJoin=false;
  expect(await command('join')).toContain('들어가는 중');
  await until(()=>posted('들어가지 못했습니다'),'join timeout');
  expect(updates.map(update=>update.channel_id)).toEqual([VC,null]);
  answerJoin=true;
  expect(await command(null,OWNER,guild,STAGE)).toContain('<#'+STAGE+'>');
  await until(()=>posted('들어왔습니다'),'joined stage');
  // A Stage channel: the bot asks to stop being suppressed so it can speak.
  await until(()=>discord.requests.some(request=>request.method==='PATCH'&&request.path==='/guilds/'+GUILD+'/voice-states/@me'),'unsuppress');
  expect(discord.requests.find(request=>request.path==='/guilds/'+GUILD+'/voice-states/@me')!.body).toEqual({channel_id:STAGE,suppress:false});
 },30000);
});
