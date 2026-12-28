import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {spokenCallKey} from './native-chat-answer.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {VoiceCallTiming,VoiceMainExchange,voiceUtterance,VoiceLiveConnectRequest,VoiceLiveEarlyRequest,VoiceLiveTokenRequest,VoiceLiveTranscribeRequest,VoiceLiveTranscriptRequest,VoiceLiveTurnRequest,VoiceLiveUsageReport,voiceLiveLimits,voiceLiveSdpLimit,type VoiceLiveEarly,type VoiceLiveTurnEvent} from '@agent-os/contracts/voice-live';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {type Clip,earlyContinues,earlyLength,liveEarlyMessage,liveMessage,liveTranscriptNote,speakable,speakAgentReply,type LiveAgentPort,type VoiceLive} from './native-voice-live.ts';

/** The agent as the live routes use it: a run is started and followed (NativeAgentService). */
export interface LiveRouteAgent extends LiveAgentPort {createSession(input:unknown):Promise<{id:string}>;
 ensureVoiceMain?(ownerId:string):Promise<string>;
 voiceContext?(sessionId:string):Promise<string>;
 submitVoice?(sessionId:string,message:string,key:string):ReturnType<LiveAgentPort['submit']>;
 voiceUpdates?(sessionId:string,after:number):Promise<unknown>;
 voiceReply?(sessionId:string,runId:string):Promise<string|null>;
 recordVoiceExchange?(sessionId:string,key:string,prompt:string,answer:string):Promise<boolean>;
}

const madeWith=(clip:Clip)=>({model:(clip.model??clip.backend).slice(0,120),voice:(clip.voice??'').slice(0,80),sampleRate:clip.sampleRate??null});

/**
 * Owner-only routes of the web live voice mode. Agent credentials and delegated principals are refused (agent-route-policy: deny), every
 * change needs the owner's CSRF token, credential mints are rate-limited, and no response ever carries an API key.
 *
 *  GET  /api/native-agent/voice/live             settings and what can be used (and why not), realtime usage by time
 *  PUT  /api/native-agent/voice/live             change the live settings
 *  POST /api/native-agent/voice/live/token       short-lived credential for OpenAI Realtime / Gemini Live (use within a minute)
 *  POST /api/native-agent/voice/live/connect     GPT-Live: the browser's SDP offer → POST /v1/live/sessions here → the SDP answer
 *  POST /api/native-agent/voice/live/usage       a realtime session's time (connected, every 30 s, ended; GPT-Live billable seconds)
 *  GET, POST /api/native-agent/voice/live/timing the turns of the last calls for 통화 상세 (names and numbers, no words or sound)
 *  POST /api/native-agent/voice/live/early       "말하는 도중 시작": a held (read-only) run on the words so far, or cancel it
 *  POST /api/native-agent/voice/live/transcript  legacy client only; new calls use turn / exchange
 *  POST /api/native-agent/voice/live/transcribe  the words of one finished utterance, nothing else (said while an earlier one is still handed over)
 *  POST /api/native-agent/voice/live/turn        one spoken turn → the chat session's agent; answers with an NDJSON stream of VoiceLiveTurnEvent
 */
