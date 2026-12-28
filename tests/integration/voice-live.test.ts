import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {Principal} from '@agent-os/contracts';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {VoiceLiveTurnEvent} from '@agent-os/contracts/voice-live';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {NativeVoice,type VoiceKeys} from '../../apps/control/src/native-voice.ts';
import {MintLimiter,mp3Rate,pcmFromWav,resamplePcm16,SentenceSplitter,speakAgentReply,VoiceLive,wavFromPcm16,type Clip,type LiveAgentPort,type SpokenReplyEvent} from '../../apps/control/src/native-voice-live.ts';
import {registerVoiceLiveRoutes,type LiveRouteAgent} from '../../apps/control/src/native-voice-live-routes.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

/*
 * Live voice mode on the server: short-lived credentials for OpenAI Realtime and Gemini Live (fake providers; the API key never leaves),
 * owner-only routes (agents, anonymous callers and subscription-only connections are refused), the sentence splitter, speech of streamed
 * replies in order while the agent still writes, PCM output for other voice channels, and a real agent run through the turn route.
 */

interface Call {path:string;authorization:string|undefined;key:string|undefined;body:string}
let provider:Server,calls:Call[]=[],base='',behaviour:Record<string,{status:number;body:unknown;type?:string}>={};
const pcm24k=Buffer.alloc(4800);// 2400 samples = 0.1 s at 24 kHz
for(let index=0;index<2400;index++)pcm24k.writeInt16LE(Math.round(Math.sin(index/8)*8000),index*2);
async function startProvider(){
 calls=[];behaviour={};
 provider=createServer((request,response)=>{
  const chunks:Buffer[]=[];request.on('data',chunk=>chunks.push(chunk as Buffer));
  request.on('end',()=>{
   const body=Buffer.concat(chunks).toString('utf8'),path=request.url??'';
   calls.push({path,authorization:request.headers.authorization,key:request.headers['x-goog-api-key'] as string|undefined,body});
   const scripted=behaviour[path];
   if(scripted){response.writeHead(scripted.status,{'content-type':scripted.type??'application/json'}).end(typeof scripted.body==='string'||Buffer.isBuffer(scripted.body)?scripted.body:JSON.stringify(scripted.body));return;}
   if(path==='/v1/realtime/client_secrets'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({value:'ek_fake_client_secret',expires_at:Math.floor(Date.now()/1000)+60,session:{type:'realtime'}}));return;}
   if(path==='/v1alpha/auth_tokens'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({name:'auth_tokens/fake-ephemeral'}));return;}
   if(path==='/v1/audio/speech'){
    const format=(JSON.parse(body) as {response_format:string}).response_format;
    response.writeHead(200,{'content-type':format==='pcm'?'audio/pcm':'audio/mpeg'}).end(format==='pcm'?pcm24k:Buffer.from('ID3fake-mp3:'+(JSON.parse(body) as {input:string}).input));return;
   }
   if(path==='/v1/audio/transcriptions'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'디스크 용량 알려줘'}));return;}
   if(path.startsWith('/v1beta/models/gemini-2.5-flash-preview-tts')){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({candidates:[{content:{parts:[{inlineData:{mimeType:'audio/L16;codec=pcm;rate=24000',data:pcm24k.toString('base64')}}]}}]}));return;}
   response.writeHead(404).end();
  });
 });
 await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
 base='http://127.0.0.1:'+(provider.address() as {port:number}).port;
}
const memoryStore=()=>{const map=new Map<string,string>();return {get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
const keys=(openai?:string,gemini?:string):VoiceKeys=>({openai:async()=>openai,gemini:async()=>gemini});
const OPENAI_KEY='sk-live-secret-openai-0123456789',GEMINI_KEY='AIza-live-secret-gemini-0123456789';

describe('live voice: credentials, routes and spoken replies',()=>{
 let work:string;
 beforeEach(async()=>{work=await mkdtemp(join(tmpdir(),'voice-live-'));await startProvider();});
 afterEach(async()=>{await new Promise<void>(resolve=>provider.close(()=>resolve()));await rm(work,{recursive:true,force:true});});
 const liveWith=(options:{openai?:string;gemini?:string;privateRoot?:string;limiter?:MintLimiter}={})=>{
  const voice=new NativeVoice({store:memoryStore(),root:join(work,'voice'),keys:keys(options.openai,options.gemini),openaiBase:base,geminiBase:base,path:join(work,'empty'),platform:'linux'});
  return new VoiceLive({voice,store:memoryStore(),openaiBase:base,geminiBase:base,...options.privateRoot?{privateRoot:options.privateRoot}:{},...options.limiter?{limiter:options.limiter}:{}});
 };

 it('mints an OpenAI Realtime client secret with a one-minute expiry and the agent tools, never returning the key',async()=>{
  const live=liveWith({openai:OPENAI_KEY});
  await live.update({openaiVoice:'cedar',vadSensitivity:'high'});
  const token=await live.mint('realtime-openai');
  expect(token).toMatchObject({engine:'realtime-openai',clientSecret:'ek_fake_client_secret',model:'gpt-realtime-2.1',voice:'cedar',callsUrl:base+'/v1/realtime/calls'});
  expect(JSON.stringify(token)).not.toContain(OPENAI_KEY);
  const call=calls.find(item=>item.path==='/v1/realtime/client_secrets')!;
  expect(call.authorization).toBe('Bearer '+OPENAI_KEY);
  const sent=JSON.parse(call.body) as {expires_after:{seconds:number};session:{type:string;tools:{name:string;type:string}[];audio:{output:{voice:string};input:{turn_detection:{threshold:number;interrupt_response:boolean}}}}};
  expect(sent.expires_after.seconds).toBe(60);
  expect(sent.session.type).toBe('realtime');
  expect(sent.session.tools.map(tool=>tool.name)).toEqual(['ask_agent','get_status']);
  expect(sent.session.tools.every(tool=>tool.type==='function')).toBe(true);
  expect(sent.session.audio.output.voice).toBe('cedar');
  expect(sent.session.audio.input.turn_detection).toMatchObject({threshold:0.35,interrupt_response:true});
 });

 it('falls back to the older transcription model when the newer one is refused, and hides upstream failures behind a clean error',async()=>{
  const live=liveWith({openai:OPENAI_KEY});
  behaviour['/v1/realtime/client_secrets']={status:400,body:{error:{message:'bad model '+OPENAI_KEY}}};
  const error=await live.mint('realtime-openai').then(()=>new Error('expected a failure'),(reason:unknown)=>reason as Error);
  expect(calls.filter(item=>item.path==='/v1/realtime/client_secrets')).toHaveLength(2);
  expect(JSON.parse(calls[1]!.body).session.audio.input.transcription.model).toBe('gpt-4o-mini-transcribe');
  expect(error.message).toContain('HTTP 400');
  expect(error.message).not.toContain(OPENAI_KEY);
  behaviour['/v1/realtime/client_secrets']={status:401,body:{}};
  await expect(live.mint('realtime-openai')).rejects.toThrow('API 키가 거부되었습니다');
 });

 it('mints a one-use Gemini Live ephemeral token for the constrained WebSocket with the locked setup',async()=>{
  const now=Date.parse('2026-12-12T10:00:00Z');
  const voice=new NativeVoice({store:memoryStore(),root:join(work,'voice'),keys:keys(undefined,GEMINI_KEY),geminiBase:base,path:join(work,'empty')});
  const live=new VoiceLive({voice,store:memoryStore(),geminiBase:base,now:()=>now});
  const token=await live.mint('realtime-gemini');
  if(token.engine!=='realtime-gemini')throw new Error('wrong engine');
  expect(token.token).toBe('auth_tokens/fake-ephemeral');
  expect(token.wsUrl).toBe(base.replace('http','ws')+'/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained');
  expect(token.newSessionExpiresAt).toBe('2026-12-12T10:01:00.000Z');
  expect(JSON.stringify(token)).not.toContain(GEMINI_KEY);
  const call=calls.find(item=>item.path==='/v1alpha/auth_tokens')!;
  expect(call.key).toBe(GEMINI_KEY);
  const sent=JSON.parse(call.body) as {uses:number;newSessionExpireTime:string;bidiGenerateContentSetup:{model:string;tools:{functionDeclarations:{name:string;parameters?:{type:string}}[]}[];generationConfig:{responseModalities:string[]}}};
  expect(sent.uses).toBe(1);
  expect(sent.newSessionExpireTime).toBe('2026-12-12T10:01:00.000Z');
  expect(sent.bidiGenerateContentSetup.model).toBe('models/gemini-2.5-flash-native-audio-latest');
  expect(sent.bidiGenerateContentSetup.generationConfig.responseModalities).toEqual(['AUDIO']);
  const declarations=sent.bidiGenerateContentSetup.tools[0]!.functionDeclarations;
  expect(declarations.map(item=>item.name)).toEqual(['ask_agent','get_status']);
  expect(declarations[0]!.parameters!.type).toBe('OBJECT');
  expect(token.setup).toEqual(sent.bidiGenerateContentSetup);
  const first=await live.mint('realtime-gemini','{"recent":["이름 후보는 솔과 별"]}',{owner:'owner:test'});
  if(first.engine!=='realtime-gemini')throw new Error('wrong engine');
  expect(first.setup.systemInstruction).toEqual({parts:[{text:expect.stringContaining('이름 후보는 솔과 별')}]});
  await live.update({geminiVoice:'Puck'});
  const restored=await live.mint('realtime-gemini','{"recent":["별로 정했어요"]}',{owner:'owner:test',id:first.callId,resume:'test-resume'});
  expect(restored).toMatchObject({voice:first.voice,model:first.model,callId:first.callId,setup:{sessionResumption:{handle:'test-resume'},contextWindowCompression:{slidingWindow:{}}}});
  await expect(live.mint('realtime-gemini','',{owner:'another',id:first.callId,resume:'test-resume'})).rejects.toMatchObject({code:'voice_call_expired'});
 });

 it('refuses realtime with only a subscription login and says why, without calling the provider',async()=>{
  const privateRoot=join(work,'model-providers');
  await mkdir(join(privateRoot,'codex'),{recursive:true});
  await writeFile(join(privateRoot,'codex','connection.json'),JSON.stringify({providerId:'openai-codex',status:'configured',profiles:[{credential:{type:'oauth',access:'x'}}]}));
  await mkdir(join(privateRoot,'gemini-cli'),{recursive:true});
  await writeFile(join(privateRoot,'gemini-cli','connection.json'),JSON.stringify({providerId:'google-gemini-cli',status:'configured',profiles:[{credential:{type:'oauth'}}]}));
  const live=liveWith({privateRoot});
  const status=await live.status();
  expect(status.engines['realtime-openai']).toMatchObject({ok:false});
  expect(status.engines['realtime-openai'].reason).toContain('구독 로그인');
  expect(status.engines['realtime-gemini'].reason).toContain('구독 로그인');
  await expect(live.mint('realtime-openai')).rejects.toThrow('구독 로그인으로는 쓸 수 없고');
  await expect(live.mint('realtime-gemini')).rejects.toThrow('Gemini API 키 연결이 필요합니다');
  expect(calls).toEqual([]);
 });

 it('keeps a call without any API key: local whisper and the system voice, or says what is missing',async()=>{
  const bin=join(work,'bin');await mkdir(bin,{recursive:true});
  const tool=async(name:string,body:string)=>writeFile(join(bin,name),'#!/bin/sh\n'+body+'\n',{mode:0o755});
  const voice=new NativeVoice({store:memoryStore(),root:join(work,'voice'),keys:keys(),openaiBase:base,geminiBase:base,path:bin+':/usr/bin:/bin',platform:'linux'});
  const live=new VoiceLive({voice,store:memoryStore(),openaiBase:base,geminiBase:base});
  const none=await live.status();
  expect(none).toMatchObject({pipeline:{stt:[],tts:null},engines:{pipeline:{ok:false,reason:'OpenAI·Gemini API 키가 없고 이 컴퓨터의 Whisper도 없습니다.'},'realtime-gemini':{ok:false}}});
  await tool('whisper','out=""; while [ $# -gt 0 ]; do if [ "$1" = "--output_dir" ]; then out="$2"; fi; shift; done; printf "디스크 확인해 줘" > "$out/audio.txt"');
  expect((await live.status()).engines.pipeline.reason).toContain('시스템 음성');
  const wavFile=join(work,'said.wav');await writeFile(wavFile,wavFromPcm16(pcm24k,24000));
  await tool('espeak-ng','while [ $# -gt 0 ]; do if [ "$1" = "-w" ]; then cp "$(dirname "$0")/../said.wav" "$2"; fi; shift; done');
  expect(await live.status()).toMatchObject({pipeline:{stt:['local'],tts:'macos'},engines:{pipeline:{ok:true}}});
  expect(await live.transcribe(wavFromPcm16(pcm24k,24000),'audio/wav')).toBe('디스크 확인해 줘');
  const render=await live.pipelineRenderer('owner:test','call-1'),clip=await render('확인했습니다.',AbortSignal.timeout(10_000));
  expect(clip).toMatchObject({mimeType:'audio/wav',backend:'macos'});
  expect(pcmFromWav(clip.data).pcm.equals(pcm24k)).toBe(true);
  // Nothing went to a provider.
  expect(calls).toEqual([]);
 });

 it('limits how often credentials are minted',async()=>{
  let now=0;
  const live=liveWith({openai:OPENAI_KEY,limiter:new MintLimiter(2,3,()=>now)});
  await live.mint('realtime-openai');await live.mint('realtime-openai');
  await expect(live.mint('realtime-openai')).rejects.toMatchObject({status:429});
  now=61_000;
  await live.mint('realtime-openai');
  now=122_000;
  // The hourly cap holds after the minute has passed.
  await expect(live.mint('realtime-openai')).rejects.toMatchObject({status:429});
 });

 describe('owner-only routes',()=>{
  const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
  const auth=(()=>{const pick=async(headers:Headers)=>{if(headers.get('x-test-anon'))throw Object.assign(new Error('unauthorized'),{statusCode:401});return headers.get('x-test-agent')?{...owner,delegated:true}:owner;};return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;})();
  const noAgent:LiveRouteAgent={submit:async()=>{throw new Error('not used');},watch:async()=>()=>{},createSession:async()=>{throw new Error('not used');}};
  const appWith=(live:VoiceLive,agent:LiveRouteAgent=noAgent)=>{
   const app=Fastify();
   app.setErrorHandler((error:{status?:number;statusCode?:number;message:string;code?:string},_request,reply)=>reply.code(error.status??error.statusCode??(Array.isArray((error as {issues?:unknown}).issues)?422:500)).send({error:{code:error.code,message:error.message}}));
   registerVoiceLiveRoutes(app,{live,agent,auth});
   return app;
  };
  const routes=[['GET','/api/native-agent/voice/live'],['GET','/api/native-agent/voice/live/timing'],['POST','/api/native-agent/voice/live/timing'],['PUT','/api/native-agent/voice/live'],['POST','/api/native-agent/voice/live/token'],['POST','/api/native-agent/voice/live/turn'],['POST','/api/native-agent/voice/live/transcribe']] as const;
  it('refuse agents and anonymous callers, and never show a key',async()=>{
   const app=appWith(liveWith({openai:OPENAI_KEY,gemini:GEMINI_KEY}));
   for(const [method,url] of routes){
    const payload=method==='GET'?undefined:url.endsWith('token')?{engine:'realtime-openai'}:url.endsWith('turn')?{sessionId:null,text:'hi',idempotencyKey:'abcdefgh-1'}:{};
    expect((await app.inject({method,url,headers:{'x-test-agent':'1'},...payload?{payload}:{}})).statusCode,method+' '+url).toBe(403);
    expect((await app.inject({method,url,headers:{'x-test-anon':'1'},...payload?{payload}:{}})).statusCode,method+' '+url).toBe(401);
   }
   expect(calls).toEqual([]);
   const status=await app.inject({method:'GET',url:'/api/native-agent/voice/live'});
   expect(status.statusCode).toBe(200);
   expect(status.headers['cache-control']).toBe('no-store');
   expect(status.json()).toMatchObject({settings:{engine:'pipeline'},engines:{'realtime-openai':{ok:true},'realtime-gemini':{ok:true}}});
   expect(status.body).not.toContain(OPENAI_KEY);expect(status.body).not.toContain(GEMINI_KEY);
   const changed=await app.inject({method:'PUT',url:'/api/native-agent/voice/live',payload:{engine:'realtime-gemini',pushToTalk:true}});
   expect(changed.json()).toMatchObject({settings:{engine:'realtime-gemini',pushToTalk:true}});
   expect((await app.inject({method:'PUT',url:'/api/native-agent/voice/live',payload:{engine:'skype'}})).statusCode).toBe(422);
   const token=await app.inject({method:'POST',url:'/api/native-agent/voice/live/token',payload:{engine:'realtime-openai'}});
   expect(token.statusCode).toBe(200);
   expect(token.headers['cache-control']).toBe('no-store');
   expect(token.json()).toMatchObject({clientSecret:'ek_fake_client_secret'});
   expect(token.body).not.toContain(OPENAI_KEY);
   expect((await app.inject({method:'POST',url:'/api/native-agent/voice/live/token',payload:{engine:'pipeline'}})).statusCode).toBe(422);
   await app.close();
  });

  it('keeps names and numbers of the last calls, and refuses words',async()=>{
   const app=appWith(liveWith({})),url='/api/native-agent/voice/live/timing';
   const turn={engine:'realtime-gemini',model:'gemini-live',voice:'Kore',sampleRate:24000,deviceRate:16000,reconnects:1,firstAudioMs:820,handoverMs:null};
   const id=(n:number)=>'6f1c2b3a-1111-4222-8333-'+String(n).padStart(12,'0');
   const post=(payload:Record<string,unknown>)=>app.inject({method:'POST',url,payload});
   for(let n=0;n<22;n++)expect((await post({id:id(n),turns:[turn]})).statusCode).toBe(200);
   const phased={...turn,voice:'Puck',transcriptMs:740,queueMs:0,acceptanceMs:130,acceptedToAudioMs:null};
   expect((await post({id:id(21),turns:[turn,phased]})).statusCode).toBe(200);
   const {calls:kept}=(await app.inject({method:'GET',url})).json() as {calls:{id:string;endedAt:string;turns:unknown[]}[]};
   expect(kept).toHaveLength(20);
   expect(kept[0]).toEqual({id:id(21),endedAt:expect.any(String),turns:[turn,phased]});
   for(const extra of [{text:'들은 말'},{audio:'AAAA'},{voice:'가'.repeat(81)},{transcriptMs:'raw words'},{queueMs:-1}])expect((await post({id:id(30),turns:[{...turn,...extra}]})).statusCode).toBe(422);
   await app.close();
  });
  it('reads the sample rate of an MP3 clip',()=>{
   expect(mp3Rate(Buffer.from([0xff,0xf3,0x84,0xc4,0,0]))).toBe(24000);
   expect(mp3Rate(Buffer.concat([Buffer.from('ID3'),Buffer.from([3,0,0,0,0,0,2,9,9]),Buffer.from([0xff,0xfb,0x90,0x00,0,0])]))).toBe(44100);
   expect(mp3Rate(Buffer.from('ID3fake-mp3:text'))).toBeUndefined();
  });

  describe('words ahead of a turn',()=>{
   const url='/api/native-agent/voice/live/transcribe';
   const sound=()=>({audio:{data:wavFromPcm16(Buffer.alloc(32000),16000).toString('base64'),mimeType:'audio/wav'}});
   const heard=()=>calls.filter(call=>call.path==='/v1/audio/transcriptions').length;
   /** Every way to the agent fails the test. */
   const untouched=()=>{const touched:string[]=[];return {touched,agent:new Proxy({} as LiveRouteAgent,{get:(_target,name)=>{touched.push(String(name));return undefined;}})};};

   it('answers with the words and touches neither the conversation nor the agent',async()=>{
    const {agent,touched}=untouched(),app=appWith(liveWith({openai:OPENAI_KEY}),agent);
    const answer=await app.inject({method:'POST',url,payload:sound()});
    expect(answer.statusCode).toBe(200);expect(answer.json()).toEqual({text:'디스크 용량 알려줘'});
    expect(answer.headers['cache-control']).toBe('no-store');expect(answer.body).not.toContain(OPENAI_KEY);
    expect(heard()).toBe(1);
    for(const payload of [{audio:{data:Buffer.from('hello world').toString('base64'),mimeType:'audio/wav'}},{},{text:'글'},{...sound(),sessionId:null}])expect((await app.inject({method:'POST',url,payload})).statusCode).toBe(422);
    expect((await app.inject({method:'POST',url,payload:{audio:{data:'A'.repeat(3*1024*1024),mimeType:'audio/wav'}}})).statusCode).toBe(413);
    expect(heard()).toBe(1);
    behaviour['/v1/audio/transcriptions']={status:500,body:{}};
    const failed=await app.inject({method:'POST',url,payload:sound()});
    expect(failed.statusCode).toBe(422);expect(failed.json()).toMatchObject({error:{code:'voice_failed'}});
    expect(touched).toEqual([]);
    await app.close();
   });

   it('refuses more than two at once, and more than its rate, before a provider is asked',async()=>{
    const live=liveWith({openai:OPENAI_KEY}),app=appWith(live),{promise,resolve}=Promise.withResolvers<void>(),transcribe=live.transcribe.bind(live);
    live.transcribe=async(...input)=>{await promise;return transcribe(...input);};
    const first=[app.inject({method:'POST',url,payload:sound()}),app.inject({method:'POST',url,payload:sound()})].map(item=>item.then(reply=>reply.statusCode));
    await new Promise(done=>setTimeout(done,100));
    const third=await app.inject({method:'POST',url,payload:sound()});
    expect(third.statusCode).toBe(429);expect(third.json()).toMatchObject({error:{code:'rate_limited'}});expect(heard()).toBe(0);
    resolve();expect(await Promise.all(first)).toEqual([200,200]);
    for(let n=0;n<28;n++)expect((await app.inject({method:'POST',url,payload:sound()})).statusCode).toBe(200);
    expect((await app.inject({method:'POST',url,payload:sound()})).statusCode).toBe(429);expect(heard()).toBe(30);
    await app.close();
   });

   it('gives a local whisper one at a time',async()=>{
    const live=liveWith(),{promise,resolve}=Promise.withResolvers<string>();
    live.options.voice.backends=async()=>['local'];
    const first=live.transcribeAhead(()=>promise);
    await new Promise(done=>setTimeout(done,20));
    await expect(live.transcribeAhead(async()=>'둘째')).rejects.toMatchObject({status:429});
    resolve('첫째');expect(await first).toBe('첫째');expect(await live.transcribeAhead(async()=>'둘째')).toBe('둘째');
   });

   it('stops recognising when the page is gone',async()=>{
    const live=liveWith({openai:OPENAI_KEY}),app=appWith(live);let stopped=false;
    const begun=Promise.withResolvers<void>();
    live.transcribe=async(_data,_type,signal)=>{begun.resolve();await new Promise<void>(done=>signal!.addEventListener('abort',()=>{stopped=true;done();}));throw signal!.reason;};
    await app.listen({host:'127.0.0.1',port:0});
    const page=new AbortController(),request=fetch('http://127.0.0.1:'+(app.server.address() as {port:number}).port+url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(sound()),signal:page.signal}).catch(()=>null);
    await begun.promise;page.abort();await request;
    await expect.poll(()=>stopped).toBe(true);
    await app.close();
   });
  });

  it('streams a spoken turn: transcript, session, sentences with their audio in order, then the final answer',async()=>{
   const live=liveWith({openai:OPENAI_KEY});
   const listeners=new Set<(event:NativeEvent)=>void>(),submitted:unknown[]=[];
   const session='6f1c2b3a-1111-4222-8333-444455556666',run='6f1c2b3a-1111-4222-8333-777788889999';
   let seq=0;
   const emit=(type:NativeEvent['type'],payload:Record<string,unknown>)=>{const event:NativeEvent={seq:++seq,sessionId:session,runId:run,parentRunId:null,role:'main',type,payload,at:new Date().toISOString()};for(const listener of listeners)listener(event);};
   const agent:LiveRouteAgent={
    createSession:async()=>({id:session}),ensureVoiceMain:async()=>session,
    submit:async(_id,input)=>{submitted.push(input);return {runId:run,state:'queued'};},
    watch:async(_id,listener)=>{listeners.add(listener);
     setTimeout(()=>{emit('run.started',{});emit('tool.start',{name:'exec',input:{command:'df -h'}});emit('message.delta',{text:'디스크는 40% 사용 중입니다. 가장 큰 폴더는'});emit('message.delta',{text:' ~/Library 입니다.\n```\nsecret code\n```\n끝.'});emit('message.final',{text:'디스크는 40% 사용 중입니다. 가장 큰 폴더는 ~/Library 입니다.\n```\nsecret code\n```\n끝.'});emit('run.finished',{state:'succeeded'});},20);
     return ()=>listeners.delete(listener);},
   };
   const app=appWith(live,agent);
   const wav=Buffer.alloc(44+32000);wav.write('RIFF',0);wav.writeUInt32LE(36+32000,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(32000,40);
   const response=await app.inject({method:'POST',url:'/api/native-agent/voice/live/turn',payload:{sessionId:null,audio:{data:wav.toString('base64'),mimeType:'audio/wav'},speak:true,idempotencyKey:'turn-0001'}});
   expect(response.statusCode).toBe(200);
   expect(response.headers['content-type']).toContain('application/x-ndjson');
   const events=response.body.trim().split('\n').map(line=>VoiceLiveTurnEvent.parse(JSON.parse(line)));
   expect(events[0]).toEqual({type:'transcript',text:'디스크 용량 알려줘'});
   expect(events[1]).toEqual({type:'session',sessionId:session,created:false});
   expect(events.find(event=>event.type==='status'&&event.text.includes('exec: df -h'))).toBeTruthy();
   const sentences=events.flatMap(event=>event.type==='sentence'?[event.text]:[]);
   expect(sentences).toEqual(['디스크는 40% 사용 중입니다.','가장 큰 폴더는 ~/Library 입니다.','끝.']);
   const audio=events.flatMap(event=>event.type==='audio'?[event]:[]);
   expect(audio.map(event=>event.index)).toEqual([0,1,2]);
   expect(Buffer.from(audio[1]!.data,'base64').toString()).toBe('ID3fake-mp3:가장 큰 폴더는 ~/Library 입니다.');
   // What the voice is made with is said once before the first audio, and again only when it changes.
   expect(events.filter(event=>event.type==='voice')).toEqual([{type:'voice',model:'gpt-4o-mini-tts',voice:'alloy',sampleRate:null}]);
   expect(events.findIndex(event=>event.type==='voice')).toBeLessThan(events.indexOf(audio[0]!));
   // Each sentence is announced before its audio.
   for(const item of audio)expect(events.findIndex(event=>event.type==='sentence'&&event.index===item.index)).toBeLessThan(events.indexOf(item));
   expect(events.at(-1)).toMatchObject({type:'final',state:'succeeded'});
   expect(submitted[0]).toMatchObject({message:'🎙️ 디스크 용량 알려줘',idempotencyKey:'spoken:voice-live:turn-0001'});
   expect(calls.some(call=>call.body.includes('secret code'))).toBe(false);
   // Nothing heard is a refusal before any stream.
   behaviour['/v1/audio/transcriptions']={status:200,body:{text:'  '}};
   const empty=await app.inject({method:'POST',url:'/api/native-agent/voice/live/turn',payload:{sessionId:session,audio:{data:wav.toString('base64'),mimeType:'audio/wav'},idempotencyKey:'turn-0002'}});
   expect(empty.statusCode).toBe(422);
   // Not audio at all.
   const junk=await app.inject({method:'POST',url:'/api/native-agent/voice/live/turn',payload:{sessionId:session,audio:{data:Buffer.from('hello world').toString('base64'),mimeType:'audio/wav'},idempotencyKey:'turn-0003'}});
   expect(junk.statusCode).toBe(422);
   await app.close();
  });
 });

 it('splits streamed text into speakable sentences and never speaks code',()=>{
  const splitter=new SentenceSplitter(60);
  const out=[...splitter.push('안녕하세요. 지금 확인'),...splitter.push('하고 있어요! 결과는 ``'),...splitter.push('`bash\nrm -rf /\n``'),...splitter.push('`\n다음 단계로 **넘어갑니다**? 네'),...splitter.flush()];
  expect(out).toEqual(['안녕하세요.','지금 확인하고 있어요!','결과는','다음 단계로 넘어갑니다?','네']);
  // Lists, tables and long text without punctuation.
  const list=new SentenceSplitter(40);
  expect([...list.push('1. 첫째 항목\n2. 둘째\n| a | b |\n|---|---|\n'),...list.push('아주 긴 문장이 마침표 없이 계속 이어지면서 사십 자를 넘기면 단어 경계에서 끊어서 먼저 읽어 줍니다'),...list.flush()])
   // List numbers are not read out; a table is skipped; over 40 characters the text is cut at a word boundary.
   .toEqual(['첫째 항목','둘째','아주 긴 문장이 마침표 없이 계속 이어지면서 사십 자를 넘기면 단어','경계에서 끊어서 먼저 읽어 줍니다']);
 });

 it('speaks sentences in order while the agent is still writing, and follows a steered run only after its own message',async()=>{
  const listeners=new Set<(event:NativeEvent)=>void>();
  const run='6f1c2b3a-1111-4222-8333-000000000001',session='6f1c2b3a-1111-4222-8333-000000000002';
  let seq=0;
  const emit=(type:NativeEvent['type'],payload:Record<string,unknown>,runId=run)=>{const event:NativeEvent={seq:++seq,sessionId:session,runId,parentRunId:runId===run?null:run,role:runId===run?'main':'task',type,payload,at:''};for(const listener of listeners)listener(event);};
  const agent:LiveAgentPort={submit:async()=>({runId:run,state:'running',steered:true}),watch:async(_id,listener)=>{listeners.add(listener);
   // Replayed history of the run this message joined: never spoken again.
   listener({seq:++seq,sessionId:session,runId:run,parentRunId:null,role:'main',type:'message.delta',payload:{text:'이전 답변입니다. '},at:''});
   return ()=>listeners.delete(listener);}};
  const synthesized:string[]=[];let release:(()=>void)|null=null;
  const synthesize=async(text:string)=>{synthesized.push(text);if(text.startsWith('첫'))await new Promise<void>(resolve=>{release=resolve;});return {data:Buffer.from(text),mimeType:'audio/mpeg',backend:'fake'} as Clip;};
  const events:SpokenReplyEvent[]=[];
  const done=(async()=>{for await(const event of speakAgentReply({agent,sessionId:session,message:'추가 지시',idempotencyKey:'k-1',synthesize}))events.push(event);})();
  await new Promise(resolve=>setTimeout(resolve,10));
  emit('run.steered',{key:'k-1',text:'추가 지시'});
  emit('message.delta',{text:'첫 문장입니다. 둘째 문장입니다. '});
  emit('tool.start',{name:'read_file',input:{path:'/tmp/a'}},'6f1c2b3a-1111-4222-8333-000000000003');
  await new Promise(resolve=>setTimeout(resolve,20));
  // The second sentence is being made while the first is still pending; nothing was played out of order.
  expect(synthesized).toEqual(['첫 문장입니다.','둘째 문장입니다.']);
  expect(events.filter(event=>event.type==='audio')).toEqual([]);
  expect(events.find(event=>event.type==='status')).toEqual({type:'status',text:'하위 에이전트 · read_file: /tmp/a'});
  release!();
  emit('message.final',{text:'첫 문장입니다. 둘째 문장입니다. 셋째'});
  emit('run.finished',{state:'succeeded'});
  await done;
  expect(events.flatMap(event=>event.type==='sentence'?[event.text]:[])).toEqual(['첫 문장입니다.','둘째 문장입니다.']);
  expect(events.flatMap(event=>event.type==='audio'?[event.index]:[])).toEqual([0,1]);
  expect(events[0]).toEqual({type:'run',runId:run,steered:true});
  expect(events.at(-1)).toEqual({type:'final',state:'succeeded',text:'첫 문장입니다. 둘째 문장입니다. 셋째'});
  expect(synthesized.some(text=>text.includes('이전'))).toBe(false);
 });

 it('stops speaking when the listener goes away (barge-in) without touching the run',async()=>{
  const listeners=new Set<(event:NativeEvent)=>void>();let unsubscribed=false;
  const run='6f1c2b3a-1111-4222-8333-000000000011';
  const emit=(type:NativeEvent['type'],payload:Record<string,unknown>)=>{for(const listener of listeners)listener({seq:1,sessionId:run,runId:run,parentRunId:null,role:'main',type,payload,at:''});};
  const agent:LiveAgentPort={submit:async()=>({runId:run,state:'queued'}),watch:async(_id,listener)=>{listeners.add(listener);return ()=>{unsubscribed=true;listeners.delete(listener);};}};
  const stop=new AbortController(),synthesized:string[]=[];
  const events:SpokenReplyEvent[]=[];
  const done=(async()=>{for await(const event of speakAgentReply({agent,sessionId:run,message:'x',idempotencyKey:'k',signal:stop.signal,synthesize:async text=>{synthesized.push(text);return {data:Buffer.from(text),mimeType:'audio/mpeg',backend:'fake'};}}))events.push(event);})();
  await new Promise(resolve=>setTimeout(resolve,5));
  emit('message.delta',{text:'하나입니다. '});
  await new Promise(resolve=>setTimeout(resolve,5));
  stop.abort();
  await done;
  emit('message.delta',{text:'둘입니다. '});
  expect(unsubscribed).toBe(true);
  expect(synthesized).toEqual(['하나입니다.']);
  expect(events.some(event=>event.type==='final')).toBe(false);
 });

 it('makes PCM at 16/24/48 kHz and WAV for other voice channels (OpenAI and Gemini speech)',async()=>{
  const live=liveWith({openai:OPENAI_KEY});
  const pcm16=await live.clip('안녕하세요',{format:'pcm16',sampleRate:16000});
  expect(pcm16).toMatchObject({mimeType:'audio/L16;rate=16000',backend:'openai',sampleRate:16000});
  expect(pcm16.data.byteLength).toBe(1600*2);
  const pcm48=await live.clip('안녕하세요',{format:'pcm16',sampleRate:48000});
  expect(pcm48.data.byteLength).toBe(4800*2);
  const wav=await live.clip('안녕하세요',{format:'wav',sampleRate:24000});
  expect(pcmFromWav(wav.data)).toMatchObject({sampleRate:24000});
  expect(pcmFromWav(wav.data).pcm.equals(pcm24k)).toBe(true);
  const mp3=await live.clip('안녕하세요');
  expect(mp3.mimeType).toBe('audio/mpeg');
  const gemini=liveWith({gemini:GEMINI_KEY});
  expect(await gemini.ttsBackend()).toBe('gemini');
  const clip=await gemini.clip('안녕',{format:'pcm16',sampleRate:16000});
  expect(clip).toMatchObject({backend:'gemini',sampleRate:16000});
  expect(calls.find(call=>call.path.includes('preview-tts'))!.key).toBe(GEMINI_KEY);
  expect(resamplePcm16(Buffer.alloc(0),24000,16000).byteLength).toBe(0);
 });
});

describe('live voice turn with the real agent',()=>{
 let f:IntegrationFixture,agent:NativeAgentService,work:string,app:FastifyInstance;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});work=await mkdtemp(join(tmpdir(),'voice-live-agent-'));await startProvider();},60000);
 afterEach(async()=>{await app?.close();await agent?.close();await new Promise<void>(resolve=>provider.close(()=>resolve()));await rm(work,{recursive:true,force:true});await f.close();},60000);

 it('records the spoken request and the answer in the chat session and streams the answer as speech',async()=>{
  const model=scriptedModel(()=>({text:'네, 확인했습니다. 디스크는 충분합니다.'}));
  const voice=new NativeVoice({store:memoryStore(),root:join(work,'voice'),keys:keys(OPENAI_KEY),openaiBase:base,path:join(work,'empty'),platform:'linux'});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  agent.voice=voice;
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const live=new VoiceLive({voice,store:memoryStore(),openaiBase:base});
  app=Fastify();
  const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
  registerVoiceLiveRoutes(app,{live,agent,auth:{ownerPrincipal:async()=>owner,requireOwnerMutation:async()=>owner} as unknown as AuthService});
  // Over a real socket, so the stream is read as the browser reads it (chunks as they come).
  await app.listen({host:'127.0.0.1',port:0});
  const address=app.server.address() as {port:number};
  const mains=await Promise.all(Array.from({length:4},()=>app.inject({method:'POST',url:'/api/native-agent/voice/live/main',payload:{}})));
  const mainId=mains[0]!.json().id as string;
  expect(mains.every(item=>item.json().id===mainId)).toBe(true);
  expect((await agent.listSessions()).items[0]).toMatchObject({id:mainId,title:'메인',pinnedAt:expect.any(String)});
  const response=await fetch('http://127.0.0.1:'+address.port+'/api/native-agent/voice/live/turn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:null,text:'디스크 확인해 줘',speak:true,idempotencyKey:'real-turn-1'})});
  expect(response.headers.get('content-type')).toContain('application/x-ndjson');
  const body=await response.text();
  const events=body.trim().split('\n').map(line=>VoiceLiveTurnEvent.parse(JSON.parse(line)));
  const session=events.find(event=>event.type==='session');
  if(session?.type!=='session')throw new Error('no session event: '+body);
  expect(session.sessionId).toBe(mainId);
  expect(events.flatMap(event=>event.type==='sentence'?[event.text]:[])).toEqual(['네, 확인했습니다.','디스크는 충분합니다.']);
  expect(events.filter(event=>event.type==='audio')).toHaveLength(2);
  expect(events.at(-1)).toEqual({type:'final',state:'succeeded',text:'네, 확인했습니다. 디스크는 충분합니다.'});
  const detail=await agent.detail(session.sessionId);
  expect(detail.runs[0]).toMatchObject({prompt:'🎙️ 디스크 확인해 줘',state:'succeeded',finalText:'네, 확인했습니다. 디스크는 충분합니다.'});
  // ask_agent of a realtime model: text only, with the voice conversation recorded as context.
  const asked=await app.inject({method:'POST',url:'/api/native-agent/voice/live/turn',payload:{sessionId:session.sessionId,text:'로그 정리해 줘',speak:false,source:'ask_agent',context:'사용자: 안녕\nAI: 안녕하세요',idempotencyKey:'real-turn-2'}});
  const second=asked.body.trim().split('\n').map(line=>VoiceLiveTurnEvent.parse(JSON.parse(line)));
  expect(second.some(event=>event.type==='audio')).toBe(false);
  expect(second.at(-1)).toMatchObject({type:'final',state:'succeeded'});
  const repeat=await app.inject({method:'POST',url:'/api/native-agent/voice/live/turn',payload:{sessionId:session.sessionId,text:'로그 정리해 줘',speak:false,source:'ask_agent',acceptedOnly:true,idempotencyKey:'real-turn-2'}});
  expect(repeat.body).toContain('"type":"run"');
  const runs=(await agent.detail(session.sessionId)).runs;
  expect(runs).toHaveLength(2);
  expect(runs.at(-1)!.prompt).toBe('🎙️ 로그 정리해 줘');
 },60000);
});
