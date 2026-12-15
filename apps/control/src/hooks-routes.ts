import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {HooksGateway} from './hooks-gateway.ts';
import {requestHeaders} from './settings.ts';

const Id=z.object({id:z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/)});

/** Owner-only management of the OpenClaw-compatible hooks (agent-route-policy: 'deny'): settings, the token (shown once) and the mappings. */
export function registerHooksRoutes(app:FastifyInstance,{hooks,auth}:{hooks:HooksGateway;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 웹훅을 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/hooks-gateway'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/hooks-gateway',async request=>{await owner(request);return hooks.status();});
 app.put('/api/hooks-gateway/settings',async request=>{await owner(request,true);await hooks.updateSettings(request.body);return hooks.status();});
 app.post('/api/hooks-gateway/token',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await hooks.createToken());});
 app.delete('/api/hooks-gateway/token',async request=>{await owner(request,true);return hooks.revokeToken();});
 app.put('/api/hooks-gateway/mappings/:id',async request=>{await owner(request,true);return hooks.saveMapping(request.body,Id.parse(request.params).id);});
 app.delete('/api/hooks-gateway/mappings/:id',async request=>{await owner(request,true);return hooks.removeMapping(Id.parse(request.params).id);});
}
