import type {MessengerProjects} from './messenger-projects.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {ManagedProjectCreate,WebProjectCreate,ProjectDiscordLink,ProjectDiscordThread} from '@agent-os/contracts/projects';
import {ProjectTodoFilter} from '@agent-os/contracts/project-todos';
import type {WorkspaceProjectService} from './workspace-projects.ts';
import type {ProjectSidebarGroups} from './project-sidebar.ts';
import type {ProjectService} from './projects.ts';
import type {ProjectDiscordLinks} from './project-discord.ts';
import {requestHeaders} from './settings.ts';

/*
 * The web 프로젝트 app (docs/orchestrators.md §6.3, step O1): list, create, detail, pause/resume/archive. The real owner session only:
 * agent credentials are refused here (agent-route-policy.ts `deny`), the agent uses its `project` tool. A project's conversation
 * itself is the ordinary /api/native-agent/sessions/:id/* (its session id is `sessionId`).
 * Discord (§14): GET /api/projects/:id/discord (the connection, the channels to choose from), POST …/discord {channel} (the owner chooses
 * the one channel that is the main conversation, or `none`), POST …/discord/thread {sessionId} (opens a task conversation as its thread).
 * Steps O3/O4: GET /api/projects/:id carries the cost by model and conversation (`usage`); POST /api/projects/:id/check {minutes}
 * sets the project's own periodic check interval (0: off, null: projects.checkMinutes).
 * Report routes: POST /api/projects/:id/report-route {route} sets the default report route of its automations and notices
 * (discord:<guild>/<channel>[/<thread>], telegram:<chat>, slack:<channel>; null or "dm": the managers' DM), checked on Discord first.
 * Project TODOs (project-todos.ts): GET /api/projects/:id/todos?filter= (the board), POST /api/projects/:id/todos {title, detail?,
 * priority?} (the owner adds), GET /api/projects/:id/todos/:todo (one item and its history), POST /api/projects/:id/todos/:todo (change,
 * close, reopen, reassign, comment: ProjectTodoChange); GET /api/projects/session/:sessionId/todos: the board of the project a chat
 * conversation belongs to (the chat side panel's 프로젝트 TODO tab; project null for any other conversation).
 */
const Id=z.object({id:z.string().trim().min(1).max(80)});
const TodoId=z.object({id:z.string().trim().min(1).max(80),todo:z.string().trim().min(1).max(80)});
const SessionId=z.object({sessionId:z.uuid()});
const Filter=z.object({filter:ProjectTodoFilter.optional()});
const owner={requester:{kind:'owner' as const},role:'owner' as const};

