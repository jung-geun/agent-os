import type {Database} from '@agent-os/db';
import {AppError} from '@agent-os/contracts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import {listDevPipeline} from './dev-pipeline.ts';
import type {DevPipelineForks} from './dev-pipeline-fork.ts';
import type {AuthService} from './auth.ts';

type Access=(request:FastifyRequest,mutation:boolean)=>string|Promise<string>;
function register(app:FastifyInstance,db:Database,path:string,access:Access,forks?:DevPipelineForks){
 app.get(path,async(request,reply)=>{
  reply.header('cache-control','no-store');await access(request,false);
  return listDevPipeline(db,request.query??{});
 });
 if(!forks)return;
 app.get<{Params:{id:string}}>(path+'/events/:id/fork',async(request,reply)=>{
  reply.header('cache-control','no-store');
  return forks.preview(request.params.id,await access(request,false));
 });
 app.post<{Params:{id:string}}>(path+'/events/:id/fork',async(request,reply)=>{
  reply.header('cache-control','no-store');
  return forks.execute(request.params.id,request.body,await access(request,true));
 });
}
const denied=()=>new AppError('forbidden','개발 타임라인은 소유자·관리자만 사용할 수 있습니다.',403);
export function registerDevPipelineRoutes(app:FastifyInstance,db:Database,auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>,forks?:DevPipelineForks){
 register(app,db,'/api/dev-pipeline',async(request,mutation)=>{
  if(currentAgentAuthority())throw denied();
  // No standalone manager browser session exists. Messenger membership and shared links aren't console authority.
  const headers=requestHeaders(request),principal=await (mutation?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));
  if(principal.kind!=='owner'||principal.delegated)throw denied();
  return 'web:'+principal.id;
 },forks);
}
export function registerDevPipelineCli(app:FastifyInstance,db:Database,local:(request:FastifyRequest)=>void,forks?:DevPipelineForks){
 register(app,db,'/api/cli/dev-pipeline',request=>{
  local(request);if(currentAgentAuthority())throw denied();
  return 'cli:local-owner';
 },forks);
}
