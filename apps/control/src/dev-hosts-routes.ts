import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import {DevHostAliasInput,type DevHostService} from './dev-hosts.ts';

/*
 * 설정 › SSH 연결 (apps/web/src/dev-hosts.tsx). The real owner only: agents are refused here (agent-route-policy.ts deny)
 * and use exec host / dev_hosts / dev_sync instead, which follow the run's role, cards and permission mode.
 */
export function registerDevHostRoutes(app:FastifyInstance,{devHosts,auth}:{devHosts:DevHostService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','개발 컴퓨터 관리는 실제 소유자만 사용할 수 있습니다',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated)throw new AppError('forbidden','위임된 주체는 개발 컴퓨터를 보거나 바꿀 수 없습니다',403);
  return principal;
 };
 const alias=(request:FastifyRequest)=>DevHostAliasInput.parse(z.object({alias:z.string()}).parse(request.params).alias);
 app.addHook('onRequest',async(request,reply)=>{if(request.url.split('?')[0]?.startsWith('/api/dev-hosts'))reply.header('cache-control','no-store');});
 app.get('/api/dev-hosts',async request=>devHosts.overview(await owner(request)));
 app.get('/api/dev-hosts/connections',async request=>{await owner(request);return Object.fromEntries(devHosts.usable().map(([alias])=>[alias,devHosts.connections.status(alias)]));});
 app.addHook('onClose',async()=>{devHosts.unwatch();devHosts.connections.closeAll();});
 app.post('/api/dev-hosts/:alias/connection',{bodyLimit:1024},async request=>{
  await owner(request,true);const host=alias(request),{action}=z.object({action:z.enum(['open','close'])}).strict().parse(request.body);
  devHosts.require(host);if(action==='open')return devHosts.connections.open(host);
  devHosts.connections.pause(host);return devHosts.connections.status(host);
 });
 app.post('/api/dev-hosts/:alias/probe',{bodyLimit:1024},async request=>devHosts.probe(await owner(request,true),alias(request)));
 app.post('/api/dev-hosts/:alias',{bodyLimit:4096},async request=>devHosts.save(await owner(request,true),alias(request),request.body));
 app.delete('/api/dev-hosts/:alias',async request=>devHosts.remove(await owner(request,true),alias(request)));
}
