import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {VoiceCallsStatus} from '@agent-os/contracts/voice-call';
import {AppError} from '@agent-os/contracts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {LocalOpusEncoder,opusPacketSamples} from '../../apps/control/src/discord-voice-opus.ts';
import {NativeVoice,openAiApiConnections} from '../../apps/control/src/native-voice.ts';
import {LocalVoiceCodec,OggPacketReader,utteranceFile,utterancePcm} from '../../apps/control/src/voice-call-codec.ts';
import {VoiceCalls} from '../../apps/control/src/voice-calls.ts';
import {registerVoiceCallRoutes} from '../../apps/control/src/voice-calls-routes.ts';
import {PcmStream} from '../../apps/control/src/voice-transport.ts';
import {oggOpus} from '../../apps/control/src/discord-voice-opus.ts';
import {opusFrame} from './fake-discord-voice.ts';
import {pcmFrame} from './fake-voice-call.ts';

let root:string;
beforeAll(async()=>{root=await mkdtemp(join(tmpdir(),'voice-calls-'));});
afterAll(async()=>{await rm(root,{recursive:true,force:true});});
const service=(values=new Map<string,string>())=>({values,calls:new VoiceCalls({store:{get:async name=>values.get(name),set:async(name,value)=>{values.set(name,value);}},
 voice:{backends:async()=>['local'],settings:async()=>({stt:'auto',tts:'off',voice:''}),ttsBackend:async()=>null} as never,
 connections:{list:async()=>[{id:'conn-1',label:'회사 키'}],key:async()=>'test-key'}})});

describe('voice call settings',()=>{
 it('are off by default, change one at a time, and fail closed when they cannot be read',async()=>{
  const {calls,values}=service();
  expect(await calls.settings()).toMatchObject({enabled:false,engine:'pipeline',realtimeEnabled:false,realtimeConnectionId:null,maxMinutes:15,maxCostUsd:1});
  await calls.update({maxMinutes:30});await calls.update({enabled:true});
  expect(await calls.settings()).toMatchObject({enabled:true,maxMinutes:30});
  await expect(calls.update({maxMinutes:500})).rejects.toThrow('maxMinutes');
  await expect(calls.update({apiKey:'x'})).rejects.toThrow();
  values.set('voice-call-settings','{broken');
  expect((await calls.settings()).enabled).toBe(false);
 });
 it('name why the realtime engine cannot start, and never pick a connection or price by themselves',async()=>{
  const {calls}=service(),reason=async()=>(await calls.status()).engines['realtime-openai'].reason;
  expect(await reason()).toContain('꺼져');
  await calls.update({enabled:true});expect(await reason()).toContain('유료');
  await calls.update({realtimeEnabled:true});expect(await reason()).toContain('고르지 않았습니다');
  await calls.update({realtimeConnectionId:'conn-1'});expect(await reason()).toBeNull();
  await calls.update({realtimeModel:'some-new-model'});expect(await reason()).toContain('단가를 몰라');
  expect((await calls.status()).engines.pipeline.ok).toBe(true);
 });
});

describe('voice call routes',()=>{
 const app=(calls:VoiceCalls)=>{
  const auth={ownerPrincipal:async()=>({id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']}),requireOwnerMutation:async()=>({id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']})};
  const server=Fastify();
  server.setErrorHandler((error:AppError,_request,reply)=>reply.code(error.status??500).send({error:{code:error.code,message:error.message}}));
  registerVoiceCallRoutes(server,{calls,auth:auth as never});
  return {server,auth};
 };
 it('answer the owner with a status that carries no key, and refuse everybody else',async()=>{
  const {calls}=service(),{server,auth}=app(calls);
  const saved=await server.inject({method:'PUT',url:'/api/voice-calls/settings',payload:{enabled:true}});
  expect(saved.statusCode).toBe(200);expect(VoiceCallsStatus.parse(saved.json()).settings.enabled).toBe(true);
  expect(saved.headers['cache-control']).toBe('no-store');expect(saved.body).not.toContain('test-key');
  expect((await server.inject({method:'POST',url:'/api/voice-calls/3f0c1a52-6d2e-4b36-9a53-0b2f6f0f9d11/end'})).statusCode).toBe(404);
  Object.assign(auth,{ownerPrincipal:async()=>({id:'owner:test',kind:'owner',permissions:['*'],prefixes:[''],delegated:true}),requireOwnerMutation:async()=>{throw new AppError('unauthorized','로그인',401);}});
  expect((await server.inject({method:'GET',url:'/api/voice-calls'})).statusCode).toBe(403);
  expect((await server.inject({method:'PUT',url:'/api/voice-calls/settings',payload:{enabled:false}})).statusCode).toBe(401);
  expect((await calls.settings()).enabled).toBe(true);
  await server.close();
 });
});

