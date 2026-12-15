import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {PluginId} from '@agent-os/contracts/plugin';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import type {PluginHost} from './plugin-host.ts';

/*
 * Owner API of the plugin host (docs/plugins.md §5.2, work unit W2). All three are owner-only and `deny` for agents.
 * I1 rows for agent-route-policy.ts:
 *   ['GET','/api/plugins','deny'],
 *   ['POST','/api/plugins/:id/enable','deny'],
 *   ['POST','/api/plugins/:id/disable','deny'],
 */
export const pluginOwnerRoutes=[['GET','/api/plugins'],['POST','/api/plugins/:id/enable'],['POST','/api/plugins/:id/disable']] as const;

function pluginId(params:unknown):string{
 const parsed=PluginId.safeParse(params&&typeof params==='object'&&'id' in params?params.id:undefined);
 if(!parsed.success)throw new AppError('invalid_input','플러그인 id 형식이 올바르지 않습니다.',422);
 return parsed.data;
}

export function registerPluginRoutes(app:FastifyInstance,{plugins,auth}:{plugins:Pick<PluginHost,'list'|'setEnabled'>;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 async function owner(request:FastifyRequest,reply:FastifyReply,mutation=false){
  if(currentAgentAuthority())throw new AppError('forbidden','플러그인 관리는 에이전트 자격으로 쓸 수 없습니다.',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','플러그인 관리는 소유자만 할 수 있습니다.',403);
  reply.header('cache-control','no-store');
  return principal;
 }
 app.get('/api/plugins',async(request,reply)=>{await owner(request,reply);return plugins.list();});
 app.post('/api/plugins/:id/enable',{bodyLimit:1024},async(request,reply)=>{await owner(request,reply,true);return {item:await plugins.setEnabled(pluginId(request.params),true,'owner')};});
 app.post('/api/plugins/:id/disable',{bodyLimit:1024},async(request,reply)=>{await owner(request,reply,true);return {item:await plugins.setEnabled(pluginId(request.params),false,'owner')};});
}
