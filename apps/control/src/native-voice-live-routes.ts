import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {VoiceLiveTokenRequest,VoiceLiveTurnRequest,voiceLiveLimits,type VoiceLiveTurnEvent} from '@agent-os/contracts/voice-live';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {liveMessage,speakAgentReply,type LiveAgentPort,type VoiceLive} from './native-voice-live.ts';

/** The agent as the live routes use it: a run is started and followed (NativeAgentService). */
export interface LiveRouteAgent extends LiveAgentPort {createSession(input:unknown):Promise<{id:string}>}

/**
 * Owner-only routes of the web live voice mode. Agent credentials and delegated principals are refused (agent-route-policy: deny), every
 * change needs the owner's CSRF token, credential mints are rate-limited, and no response ever carries an API key.
 *
 *  GET  /api/native-agent/voice/live         settings and what can be used (and why not)
 *  PUT  /api/native-agent/voice/live         change the live settings
 *  POST /api/native-agent/voice/live/token   short-lived credential for OpenAI Realtime / Gemini Live (use within a minute)
 *  POST /api/native-agent/voice/live/turn    one spoken turn → the chat session's agent; answers with an NDJSON stream of VoiceLiveTurnEvent
 */
export function registerVoiceLiveRoutes(app:FastifyInstance,{live,agent,auth}:{live:VoiceLive;agent:LiveRouteAgent;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 라이브 음성을 사용할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/native-agent/voice/live'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/native-agent/voice/live',async request=>{await owner(request);return live.status();});
 app.put('/api/native-agent/voice/live',async request=>{await owner(request,true);await live.update(request.body??{});return live.status();});
 app.post('/api/native-agent/voice/live/token',async request=>{
  await owner(request,true);
  const {engine}=VoiceLiveTokenRequest.parse(request.body??{});
  return live.mint(engine);
 });
 app.post('/api/native-agent/voice/live/turn',{bodyLimit:Math.ceil(voiceLiveLimits.audioBytes/3)*4+64*1024},async(request,reply)=>{
  await owner(request,true);
  const input=VoiceLiveTurnRequest.parse(request.body);
  live.takeTurn();
  // The response closes when it ends or when the page goes away (barge-in, 종료): speech for it stops then; the agent's run goes on.
  const aborted=new AbortController();
  reply.raw.once('close',()=>aborted.abort());
  // Speech to text before the stream starts, so a refusal (no backend, not audio, nothing said) is a normal error answer.
  let text=input.text?.trim()??'';
  if(input.audio){
   const data=Buffer.from(input.audio.data,'base64');
   if(data.byteLength>voiceLiveLimits.audioBytes)throw new AppError('too_large','한 번에 보낼 수 있는 음성은 '+voiceLiveLimits.utteranceSeconds+'초 정도까지입니다.',413);
   text=await live.transcribe(data,input.audio.mimeType,aborted.signal);
  }
  if(!text.trim())throw new AppError('voice_empty','말소리를 알아듣지 못했습니다.',422);
  let sessionId=input.sessionId,created=false;
  if(!sessionId){sessionId=(await agent.createSession({title:text.replace(/\s+/g,' ').slice(0,60)||'라이브 음성'})).id;created=true;}
  const stream=reply.raw;
  reply.hijack();
  stream.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','x-accel-buffering':'no'});
  const send=(event:VoiceLiveTurnEvent)=>{if(!stream.destroyed&&!stream.writableEnded)stream.write(JSON.stringify(event)+'\n');};
  if(input.audio)send({type:'transcript',text});
  send({type:'session',sessionId,created});
  try{
   const synthesize=input.speak?(sentence:string,signal:AbortSignal)=>live.clip(sentence,{format:'auto',signal}):undefined;
   for await(const event of speakAgentReply({agent,sessionId,message:liveMessage(text,input.source,input.context),idempotencyKey:'voice-live:'+input.idempotencyKey,...synthesize?{synthesize}:{},signal:aborted.signal})){
    if(event.type==='audio')send({type:'audio',index:event.index,mimeType:event.clip.mimeType,data:event.clip.data.toString('base64'),backend:event.clip.backend});
    else send(event);
   }
  }catch(error){
   const known=error instanceof AppError;
   send({type:'error',code:known?error.code:'internal_error',message:known?error.message:'라이브 음성 요청을 처리하지 못했습니다.'});
  }finally{
   if(!stream.writableEnded)stream.end();
  }
 });
}