export function registerProjectRoutes(app:FastifyInstance,{projects,auth,discord,sidebar,workspaces,messenger}:{messenger?:MessengerProjects;workspaces?:WorkspaceProjectService;sidebar?:ProjectSidebarGroups;projects:ProjectService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;discord?:ProjectDiscordLinks}){
 const only=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 프로젝트를 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/projects'))reply.header('cache-control','no-store');return payload;});
 if(sidebar)app.put('/api/projects/sidebar/order',async request=>{await only(request,true);return sidebar.reorder(request.body);});
 if(sidebar)app.put('/api/projects/sidebar/sessions/:sessionId',async request=>{
  await only(request,true);return sidebar.move(SessionId.parse(request.params).sessionId,request.body);
 });
 if(workspaces){
  app.post('/api/projects/sidebar/resolve',async request=>{await only(request,true);return workspaces.resolveWeb(request.body);});
  app.post('/api/projects/:id/sidebar/sessions',async(request,reply)=>{
   await only(request,true);const opened=await workspaces.createWebSession(Id.parse(request.params).id,request.body);
   return reply.code(opened.created?201:200).send(opened);
  });
 }
 if(messenger){
  app.get('/api/projects/messenger',async request=>{await only(request);return messenger.list();});
  app.post('/api/projects/messenger/approve',async request=>{await only(request,true);return messenger.approve(z.object({version:z.string().regex(/^[0-9a-f]{64}$/)}).strict().parse(request.body).version);});
  app.post('/api/projects/messenger/undo',async request=>{await only(request,true);return messenger.undo();});
  app.post('/api/projects/messenger/link',async request=>{
   await only(request,true);const {key,projectId}=z.object({key:z.string().max(170),projectId:z.uuid()}).strict().parse(request.body);
   return messenger.resolveConflict(key,projectId);
  });
  app.put('/api/projects/messenger/channel',async request=>{
   await only(request,true);const {key,optedOut}=z.object({key:z.string().max(170),optedOut:z.boolean()}).strict().parse(request.body);
   return messenger.optOut(key,optedOut);
  });
 }
 app.post('/api/projects/session/:sessionId',async(request,reply)=>{
  await only(request,true);
  const {sessionId}=SessionId.parse(request.params);
  // Only the name is needed here; the existing session keeps its runtime context and channel.
  const value=ManagedProjectCreate.pick({name:true}).parse(request.body);
  return reply.code(201).send(await projects.createManaged(value,owner,sessionId));
 });
 app.get('/api/projects',async request=>{await only(request);return projects.list();});
 app.post('/api/projects',async(request,reply)=>{
  await only(request,true);
  const {workDir,...value}=WebProjectCreate.parse(request.body);
  return reply.code(201).send(!workDir?await projects.createManaged(value,owner):await projects.create({...value,workDir},owner));
 });
 app.get('/api/projects/:id/run-settings',async request=>{await only(request);return projects.runSettings(Id.parse(request.params).id);});
 app.put('/api/projects/:id/run-settings',async request=>{await only(request,true);return projects.setRunSettings(Id.parse(request.params).id,request.body);});
 app.get('/api/projects/:id',async request=>{await only(request);return projects.detail(Id.parse(request.params).id);});
 app.post('/api/projects/:id/state',async request=>{await only(request,true);return projects.setState(Id.parse(request.params).id,request.body,owner);});
 app.post('/api/projects/:id/check',async request=>{await only(request,true);const project=await projects.setCheck(Id.parse(request.params).id,request.body,owner);return {project,check:await projects.checkOf(project.id)};});
 app.post('/api/projects/:id/report-route',async request=>{await only(request,true);return {project:await projects.setReportRoute(Id.parse(request.params).id,request.body,owner)};});
 app.get('/api/projects/:id/todos',async request=>{await only(request);return projects.todos.list(Id.parse(request.params).id,Filter.parse(request.query??{}).filter??'open');});
 app.post('/api/projects/:id/todos',async(request,reply)=>{await only(request,true);return reply.code(201).send(await projects.todos.ownerAdd(Id.parse(request.params).id,request.body));});
 app.get('/api/projects/:id/todos/:todo',async request=>{await only(request);const {id,todo}=TodoId.parse(request.params);return projects.todos.detail(id,todo);});
 app.post('/api/projects/:id/todos/:todo',async request=>{await only(request,true);const {id,todo}=TodoId.parse(request.params);return projects.todos.ownerChange(id,todo,request.body);});
 app.get('/api/projects/session/:sessionId/todos',async request=>{await only(request);return projects.todos.forSession(SessionId.parse(request.params).sessionId,Filter.parse(request.query??{}).filter??'open');});
 const links=()=>{if(!discord)throw new AppError('not_found','Discord 연동이 없습니다.',404);return discord;};
 app.get('/api/projects/:id/discord',async request=>{await only(request);return links().view(Id.parse(request.params).id);});
 app.post('/api/projects/:id/discord',async request=>{
  await only(request,true);
  const result=await links().link(Id.parse(request.params).id,ProjectDiscordLink.parse(request.body).channel,owner);
  return {project:result.project,message:result.text};
 });
 app.post('/api/projects/:id/discord/thread',async(request,reply)=>{
  await only(request,true);
  const opened=await links().openThread(Id.parse(request.params).id,ProjectDiscordThread.parse(request.body).sessionId,owner);
  return reply.code(opened.created?201:200).send(opened);
 });
}
