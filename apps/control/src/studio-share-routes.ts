import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {studioSharingLockedMessage,type StudioSharingState} from '@agent-os/contracts/studio-share';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './request-headers.ts';
import type {StudioShares} from './studio-shares.ts';

/*
 * The owner's side of sharing (docs/artifacts.md "Sharing"): shares of one artifact, viewer accounts and the access log. The owner's own
 * session only, the CSRF token for every change, and deny-listed for every agent principal in agent-route-policy.ts. No agent tool creates,
 * changes or lists shares. The viewers' own routes are in studio-viewer-routes.ts.
 */
const Id=z.object({id:z.uuid()});
export interface OwnerAuth {ownerPrincipal(headers:Headers):Promise<Principal>;requireOwnerMutation(headers:Headers):Promise<Principal>}

export function registerStudioShareRoutes(app:FastifyInstance,{shares,auth,publicOrigin}:{shares:StudioShares;auth:OwnerAuth;/** The console's public address (remote-access.ts), or null. */publicOrigin:()=>string|null}):void{
 const guard=async(request:FastifyRequest,reply:FastifyReply,mutation:boolean):Promise<void>=>{
  reply.header('cache-control','no-store');
  const denied=()=>new AppError('forbidden','아티팩트 공유는 소유자 세션에서만 다룰 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated)throw denied();
 };
 const id=(request:FastifyRequest)=>Id.parse(request.params).id;
 app.get('/api/studio/sharing',async(request,reply):Promise<StudioSharingState>=>{await guard(request,reply,false);return {open:shares.open,reason:shares.open?null:studioSharingLockedMessage,publicOrigin:publicOrigin(),viewers:await shares.viewers()};});
 app.get('/api/studio/sharing/log',async(request,reply)=>{await guard(request,reply,false);const {artifact}=z.object({artifact:z.uuid().optional()}).strict().parse(request.query??{});return {items:await shares.log(artifact??null)};});
 app.post('/api/studio/viewers',async(request,reply)=>{await guard(request,reply,true);return reply.code(201).send(await shares.createViewer(request.body));});
 app.patch('/api/studio/viewers/:id',async(request,reply)=>{await guard(request,reply,true);return shares.patchViewer(id(request),request.body);});
 app.delete('/api/studio/viewers/:id',async(request,reply)=>{await guard(request,reply,true);return shares.deleteViewer(id(request));});
 app.post('/api/studio/viewers/:id/invite',async(request,reply)=>{await guard(request,reply,true);return reply.code(201).send(await shares.reinvite(id(request)));});
 app.post('/api/studio/viewers/:id/sign-out',async(request,reply)=>{await guard(request,reply,true);return shares.signOutViewer(id(request));});
 app.get('/api/studio/artifacts/:id/share',async(request,reply)=>{await guard(request,reply,false);return {share:await shares.share(id(request))};});
 app.put('/api/studio/artifacts/:id/share',async(request,reply)=>{await guard(request,reply,true);return {share:await shares.setShare(id(request),request.body)};});
 app.delete('/api/studio/artifacts/:id/share',async(request,reply)=>{await guard(request,reply,true);return shares.revoke(id(request));});
}
