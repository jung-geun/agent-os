import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {studioHasFrame,studioLimits,StudioListFilter} from '@agent-os/contracts/studio';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './request-headers.ts';
import {studioFrameHeaders,studioFrameHtml} from './studio-frame.ts';
import type {StudioStore} from './studio-store.ts';

/*
 * /api/studio/* (docs/artifacts.md): the owner's own session only, the CSRF token for every change, and deny-listed for every agent
 * principal in agent-route-policy.ts (agents use the artifact_* tools, studio-tools.ts). Content is answered as JSON, except by the frame
 * route, whose document can only run sandboxed (studio-frame.ts).
 */
const Id=z.object({id:z.uuid()});
const Version=z.coerce.number().int().min(1).max(studioLimits.versions);
const IdVersion=Id.extend({version:Version});
const flag=z.enum(['true','false','1','0']).transform(value=>value==='true'||value==='1');
const Query=z.object({search:z.string().optional(),kind:z.string().optional(),pinned:flag.optional(),archived:z.string().optional(),limit:z.coerce.number().optional(),offset:z.coerce.number().optional()}).strict();
/** A version may be 2 MB; its JSON text is longer (escaped quotes and line breaks). */
const contentBody={bodyLimit:4*studioLimits.versionBytes};
const owner={author:'owner' as const};

export function registerStudioRoutes(app:FastifyInstance,{studio,auth}:{studio:StudioStore;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}):void{
 const guard=async(request:FastifyRequest,reply:FastifyReply,mutation:boolean):Promise<Principal>=>{
  reply.header('cache-control','no-store');
  const denied=()=>new AppError('forbidden','아티팩트는 소유자 세션에서만 열 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated)throw denied();
  return principal;
 };
 app.get('/api/studio/artifacts',async(request,reply)=>{await guard(request,reply,false);return studio.list(StudioListFilter.parse(Query.parse(request.query??{})));});
 app.post('/api/studio/artifacts',contentBody,async(request,reply)=>{await guard(request,reply,true);return reply.code(201).send(await studio.create(request.body,owner));});
 app.get('/api/studio/artifacts/:id',async(request,reply)=>{await guard(request,reply,false);return studio.get(Id.parse(request.params).id);});
 app.patch('/api/studio/artifacts/:id',async(request,reply)=>{await guard(request,reply,true);return studio.patch(Id.parse(request.params).id,request.body);});
 app.delete('/api/studio/artifacts/:id',async(request,reply)=>{
  const by=await guard(request,reply,true),{confirm}=z.object({confirm:z.enum(['1','true']).optional()}).parse(request.query??{});
  return studio.delete(by,Id.parse(request.params).id,{confirm:confirm !== undefined});
 });
 app.post('/api/studio/artifacts/:id/opened',async(request,reply)=>{await guard(request,reply,true);return studio.opened(Id.parse(request.params).id);});
 app.post('/api/studio/artifacts/:id/versions',contentBody,async(request,reply)=>{await guard(request,reply,true);const saved=await studio.update(Id.parse(request.params).id,request.body,owner);return reply.code(saved.changed?201:200).send(saved);});
 app.get('/api/studio/artifacts/:id/versions/:version',async(request,reply)=>{await guard(request,reply,false);const {id,version}=IdVersion.parse(request.params);return (await studio.read(id,version)).content;});
 app.post('/api/studio/artifacts/:id/versions/:version/restore',async(request,reply)=>{await guard(request,reply,true);const {id,version}=IdVersion.parse(request.params),saved=await studio.restore(id,version,request.body,owner);return reply.code(saved.changed?201:200).send(saved);});
 app.get('/api/studio/artifacts/:id/frame',async(request,reply)=>{
  await guard(request,reply,false);
  const {version}=z.object({version:Version.optional()}).strict().parse(request.query??{}),{artifact,content}=await studio.read(Id.parse(request.params).id,version);
  if(!studioHasFrame(artifact.kind,content.entry))throw new AppError('invalid_input','이 종류의 아티팩트는 프레임으로 열지 않습니다.',422);
  return reply.headers(studioFrameHeaders).send(studioFrameHtml(content.files,content.entry));
 });
}
