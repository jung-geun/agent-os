import {mkdir,mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {Principal} from '@agent-os/contracts';
import {VoiceLiveConnect,VoiceLiveEarly,VoiceLiveStatus,VoiceLiveTurnEvent} from '@agent-os/contracts/voice-live';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {NativeVoice,type VoiceKeys} from '../../apps/control/src/native-voice.ts';
import {earlyContinues,VoiceLive,VoiceUsageMeter} from '../../apps/control/src/native-voice-live.ts';
import {registerVoiceLiveRoutes,type LiveRouteAgent} from '../../apps/control/src/native-voice-live-routes.ts';
import {collectFamilies} from '../../apps/control/src/metrics-export.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

/*
 * GPT-Live and "말하는 도중 시작" on the server (fake OpenAI; real agent where it matters):
 *  - /voice/live/connect exchanges the browser's SDP offer for the answer with POST /v1/live/sessions (client delegation, the voice,
 *    the prompting guide's policy, a data channel limited to the events the page needs); the key never leaves; no key → the reason.
 *  - realtime session time is counted (page reports, GPT-Live billable seconds), kept across restarts and exported as metrics.
 *  - a realtime call's words are recorded in the chat as a notice (no agent run), once per key.
 *  - an early start is a held run that may only read until the model has read the final words; words that go on continue it (one
 *    run, the write happens after), other words take it back (cancelled) and start afresh.
 */

interface Call {path:string;authorization:string|undefined;body:string}
let provider:Server,calls:Call[]=[],base='',behaviour:Record<string,{status:number;body:unknown}>={};
async function startProvider(){
 calls=[];behaviour={};
 provider=createServer((request,response)=>{
  const chunks:Buffer[]=[];request.on('data',chunk=>chunks.push(chunk as Buffer));
  request.on('end',()=>{
   const body=Buffer.concat(chunks).toString('utf8'),path=request.url??'';
   calls.push({path,authorization:request.headers.authorization,body});
   const scripted=behaviour[path];
   if(scripted){response.writeHead(scripted.status,{'content-type':'application/json'}).end(JSON.stringify(scripted.body));return;}
   if(path==='/v1/live/sessions'){response.writeHead(201,{'content-type':'application/json'}).end(JSON.stringify({session:{id:'live_fake_123'},transport:{type:'webrtc',sdp:'v=0\r\no=- answer\r\n'}}));return;}
   if(path==='/v1/audio/transcriptions'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'디스크 용량을 확인하고 정리할 폴더를'}));return;}
   response.writeHead(404).end();
  });
 });
 await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
 base='http://127.0.0.1:'+(provider.address() as {port:number}).port;
}
const memoryStore=()=>{const map=new Map<string,string>();return {map,get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
const keys=(openai?:string):VoiceKeys=>({openai:async()=>openai,gemini:async()=>undefined});
const OPENAI_KEY='sk-live-fake-openai-gptlive-0123456789abc';
const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const auth=(()=>{const pick=async(headers:Headers)=>headers.get('x-test-agent')?{...owner,delegated:true}:owner;return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;})();
const offer='v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n';

describe('GPT-Live: session through the server, usage by time',()=>{
 let work:string;
 beforeEach(async()=>{work=await mkdtemp(join(tmpdir(),'voice-gpt-'));await startProvider();});
 afterEach(async()=>{await new Promise<void>(resolve=>provider.close(()=>resolve()));await rm(work,{recursive:true,force:true});});
 const liveWith=(openai?:string,store=memoryStore(),privateRoot?:string,now?:()=>number)=>{
  const voice=new NativeVoice({store:memoryStore(),root:join(work,'voice'),keys:keys(openai),openaiBase:base,path:join(work,'empty'),platform:'linux'});
  return new VoiceLive({voice,store,openaiBase:base,...privateRoot?{privateRoot}:{},...now?{now}:{}});
 };
 const noAgent:LiveRouteAgent={submit:async()=>{throw new Error('not used');},watch:async()=>()=>{},createSession:async()=>{throw new Error('not used');}};

 it('creates the GPT-Live session with the offer and returns only the answer (client delegation, limited data channel)',async()=>{
  const live=liveWith(OPENAI_KEY);
  await live.update({gptLiveVoice:'noeul',language:'ko'});
  const app=Fastify();registerVoiceLiveRoutes(app,{live,agent:noAgent,auth});
  expect((await app.inject({method:'POST',url:'/api/native-agent/voice/live/connect',headers:{'x-test-agent':'1'},payload:{engine:'gpt-live',sdp:offer}})).statusCode).toBe(403);
  expect(calls).toEqual([]);
  const response=await app.inject({method:'POST',url:'/api/native-agent/voice/live/connect',payload:{engine:'gpt-live',sdp:offer}});
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  const connect=VoiceLiveConnect.parse(response.json());
  expect(connect).toMatchObject({engine:'gpt-live',sdp:'v=0\r\no=- answer\r\n',liveSessionId:'live_fake_123',model:'gpt-live-1.1',voice:'noeul'});
  expect(response.body).not.toContain(OPENAI_KEY);
  const call=calls.find(item=>item.path==='/v1/live/sessions')!;
  expect(call.authorization).toBe('Bearer '+OPENAI_KEY);
  const sent=JSON.parse(call.body) as {session:{model:string;instructions:string;audio:{output:{voice:string};format?:unknown};delegation:{type:string};client:{data_channel:{allowed_client_events:string[]}}};transport:{type:string;sdp:string}};
  expect(sent.transport).toEqual({type:'webrtc',sdp:offer});
  expect(sent.session.model).toBe('gpt-live-1.1');
  expect(sent.session.delegation).toEqual({type:'client'});
  expect(sent.session.audio).toEqual({output:{voice:'noeul'}});
  expect(sent.session.instructions).toContain('Delegation policy:');
  expect(sent.session.instructions).toContain('Interruption policy:');
  expect(sent.session.instructions).toContain('"ko"');
  expect(sent.session.client.data_channel.allowed_client_events.sort()).toEqual(['session.close','session.commentary.append','session.input_audio.mute','session.input_audio.unmute','session.thinking.append']);
  // Not an SDP offer, or another engine: refused before the provider.
  expect((await app.inject({method:'POST',url:'/api/native-agent/voice/live/connect',payload:{engine:'gpt-live',sdp:'hello world, not sdp'}})).statusCode).toBeGreaterThanOrEqual(400);
  expect((await app.inject({method:'POST',url:'/api/native-agent/voice/live/connect',payload:{engine:'realtime-openai',sdp:offer}})).statusCode).toBeGreaterThanOrEqual(400);
  expect(calls.filter(item=>item.path==='/v1/live/sessions')).toHaveLength(1);
  // An upstream refusal is a clean error without the key.
  behaviour['/v1/live/sessions']={status:403,body:{error:{message:'no access '+OPENAI_KEY}}};
  const refused=await app.inject({method:'POST',url:'/api/native-agent/voice/live/connect',payload:{engine:'gpt-live',sdp:offer}});
  expect(refused.statusCode).toBe(502);
  expect(refused.body).toContain('GPT-Live');
  expect(refused.body).not.toContain(OPENAI_KEY);
  await app.close();
 });

 it('says why GPT-Live cannot be used (no key, subscription login only) without calling OpenAI',async()=>{
  const none=liveWith();
  const status=VoiceLiveStatus.parse(await none.status());
  expect(status.engines['gpt-live']).toMatchObject({ok:false});
  expect(status.engines['gpt-live'].reason).toContain('API 키');
  expect(status.voices.gptLive).toContain('marin');
  await expect(none.connectGptLive(offer)).rejects.toMatchObject({status:409});
  const privateRoot=join(work,'model-providers');
  await mkdir(join(privateRoot,'codex'),{recursive:true});
  await writeFile(join(privateRoot,'codex','connection.json'),JSON.stringify({providerId:'openai-codex',status:'configured',profiles:[{credential:{type:'oauth'}}]}));
  const login=liveWith(undefined,memoryStore(),privateRoot);
  expect((await login.status()).engines['gpt-live'].reason).toContain('구독 로그인');
  expect(calls).toEqual([]);
  expect((await liveWith(OPENAI_KEY).status()).engines['gpt-live']).toEqual({ok:true});
 });

 it('counts realtime minutes from the page reports and the provider seconds, keeps them, and exports them as metrics',async()=>{
  let now=1_000_000;const store=memoryStore();
  const live=liveWith(OPENAI_KEY,store,undefined,()=>now);
  const app=Fastify();registerVoiceLiveRoutes(app,{live,agent:noAgent,auth});
  const connect=VoiceLiveConnect.parse((await app.inject({method:'POST',url:'/api/native-agent/voice/live/connect',payload:{engine:'gpt-live',sdp:offer}})).json());
  const report=(payload:Record<string,unknown>)=>app.inject({method:'POST',url:'/api/native-agent/voice/live/usage',payload:{usageId:connect.usageId,...payload}});
  expect((await report({})).json()).toEqual({ok:true});
  now+=30_000;await report({});
  let usage=(await live.status()).usage!;
  expect(usage).toEqual([{engine:'gpt-live',model:'gpt-live-1.1',sessions:1,seconds:30,active:1}]);
  // The provider's billable seconds take over once relayed (standby is cheaper, so they may be fewer than the wall clock).
  now+=30_000;await report({seconds:50});
  now+=5_000;expect((await report({seconds:52,ended:true})).json()).toEqual({ok:true});
  usage=(await live.status()).usage!;
  expect(usage).toEqual([{engine:'gpt-live',model:'gpt-live-1.1',sessions:1,seconds:52,active:0}]);
  // A finished or unknown session counts nothing more.
  expect((await report({seconds:999})).json()).toEqual({ok:false});
  expect((await app.inject({method:'POST',url:'/api/native-agent/voice/live/usage',headers:{'x-test-agent':'1'},payload:{usageId:connect.usageId}})).statusCode).toBe(403);
  // Kept in the store: a restarted Control reads the same totals.
  const again=new VoiceUsageMeter(store);
  expect(await again.list()).toEqual([{engine:'gpt-live',model:'gpt-live-1.1',sessions:1,seconds:52,active:0}]);
  // A realtime token is counted too, from its first report.
  const meter=new VoiceUsageMeter(memoryStore(),()=>now);
  const id=meter.begin('realtime-openai','gpt-realtime-2.1');
  expect(await meter.list()).toEqual([]);
  await meter.report(id,{});now+=90_000;await meter.report(id,{ended:true});
  expect(await meter.list()).toEqual([{engine:'realtime-openai',model:'gpt-realtime-2.1',sessions:1,seconds:90,active:0}]);
  // Metrics: counters for the history and /metrics.
  const families=await live.usage.families();
  expect(families.map(family=>family.name)).toEqual(['agentos_voice_live_seconds_total','agentos_voice_live_sessions_total','agentos_voice_live_active']);
  expect(families[0]!.samples).toEqual([{labels:{engine:'gpt-live',model:'gpt-live-1.1'},value:52}]);
  const exported=await collectFamilies({runs:async()=>[],tools:async()=>[],usage:async()=>[],quota:async()=>null,system:async()=>null,extra:()=>live.usage.families()},'test',Date.now());
  expect(exported.some(family=>family.name==='agentos_voice_live_seconds_total')).toBe(true);
  await app.close();
 });

 it('tells final words that go on from the early ones from words that say something else',()=>{
  expect(earlyContinues('디스크 용량 확인하고','디스크 용량 확인하고 큰 폴더도 알려줘')).toBe(true);
  // Recognisers revise the last words of a partial result.
  expect(earlyContinues('로그 파일 정리해서 리포트','로그 파일 정리해서 report.txt 만들어 줘')).toBe(true);
  expect(earlyContinues('Check the disk, please','check the disk please and clean up')).toBe(true);
  expect(earlyContinues('디스크 용량 확인하고','아니 그거 말고 날씨 알려줘')).toBe(false);
  expect(earlyContinues('','무엇이든')).toBe(false);
 });
});

describe('early start and transcripts with the real agent',()=>{
 let f:IntegrationFixture,agent:NativeAgentService,work:string,app:FastifyInstance,workspace:string;
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});work=await mkdtemp(join(tmpdir(),'voice-gpt-agent-'));await startProvider();},60000);
 afterEach(async()=>{await app?.close();await agent?.close();await new Promise<void>(resolve=>provider.close(()=>resolve()));await rm(work,{recursive:true,force:true});await f.close();},60000);
 async function setup(decide:Parameters<typeof scriptedModel>[0]){
  const model=scriptedModel(decide);
  const voice=new NativeVoice({store:memoryStore(),root:join(work,'voice'),keys:keys(OPENAI_KEY),openaiBase:base,path:join(work,'empty'),platform:'linux'});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  agent.voice=voice;
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const live=new VoiceLive({voice,store:memoryStore(),openaiBase:base});
  await live.update({earlyStart:true,earlyStartChars:8});
  app=Fastify();
  registerVoiceLiveRoutes(app,{live,agent,auth});
  await app.listen({host:'127.0.0.1',port:0});
  const url='http://127.0.0.1:'+(app.server.address() as {port:number}).port;
  return {model,live,url};
 }
 const turn=async(url:string,payload:Record<string,unknown>)=>{
  const response=await fetch(url+'/api/native-agent/voice/live/turn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
  return (await response.text()).trim().split('\n').map(line=>VoiceLiveTurnEvent.parse(JSON.parse(line)));
 };
 const early=async(payload:Record<string,unknown>)=>VoiceLiveEarly.parse((await app.inject({method:'POST',url:'/api/native-agent/voice/live/early',payload})).json());
 const textOf=(request:unknown)=>JSON.stringify(request);
 const until=async(check:()=>Promise<boolean>|boolean,ms=10_000)=>{const end=Date.now()+ms;while(!await check()){if(Date.now()>end)throw new Error('timed out');await new Promise(resolve=>setTimeout(resolve,20));}};

 it('final words that go on continue the held run: writes wait until the model has read them, then run once',async()=>{
  const target=join(workspace,'report.txt');
  let reached!:()=>void,open!:()=>void;
  const atSecond=new Promise<void>(resolve=>{reached=resolve;}),gate=new Promise<void>(resolve=>{open=resolve;});
  const seen:string[]=[];
  const {url}=await setup((request,call)=>{
   seen.push(textOf(request));
   if(call===0)return {tools:[{name:'write_file',args:{path:target,content:'early'}}]};
   // Still before the final words: this request was made without them, so its write stays held even once they are on the way.
   if(call===1){reached();return {hold:gate,tools:[{name:'write_file',args:{path:target,content:'planned before the final words'}}]};}
   if(call===2)return {tools:[{name:'write_file',args:{path:target,content:'final'}}]};
   return {text:'report.txt를 만들었습니다.'};
  });
  const started=await early({action:'start',sessionId:null,idempotencyKey:'early-0001',text:'로그 파일 정리해서 리포트'});
  if(started.state!=='started')throw new Error('not started: '+JSON.stringify(started));
  expect(started.created).toBe(false);
  expect(agent.isHeld(started.runId)).toBe(true);
  await atSecond;
  // The held run's first write was refused as held, with a reason that says to wait.
  expect(seen[1]).toContain('held until the owner finishes speaking');
  await expect(stat(target)).rejects.toThrow();
  const final='로그 파일 정리해서 report.txt 만들어 줘';
  const streaming=turn(url,{sessionId:started.sessionId,text:final,speak:false,idempotencyKey:'early-turn-1',early:{runId:started.runId,text:started.text}});
  await until(async()=>(await agent.eventsAfter(started.sessionId,0)).some(event=>event.type==='run.steered'));
  open();
  const events=await streaming;
  expect(events.find(event=>event.type==='run')).toEqual({type:'run',runId:started.runId,steered:true});
  expect(events.at(-1)).toEqual({type:'final',state:'succeeded',text:'report.txt를 만들었습니다.'});
  // Only the request made after the final words wrote, once.
  expect(await readFile(target,'utf8')).toBe('final');
  expect(seen[2]).toContain(final);
  expect(seen[1]).not.toContain(final);
  const blocked=(await agent.eventsAfter(started.sessionId,0)).filter(event=>event.type==='safety.tool_blocked');
  expect(blocked.map(event=>event.payload.rule)).toEqual(['held','held']);
  const runs=(await agent.detail(started.sessionId)).runs;
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({prompt:'🎙️ (말하는 중) 로그 파일 정리해서 리포트',state:'succeeded'});
  // The hold note goes to the model, never into the chat.
  expect(seen[0]).toContain('사용자가 아직 말하는 중입니다');
  expect(JSON.stringify(runs)).not.toContain('사용자가 아직 말하는 중입니다');
  expect(agent.isHeld(started.runId)).toBe(false);
 },60000);

 it('other final words take the held run back and start afresh; a start without final words can be cancelled',async()=>{
  let releaseHeld!:()=>void;
  const parked=new Promise<void>(resolve=>{releaseHeld=resolve;});
  const {url}=await setup(request=>{
   const text=textOf(request);
   if(text.includes('말하는 중')&&!text.includes('날씨'))return {hold:parked,text:'준비됨'};
   return {text:'오늘은 맑습니다.'};
  });
  const started=await early({action:'start',sessionId:null,idempotencyKey:'early-0002',text:'디스크 용량 좀 확인해'});
  if(started.state!=='started')throw new Error('not started');
  await until(async()=>(await agent.detail(started.sessionId)).runs[0]?.state==='running');
  const events=await turn(url,{sessionId:started.sessionId,text:'아니 그거 말고 오늘 날씨 알려줘',speak:false,idempotencyKey:'early-turn-2',early:{runId:started.runId,text:started.text}});
  expect(events.at(-1)).toMatchObject({type:'final',state:'succeeded',text:'오늘은 맑습니다.'});
  const runs=(await agent.detail(started.sessionId)).runs;
  expect(runs.map(run=>[run.prompt,run.state])).toEqual([['🎙️ (말하는 중) 디스크 용량 좀 확인해','cancelled'],['🎙️ 아니 그거 말고 오늘 날씨 알려줘','succeeded']]);
  releaseHeld();
  // A start whose words never became a request (the owner stopped, barge-in): cancelled by the page.
  const second=await early({action:'start',sessionId:started.sessionId,idempotencyKey:'early-0003',text:'디스크 용량 좀 확인해'});
  if(second.state!=='started')throw new Error('second not started: '+JSON.stringify(second));
  const cancel=await early({action:'cancel',sessionId:started.sessionId,runId:second.runId});
  expect(cancel).toEqual({state:'cancelled',runId:second.runId,cancelled:true});
  await until(async()=>(await agent.detail(started.sessionId)).runs.find(run=>run.id===second.runId)?.state==='cancelled');
  // Nothing to cancel twice; a run that is not held is never cancelled this way.
  expect(await early({action:'cancel',sessionId:started.sessionId,runId:second.runId})).toEqual({state:'cancelled',runId:second.runId,cancelled:false});
  expect(await early({action:'cancel',sessionId:started.sessionId,runId:runs[1]!.id})).toEqual({state:'cancelled',runId:runs[1]!.id,cancelled:false});
 },60000);

 it('a message typed while a run is held waits as a run of its own instead of being read under the hold',async()=>{
  let release!:()=>void;const parked=new Promise<void>(resolve=>{release=resolve;});
  await setup(request=>textOf(request).includes('말하는 중')&&!textOf(request).includes('메모 파일')?{hold:parked,text:'준비됨'}:{text:'메모를 만들었습니다.'});
  const started=await early({action:'start',sessionId:null,idempotencyKey:'early-0010',text:'디스크 용량 좀 확인해'});
  if(started.state!=='started')throw new Error('not started');
  await until(async()=>(await agent.detail(started.sessionId)).runs[0]?.state==='running');
  const typed=await agent.submit(started.sessionId,{message:'메모 파일 하나 만들어 줘',idempotencyKey:'typed-0001'});
  expect(typed.steered).toBeUndefined();
  expect(typed.runId).not.toBe(started.runId);
  expect(await early({action:'cancel',sessionId:started.sessionId,runId:started.runId})).toEqual({state:'cancelled',runId:started.runId,cancelled:true});
  release();
  await until(async()=>(await agent.detail(started.sessionId)).runs.find(run=>run.id===typed.runId)?.state==='succeeded');
  expect((await agent.detail(started.sessionId)).runs.map(run=>run.state)).toEqual(['cancelled','succeeded']);
 },60000);

 it('skips an early start that is too short, switched off, or would join a busy conversation; transcribes audio when given',async()=>{
  let free!:()=>void;const busy=new Promise<void>(resolve=>{free=resolve;});
  const {live,url}=await setup(request=>textOf(request).includes('바쁜 작업')?{hold:busy,text:'끝'}:{text:'준비됨'});
  expect(await early({action:'start',sessionId:null,idempotencyKey:'early-0004',text:'디스크'})).toMatchObject({state:'skipped',reason:'아직 들은 말이 짧습니다.'});
  // Server speech recognition of the words so far (one utterance in WAV).
  const wav=Buffer.alloc(44+32000);wav.write('RIFF',0);wav.writeUInt32LE(36+32000,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(32000,40);
  const heard=await early({action:'start',sessionId:null,idempotencyKey:'early-0005',audio:{data:wav.toString('base64'),mimeType:'audio/wav'}});
  expect(heard).toMatchObject({state:'started',text:'디스크 용량을 확인하고 정리할 폴더를'});
  // A conversation with a run working: the words would go into that run unheld, so nothing starts early.
  if(heard.state!=='started')throw new Error('not started');
  await until(async()=>(await agent.detail(heard.sessionId)).runs[0]?.state==='succeeded');
  const working=turn(url,{sessionId:heard.sessionId,text:'바쁜 작업 해 줘',speak:false,idempotencyKey:'busy-turn'});
  await until(async()=>(await agent.detail(heard.sessionId)).runs.some(run=>run.state==='running'));
  expect(await early({action:'start',sessionId:heard.sessionId,idempotencyKey:'early-0006',text:'다른 요청을 미리 시작'})).toMatchObject({state:'skipped'});
  free();await working;
  await live.update({earlyStart:false});
  expect(await early({action:'start',sessionId:heard.sessionId,idempotencyKey:'early-0007',text:'다른 요청을 미리 시작'})).toEqual({state:'skipped',reason:'말하는 도중 시작이 꺼져 있습니다.'});
  expect((await app.inject({method:'POST',url:'/api/native-agent/voice/live/early',headers:{'x-test-agent':'1'},payload:{action:'start',sessionId:null,idempotencyKey:'early-0008',text:'abcdefghijk'}})).statusCode).toBe(403);
 },60000);

 it('records what was said with a realtime voice model in the chat as a notice, without a run of the agent',async()=>{
  const {live}=await setup(()=>({text:'unused'}));
  const record=(payload:Record<string,unknown>)=>app.inject({method:'POST',url:'/api/native-agent/voice/live/transcript',payload});
  const lines=[{who:'user',text:'안녕, 오늘 기분 어때?'},{who:'ai',text:'좋아요! 무엇을 도와드릴까요?'}];
  const first=await record({sessionId:null,engine:'gpt-live',idempotencyKey:'transcript-1',lines});
  expect(first.statusCode).toBe(200);
  const body=first.json() as {sessionId:string;created:boolean;recorded:boolean};
  expect(body).toMatchObject({created:true,recorded:true});
  // The same batch again is not written twice.
  expect((await record({sessionId:body.sessionId,engine:'gpt-live',idempotencyKey:'transcript-1',lines})).json()).toMatchObject({recorded:false});
  const runs=(await agent.detail(body.sessionId)).runs;
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({prompt:'',state:'succeeded',finalText:'🎙️ 음성 대화 기록 (GPT-Live)\n나: 안녕, 오늘 기분 어때?\nAI: 좋아요! 무엇을 도와드릴까요?'});
  expect(runs[0]!.turns??0).toBe(0);
  await live.update({recordTranscripts:false});
  expect((await record({sessionId:body.sessionId,engine:'realtime-openai',idempotencyKey:'transcript-2',lines})).json()).toEqual({sessionId:body.sessionId,created:false,recorded:false});
  expect((await record({sessionId:null,engine:'gpt-live',idempotencyKey:'transcript-3',lines:[]})).statusCode).toBeGreaterThanOrEqual(400);
 },60000);
});
