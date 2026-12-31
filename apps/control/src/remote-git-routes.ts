import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {RemoteGitWorkspaces} from './remote-git-workspace.ts';
import {requestHeaders} from './settings.ts';

/*
 * 저장소를 프로젝트로 열기 (remote-git-workspace.ts, docs/git-sources.md): the 새 프로젝트 dialog's "GitHub·GitLab에서 열기", and a project's
 * branch, changed files and "PR 만들기". The real owner's session only: agents are refused here and by agent-route-policy.ts (deny), so an
 * agent makes a PR only the way it always could (exec under its permission mode, or its own tools). No answer carries a token.
 */
const CloneId=z.object({id:z.uuid()}),ProjectId=z.object({id:z.uuid()});
export function registerRemoteGitRoutes(app:FastifyInstance,{remoteGit,auth}:{remoteGit:RemoteGitWorkspaces;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 저장소를 열거나 PR을 만들 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onRequest',async(request,reply)=>{if(request.url.startsWith('/api/git-workspaces'))reply.header('cache-control','no-store');});
 // Before the server closes: a clone still going on ends and its half folder goes.
 app.addHook('preClose',async()=>{await remoteGit.close();});
 app.get('/api/git-workspaces/sources',async request=>{await owner(request);return remoteGit.sources(z.object({projectId:z.uuid().optional()}).strict().parse(request.query).projectId);});
 app.get('/api/git-workspaces/repositories',async request=>{await owner(request);return remoteGit.repositories(request.query);});
 app.get('/api/git-workspaces/branches',async request=>{await owner(request);return remoteGit.branches(request.query);});
 app.post('/api/git-workspaces/clones',{bodyLimit:4096},async(request,reply)=>{await owner(request,true);return reply.code(202).send(await remoteGit.startClone(request.body));});
 app.get('/api/git-workspaces/clones/:id',async request=>{await owner(request);return remoteGit.clone(CloneId.parse(request.params).id);});
 app.delete('/api/git-workspaces/clones/:id',async request=>{await owner(request,true);return remoteGit.cancelClone(CloneId.parse(request.params).id);});
 app.get('/api/projects/:id/git',async request=>{await owner(request);return remoteGit.project(ProjectId.parse(request.params).id);});
 app.get('/api/projects/:id/git/request',async request=>{await owner(request);return remoteGit.draft(ProjectId.parse(request.params).id,request.query);});
 app.post('/api/projects/:id/git/request',{bodyLimit:96*1024},async(request,reply)=>{await owner(request,true);return reply.code(201).send(await remoteGit.send(ProjectId.parse(request.params).id,request.body));});
}
