import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {GitSourceId} from '@agent-os/contracts/git-sources';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {registerDevHostRoutes} from './dev-hosts-routes.ts';
import type {GitSourceService} from './git-sources.ts';
import {requestHeaders} from './settings.ts';

/*
 * 설정 › Git 소스 (apps/web/src/git-sources.tsx, docs/git-sources.md). The real owner only: agents are refused here (agent-route-policy.ts
 * deny) — they never see or change a credential; their git goes through the relay (git-relay.ts) and they list sources with git_sources.
 * No answer carries a token: views say whether one is set, and of an SSH key only the public half.
 * The CLI (`agentos git`, scripts/agentos-cli/git.ts) uses the same service through /api/cli/git-sources* (cli-routes.ts).
 */
type Auth=Parameters<typeof registerDevHostRoutes>[1]['auth'];
export function registerGitSourceRoutes(app:FastifyInstance,{gitSources,auth}:{gitSources:GitSourceService;auth:Auth}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','Git 소스 관리는 실제 소유자만 사용할 수 있습니다',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated)throw new AppError('forbidden','위임된 주체는 Git 소스를 보거나 바꿀 수 없습니다',403);
  return principal;
 };
 const id=(request:FastifyRequest)=>GitSourceId.parse(z.object({id:z.string()}).parse(request.params).id);
 app.addHook('onRequest',async(request,reply)=>{if(request.url.split('?')[0]?.startsWith('/api/git-sources'))reply.header('cache-control','no-store');});
 app.addHook('onClose',async()=>gitSources.close());
 app.get('/api/git-sources',async request=>{await owner(request);return gitSources.list();});
 app.post('/api/git-sources',{bodyLimit:16_384},async request=>{await owner(request,true);return gitSources.create(request.body);});
 app.post('/api/git-sources/host-keys',{bodyLimit:1024},async request=>{await owner(request,true);return gitSources.scanHostKeys(request.body);});
 app.patch('/api/git-sources/:id',{bodyLimit:16_384},async request=>{await owner(request,true);return gitSources.update(id(request),request.body);});
 app.post('/api/git-sources/:id/token',{bodyLimit:8192},async request=>{await owner(request,true);return gitSources.rotate(id(request),request.body);});
 app.post('/api/git-sources/:id/key',{bodyLimit:1024},async request=>{await owner(request,true);return gitSources.regenerateKey(id(request));});
 app.post('/api/git-sources/:id/test',{bodyLimit:2048},async request=>{await owner(request,true);return gitSources.test(id(request),request.body??{});});
 app.delete('/api/git-sources/:id',async request=>{await owner(request,true);return gitSources.remove(id(request));});
}
/** The same operations for the owner's terminal (`agentos git`); `local` is cli-routes.ts's loopback + CLI token check. */
export function registerGitSourceCliRoutes(app:FastifyInstance,local:(request:FastifyRequest)=>void,gitSources:()=>GitSourceService|undefined){
 const service=()=>{const value=gitSources();if(!value)throw new AppError('service_unavailable','Git 소스 서비스가 아직 준비되지 않았습니다.',503);return value;};
 const id=(request:FastifyRequest)=>GitSourceId.parse(z.object({id:z.string()}).parse(request.params).id);
 app.get('/api/cli/git-sources',async request=>{local(request);return service().list();});
 app.post('/api/cli/git-sources',{bodyLimit:16_384},async request=>{local(request);return service().create(request.body);});
 app.post('/api/cli/git-sources/host-keys',{bodyLimit:1024},async request=>{local(request);return service().scanHostKeys(request.body);});
 app.patch('/api/cli/git-sources/:id',{bodyLimit:16_384},async request=>{local(request);return service().update(id(request),request.body);});
 app.post('/api/cli/git-sources/:id/token',{bodyLimit:8192},async request=>{local(request);return service().rotate(id(request),request.body);});
 app.post('/api/cli/git-sources/:id/key',{bodyLimit:1024},async request=>{local(request);return service().regenerateKey(id(request));});
 app.post('/api/cli/git-sources/:id/test',{bodyLimit:2048},async request=>{local(request);return service().test(id(request),request.body??{});});
 app.delete('/api/cli/git-sources/:id',async request=>{local(request);return service().remove(id(request));});
}
