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

 // Object management (docker-host-manage.ts). Path parameters and bodies are validated by the manager before any engine call.
 const param=(params:unknown,key:string)=>params&&typeof params==='object'&&key in params?(params as Record<string,unknown>)[key]:undefined;
 app.post('/api/docker/host/containers',{bodyLimit:262144},async(request,reply)=>{await owner(request,reply,true);reply.code(202);return docker.manage.createContainer(request.body);});
 app.get('/api/docker/host/containers/:id/inspect',async(request,reply)=>{await owner(request,reply);return docker.manage.containerRaw(param(request.params,'id'));});
 app.post('/api/docker/host/containers/:id/remove',{bodyLimit:2048},async(request,reply)=>{await owner(request,reply,true);return docker.manage.removeContainer(param(request.params,'id'),request.body);});
 app.post('/api/docker/host/containers/:id/rename',{bodyLimit:2048},async(request,reply)=>{await owner(request,reply,true);return docker.manage.renameContainer(param(request.params,'id'),request.body);});
 app.post('/api/docker/host/containers/:id/recreate',{bodyLimit:2048},async(request,reply)=>{await owner(request,reply,true);reply.code(202);return docker.manage.recreateContainer(param(request.params,'id'),request.body);});
 app.post('/api/docker/host/images/pull',{bodyLimit:4096},async(request,reply)=>{await owner(request,reply,true);reply.code(202);return docker.manage.pullImage(request.body);});
 app.get('/api/docker/host/images/:id',async(request,reply)=>{await owner(request,reply);return docker.manage.imageDetail(param(request.params,'id'));});
 app.post('/api/docker/host/images/:id/remove',{bodyLimit:4096},async(request,reply)=>{await owner(request,reply,true);return docker.manage.removeImage(param(request.params,'id'),request.body);});
 app.post('/api/docker/host/images/:id/tag',{bodyLimit:4096},async(request,reply)=>{await owner(request,reply,true);return docker.manage.tagImage(param(request.params,'id'),request.body);});
 app.post('/api/docker/host/volumes',{bodyLimit:65536},async(request,reply)=>{await owner(request,reply,true);return docker.manage.createVolume(request.body);});
 app.get('/api/docker/host/volumes/:name',async(request,reply)=>{
  await owner(request,reply);const query=z.object({size:z.enum(['0','1']).optional()}).strict().safeParse(request.query);
  if(!query.success)throw new AppError('invalid_input','Only size=0|1 is accepted',422);
  return docker.manage.volumeDetail(param(request.params,'name'),query.data);
 });
 app.post('/api/docker/host/volumes/:name/remove',{bodyLimit:2048},async(request,reply)=>{await owner(request,reply,true);return docker.manage.removeVolume(param(request.params,'name'),request.body);});
 app.post('/api/docker/host/networks',{bodyLimit:65536},async(request,reply)=>{await owner(request,reply,true);return docker.manage.createNetwork(request.body);});
 app.get('/api/docker/host/networks/:id',async(request,reply)=>{await owner(request,reply);return docker.manage.networkDetail(param(request.params,'id'));});
 app.post('/api/docker/host/networks/:id/remove',{bodyLimit:2048},async(request,reply)=>{await owner(request,reply,true);return docker.manage.removeNetwork(param(request.params,'id'),request.body);});
 app.post('/api/docker/host/networks/:id/connect',{bodyLimit:2048},async(request,reply)=>{await owner(request,reply,true);return docker.manage.connectNetwork(param(request.params,'id'),request.body,true);});
 app.post('/api/docker/host/networks/:id/disconnect',{bodyLimit:2048},async(request,reply)=>{await owner(request,reply,true);return docker.manage.connectNetwork(param(request.params,'id'),request.body,false);});
 app.get('/api/docker/host/jobs',async(request,reply)=>{await owner(request,reply);return docker.manage.jobs();});
 app.get('/api/docker/host/jobs/:id',async(request,reply)=>{await owner(request,reply);return docker.manage.job(param(request.params,'id'));});
}
