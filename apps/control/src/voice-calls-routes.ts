import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import type {VoiceCalls} from './voice-calls.ts';

/**
 * Owner-only routes of voice calls (agent-route-policy: deny): settings, running calls with their numbers, and ending one. There is no
 * route that starts a call or consents for somebody: both happen in the call's own platform, by the person themselves.
 */
export function registerVoiceCallRoutes(app:FastifyInstance,{calls,auth}:{calls:VoiceCalls;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 음성 통화를 다룰 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.get('/api/voice-calls',async(request,reply)=>{await owner(request);reply.header('cache-control','no-store');return calls.status();});
 app.put('/api/voice-calls/settings',async(request,reply)=>{await owner(request,true);reply.header('cache-control','no-store');await calls.update(request.body??{});return calls.status();});
 app.post('/api/voice-calls/:id/end',async(request,reply)=>{
  await owner(request,true);reply.header('cache-control','no-store');
  const {id}=z.object({id:z.uuid()}).parse(request.params);
  if(!await calls.end(id))throw new AppError('not_found','진행 중인 통화가 아닙니다.',404);
  return calls.status();
 });
}
