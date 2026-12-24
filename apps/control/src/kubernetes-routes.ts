import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import type {KubernetesService} from './kubernetes.ts';

/** The handlers behind both owner surfaces (web session and the owner CLI token). `guard` must refuse everyone but the owner. */
export function registerKubernetesEndpoints(app:FastifyInstance,base:string,kubernetes:KubernetesService,guard:(request:FastifyRequest,reply:FastifyReply,mutation:boolean)=>unknown){
 app.get(base+'/contexts',async(request,reply)=>{await guard(request,reply,false);return kubernetes.contexts();});
 app.get(base+'/status',async(request,reply)=>{await guard(request,reply,false);return kubernetes.snapshot(request.query,{observe:true});});
 app.get(base+'/logs',async(request,reply)=>{await guard(request,reply,false);return kubernetes.logs(request.query);});
 app.get(base+'/proposals',async(request,reply)=>{await guard(request,reply,false);return {items:kubernetes.listProposals()};});
 app.post(base+'/proposals',{bodyLimit:2048},async(request,reply)=>{await guard(request,reply,true);return kubernetes.propose(request.body,'owner');});
 app.post(base+'/apply',{bodyLimit:2048},async(request,reply)=>{await guard(request,reply,true);return kubernetes.apply(request.body);});
}

/** Owner web console only, like the host Docker console: agent credentials and delegated owner projections are refused. */
export function registerKubernetesRoutes(app:FastifyInstance,{kubernetes,auth}:{kubernetes:KubernetesService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 registerKubernetesEndpoints(app,'/api/kubernetes',kubernetes,async(request,reply,mutation)=>{
  if(currentAgentAuthority())throw new AppError('forbidden','The Kubernetes console is not available to agent credentials',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','Delegated owner projections cannot use the Kubernetes console',403);
  reply.header('cache-control','no-store');
 });
}
