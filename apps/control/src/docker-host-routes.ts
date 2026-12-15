import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {DockerHostId} from '@agent-os/contracts/docker-host';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import type {DockerHostService} from './docker-host.ts';

function target(params:unknown){const parsed=z.object({id:DockerHostId}).strict().safeParse(params);if(!parsed.success)throw new AppError('invalid_input','A full lowercase Docker container ID is required',422);return parsed.data.id;}
const endpoint=(params:unknown)=>params&&typeof params==='object'&&'id' in params?params.id:undefined;
/** Owner host console only: agent credentials and delegated owner projections never reach host engines or endpoints. */
export function registerDockerHostRoutes(app:FastifyInstance,{docker,auth}:{docker:DockerHostService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 async function owner(request:FastifyRequest,reply:FastifyReply,mutation=false){
  if(currentAgentAuthority())throw new AppError('forbidden','The host Docker console is not available to agent credentials',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','Delegated owner projections cannot use the host Docker console',403);
  reply.header('cache-control','no-store');
 }
 app.get('/api/docker/host',async(request,reply)=>{await owner(request,reply);return docker.overview();});
 app.get('/api/docker/host/containers/:id',async(request,reply)=>{await owner(request,reply);return docker.inspect(target(request.params));});
 app.get('/api/docker/host/containers/:id/logs',async(request,reply)=>{
  await owner(request,reply);const targetId=target(request.params);
  const query=z.object({tail:z.coerce.number().int().min(1).max(1000).default(200)}).strict().safeParse(request.query);
  if(!query.success)throw new AppError('invalid_input','Docker log tail must be an integer between 1 and 1000',422);
  return docker.logs(targetId,query.data.tail);
 });
 app.post('/api/docker/host/containers/:id/actions',{bodyLimit:2048},async(request,reply)=>{await owner(request,reply,true);return docker.action(target(request.params),request.body);});
 app.post('/api/docker/host/prune/preview',{bodyLimit:2048},async(request,reply)=>{await owner(request,reply,true);return docker.prunePreview(request.body);});
 app.post('/api/docker/host/prune/apply',{bodyLimit:1048576},async(request,reply)=>{await owner(request,reply,true);return docker.pruneApply(request.body);});
 app.get('/api/docker/host/endpoints',async(request,reply)=>{await owner(request,reply);return docker.endpoints();});
 app.post('/api/docker/host/endpoints',{bodyLimit:262144},async(request,reply)=>{await owner(request,reply,true);return docker.addEndpoint(request.body);});
 app.post('/api/docker/host/endpoints/:id/test',{bodyLimit:1024},async(request,reply)=>{await owner(request,reply,true);return docker.testEndpoint(endpoint(request.params));});
 app.post('/api/docker/host/endpoints/:id/select',{bodyLimit:1024},async(request,reply)=>{await owner(request,reply,true);return docker.selectEndpoint(endpoint(request.params));});
 app.delete('/api/docker/host/endpoints/:id',async(request,reply)=>{await owner(request,reply,true);return docker.removeEndpoint(endpoint(request.params));});
}
