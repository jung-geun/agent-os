import type {Database} from '@agent-os/db';
import {AppError} from '@agent-os/contracts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import {listDevPipeline} from './dev-pipeline.ts';
import type {AuthService} from './auth.ts';

export function registerDevPipelineRoutes(app:FastifyInstance,db:Database,auth:Pick<AuthService,'ownerPrincipal'>){
 app.get('/api/dev-pipeline',async(request,reply)=>{
  reply.header('cache-control','no-store');
  if(currentAgentAuthority())throw new AppError('forbidden','개발 타임라인은 소유자·관리자만 볼 수 있습니다.',403);
  // Console owner sessions are the only privileged web credentials; messenger roles are not console credentials.
  const principal=await auth.ownerPrincipal(requestHeaders(request));
  if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','개발 타임라인은 소유자·관리자만 볼 수 있습니다.',403);
  return listDevPipeline(db,request.query??{});
 });
}
export function registerDevPipelineCli(app:FastifyInstance,db:Database,local:(request:FastifyRequest)=>void){
 app.get('/api/cli/dev-pipeline',async(request,reply)=>{
  reply.header('cache-control','no-store');local(request);
  if(currentAgentAuthority())throw new AppError('forbidden','에이전트는 개발 타임라인을 열 수 없습니다.',403);
  return listDevPipeline(db,request.query??{});
 });
}
