import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {ProjectCreate,ProjectDiscordLink} from '@agent-os/contracts/projects';
import type {ProjectService} from './projects.ts';
import type {ProjectDiscordLinks} from './project-discord.ts';
import {requestHeaders} from './settings.ts';

/*
 * The web 프로젝트 app (docs/orchestrators.md §6.3, step O1): list, create, detail, pause/resume/archive. The real owner session only:
 * agent credentials are refused here (agent-route-policy.ts `deny`), the agent uses its `project` tool. A project's conversation
 * itself is the ordinary /api/native-agent/sessions/:id/* (its session id is `sessionId`).
 * Step O5: POST /api/projects/:id/discord {channel} links its Discord text channel (an id, `new`, or `none`), and a new project may name
 * one (`discordChannel`); the project is made either way and a failed link is said in `discordError`.
 * Steps O3/O4: GET /api/projects/:id carries the cost by model and conversation (`usage`); POST /api/projects/:id/check {minutes}
 * sets the project's own periodic check interval (0: off, null: projects.checkMinutes).
 * Report routes: POST /api/projects/:id/report-route {route} sets the default report route of its automations and notices
 * (discord:<guild>/<channel>[/<thread>], telegram:<chat>, slack:<channel>; null or "dm": the managers' DM), checked on Discord first.
 */
const Id=z.object({id:z.string().trim().min(1).max(80)});
const owner={requester:{kind:'owner' as const},role:'owner' as const};

export function registerProjectRoutes(app:FastifyInstance,{projects,auth,discord}:{projects:ProjectService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;discord?:ProjectDiscordLinks}){
 const only=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 프로젝트를 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/projects'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/projects',async request=>{await only(request);return projects.list();});
 app.post('/api/projects',async(request,reply)=>{
  await only(request,true);
  const channel=ProjectCreate.parse(request.body).discordChannel;
  const project=await projects.create(request.body,owner);
  if(!channel||channel==='none')return reply.code(201).send(project);
  try{
   if(!discord)throw new AppError('service_unavailable','Discord 연동이 없습니다.',503);
   return reply.code(201).send((await discord.link(project.id,channel,owner)).project);
  }catch(error){return reply.code(201).send({...project,discordError:error instanceof Error?error.message:String(error)});}
 });
 app.get('/api/projects/:id',async request=>{await only(request);return projects.detail(Id.parse(request.params).id);});
 app.post('/api/projects/:id/state',async request=>{await only(request,true);return projects.setState(Id.parse(request.params).id,request.body,owner);});
 app.post('/api/projects/:id/check',async request=>{await only(request,true);const project=await projects.setCheck(Id.parse(request.params).id,request.body,owner);return {project,check:await projects.checkOf(project.id)};});
 app.post('/api/projects/:id/report-route',async request=>{await only(request,true);return {project:await projects.setReportRoute(Id.parse(request.params).id,request.body,owner)};});
 app.post('/api/projects/:id/discord',async request=>{
  await only(request,true);
  if(!discord)throw new AppError('service_unavailable','Discord 연동이 없습니다.',503);
  const {channel}=ProjectDiscordLink.parse(request.body);
  const result=await discord.link(Id.parse(request.params).id,channel,owner);
  return {project:result.project,message:result.text};
 });
}
