import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {SlackRouteDeps} from './slack-routes.ts';
import type {GoogleChatChannelService} from './google-chat-channel.ts';
import {requestHeaders} from './settings.ts';

/*
 *   GET  /api/native-agent/googlechat       status (whether a key is set, never the key), lists, refused people and places
 *   PUT  /api/native-agent/googlechat       NativeGoogleChatUpdate
 *   POST /api/native-agent/googlechat/test  asks Google for an app token; posts nothing
 *   POST /api/channels/googlechat/events    Google's calls. Public by design: only its signed ID token counts (google-chat-channel.ts),
 *                                           never an owner session or an agent.
 * The first three are the owner's alone, as for Slack (slack-routes.ts).
 */
export const googleChatEventsPath='/api/channels/googlechat/events';
const bodyLimit=1_048_576;
export interface GoogleChatRouteDeps {googleChat:Pick<GoogleChatChannelService,'status'|'update'|'test'|'receive'>;auth:SlackRouteDeps['auth']}

export async function registerGoogleChatRoutes(app:FastifyInstance,deps:GoogleChatRouteDeps):Promise<void>{
 const {googleChat}=deps;
 const authorize=async(request:FastifyRequest,mutation:boolean)=>{
  const denied=()=>new AppError('forbidden','소유자만 Google Chat 연결을 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?deps.auth.requireOwnerMutation(requestHeaders(request)):deps.auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.get('/api/native-agent/googlechat',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,false);return googleChat.status();});
 app.put('/api/native-agent/googlechat',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,true);return googleChat.update(request.body);});
 app.post('/api/native-agent/googlechat/test',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,true);return googleChat.test(request.body??{});});
 await app.register(async scope=>{
  // The raw body: nothing of it is parsed before the caller is known.
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser('*',{parseAs:'buffer',bodyLimit},(_request,body,done)=>done(null,body));
  scope.post(googleChatEventsPath,{bodyLimit,logLevel:'warn'},async(request,reply)=>{
   const {status,body}=await googleChat.receive(request.headers.authorization,Buffer.isBuffer(request.body)?request.body:Buffer.alloc(0));
   return reply.header('cache-control','no-store').code(status).send(body);
  });
 });
}