export function registerVoiceLiveRoutes(app:FastifyInstance,{live,agent,auth}:{live:VoiceLive;agent:LiveRouteAgent;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 라이브 음성을 사용할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
  return principal.id;
 };
 const main=async(ownerId:string)=>{
  if(!agent.ensureVoiceMain)throw new AppError('voice_unavailable','메인 대화를 열 수 없습니다.',503);
  return agent.ensureVoiceMain(ownerId);
 };
 const audioLimit=Math.ceil(voiceLiveLimits.audioBytes/3)*4+64*1024;
 const transcribe=async(audio:{data:string;mimeType:string},gone?:AbortSignal)=>{
  const data=Buffer.from(audio.data,'base64');
  if(data.byteLength>voiceLiveLimits.audioBytes)throw new AppError('too_large','한 번에 보낼 수 있는 음성은 '+voiceLiveLimits.utteranceSeconds+'초 정도까지입니다.',413);
  // Its own time limit (a local whisper may be slow), not the page's connection: words said just before hanging up still count.
  const limit=AbortSignal.timeout(120_000);
  try{return await live.transcribe(data,audio.mimeType,gone?AbortSignal.any([limit,gone]):limit);}
  catch(error){
   if(gone?.aborted)throw new AppError('cancelled','받아쓰기를 기다리던 화면이 닫혔습니다.',409);
   if(limit.aborted)throw new AppError('voice_failed','받아쓰기가 너무 오래 걸려 멈췄습니다. 다시 말하거나 메인에 글로 보내세요.',504);
   throw error;
  }
 };
 const newSession=async(text:string)=>(await agent.createSession({title:text.replace(/\s+/g,' ').slice(0,60)||'라이브 음성'})).id;
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/native-agent/voice/live'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/native-agent/voice/live',async request=>{await owner(request);return live.status();});
 app.put('/api/native-agent/voice/live',async request=>{await owner(request,true);await live.update(request.body??{});return live.status();});
 app.post('/api/native-agent/voice/live/main',async request=>({id:await main(await owner(request,true))}));
 app.get('/api/native-agent/voice/live/updates',async request=>{
  const sessionId=await main(await owner(request));
  const {after}=z.object({after:z.coerce.number().int().min(-1).default(-1)}).parse(request.query??{});
  return agent.voiceUpdates?.(sessionId,after)??{after,items:[]};
 });
 app.post('/api/native-agent/voice/live/exchange',async request=>{
  const sessionId=await main(await owner(request,true));
  const {idempotencyKey,text,answer}=VoiceMainExchange.parse(request.body);
  const kind=voiceUtterance(text);
  if(kind==='request')throw new AppError('invalid_input','작업 요청은 메인 에이전트에 보내세요.',422);
  live.takeNote();
  return {recorded:await agent.recordVoiceExchange?.(sessionId,idempotencyKey,liveMessage(text,'pipeline'),kind==='quiet'?'':answer)??false};
 });
 app.post('/api/native-agent/voice/live/token',async request=>{
  const ownerId=await owner(request,true);
  const {engine,callId,resume}=VoiceLiveTokenRequest.parse(request.body??{});
  const context=agent.voiceContext?await agent.voiceContext(await main(ownerId)):'';
  return live.mint(engine,context,{owner:ownerId,id:callId,resume});
 });
 app.post('/api/native-agent/voice/live/connect',{bodyLimit:voiceLiveSdpLimit+4096},async request=>{
  const ownerId=await owner(request,true);
  const {sdp}=VoiceLiveConnectRequest.parse(request.body??{});
  return live.connectGptLive(sdp,agent.voiceContext?await agent.voiceContext(await main(ownerId)):'');
 });
 app.post('/api/native-agent/voice/live/reply',async request=>{
  const ownerId=await owner(request,true),sessionId=await main(ownerId);
  const {callId,runId}=z.object({callId:z.uuid(),runId:z.uuid()}).strict().parse(request.body);
  const text=speakable((await agent.voiceReply?.(sessionId,runId)??'').replace(/```[\s\S]*?(?:```|$)/g,''));
  if(!text)return {data:'',mimeType:'audio/wav'};
  live.takeNote();
  const render=await live.pipelineRenderer(ownerId,callId),clip=await render(text,AbortSignal.timeout(60_000));
  return {data:clip.data.toString('base64'),mimeType:clip.mimeType,made:madeWith(clip)};
 });
 app.get('/api/native-agent/voice/live/timing',async request=>live.timings(await owner(request)));
 app.post('/api/native-agent/voice/live/timing',async request=>{const ownerId=await owner(request,true);await live.recordTiming(ownerId,VoiceCallTiming.parse(request.body));return {ok:true};});
 app.post('/api/native-agent/voice/live/usage',async request=>{
  await owner(request,true);
  const input=VoiceLiveUsageReport.parse(request.body??{});
  return {ok:await live.usage.report(input.usageId,input)};
 });
 app.post('/api/native-agent/voice/live/early',{bodyLimit:audioLimit},async(request):Promise<VoiceLiveEarly>=>{
  const sessionId=await main(await owner(request,true));
  const input=VoiceLiveEarlyRequest.parse(request.body);
  if(input.action==='cancel'&&input.sessionId!==sessionId)throw new AppError('forbidden','메인 대화가 아닙니다.',403);
  if(input.action==='cancel')return {state:'cancelled',runId:input.runId,cancelled:await agent.cancelHeld?.(input.runId,input.sessionId)??false};
  const settings=await live.settings();
  if(!settings.earlyStart)return {state:'skipped',reason:'말하는 도중 시작이 꺼져 있습니다.'};
  if(!agent.submitHeld)return {state:'skipped',reason:'이 에이전트는 미리 시작하지 못합니다.'};
  live.takeEarly();
  const text=(input.audio?await transcribe(input.audio):input.text??'').trim();
  if(earlyLength(text)<settings.earlyStartChars)return {state:'skipped',reason:'아직 들은 말이 짧습니다.',text};
  const created=false;
  const accepted=await agent.submitHeld(sessionId,{message:liveEarlyMessage(text),idempotencyKey:'voice-early:'+input.idempotencyKey});
  if(!accepted)return {state:'skipped',reason:'이 대화에서 다른 작업이 진행 중이라 미리 시작하지 않았습니다.',text};
  return {state:'started',runId:accepted.runId,sessionId,created,text};
 });
 app.post('/api/native-agent/voice/live/transcript',async request=>{
  await owner(request,true);
  const input=VoiceLiveTranscriptRequest.parse(request.body);
  if(!(await live.settings()).recordTranscripts||!agent.recordNote)return {sessionId:input.sessionId,created:false,recorded:false};
  live.takeNote();
  let sessionId=input.sessionId,created=false;
  if(!sessionId){sessionId=await newSession(input.lines.find(line=>line.who==='user')?.text??'라이브 음성');created=true;}
  const recorded=await agent.recordNote(sessionId,liveTranscriptNote(input.engine,input.lines),{key:'voice-transcript:'+input.idempotencyKey,kind:'voice'});
  return {sessionId,created,recorded};
 });
 // Free of effects: the words go back to the page, which hands them over in the order they were said (/turn with its idempotency key).
 app.post('/api/native-agent/voice/live/transcribe',{bodyLimit:audioLimit},async(request,reply)=>{
  await owner(request,true);
  const {audio}=VoiceLiveTranscribeRequest.parse(request.body);
  // Nobody is left to hand the words over when the page goes away.
  const gone=new AbortController();
  reply.raw.once('close',()=>gone.abort());
  const text=(await live.transcribeAhead(()=>transcribe(audio,gone.signal))).trim();
  if(!text)throw new AppError('voice_empty','말소리를 알아듣지 못했습니다.',422);
  return {text};
 });
 app.post('/api/native-agent/voice/live/turn',{bodyLimit:audioLimit},async(request,reply)=>{
  const ownerId=await owner(request,true);
  const input=VoiceLiveTurnRequest.parse(request.body);
  live.takeTurn();
  // The response closes when it ends or when the page goes away (barge-in, 종료): speech for it stops then; the agent's run goes on.
  const aborted=new AbortController();
  reply.raw.once('close',()=>aborted.abort());
  // Speech to text before the stream starts, so a refusal (no backend, not audio, nothing said) is a normal error answer.
  let text=input.text?.trim()??'';
  if(input.audio)text=await transcribe(input.audio);
  if(!text.trim()){
   // Nothing said after all: a run started on the words so far is taken back.
   if(input.early&&input.sessionId===await main(ownerId))await agent.cancelHeld?.(input.early.runId,input.sessionId).catch(()=>false);
   throw new AppError('voice_empty','말소리를 알아듣지 못했습니다.',422);
  }
  const sessionId=await main(ownerId),created=false;
  const message=liveMessage(text,'pipeline'),quiet=voiceUtterance(text)==='quiet';
  // "말하는 도중 시작": final words that go on from the early ones continue its held run (submit steers them in; the hold ends when the
  // model reads them); other words take it back and start afresh.
  if(input.early&&input.sessionId===sessionId){
   if(!quiet&&earlyContinues(input.early.text,text))await agent.releaseHeld?.(input.early.runId,sessionId,message);
   else await agent.cancelHeld?.(input.early.runId,sessionId).catch(()=>false);
  }
  const stream=reply.raw;
  reply.hijack();
  stream.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','x-accel-buffering':'no'});
  const send=(event:VoiceLiveTurnEvent)=>{if(!stream.destroyed&&!stream.writableEnded)stream.write(JSON.stringify(event)+'\n');};
  if(input.audio)send({type:'transcript',text});
  send({type:'session',sessionId,created});
  let told='';
  try{
   if(quiet){
    await agent.recordVoiceExchange?.(sessionId,input.idempotencyKey,message,'');
    send({type:'final',state:'skipped',text:''});
    return;
   }
   const synthesize=input.speak?await live.pipelineRenderer(ownerId,input.callId??randomUUID()):undefined;
   const port:LiveAgentPort=agent.submitVoice&&!input.early?{watch:(id,listener)=>agent.watch(id,listener),submit:(_id,_input)=>agent.submitVoice!(sessionId,message,'voice-live:'+input.idempotencyKey)}:agent;
   for await(const event of speakAgentReply({agent:port,sessionId,message,idempotencyKey:spokenCallKey('voice-live:'+input.idempotencyKey),...synthesize?{synthesize}:{},signal:aborted.signal,...input.callId?{concurrency:1}:{}})){
    if(event.type==='audio'){
     const made=madeWith(event.clip),line=JSON.stringify(made);
     if(line!==told){told=line;send({type:'voice',...made});}
     send({type:'audio',index:event.index,mimeType:event.clip.mimeType,data:event.clip.data.toString('base64'),backend:event.clip.backend});
    }else send(event);
    if(input.acceptedOnly&&event.type==='run')break;
   }
  }catch(error){
   const known=error instanceof AppError;
   send({type:'error',code:known?error.code:'internal_error',message:known?error.message:'라이브 음성 요청을 처리하지 못했습니다.'});
  }finally{
   if(!stream.writableEnded)stream.end();
  }
 });
}