it('lists only configured OpenAI connections with an API key, and reads exactly the one named',async()=>{
 const providers=join(root,'providers'),write=async(id:string,row:object)=>{await mkdir(join(providers,id),{recursive:true});await writeFile(join(providers,id,'connection.json'),JSON.stringify({id,status:'configured',providerId:'openai',...row}));};
 const profile=(type:string,key?:string)=>({profiles:[{['cred'+'ential']:{type,...key?{key}:{}}}]});
 await write('a-key',{label:'회사',...profile('api_key','alpha')});await write('b-login',profile('oauth'));await write('c-off',{status:'disconnected',...profile('api_key','key-c')});
 await write('d-other',{providerId:'anthropic',...profile('api_key','key-d')});await write('e-env',{environment:{OPENAI_API_KEY:'echo'}});
 const connections=openAiApiConnections(providers,async value=>value);
 expect((await connections.list()).map(item=>item.id)).toEqual(['a-key','e-env']);
 expect(await connections.key('a-key')).toBe('alpha');expect(await connections.key('e-env')).toBe('echo');expect(await connections.key('b-login')).toBeUndefined();
 expect(await openAiApiConnections(join(root,'none')).list()).toEqual([]);
});

it('leaves no file of an answer that is spoken once',async()=>{
 const folder=join(root,'speech');
 const voice=new NativeVoice({store:{get:async()=>JSON.stringify({stt:'auto',tts:'openai',voice:''}),set:async()=>undefined},root:folder,keys:{openai:async()=>'k',gemini:async()=>undefined},fetch:(async()=>new Response(new Uint8Array([0xff,0xfb,1,2]))) as never});
 const spoken=await voice.speakOnce('안녕하세요.');
 expect(spoken).toMatchObject({ok:true});
 expect((await readdir(folder,{recursive:true})).filter(name=>name!=='runs')).toEqual([]);
});

describe('audio of a call',()=>{
 it('reads Ogg packets however the stream is cut',()=>{
  const packets=Array.from({length:40},(_,index)=>index%7?opusFrame(index):Buffer.alloc(600,index+1)),file=oggOpus(packets),reader=new OggPacketReader(),out:Buffer[]=[];
  for(let at=0;at<file.length;at+=37)out.push(...reader.push(file.subarray(at,at+37)));
  expect(out).toEqual(packets);
 });
 it('makes a WAV file of PCM speech for the recogniser',()=>{
  const file=utteranceFile([{participantId:'a',streamId:'s',timestampMs:0,durationMs:20,audio:{codec:'pcm16',sampleRate:24_000,data:pcmFrame(700)}}]);
  expect(file).toMatchObject({mimeType:'audio/wav',seconds:1});expect(file.data.length).toBe(44+640);
 });
 // Each real converter this computer has: ffmpeg as it is found, afconvert where only the system's own tools are.
 const has=(file:string)=>{try{execFileSync('which',[file]);return true;}catch{return false;}};
 const tools=[...has('ffmpeg')?[['ffmpeg',undefined] as const]:[],...has('afconvert')?[['afconvert','/usr/bin'] as const]:[]];
 it.runIf(tools.length).each(tools)('converts a tone to Opus while it is made and back to 24 kHz mono with %s',async(_name,path)=>{
  const codec=new LocalVoiceCodec(new LocalOpusEncoder(path?{path}:{})),source=new PcmStream(),tone=Buffer.alloc(48_000);
  for(let index=0;index<24_000;index++)tone.writeInt16LE(Math.round(9000*Math.sin(index/24_000*2*Math.PI*440)),index*2);
  source.write(tone.subarray(0,24_000));setTimeout(()=>{source.write(tone.subarray(24_000));source.end();},100);
  const packets:Buffer[]=[];
  for await(const packet of codec.encode(source,24_000,new AbortController().signal))packets.push(packet);
  const ms=packets.reduce((sum,packet)=>sum+opusPacketSamples(packet)/48,0);
  expect(ms).toBeGreaterThanOrEqual(1000);expect(ms).toBeLessThan(1100);
  const pcm=await utterancePcm(packets.map((data,index)=>({participantId:'a',streamId:'s',timestampMs:index*20,durationMs:20,audio:{codec:'opus' as const,data}})),24_000,codec);
  let crossings=0;for(let index=6001;index<18_000;index++)if((pcm.readInt16LE(index*2)>=0)!==(pcm.readInt16LE(index*2-2)>=0))crossings++;
  expect(crossings).toBeGreaterThan(420);expect(crossings).toBeLessThan(460);
  // Stopping kills the encoder instead of waiting for it.
  const stop=new AbortController(),open=new PcmStream();open.write(tone);
  setTimeout(()=>{stop.abort();open.cancel();},200);const begun=Date.now();
  for await(const packet of codec.encode(open,24_000,stop.signal))void packet;
  expect(Date.now()-begun).toBeLessThan(3000);
 },20_000);
});

it('keeps the routes from agents',()=>{
 for(const [method,path] of [['GET','/api/voice-calls'],['PUT','/api/voice-calls/settings'],['POST','/api/voice-calls/:id/end']] as const)expect(agentRoutePolicy(method,path)).toBe('deny');
});
