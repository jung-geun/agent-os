import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {VoiceConnection,VoiceConnectError,voiceUrl,type VoiceAudio} from '../../apps/control/src/discord-voice-gateway.ts';
import {FakeVoiceServer,opusFrame} from './fake-discord-voice.ts';

const GUILD='31313131',BOT='999000111',OWNER='123456789';
const until=async(check:()=>boolean,what:string,limit=250)=>{for(let attempt=0;attempt<limit;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};

describe('Discord voice gateway client (v8) against a fake voice server',()=>{
 let server:FakeVoiceServer,connection:VoiceConnection|undefined;
 beforeEach(async()=>{server=new FakeVoiceServer();await server.listen();});
 afterEach(async()=>{connection?.close();await server.close();});
 const open=(events:ConstructorParameters<typeof VoiceConnection>[1]={})=>{
  connection=new VoiceConnection({endpoint:server.endpoint,token:'voice-token',guildId:GUILD,userId:BOT,sessionId:'voice-session'},events,{url:endpoint=>'ws://'+endpoint+'/?v=8',handshakeMs:5000});
  return connection;
 };

 it('refuses an endpoint that is not host[:port] and builds wss://…/?v=8',()=>{
  expect(voiceUrl('sweetwater-12345.discord.media:2048')).toBe('wss://sweetwater-12345.discord.media:2048/?v=8');
  expect(()=>voiceUrl('ws://evil.example/x')).toThrow(VoiceConnectError);
 });

 it('identifies without DAVE, discovers its UDP address, selects AES-GCM and gets the session key; heartbeats carry seq_ack',async()=>{
  const voice=open();
  await voice.connect();
  const identify=server.frames.find(frame=>frame.op===0)!;
  expect(identify.d).toEqual({server_id:GUILD,user_id:BOT,session_id:'voice-session',token:'voice-token',max_dave_protocol_version:0});
  const select=server.frames.find(frame=>frame.op===1)!;
  // The address is the one IP discovery returned (the client's own UDP port as the server saw it).
  expect(select.d).toMatchObject({protocol:'udp',data:{address:'127.0.0.1',mode:'aead_aes256_gcm_rtpsize'}});
  expect(select.d.data.port).toBeGreaterThan(0);
  expect(voice.mode).toBe('aead_aes256_gcm_rtpsize');
  expect(voice.ssrc).toBe(1);
  await until(()=>server.frames.some(frame=>frame.op===3),'heartbeat');
  const beat=server.frames.find(frame=>frame.op===3)!;
  expect(typeof beat.d.t).toBe('number');
  expect(beat.d.seq_ack).toBeGreaterThanOrEqual(1);// Ready (seq 1) and Session Description (seq 2) were numbered.
  // Select Protocol is sent once only.
  expect(server.frames.filter(frame=>frame.op===1)).toHaveLength(1);
 });

 it('uses XChaCha20-Poly1305 when AES-GCM is not offered',async()=>{
  server.modes=['aead_xchacha20_poly1305_rtpsize'];
  const voice=open();
  await voice.connect();
  expect(voice.mode).toBe('aead_xchacha20_poly1305_rtpsize');
  expect(server.frames.find(frame=>frame.op===1)!.d.data.mode).toBe('aead_xchacha20_poly1305_rtpsize');
 });

 it('maps SSRCs to users from op 5 and hands on decrypted audio; forgets a user who disconnects (op 13)',async()=>{
  const heard:VoiceAudio[]=[],gone:string[]=[];
  const voice=open({onAudio:audio=>heard.push(audio),onClientDisconnect:userId=>gone.push(userId)});
  await voice.connect();
  await until(()=>server.ready,'server ready');
  server.audio(55,1,0,opusFrame(1));// before op 5: no user yet
  await until(()=>heard.length===1,'first audio');
  expect(heard[0]).toMatchObject({ssrc:55,userId:null,sequence:1});
  server.speaking(OWNER,55);
  await until(()=>voice.userOf(55)===OWNER,'op 5');
  server.audio(55,2,960,opusFrame(2));
  await until(()=>heard.length===2,'second audio');
  expect(heard[1]!.userId).toBe(OWNER);
  expect(heard[1]!.opus.equals(opusFrame(2))).toBe(true);
  // The bot's own SSRC echoed back is not someone speaking.
  server.audio(1,3,0,opusFrame(3));
  server.send(13,{user_id:OWNER});
  await until(()=>gone.length===1,'op 13');
  expect(voice.userOf(55)).toBeNull();
  expect(heard.every(audio=>audio.ssrc!==1)).toBe(true);
 });

 it('sends Speaking, then paced RTP with increasing sequence and timestamps, five silence frames and Speaking off',async()=>{
  const voice=open();
  await voice.connect();
  const packets=Array.from({length:10},(_,index)=>opusFrame(100+index));
  const started=Date.now();
  expect(await voice.play(packets)).toBe(true);
  const took=Date.now()-started;
  await until(()=>server.received.length>=15,'packets');
  expect(took).toBeGreaterThanOrEqual(170);// 10 × 20 ms in real time (minus the first)
  const speaking=server.frames.filter(frame=>frame.op===5).map(frame=>frame.d);
  expect(speaking).toEqual([{speaking:1,delay:0,ssrc:1},{speaking:0,delay:0,ssrc:1}]);
  const received=[...server.received].sort((a,b)=>a.nonce-b.nonce);
  expect(received.slice(0,10).map(item=>item.opus.equals(packets[received.indexOf(item)]!))).toEqual(Array(10).fill(true));
  expect(received.slice(10).every(item=>item.opus.equals(Buffer.from([0xf8,0xff,0xfe])))).toBe(true);
  for(let index=1;index<received.length;index++){
   expect((received[index]!.sequence-received[index-1]!.sequence+65536)%65536).toBe(1);
   expect((received[index]!.timestamp-received[index-1]!.timestamp+2**32)%2**32).toBe(960);
   expect(received[index]!.nonce).toBe(received[index-1]!.nonce+1);
  }
  expect(received.every(item=>item.ssrc===1)).toBe(true);
 });

 it('stops sending when the signal aborts (barge-in) and still closes with silence',async()=>{
  const voice=open();
  await voice.connect();
  const stop=new AbortController();
  const playing=voice.play(Array.from({length:100},(_,index)=>opusFrame(index)),stop.signal);
  await until(()=>server.received.length>=5,'some packets');
  stop.abort();
  expect(await playing).toBe(false);
  await new Promise(resolve=>setTimeout(resolve,150));
  expect(server.received.length).toBeLessThan(60);
  expect(server.received.at(-1)!.opus.equals(Buffer.from([0xf8,0xff,0xfe]))).toBe(true);
 });

 it('resumes (op 7 with seq_ack) after the voice server drops the socket, without selecting the protocol again',async()=>{
  const closed:(VoiceConnectError|null)[]=[];
  const voice=open({onClose:error=>closed.push(error)});
  await voice.connect();
  const seq=server.lastSeq;
  server.closeSocket(4015);
  await until(()=>server.frames.some(frame=>frame.op===7),'resume');
  expect(server.frames.find(frame=>frame.op===7)!.d).toEqual({server_id:GUILD,session_id:'voice-session',token:'voice-token',seq_ack:seq});
  expect(server.frames.filter(frame=>frame.op===1)).toHaveLength(1);
  expect(await voice.play([opusFrame(1)])).toBe(true);
  await until(()=>server.received.length>=6,'packets after resume');
  expect(closed).toEqual([]);
 });

 it('reports close code 4017 as "DAVE required" instead of retrying',async()=>{
  server.requireDave=true;
  const closed:(VoiceConnectError|null)[]=[];
  const voice=open({onClose:error=>closed.push(error)});
  const error=await voice.connect().then(()=>null,(failure:unknown)=>failure);
  expect(error).toBeInstanceOf(VoiceConnectError);
  expect(error).toMatchObject({code:4017,dave:true});
  expect((error as Error).message).toContain('DAVE');
  expect(closed).toHaveLength(1);
  expect(server.frames.filter(frame=>frame.op===0)).toHaveLength(1);
 });
});
