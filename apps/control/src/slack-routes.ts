import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {NativeChannelPairingDecision} from '@agent-os/contracts/native-chat-channels';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {ChannelPairing} from './channel-pairing.ts';
import {requestHeaders} from './settings.ts';
import type {SlackChannelService} from './slack-channel.ts';

/*
 * The owner's routes for Slack (slack-channel.ts) and for pairing codes of every chat channel (channel-pairing.ts). Owner only, never an
 * agent (the route policy denies them to agents as well): tokens are write-only — GET says only whether each is set — and approving a
 * pairing code lets someone talk to an agent that can run commands.
 *
 *   GET  /api/native-agent/slack           status (botTokenSet / appTokenSet, lists, connection state, refused senders)
 *   PUT  /api/native-agent/slack           NativeSlackUpdate: tokens (xoxb-, xapp-) go to the private store; lists; enabled
 *   POST /api/native-agent/slack/test      auth.test with the bot token, apps.connections.open with the app token (nothing saved)
 *   GET  /api/native-agent/pairing         codes waiting for approval (Telegram and Slack), and the lock after wrong codes
 *   POST /api/native-agent/pairing/approve {platform?, code}: adds that user to the platform's allowed users
 *   POST /api/native-agent/pairing/deny    {platform?, code}: drops the code
 */
export interface SlackRouteDeps {
 slack:Pick<SlackChannelService,'status'|'update'|'test'>;
 pairing:ChannelPairing;
 auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;
}

export function registerSlackRoutes(app:FastifyInstance,{slack,pairing,auth}:SlackRouteDeps):void{
 const authorize=async(request:FastifyRequest,mutation:boolean,what:string)=>{
  const denied=()=>new AppError('forbidden','소유자만 '+what+'을 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 const decision=(body:unknown)=>{
  const parsed=NativeChannelPairingDecision.safeParse(body??{});
  if(!parsed.success)throw new AppError('invalid_input','페어링 코드는 6자리 숫자입니다.',422);
  return parsed.data;
 };
 app.get('/api/native-agent/slack',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,false,'Slack 연결');return slack.status();});
 app.put('/api/native-agent/slack',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,true,'Slack 연결');return slack.update(request.body);});
 app.post('/api/native-agent/slack/test',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,true,'Slack 연결');return slack.test(request.body??{});});
 app.get('/api/native-agent/pairing',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,false,'채널 페어링');return pairing.list();});
 app.post('/api/native-agent/pairing/approve',async(request,reply)=>{
  reply.header('cache-control','no-store');await authorize(request,true,'채널 페어링');
  const {platform,code}=decision(request.body);
  const approved=await pairing.approve(platform,code);
  return {ok:true as const,platform:approved.platform,userId:approved.userId,name:approved.name};
 });
 app.post('/api/native-agent/pairing/deny',async(request,reply)=>{
  reply.header('cache-control','no-store');await authorize(request,true,'채널 페어링');
  const {platform,code}=decision(request.body);
  const denied=await pairing.deny(platform,code);
  return {ok:true as const,platform:denied.platform,userId:denied.userId,name:denied.name};
 });
}
