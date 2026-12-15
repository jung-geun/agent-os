import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {AgentMigrationService} from './agent-migration.ts';
import {requestHeaders} from './settings.ts';

/**
 * OpenClaw / Hermes settings migration (agent-migration.ts). Owner only (agent-route-policy: 'deny'): the scan needs the owner
 * session, apply needs the owner session and its CSRF token. An agent credential, a delegated owner credential and a request made
 * inside an agent run are refused. Responses are never cached (they describe the owner's files).
 */
export function registerAgentMigrationRoutes(app:FastifyInstance,{migration,auth}:{migration:AgentMigrationService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation:boolean):Promise<Principal>=>{
  const denied=()=>new AppError('forbidden','설정 마이그레이션은 소유자만 실행할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
  return principal;
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/agent-migration'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/agent-migration/scan',async request=>migration.scan(await owner(request,false)));
 app.post('/api/agent-migration/apply',{bodyLimit:256*1024},async request=>{const principal=await owner(request,true);return migration.apply(principal,request.body);});
}
