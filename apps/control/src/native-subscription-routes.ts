import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import {z} from 'zod';
import type {AgentService} from './agents.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';

const AgentId=z.object({id:z.uuid()}).strict();
const Empty=z.object({}).strict();
const Flow=z.object({flowId:z.uuid()}).strict();
const Input=Flow.extend({text:z.string().min(1).max(4096).refine(text=>!/[\r\n\u0000]/.test(text))});
const Model=z.object({model:z.string().min(1).max(256),expectedProfileVersion:z.number().int().positive()}).strict();

export function registerNativeSubscriptionRoutes(app:FastifyInstance,{agents,auth}:{agents:Pick<AgentService,'nativeSubscription'|'nativeSubscriptionModel'>;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}):void{
 const privateRoute={logLevel:'silent' as const,bodyLimit:16384,onRequest:async(_request:FastifyRequest,reply:FastifyReply)=>{reply.header('cache-control','no-store');reply.header('referrer-policy','no-referrer');}};
 app.get('/api/agents/:id/subscription',privateRoute,async request=>{
  const owner=await auth.ownerPrincipal(requestHeaders(request)),{id}=AgentId.parse(request.params);
  return agents.nativeSubscription(owner,id,'status');
 });
 app.get('/api/agents/:id/subscription/models',privateRoute,async request=>{
  const owner=await auth.ownerPrincipal(requestHeaders(request)),{id}=AgentId.parse(request.params);
  return agents.nativeSubscription(owner,id,'models');
 });
 for(const operation of ['start','logout'] as const)app.post('/api/agents/:id/subscription/'+operation,privateRoute,async request=>{
  const owner=await auth.requireOwnerMutation(requestHeaders(request)),{id}=AgentId.parse(request.params);Empty.parse(request.body??{});
  return agents.nativeSubscription(owner,id,operation);
 });
 app.post('/api/agents/:id/subscription/input',privateRoute,async request=>{
  const owner=await auth.requireOwnerMutation(requestHeaders(request)),{id}=AgentId.parse(request.params);
  return agents.nativeSubscription(owner,id,'input',Input.parse(request.body));
 });
 app.post('/api/agents/:id/subscription/cancel',privateRoute,async request=>{
  const owner=await auth.requireOwnerMutation(requestHeaders(request)),{id}=AgentId.parse(request.params);
  return agents.nativeSubscription(owner,id,'cancel',Flow.parse(request.body));
 });
 app.post('/api/agents/:id/subscription/model',privateRoute,async request=>{
  const owner=await auth.requireOwnerMutation(requestHeaders(request)),{id}=AgentId.parse(request.params);
  return agents.nativeSubscriptionModel(owner,id,Model.parse(request.body));
 });
}
