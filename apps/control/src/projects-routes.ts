import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {ProjectService} from './projects.ts';
import {requestHeaders} from './settings.ts';

/*
 * The web 프로젝트 app (docs/orchestrators.md §6.3, step O1): list, create, detail, pause/resume/archive. The real owner session only:
 * agent credentials are refused here (agent-route-policy.ts `deny`), the agent uses its `project` tool. A project's conversation
 * itself is the ordinary /api/native-agent/sessions/:id/* (its session id is `sessionId`).
 */
const Id=z.object({id:z.string().trim().min(1).max(80)});
const owner={requester:{kind:'owner' as const},role:'owner' as const};

export function registerProjectRoutes(app:FastifyInstance,{projects,auth}:{projects:ProjectService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const only=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 프로젝트를 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/projects'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/projects',async request=>{await only(request);return projects.list();});
 app.post('/api/projects',async(request,reply)=>{await only(request,true);return reply.code(201).send(await projects.create(request.body,owner));});
 app.get('/api/projects/:id',async request=>{await only(request);return projects.detail(Id.parse(request.params).id);});
 app.post('/api/projects/:id/state',async request=>{await only(request,true);return projects.setState(Id.parse(request.params).id,request.body,owner);});
}
