import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {WebSocket as ServerSocket} from 'ws';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {parseVoiceCallCommand,readConsentButton} from '../../apps/control/src/discord-voice-call.ts';
import {oggPackets,type VoiceOpusEncoder} from '../../apps/control/src/discord-voice-opus.ts';
import {commandMessage} from '../../apps/control/src/discord-commands.ts';
import type {NativeChannelGateway,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import {VoiceCalls} from '../../apps/control/src/voice-calls.ts';
import type {VoiceCallCodec} from '../../apps/control/src/voice-call-codec.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';
import {FakeVoiceServer,opusFrame} from './fake-discord-voice.ts';
import {FakeRealtime,FakeSpeech,pcmFrame,until} from './fake-voice-call.ts';

const FRIEND='555000555',STRANGER='666000666',VC='7070707070';
const silence=Buffer.from([0xf8,0xff,0xfe]);

/** `/voice` calls with the owner's voice-call layer on: fake Discord, fake voice server, fake speech or fake OpenAI Realtime. */
class Agent implements NativeChannelGateway {
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 private readonly open=new Map<string,(result:NativeCompletion)=>void>();
 answer:string|null='반가워요.';
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input);return {runId:randomUUID(),state:'queued' as const,position:0};}
 completion(runId:string){return new Promise<NativeCompletion>(resolve=>{if(this.answer!==null)resolve({state:'succeeded',finalText:this.answer,errorMessage:null,question:null});else this.open.set(runId,resolve);});}
 finish(finalText:string){for(const resolve of this.open.values())resolve({state:'succeeded',finalText,errorMessage:null,question:null});}
}

