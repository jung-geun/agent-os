import {chmod,mkdir,mkdtemp,readdir,readFile,rm,stat,utimes,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {Principal} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {connectionKeys,NativeVoice,sniffAudio,speechText,voiceSettingRows,type VoiceKeys} from '../../apps/control/src/native-voice.ts';
import {sweepVoiceFolders} from '../../apps/control/src/native-voice-local.ts';
import {registerNativeVoiceRoutes} from '../../apps/control/src/native-voice-routes.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

/** An Ogg Opus stream of `seconds` seconds (two pages: the header and one holding the last granule position). */
function ogg(seconds:number,extra=0){
 const page=(granule:bigint,payload:Buffer)=>{const header=Buffer.alloc(28);header.write('OggS',0,'latin1');header.writeBigUInt64LE(granule,6);header[26]=1;header[27]=Math.min(payload.length,255);return Buffer.concat([header,payload]);};
 return Buffer.concat([page(0n,Buffer.from('OpusHead\u0001\u0001','latin1')),page(BigInt(seconds*48000),Buffer.from('opus data')),Buffer.alloc(extra)]);
}
/** A WebM (Matroska) recording as MediaRecorder writes it: unknown-size segment and cluster, a timecode and a block. */
const webm=Buffer.from([0x1a,0x45,0xdf,0xa3,0x80,0x18,0x53,0x80,0x67,0x01,0xff,0xff,0xff,0xff,0xff,0xff,0xff,0x1f,0x43,0xb6,0x75,0x01,0xff,0xff,0xff,0xff,0xff,0xff,0xff,0xe7,0x81,0x00,0xa3,0x85,0x81,0x0b,0xb8,0x80,0x00]);
const wav=(seconds:number)=>{const header=Buffer.alloc(44);header.write('RIFF',0);header.writeUInt32LE(36+seconds*16000,4);header.write('WAVEfmt ',8);header.writeUInt32LE(16,16);header.writeUInt32LE(16000,28);header.write('data',36);header.writeUInt32LE(seconds*16000,40);return Buffer.concat([header,Buffer.alloc(seconds*16000)]);};

interface Call {path:string;authorization:string|undefined;key:string|undefined;type:string;body:string;size:number}
let api:Server,calls:Call[]=[],behaviour:Record<string,{status:number;body:unknown}>={},apiBase='';
const apiStart=async()=>{
 calls=[];behaviour={};
 api=createServer((request,response)=>{
  const chunks:Buffer[]=[];request.on('data',chunk=>chunks.push(chunk as Buffer));
  request.on('end',()=>{
   const raw=Buffer.concat(chunks);
   calls.push({path:request.url??'',authorization:request.headers.authorization,key:request.headers['x-goog-api-key'] as string|undefined,type:String(request.headers['content-type']??''),body:raw.toString('latin1'),size:raw.byteLength});
   const found=behaviour[request.url??''];
   if(found){response.writeHead(found.status,{'content-type':'application/json'}).end(JSON.stringify(found.body));return;}
   if(request.url==='/v1/audio/transcriptions'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'안녕하세요 테스트입니다'}));return;}
   if(request.url==='/v1/audio/speech'){response.writeHead(200,{'content-type':'audio/mpeg'}).end(Buffer.from('ID3fake-mp3'));return;}
   if(request.url?.startsWith('/v1beta/models/')){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({candidates:[{content:{parts:[{text:'제미나이 받아쓰기'}]}}]}));return;}
   response.writeHead(404).end();
  });
 });
 await new Promise<void>(resolve=>api.listen(0,'127.0.0.1',resolve));
 apiBase='http://127.0.0.1:'+(api.address() as {port:number}).port;
};
const apiStop=()=>new Promise<void>(resolve=>api.close(()=>resolve()));
const memoryStore=()=>{const map=new Map<string,string>();return {get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
const keys=(openai?:string,gemini?:string):VoiceKeys=>({openai:async()=>openai,gemini:async()=>gemini});
/** A directory with fake programs: each script writes `<name>` into the log and does what its tool would. */
async function fakeBin(directory:string,scripts:Record<string,string>){
 await mkdir(directory,{recursive:true});
 for(const [name,body] of Object.entries(scripts)){await writeFile(join(directory,name),'#!/bin/sh\n'+body+'\n');await chmod(join(directory,name),0o755);}
 return directory;
}

describe('voice: audio, transcription and spoken answers',()=>{
 let work:string;
 beforeEach(async()=>{work=await mkdtemp(join(tmpdir(),'voice-test-'));await apiStart();});
 afterEach(async()=>{await apiStop();await rm(work,{recursive:true,force:true});});
 const voiceWith=(options:{openai?:string;gemini?:string;path?:string;platform?:NodeJS.Platform}={})=>new NativeVoice({store:memoryStore(),root:join(work,'voice'),keys:keys(options.openai,options.gemini),openaiBase:apiBase,geminiBase:apiBase,path:options.path??join(work,'empty'),platform:options.platform??'darwin'});

 it('knows audio by its bytes and reads the length from the container',()=>{
  expect(sniffAudio(ogg(3),'voice-message.ogg')).toEqual({mimeType:'audio/ogg',extension:'ogg',seconds:3});
  expect(sniffAudio(webm,'rec.webm')).toMatchObject({mimeType:'audio/webm',seconds:3});
  expect(sniffAudio(wav(2),'a.wav')).toMatchObject({mimeType:'audio/wav',seconds:2});
  expect(sniffAudio(Buffer.from([0xff,0xfb,0x90,0x00,...new Array(16000).fill(0)]),'a.mp3')).toMatchObject({mimeType:'audio/mpeg',seconds:1});
  expect(sniffAudio(Buffer.from('plain text, not audio'),'fake.ogg')).toBeNull();
  expect(sniffAudio(Buffer.from([0,0,0,0x18,0x66,0x74,0x79,0x70,0x69,0x73,0x6f,0x6d]),'movie.mov')).toBeNull();
 });

 it('speaks only prose: no code blocks, tables or markup, and at most 4000 characters',()=>{
  const text='# 제목\n\n설명은 **이렇게** [링크](http://x)입니다.\n\n```ts\nconst a=1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- 항목 하나\n';
  const spoken=speechText(text);
  expect(spoken).toBe('제목\n\n설명은 이렇게 링크입니다.\n\n항목 하나');
  expect(speechText('가나다. '.repeat(2000)).length).toBeLessThanOrEqual(4000);
  expect(speechText('```\nonly code\n```')).toBe('');
 });

 it('takes only API keys of connections, never subscription tokens',async()=>{
  const root=join(work,'providers');
  const row=(providerId:string,extra:Record<string,unknown>)=>JSON.stringify({id:'x',providerId,label:'l',methodId:'m',status:'configured',verification:'unverified',createdAt:'now',environment:{},profiles:[],config:{},...extra});
  for(const [name,body] of Object.entries({
   a:row('openai',{profiles:[{profileId:'p',credential:{type:'oauth',access:'oauth-token',refresh:'r',expires:1}}]}),
   b:row('openai-codex',{profiles:[{profileId:'p',credential:{type:'api_key',key:'sk-codex-not-openai'}}]}),
   c:row('openai',{status:'disconnected',profiles:[{profileId:'p',credential:{type:'api_key',key:'sk-disconnected'}}]}),
   d:row('openai',{profiles:[{profileId:'p',credential:{type:'api_key',key:'sk-real-key'}}]}),
   e:row('google',{environment:{GEMINI_API_KEY:'gem-key'}}),
  })){await mkdir(join(root,name),{recursive:true});await writeFile(join(root,name,'connection.json'),body);}
  const found=connectionKeys(root);
  expect(await found.openai()).toBe('sk-real-key');
  expect(await found.gemini()).toBe('gem-key');
  const subscriptionOnly=join(work,'subscription');
  await mkdir(join(subscriptionOnly,'a'),{recursive:true});await writeFile(join(subscriptionOnly,'a','connection.json'),row('openai',{profiles:[{profileId:'p',credential:{type:'token',token:'t'}}]}));
  expect(await connectionKeys(subscriptionOnly).openai()).toBeUndefined();
  expect(await connectionKeys(subscriptionOnly,async()=>'sk-legacy').openai()).toBe('sk-legacy');
 });

 it('transcribes with OpenAI first, falls through to Gemini when it fails, and uses a local whisper without keys',async()=>{
  const audio={data:ogg(3),name:'voice-message.ogg',mimeType:'audio/ogg',seconds:3};
  const openai=voiceWith({openai:'sk-test',gemini:'gem-test'});
  const first=await openai.transcribe(audio);
  expect(first).toMatchObject({ok:true,text:'안녕하세요 테스트입니다',backend:'openai'});
  expect(calls[0]).toMatchObject({path:'/v1/audio/transcriptions',authorization:'Bearer sk-test'});
  expect(calls[0]!.body).toContain('gpt-4o-transcribe');
  // The key is refused for that model (400): the next model is tried; a server error moves on to the next backend.
  calls=[];behaviour['/v1/audio/transcriptions']={status:500,body:{error:'boom'}};
  const second=await openai.transcribe(audio);
  expect(second).toMatchObject({ok:true,text:'제미나이 받아쓰기',backend:'gemini'});
  expect(calls.map(call=>call.path)).toEqual(['/v1/audio/transcriptions','/v1beta/models/gemini-2.0-flash:generateContent']);
  expect(calls[1]!.key).toBe('gem-test');
  expect(calls[1]!.body).toContain('"mime_type":"audio/ogg"');
  // A forced backend that is not there is said plainly.
  await openai.update({stt:'local'});
  expect(await openai.transcribe(audio)).toMatchObject({ok:false,code:'no_backend'});
  // A local whisper CLI (found on PATH, python flavour) is used when there are no keys.
  const bin=await fakeBin(join(work,'bin'),{whisper:'out=""; while [ $# -gt 0 ]; do if [ "$1" = "--output_dir" ]; then out="$2"; fi; shift; done\nprintf "로컬 위스퍼 결과" > "$out/audio.txt"'});
  const local=voiceWith({path:bin+':/usr/bin:/bin'});
  expect(await local.backends()).toEqual(['local']);
  expect(await local.transcribe(audio)).toMatchObject({ok:true,text:'로컬 위스퍼 결과',backend:'local'});
 });

 it('keeps a recording only while whisper reads it: private files, gone after success, failure and an abort',async()=>{
  const seen=join(work,'seen');
  const audio={data:ogg(3),name:'utterance.ogg',mimeType:'audio/ogg',seconds:3};
  // The fake whisper notes its folder and the permissions; `mode` decides how it ends.
  const bin=await fakeBin(join(work,'bin'),{whisper:'in="$1"; out=""; while [ $# -gt 0 ]; do if [ "$1" = "--output_dir" ]; then out="$2"; fi; shift; done\nls -ld "$out" "$in" > '+seen+'\nprintf "%s" "$out" > '+seen+'.dir\ncase "$(cat '+join(work,'mode')+')" in ok) printf "들은 말" > "$out/audio.txt";; fail) exit 3;; slow) sleep 30 & printf "%s" "$!" > '+seen+'.pid; wait;; esac'});
  const voice=voiceWith({path:bin+':/usr/bin:/bin'}),mode=(value:string)=>writeFile(join(work,'mode'),value);
  const folder=async()=>readFile(seen+'.dir','utf8'),gone=async()=>expect(await stat(await folder()).then(()=>true,()=>false)).toBe(false);
  await mode('ok');
  expect(await voice.transcribe(audio)).toMatchObject({ok:true,text:'들은 말',backend:'local'});
  expect(await readFile(seen,'utf8')).toMatch(/^drwx------[^\n]*\n-rw-------/);
  await gone();
  await mode('fail');
  expect(await voice.transcribe(audio)).toMatchObject({ok:false,code:'failed'});
  await gone();
  await mode('slow');await rm(seen+'.dir');
  const stop=new AbortController(),running=voice.transcribe(audio,stop.signal);
  void running.catch(()=>undefined);
  await expect.poll(()=>readFile(seen+'.pid','utf8').catch(()=>''),{timeout:10_000}).toMatch(/^\d+$/);
  stop.abort();
  await expect(running).rejects.toThrow();
  await gone();
  // What it started is stopped with it.
  const child=Number(await readFile(seen+'.pid','utf8'));
  await expect.poll(()=>{try{process.kill(child,0);return true;}catch{return false;}},{timeout:5000}).toBe(false);
  // whisper.cpp without what it needs is not offered, so a call uses the browser instead of failing at every sentence.
  const cpp=voiceWith({path:await fakeBin(join(work,'cpp'),{'whisper-cli':'exit 1'})});
  expect(await cpp.backends()).toEqual([]);
  expect(await cpp.localProblem()).toBe('ffmpeg');
 });

 it('sweeps only old folders of its own that a killed Control left',async()=>{
  const root=join(work,'tmp');
  for(const name of ['agentos-voice-abc123','agentos-stt-11111111','agentos-voice-new','someone-else'])await mkdir(join(root,name),{recursive:true});
  const old=new Date(Date.now()-3600_000);
  for(const name of ['agentos-voice-abc123','agentos-stt-11111111','someone-else'])await utimes(join(root,name),old,old);
  expect(await sweepVoiceFolders(root)).toBe(2);
  expect((await readdir(root)).sort()).toEqual(['agentos-voice-new','someone-else']);
 });

 it('says plainly when nothing can transcribe, when it is off, and when the audio is too long or large',async()=>{
  const voice=voiceWith();
  const none=await voice.transcribe({data:ogg(3),name:'a.ogg',mimeType:'audio/ogg',seconds:3});
  expect(none).toMatchObject({ok:false,code:'no_backend'});
  expect((none as {message:string}).message).toContain('음성 인식 백엔드가 설정되어 있지 않습니다');
  const keyed=voiceWith({openai:'sk-test'});
  expect(await keyed.transcribe({data:ogg(700),name:'a.ogg',mimeType:'audio/ogg',seconds:700})).toMatchObject({ok:false,code:'too_long'});
  expect(await keyed.transcribe({data:Buffer.alloc(21*1024*1024),name:'a.ogg',mimeType:'audio/ogg'})).toMatchObject({ok:false,code:'too_large'});
  await keyed.update({stt:'off'});
  expect(await keyed.transcribe({data:ogg(3),name:'a.ogg',mimeType:'audio/ogg',seconds:3})).toMatchObject({ok:false,code:'off'});
  expect(calls).toHaveLength(0);
 });

 it('makes spoken answers with the macOS voice (mocked tools), never blocks on a failure, and keeps the result',async()=>{
  const log=join(work,'tools.log');
  const bin=await fakeBin(join(work,'bin'),{
   say:`echo "say $@" >> ${log}\nout=""; while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done\nprintf "AIFF" > "$out"`,
   afconvert:`echo "afconvert $@" >> ${log}\nfor last; do :; done\nprintf "M4A-AUDIO" > "$last"`,
  });
  const voice=voiceWith({path:bin+':/usr/bin:/bin'});
  const runId='11111111-1111-4111-8111-111111111111';
  expect(await voice.speak(runId,'안녕')).toMatchObject({state:'failed'});
  await rm(join(work,'voice','runs'),{recursive:true,force:true});
  await voice.update({tts:'macos',voice:'Yuna'});
  expect(await voice.ttsBackend()).toBe('macos');
  const done=await voice.speak(runId,'코드는 빼고\n```\nsecret code\n```\n말만 합니다.');
  expect(done).toMatchObject({state:'ready',mimeType:'audio/mp4',backend:'macos'});
  const file=await voice.audioFile(runId);
  expect(file!.data.toString()).toBe('M4A-AUDIO');
  const tools=await readFile(log,'utf8');
  expect(tools).toMatch(/say -v Yuna -o .*out\.aiff -f /);
  expect(tools).toMatch(/afconvert -f m4af -d aac .*out\.aiff .*out\.m4a/);
  // The same answer is not spoken twice.
  expect((await voice.speak(runId,'다른 글')).file).toBe(done.file);
  expect((await readFile(log,'utf8')).match(/^say /gm)).toHaveLength(1);
  // The code block never reached `say`.
  expect(tools).not.toContain('secret');
 });

 it('makes spoken answers with OpenAI when it is set, and falls back to the Mac voice if the cloud fails',async()=>{
  const bin=await fakeBin(join(work,'bin'),{say:'out=""; while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done\nprintf A > "$out"',afconvert:'for last; do :; done\nprintf LOCAL > "$last"'});
  const voice=voiceWith({openai:'sk-test',path:bin+':/usr/bin:/bin'});
  await voice.update({tts:'openai',voice:'nova'});
  const run='22222222-2222-4222-8222-222222222222';
  expect(await voice.speak(run,'안녕하세요')).toMatchObject({state:'ready',mimeType:'audio/mpeg',backend:'openai'});
  const request=calls.find(call=>call.path==='/v1/audio/speech')!;
  expect(request.authorization).toBe('Bearer sk-test');
  expect(JSON.parse(Buffer.from(request.body,'latin1').toString('utf8'))).toMatchObject({voice:'nova',input:'안녕하세요',response_format:'mp3'});
  const other='33333333-3333-4333-8333-333333333333';
  behaviour['/v1/audio/speech']={status:500,body:{}};
  expect(await voice.speak(other,'또 안녕')).toMatchObject({state:'ready',mimeType:'audio/mp4',backend:'macos'});
 });

 it('puts the settings in the agentos_settings catalogue rows',async()=>{
  const store=memoryStore(),rows=voiceSettingRows(store);
  expect(rows.map(row=>row.key)).toEqual(['voice.stt','voice.tts','voice.name']);
  await rows[0]!.write(rows[0]!.parse('gemini'));await rows[1]!.write(rows[1]!.parse('macos'));await rows[2]!.write(rows[2]!.parse('Yuna'));
  expect([await rows[0]!.read(),await rows[1]!.read(),await rows[2]!.read()]).toEqual(['gemini','macos','Yuna']);
  expect(()=>rows[0]!.parse('cloud')).toThrow();
  expect(()=>rows[1]!.parse('say')).toThrow();
 });

 describe('owner-only routes',()=>{
  const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
  const auth=(()=>{const pick=async(headers:Headers)=>{if(headers.get('x-test-anon'))throw Object.assign(new Error('unauthorized'),{statusCode:401});return headers.get('x-test-agent')?{...owner,delegated:true}:owner;};return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;})();
  const session='44444444-4444-4444-8444-444444444444',run='55555555-5555-4555-8555-555555555555';
  it('serve settings, the per-conversation switch and the audio only to the owner',async()=>{
   const voice=voiceWith({openai:'sk-secret-key'});
   const rows:Record<string,unknown>[]=[{session_id:session,role:'main',state:'succeeded',final_text:'답변입니다'}];
   const app=Fastify();
   app.setErrorHandler((error:{status?:number;statusCode?:number;message:string},_request,reply)=>reply.code(error.status??error.statusCode??500).send({message:error.message}));
   registerNativeVoiceRoutes(app,{voice,db:{sql:async()=>rows},auth});
   const get=(url:string,headers:Record<string,string>={})=>app.inject({method:'GET',url,headers});
   const body=(method:'PUT'|'POST',url:string,payload:unknown,headers:Record<string,string>={})=>app.inject({method,url,payload:payload as object,headers});
   const status=await get('/api/native-agent/voice');
   expect(status.statusCode).toBe(200);
   expect(status.json()).toMatchObject({settings:{stt:'auto',tts:'off'},stt:['openai'],tts:{openai:true}});
   expect(status.body).not.toContain('sk-secret-key');
   // Agent credentials and anonymous callers are refused on every route.
   for(const [method,url] of [['GET','/api/native-agent/voice'],['PUT','/api/native-agent/voice'],['GET',`/api/native-agent/sessions/${session}/voice`],['PUT',`/api/native-agent/sessions/${session}/voice`],['POST',`/api/native-agent/runs/${run}/speech`],['GET',`/api/native-agent/runs/${run}/speech`]] as const){
    expect((await app.inject({method,url,headers:{'x-test-agent':'1'},payload:method==='GET'?undefined:{enabled:true}})).statusCode,method+' '+url).toBe(403);
    expect((await app.inject({method,url,headers:{'x-test-anon':'1'},payload:method==='GET'?undefined:{enabled:true}})).statusCode,method+' '+url).toBe(401);
   }
   expect((await body('PUT','/api/native-agent/voice',{tts:'macos',voice:'Yuna'})).json()).toMatchObject({settings:{tts:'macos',voice:'Yuna'}});
   expect((await body('PUT','/api/native-agent/voice',{tts:'cloud'})).statusCode).toBe(422);
   // Speaking an answer needs the conversation's switch.
   expect((await body('POST',`/api/native-agent/runs/${run}/speech`,{})).statusCode).toBe(409);
   expect((await body('PUT',`/api/native-agent/sessions/${session}/voice`,{enabled:true})).json()).toMatchObject({enabled:true});
   expect((await get(`/api/native-agent/sessions/${session}/voice`)).json()).toMatchObject({enabled:true});
   expect((await get(`/api/native-agent/runs/${run}/speech`)).statusCode).toBe(404);
   await app.close();
  });
 });
});

describe('voice messages through Discord and the web chat',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,store:PrivateStore,agent:NativeAgentService,service:DiscordChannelService,work:string,voice:NativeVoice;
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-voice-'));store=new PrivateStore(directory);await store.initialize();
  work=await mkdtemp(join(tmpdir(),'voice-test-'));await apiStart();
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true});await rm(work,{recursive:true,force:true});await apiStop();await f.close();},60000);
 const start=async(model:ReturnType<typeof scriptedModel>,options:{openai?:string;path?:string}={})=>{
  voice=new NativeVoice({store:memoryStore(),root:join(work,'voice'),keys:keys(options.openai),openaiBase:apiBase,geminiBase:apiBase,path:options.path??join(work,'empty'),platform:'darwin'});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  agent.voice=voice;
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,voice});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=300)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const finished=async()=>{
  await until(async()=>{const session=(await agent.listSessions()).items.find(item=>item.channel==='discord');return !!session&&['succeeded','failed'].includes(session.lastState??'');},'run finished');
  return agent.detail((await agent.listSessions()).items.find(item=>item.channel==='discord')!.id);
 };

 it('gives the agent the transcript of a Discord voice message and keeps the audio as an attachment',async()=>{
  const model=scriptedModel(()=>({text:'들었습니다.'}));
  await start(model,{openai:'sk-test'});
  const audio=ogg(3);
  discord.message('',{attachments:[discord.attach('voice-message.ogg','audio/ogg',audio)],flags:8192});
  const detail=await finished();
  const [run]=detail.runs;
  expect(userTexts(model.requests[0]!).at(-1)).toContain('🎤 음성 메시지 (3초): 안녕하세요 테스트입니다');
  expect(run!.prompt).toContain('🎤 음성 메시지 (3초): 안녕하세요 테스트입니다');
  expect(run!.attachments.map(item=>[item.name,item.mimeType])).toEqual([['voice-message.ogg','audio/ogg']]);
  expect((await agent.attachments.read(run!.attachments[0]!.id)).data.equals(audio)).toBe(true);
  // The audio went to the transcription endpoint with the key of the API connection, and the CDN got no bot token.
  expect(calls[0]).toMatchObject({path:'/v1/audio/transcriptions',authorization:'Bearer sk-test'});
  expect(discord.cdnAuth.every(value=>value===undefined)).toBe(true);
  const reply=discord.in(CHANNEL).find(message=>message.content.includes('들었습니다.'))!;
  expect(reply.content).not.toContain('받음');
  // Typed text goes first, the transcript after it.
  discord.message('이건 뭐라고 하는지 봐줘',{attachments:[discord.attach('second.ogg','audio/ogg',ogg(5))]});
  await until(()=>model.requests.length>=2,'second request');
  expect(userTexts(model.requests[1]!).at(-1)).toMatch(/이건 뭐라고 하는지 봐줘\n\n🎤 음성 메시지 \(5초\): 안녕하세요 테스트입니다/);
 },30000);

 it('refuses audio that is not audio, is too large or too long, and says so',async()=>{
  const model=scriptedModel(()=>({text:'unused'}));
  await start(model,{openai:'sk-test'});
  discord.message('',{attachments:[discord.attach('fake.ogg','audio/ogg',Buffer.from('not audio at all'))]});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('fake.ogg: 지원하지 않는 음성 형식')),'unsupported note');
  discord.message('',{attachments:[discord.attach('huge.ogg','audio/ogg',ogg(3,21*1024*1024))]});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('huge.ogg: 20MB가 넘어서')),'large note');
  discord.message('',{attachments:[discord.attach('long.ogg','audio/ogg',ogg(700))]});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('음성이 너무 깁니다')),'long note');
  expect(model.requests).toHaveLength(0);
  expect(calls).toHaveLength(0);
 },30000);

 it('tells the sender when no speech-to-text backend is configured, and does not call the model',async()=>{
  const model=scriptedModel(()=>({text:'unused'}));
  await start(model);
  discord.message('',{attachments:[discord.attach('voice-message.ogg','audio/ogg',ogg(3))]});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('음성 인식 백엔드가 설정되어 있지 않습니다')),'no backend note');
  expect(model.requests).toHaveLength(0);
 },30000);

 it('switches spoken answers with /voice and uploads the audio after the text answer',async()=>{
  const bin=await fakeBin(join(work,'bin'),{say:'out=""; while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done\nprintf A > "$out"',afconvert:'for last; do :; done\nprintf "M4A-AUDIO" > "$last"'});
  const model=scriptedModel(()=>({text:'소리로도 답합니다.\n\n```\nnot spoken\n```'}));
  await start(model,{path:bin+':/usr/bin:/bin'});
  await voice.update({tts:'macos'});
  discord.message('/voice');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('음성 답변이 꺼져 있습니다')),'status');
  discord.message('/voice on');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('음성으로도 올립니다')),'on');
  expect(await voice.enabled('discord:'+CHANNEL)).toBe(true);
  discord.message('안녕');
  await until(()=>discord.uploads.length>0,'upload');
  expect(discord.uploads[0]).toMatchObject({channel:CHANNEL,filename:'answer.m4a'});
  expect(discord.in(CHANNEL).some(message=>message.content.includes('소리로도 답합니다.'))).toBe(true);
  discord.message('/voice off');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('음성 답변을 껐습니다')),'off');
  expect(await voice.enabled('discord:'+CHANNEL)).toBe(false);
  // The commands never reached the agent.
  expect(model.requests).toHaveLength(1);
  discord.message('한 번 더');
  await until(()=>model.requests.length>=2,'second answer');
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(discord.uploads).toHaveLength(1);
 },30000);

 it('a failed spoken answer is a small note and the text answer stays',async()=>{
  const model=scriptedModel(()=>({text:'텍스트 답변'}));
  await start(model,{path:join(work,'nothing')});
  await voice.update({tts:'macos'});
  await voice.setEnabled('discord:'+CHANNEL,true);
  discord.message('안녕');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('음성을 만들 수 있는 백엔드가 없습니다')),'note');
  expect(discord.in(CHANNEL).some(message=>message.content.includes('텍스트 답변'))).toBe(true);
  expect(discord.uploads).toHaveLength(0);
 },30000);

 it('transcribes a web recording sent as an audio attachment and keeps it playable',async()=>{
  const model=scriptedModel(()=>({text:'웹에서 들었습니다.'}));
  await start(model,{openai:'sk-test'});
  const session=await agent.createSession({});
  const item=await agent.uploadAttachment({name:'voice.webm',data:webm.toString('base64')});
  expect(item.mimeType).toBe('audio/webm');
  await agent.submit(session.id,{message:'',idempotencyKey:'web-voice-1',attachmentIds:[item.id]});
  await until(async()=>(await agent.detail(session.id)).runs[0]?.state==='succeeded','web run');
  const [run]=(await agent.detail(session.id)).runs;
  expect(run!.prompt).toBe('🎤 음성 메시지 (3초): 안녕하세요 테스트입니다');
  expect(run!.attachments[0]).toMatchObject({mimeType:'audio/webm',name:'voice.webm'});
  // A repeated request does not transcribe again.
  await agent.submit(session.id,{message:'',idempotencyKey:'web-voice-1',attachmentIds:[item.id]});
  expect(calls.filter(call=>call.path==='/v1/audio/transcriptions')).toHaveLength(1);
  // Without any backend the recording alone is refused with the reason.
  voice=new NativeVoice({store:memoryStore(),root:join(work,'voice2'),keys:keys(),path:join(work,'empty')});agent.voice=voice;
  const other=await agent.uploadAttachment({name:'voice.webm',data:webm.toString('base64')});
  await expect(agent.submit(session.id,{message:'',idempotencyKey:'web-voice-2',attachmentIds:[other.id]})).rejects.toThrow('음성 인식 백엔드가 설정되어 있지 않습니다');
 },30000);
});
