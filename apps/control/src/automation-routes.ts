import {AutomationApprovalId} from '@agent-os/contracts/automation-approval';
import type {NativeAgentService} from './native-agent.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {AutomationService} from './automation.ts';
import {requestHeaders} from './settings.ts';

const Id=z.object({id:z.uuid()});

/** Owner-only automation management (agent-route-policy: 'deny'). Agents manage automations through their own tools instead. */
export function registerAutomationRoutes(app:FastifyInstance,{automations,auth,agent}:{automations:AutomationService;agent?:Pick<NativeAgentService,'decideAutomationApproval'>&Partial<Pick<NativeAgentService,'automationsAskedIn'>>;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 자동화를 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/automations'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/automations',async request=>{
  await owner(request);
  const {history,destinations,session}=z.object({history:z.enum(['1']).optional(),destinations:z.enum(['1']).optional(),session:z.uuid().optional()}).parse(request.query??{});
  return {...automations.list(),approvals:automations.pendingApprovals().map(item=>item.card),...history?{history:automations.recentHistory().items}:{},...destinations?{destinations:await automations.destinationList()}:{},...session?{madeHere:automations.madeIn(session,await agent?.automationsAskedIn?.(session)??[])}:{} };
 });
 app.post('/api/automations',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await automations.create(request.body,'owner'));});
 app.post('/api/automations/approvals/:id',async(request,reply)=>{
  await owner(request,true);
  const {id}=z.object({id:AutomationApprovalId}).parse(request.params);
  const out=agent?await agent.decideAutomationApproval(id,request.body,{kind:'owner'}):await automations.decideApproval(id,request.body,'owner');
  if(out.completion){
   // A slow test keeps running; its completion is posted on the conversation card.
   const timeout=AbortSignal.timeout(3_000);
   return await new Promise<{message:string;waiting:boolean}>((resolve,reject)=>{
    const onTimeout=()=>resolve(out.result);timeout.addEventListener('abort',onTimeout,{once:true});
    void out.completion!.then(message=>resolve({message,waiting:true}),reject).finally(()=>timeout.removeEventListener('abort',onTimeout));
   });
  }
  return reply.send(out.result);
 });
 app.post('/api/automations/preview',async request=>{await owner(request);return automations.preview(request.body);});
 app.patch('/api/automations/:id',async request=>{await owner(request,true);return automations.update(Id.parse(request.params).id,request.body,'owner');});
 app.delete('/api/automations/:id',async request=>{await owner(request,true);return automations.remove(Id.parse(request.params).id);});
 app.delete('/api/automations/:id/deferred',async request=>{await owner(request,true);return automations.cancelDeferred(Id.parse(request.params).id);});
 app.post('/api/automations/:id/run',async(request,reply)=>{await owner(request,true);return reply.code(202).send(await automations.runNow(Id.parse(request.params).id));});
 app.post('/api/automations/:id/webhook-secret',async(request,reply)=>{await owner(request,true);reply.header('cache-control','no-store');return reply.code(201).send(await automations.rotateSecret(Id.parse(request.params).id));});
 app.get('/api/automations/:id/history',async request=>{await owner(request);return automations.historyOf(Id.parse(request.params).id);});
}