describe('a Discord voice call in the voice-call layer',()=>{
 let discord:FakeDiscord,server:FakeVoiceServer,service:DiscordChannelService,agent:Agent,speech:FakeSpeech,calls:VoiceCalls,realtime:FakeRealtime,directory:string,updates:any[],spoken:Buffer[],keyReads:string[];
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();server=new FakeVoiceServer();await server.listen();realtime=await new FakeRealtime().listen();
  directory=await mkdtemp(join(tmpdir(),'discord-voice-session-'));const store=new PrivateStore(directory);await store.initialize();
  agent=new Agent();speech=new FakeSpeech();updates=[];keyReads=[];spoken=Array.from({length:10},(_,index)=>opusFrame(500+index));
  const values=new Map<string,string>();
  calls=new VoiceCalls({store:{get:async name=>values.get(name),set:async(name,value)=>{values.set(name,value);}},quickMs:80,realtime:{url:realtime.url,retryMs:[10]},
   voice:Object.assign(speech,{backends:async()=>['openai' as const],settings:async()=>({stt:'auto' as const,tts:'openai' as const,voice:''}),ttsBackend:async()=>'openai' as const}) as never,
   connections:{list:async()=>[{id:'conn-1',label:'회사 키'}],key:async id=>{keyReads.push(id);return id==='conn-1'?'test-key':undefined;}}});
  await calls.update({enabled:true});
  const encoder:VoiceOpusEncoder={tool:async()=>({kind:'ffmpeg',file:'/fake/ffmpeg'}),encode:async()=>spoken};
  // One 20 ms packet per 960 bytes of 24 kHz PCM, marked with its sample value; decoding gives as many samples as packets.
  const codec:VoiceCallCodec={decode:async packets=>Buffer.concat(packets.map(()=>pcmFrame(5000))),encode:async function*(chunks){let rest:Buffer=Buffer.alloc(0);for await(const chunk of chunks){rest=Buffer.concat([rest,chunk]);while(rest.length>=960){yield opusFrame(rest.readInt16LE(0));rest=rest.subarray(960);}}}};
  discord.sockets.on('connection',(socket:ServerSocket)=>socket.on('message',raw=>{
   const frame=JSON.parse(String(raw)) as {op:number;d:any};if(frame.op!==4)return;
   updates.push(frame.d);
   discord.send(0,'VOICE_STATE_UPDATE',{guild_id:frame.d.guild_id,channel_id:frame.d.channel_id,user_id:BOT,session_id:'voice-session-'+updates.length,member:{user:{id:BOT,bot:true}}});
   if(frame.d.channel_id)discord.send(0,'VOICE_SERVER_UPDATE',{guild_id:frame.d.guild_id,token:'voice-token',endpoint:server.endpoint});
  }));
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,voice:{enabled:async()=>false} as never,voiceSessions:calls,voiceCalls:{encoder,codec,connection:{url:endpoint=>'ws://'+endpoint+'/?v=8',handshakeMs:5000},silenceMs:150,minSpeechMs:100,bargeInMs:60,idleMs:300,joinTimeoutMs:1500}});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,FRIEND],managerUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
  const person=(id:string,name:string)=>({user_id:id,channel_id:VC,session_id:'s-'+id,member:{nick:name,user:{id,username:name}}});
  discord.send(0,'GUILD_CREATE',{id:GUILD,channels:[{id:VC,type:2,name:'라운지'},{id:CHANNEL,type:0,name:'general'}],voice_states:[person(OWNER,'소유자'),person(FRIEND,'친구'),person(STRANGER,'손님')]});
  await new Promise(resolve=>setTimeout(resolve,50));
 },30000);
 afterEach(async()=>{await calls.closeAll();await service.close();await server.close();await realtime.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});expect(realtime.mistakes).toEqual([]);},30000);
 const command=async(value:string,options:{name:string;value:string}[]=[],user=OWNER)=>{
  const id=discord.command('voice',[{name:'value',value},...options],{guild_id:GUILD,member:{user:{id:user,username:'someone'}}},user);
  await until(()=>discord.callbacks.some(item=>item.id===id),'answer to /voice '+value);
  return String(discord.callbacks.find(item=>item.id===id)!.body.data?.content);
 };
 const posted=(text:string)=>discord.in(CHANNEL).filter(message=>message.content.includes(text)).length;
 const enter=async(options:{name:string;value:string}[]=[])=>{expect(await command('join',options)).toContain('들어가는 중');await until(()=>posted('동의한 사람의 말만 듣습니다'),'the announcement');};
 const say=(ssrc:number,first:number,count:number)=>{for(let sequence=first;sequence<first+count;sequence++)server.audio(ssrc,sequence,(0xffffff00+sequence*960)>>>0,opusFrame(sequence));for(let index=0;index<5;index++)server.audio(ssrc,first+count+index,(0xffffff00+(first+count+index)*960)>>>0,silence);};
 const settle=(ms=50)=>new Promise(resolve=>setTimeout(resolve,ms));

 it('announces the call with consent buttons and hears only people who said yes themselves',async()=>{
  await enter();
  const [announcementId,announcement]=[...discord.messages].find(([,message])=>message.content.includes('동의한 사람의 말만'))!;
  expect(announcement.content).toContain('**OpenAI**');
  const buttons=(discord.requests.find(request=>request.method==='POST'&&JSON.stringify(request.body??'').includes('vcall:y:'))!.body as any).components[0].components;
  expect(buttons.map((button:any)=>button.label)).toEqual(['이 통화에서 내 말 듣기에 동의','동의 거두기']);
  expect(readConsentButton(buttons[0].custom_id)).toEqual({consent:true,callId:(await calls.status()).calls[0]!.id});
  server.speaking(OWNER,77);server.speaking(FRIEND,78);server.speaking(STRANGER,88);
  await until(()=>Object.keys(server.frames.filter(frame=>frame.op===15).at(-1)?.d??{}).length===4,'nobody is received yet');
  expect(server.frames.filter(frame=>frame.op===15).at(-1)!.d).toEqual({any:100,'77':0,'78':0,'88':0});
  say(77,1,20);await settle(250);expect(speech.heard).toHaveLength(0);
  const press=async(index:number,user:string)=>{const id=discord.interact(3,announcementId,{component_type:2,custom_id:buttons[index].custom_id},user);await until(()=>discord.callbacks.some(item=>item.id===id),'the answer to a press');return discord.callbacks.find(item=>item.id===id)!.body.data as {content:string;flags:number};};
  // A person presses for themselves: a stranger is refused, a friend may take it back again, and only they see the answer.
  expect((await press(0,STRANGER)).content).toContain('등록된 사용자만');
  expect(await press(0,FRIEND)).toMatchObject({content:expect.stringContaining('동의했습니다'),flags:64});
  expect((await press(1,FRIEND)).content).toContain('거두었습니다');
  expect(await command('consent')).toContain('동의했습니다');
  expect(await command('consent',[],STRANGER)).toContain('권한이 없습니다');
  await until(()=>server.frames.filter(frame=>frame.op===15).at(-1)!.d['77']!==0,'the speaker is received');
  say(77,100,20);say(78,100,20);say(88,100,20);
  await until(()=>server.received.length>=10,'the spoken answer');
  expect(speech.heard).toHaveLength(1);
  expect(oggPackets(speech.heard[0]!.data).map(packet=>packet.readUInt16LE(1))).toEqual(Array.from({length:20},(_,index)=>100+index));
  expect(agent.submits).toHaveLength(1);
  expect(agent.submits[0]).toMatchObject({spoken:true,externalRef:CHANNEL,sender:'소유자',origin:{kind:'guild',guildId:GUILD,userId:OWNER}});
  expect(await command('status')).toContain('동의 1/3명');
  expect(await command('withdraw')).toContain('거두었습니다');
  say(77,200,20);await settle(250);expect(speech.heard).toHaveLength(1);
  expect(await command('leave')).toContain('나왔습니다');
  expect(updates.at(-1)).toMatchObject({channel_id:null});
  await until(async()=>(await calls.history()).length===1,'the numbers kept');
  const [view]=await calls.history();
  expect(view).toMatchObject({transport:'discord',place:'라운지',engine:'pipeline',closeReason:'hangup',metrics:{turns:1}});
  expect(JSON.stringify(await calls.history())).not.toMatch(/반가워요|소유자|말 /);
 },30000);

 it('joins again when the voice connection breaks, and goes on with the answer and the call',async()=>{
  spoken=Array.from({length:60},(_,index)=>opusFrame(500+index));
  await enter();await command('consent');
  server.speaking(OWNER,77);await settle();say(77,1,20);
  await until(()=>server.received.length>=10,'the answer');
  const joins=updates.length;
  server.closeSocket(4006);
  await until(()=>updates.length>joins,'joined again');
  await until(()=>server.received.some(item=>item.opus.readUInt16LE(1)===559),'the rest of the answer');
  const values=[...server.received].sort((a,b)=>a.nonce-b.nonce).map(item=>item.opus).filter(opus=>!opus.equals(silence)).map(opus=>opus.readUInt16LE(1));
  // Nothing twice; at most the packets on their way when it broke are missing.
  expect(new Set(values).size).toBe(values.length);expect(values.length).toBeGreaterThanOrEqual(57);
  expect(agent.submits).toHaveLength(1);
  const [view]=(await calls.status()).calls;
  expect(view).toMatchObject({state:'connected',consented:1,metrics:{reconnects:1}});
  // Consent still holds in the same call.
  server.speaking(OWNER,99);await settle();say(99,1,20);
  await until(()=>agent.submits.length===2,'heard after the reconnect');
  expect(posted('끊겼습니다')).toBe(0);
 },30000);

 it('talks through OpenAI Realtime only when the owner allowed it, with the connection they chose',async()=>{
  const engine={name:'engine',value:'realtime'};
  expect(await command('join',[engine])).toContain('꺼져 있습니다');
  await calls.update({realtimeEnabled:true});
  expect(await command('join',[engine])).toContain('고르지 않았습니다');
  await expect(calls.update({realtimeConnectionId:'other'})).rejects.toThrow('OpenAI API 키 연결이 아닙니다');
  expect(updates).toEqual([]);expect(keyReads).toEqual([]);expect(realtime.authorizations).toEqual([]);
  await calls.update({realtimeConnectionId:'conn-1'});
  realtime.answers=[{audioMs:400,value:2100,transcript:'안녕하세요, 비서입니다.'}];
  await enter([engine]);await command('consent');
  expect(keyReads).toEqual(['conn-1']);expect(realtime.authorizations).toEqual(['Bearer test-key']);
  server.speaking(OWNER,77);await settle();say(77,1,20);
  await until(()=>server.received.filter(item=>item.opus.readUInt16LE(1)===2100).length===20,'the realtime answer in Discord');
  expect(posted('🔊 안녕하세요, 비서입니다.')).toBe(1);expect(speech.heard).toHaveLength(0);
  const [view]=(await calls.status()).calls;
  expect(view).toMatchObject({engine:'realtime-openai',providers:['OpenAI'],maxCostUsd:1,metrics:{cost:{kind:'estimated'}}});
  expect(JSON.stringify(await calls.status())).not.toContain('test-key');
 },30000);

 it('opens one call for two joins at the same moment, and closes one that was left before it opened',async()=>{
  const answers=await Promise.all([command('join'),command('join')]);
  expect(answers.filter(text=>text.includes('동의 안내를 올립니다'))).toHaveLength(1);
  await until(()=>posted('동의한 사람의 말만 듣습니다'),'the announcement');await settle(100);
  expect((await calls.status()).calls).toHaveLength(1);expect(updates.filter(item=>item.channel_id===VC)).toHaveLength(1);
  await command('leave');
  expect((await calls.status()).calls).toEqual([]);
  // The connections are read while the call opens; it is left meanwhile.
  let release=()=>{};const held=new Promise<void>(resolve=>{release=resolve;}),open=calls.open.bind(calls),joins=updates.length;
  calls.open=async input=>{const opened=await open(input);await held;return opened;};
  const joining=command('join');await until(()=>service.calls!.status().length===1,'joining');
  expect(await command('leave')).toContain('나왔습니다');release();
  expect(await joining).toContain('들어가기 전에');
  expect((await calls.status()).calls).toEqual([]);expect(service.calls!.status()).toEqual([]);
  expect(updates.slice(joins).filter(item=>item.channel_id===VC)).toEqual([]);
 },30000);

 it('writes the result of work to the text channel after a hang-up, once',async()=>{
  agent.answer=null;await enter();await command('consent');
  server.speaking(OWNER,77);await settle();say(77,1,20);
  await until(()=>speech.spoken.length===1,'the short notice');
  await command('leave');
  agent.finish('다 했습니다.');
  await until(()=>posted('다 했습니다.')===1,'the result');await settle(150);
  expect(posted('다 했습니다.')).toBe(1);
 },30000);

 it('leaves when nobody is left, and ends for good when the bot is removed',async()=>{
  await enter();
  for(const id of [OWNER,FRIEND,STRANGER])discord.send(0,'VOICE_STATE_UPDATE',{guild_id:GUILD,channel_id:null,user_id:id,session_id:'s-'+id});
  await until(()=>posted('아무도 없어'),'idle');
  await until(async()=>(await calls.history()).length===1,'recorded');
  expect((await calls.history())[0]!.closeReason).toBe('idle');
  discord.send(0,'VOICE_STATE_UPDATE',{guild_id:GUILD,channel_id:VC,user_id:OWNER,session_id:'s-1',member:{user:{id:OWNER,username:'a'}}});await settle();
  expect(await command('join')).toContain('들어가는 중');
  await until(()=>posted('동의한 사람의 말만 듣습니다')===2,'in again');
  discord.send(0,'VOICE_STATE_UPDATE',{guild_id:GUILD,channel_id:null,user_id:BOT,session_id:'x',member:{user:{id:BOT,bot:true}}});
  await until(async()=>(await calls.history()).length===2,'recorded');
  expect((await calls.history())[0]!.closeReason).toBe('removed');expect(service.calls!.status()).toEqual([]);
 },30000);
});

it('reads the /voice command with an engine and consent',()=>{
 expect(parseVoiceCallCommand('/voice join')).toEqual({action:'join',channelId:null});
 expect(parseVoiceCallCommand('/voice join 7070707070 realtime')).toEqual({action:'join',channelId:'7070707070',engine:'realtime-openai'});
 expect(parseVoiceCallCommand('/voice join 기본')).toEqual({action:'join',channelId:null,engine:'pipeline'});
 expect(parseVoiceCallCommand('/voice 동의')).toEqual({action:'consent'});expect(parseVoiceCallCommand('/voice withdraw')).toEqual({action:'withdraw'});
 expect(parseVoiceCallCommand('/voice on')).toBeNull();
 // Whichever option was filled in first.
 expect(commandMessage({data:{name:'voice',options:[{name:'engine',value:'realtime'},{name:'channel',value:'7070707070'},{name:'value',value:'join'}]}} as never)).toBe('/voice join 7070707070 realtime');
 expect(readConsentButton('vcall:y:nope')).toBeNull();
});
