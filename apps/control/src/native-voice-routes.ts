import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import type {NativeVoice} from './native-voice.ts';

const Id=z.object({id:z.uuid()});
export const webVoiceKey=(sessionId:string)=>'session:'+sessionId;

/**
 * Owner-only voice endpoints of the web chat: the settings and what is available, "음성으로 답하기" per conversation, and the audio of a
 * spoken answer. Agent credentials never reach them (agent-route-policy: deny). Nothing here ever returns an API key.
 */
export function registerNativeVoiceRoutes(app:FastifyInstance,{voice,db,auth}:{voice:NativeVoice;db:{sql:(strings:TemplateStringsArray,...values:unknown[])=>Promise<Record<string,unknown>[]>};auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 음성 기능을 다룰 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/native-agent/voice')||/^\/api\/native-agent\/(sessions|runs)\/[^/]+\/(voice|speech)/.test(request.url))reply.header('cache-control','no-store');return payload;});
 app.get('/api/native-agent/voice',async request=>{await owner(request);return voice.status();});
 app.put('/api/native-agent/voice',async request=>{await owner(request,true);await voice.update(z.record(z.string(),z.unknown()).parse(request.body??{}) as never);return voice.status();});
 app.get('/api/native-agent/sessions/:id/voice',async request=>{await owner(request);return {enabled:await voice.enabled(webVoiceKey(Id.parse(request.params).id)),backend:await voice.ttsBackend()};});
 app.put('/api/native-agent/sessions/:id/voice',async request=>{
  await owner(request,true);
  const {enabled}=z.object({enabled:z.boolean()}).strict().parse(request.body);
  const id=Id.parse(request.params).id;
  await voice.setEnabled(webVoiceKey(id),enabled);
  return {enabled,backend:await voice.ttsBackend()};
 });
 // Makes (or returns) the spoken version of one finished answer of a conversation that has voice on. It takes a while, so the page asks for it
 // after it has shown the text.
 app.post('/api/native-agent/runs/:id/speech',async request=>{
  await owner(request,true);
  const {id}=Id.parse(request.params);
  // `create:false` only reports audio that already exists (older answers of a conversation); the default makes it.
  const {create}=z.object({create:z.boolean().default(true)}).strict().parse(request.body??{});
  const [row]=await db.sql`SELECT session_id,role,state,final_text FROM native_runs WHERE id=${id}`;
  if(!row||row.role!=='main')throw new AppError('not_found','실행을 찾을 수 없습니다.',404);
  if(!await voice.enabled(webVoiceKey(String(row.session_id))))throw new AppError('conflict','이 대화는 음성 답변이 꺼져 있습니다.',409);
  if(row.state!=='succeeded'||typeof row.final_text!=='string'||!row.final_text.trim())return {state:'skipped' as const,note:'읽을 답변이 없습니다.'};
  if(!create){const found=await voice.spoken(id);return found?{state:found.state,...found.note?{note:found.note}:{}}:{state:'none' as const};}
  const spoken=await voice.speak(id,row.final_text);
  return {state:spoken.state,...spoken.note?{note:spoken.note}:{}};
 });
 app.get('/api/native-agent/runs/:id/speech',async(request,reply)=>{
  await owner(request);
  const file=await voice.audioFile(Id.parse(request.params).id);
  if(!file)throw new AppError('not_found','음성 답변이 없습니다.',404);
  return reply.header('content-type',file.mimeType).header('x-content-type-options','nosniff').header('content-security-policy',"default-src 'none'").header('content-disposition',`inline; filename="answer"; filename*=UTF-8''${encodeURIComponent(file.name)}`).send(file.data);
 });
}
