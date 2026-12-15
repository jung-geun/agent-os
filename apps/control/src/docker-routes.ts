import {Readable} from 'node:stream';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {DockerProxyService} from './docker-proxy.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {AppError} from '@agent-os/contracts';

// Owner-only surface spanning every tenant. Delegated agent credentials never reach it: agents use
// the proxy transport whose tenant is derived from the authenticated channel, never from a request body.
function ownerOnly(){if(currentAgentAuthority())throw new AppError('forbidden','Docker owner console is not available to agent credentials',403);}

const Tenant=z.object({kind:z.enum(['main','agent']),id:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),generation:z.union([z.string(),z.number().int().nonnegative()])}).strict();
export function registerDockerRoutes(app:FastifyInstance,{docker,auth}:{docker:DockerProxyService;auth:AuthService}){
 app.get('/api/docker',async(request,reply)=>{ownerOnly();await auth.ownerPrincipal(requestHeaders(request));reply.header('cache-control','no-store');return docker.overview();});
 app.post('/api/docker/action',async(request,reply)=>{
  ownerOnly();await auth.requireOwnerMutation(requestHeaders(request));
  const value=z.object({tenant:Tenant,kind:z.enum(['containers','images','volumes','networks']),id:z.string().min(1).max(256),action:z.enum(['start','stop','restart','remove','logs'])}).strict().parse(request.body);
  if(value.kind!=='containers'&&value.action!=='remove')return reply.code(422).send({error:{code:'invalid_input',message:'Only containers support this action'}});
  const path='/'+value.kind+'/'+encodeURIComponent(value.id)+(value.action==='remove'?'':value.action==='logs'?'/logs?stdout=1&stderr=1&tail=200&timestamps=1':'/'+value.action);
  const response=await docker.handle(value.tenant,Object.assign(Readable.from([]),{method:value.action==='logs'?'GET':value.action==='remove'?'DELETE':'POST',url:path,headers:{}}));
  const chunks:Buffer[]=[];let length=0;for await(const chunk of response.body){length+=chunk.length;if(length>2*1024*1024){response.body.destroy();return reply.code(413).send({error:{code:'docker_logs_limit',message:'Docker response exceeds 2 MiB'}});}chunks.push(Buffer.from(chunk));}
  const body=Buffer.concat(chunks);reply.header('cache-control','no-store');
  if(response.statusCode>=400){let message='Docker operation failed';try{message=JSON.parse(body.toString()).message??message;}catch{}return reply.code(response.statusCode).send({error:{code:'docker_operation_failed',message}});}
  if(value.action==='logs'){
   // Docker's non-TTY logs use an eight-byte multiplex framing header.
   let offset=0,text='';while(offset+8<=body.length&&body[offset]!<=2&&body[offset+1]===0&&body[offset+2]===0&&body[offset+3]===0){const size=body.readUInt32BE(offset+4);if(offset+8+size>body.length)break;text+=body.subarray(offset+8,offset+8+size).toString();offset+=8+size;}
   return {logs:offset===body.length?text:body.toString()};
  }
  return {ok:true};
 });
}
