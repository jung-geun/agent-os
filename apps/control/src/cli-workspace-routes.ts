import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {HarnessId} from '@agent-os/contracts/workspace-projects';
import {localHostLabel} from './workspace-host.ts';
import type {WorkspaceProjectService} from './workspace-projects.ts';

/*
 * The workspace project spine for the terminal (docs/workspace-projects.md §6): which project a folder is, a project's conversations,
 * starting and resuming one, its channels. Owner CLI token on the loopback (`local`, cli-routes.ts); agents may not call these
 * (agent-route-policy.ts: deny). Bodies and answers are the schemas of packages/contracts/src/workspace-projects.ts.
 */
export interface CliWorkspaceDeps {local:(request:FastifyRequest)=>void;workspaces:WorkspaceProjectService;hostId:()=>Promise<string>}

const ProjectRef=z.object({id:z.string().trim().min(1).max(80)}),SessionRef=z.object({id:z.uuid()});
const Adopt=z.object({sessionId:z.uuid(),workspaceId:z.uuid().optional(),harness:HarnessId.optional()}).strict();
export function registerCliWorkspaceRoutes(app:FastifyInstance,{local,workspaces,hostId}:CliWorkspaceDeps){
 const owner={kind:'owner'} as const;
 // Control's own machine: a client on the same machine computes the same id (workspace-host.ts) and can tell when it is elsewhere.
 app.get('/api/cli/workspace/host',async request=>{local(request);return {hostId:await hostId(),hostLabel:localHostLabel()};});
 app.post('/api/cli/workspace/resolve',async request=>{local(request);return workspaces.resolve(request.body);});
 app.post('/api/cli/workspace/link',async request=>{local(request);return workspaces.link(request.body);});
 app.get('/api/cli/projects/:id/workspaces',async request=>{local(request);return {items:await workspaces.workspaces(ProjectRef.parse(request.params).id)};});
 app.get('/api/cli/projects/:id/sessions',async request=>{
  local(request);
  const {workspace}=z.object({workspace:z.uuid().optional()}).parse(request.query??{});
  return workspaces.sessions(ProjectRef.parse(request.params).id,owner,{workspaceId:workspace});
 });
 app.post('/api/cli/projects/:id/sessions',async(request,reply)=>{
  local(request);
  const opened=await workspaces.createSession(ProjectRef.parse(request.params).id,request.body??{});
  return reply.code(opened.created?201:200).send(opened);
 });
 app.post('/api/cli/projects/:id/sessions/adopt',async request=>{
  local(request);
  const input=Adopt.parse(request.body);
  return workspaces.adopt(ProjectRef.parse(request.params).id,input.sessionId,{workspaceId:input.workspaceId,harness:input.harness});
 });
 app.post('/api/cli/project-sessions/:id/resume',async request=>{local(request);return workspaces.resume(SessionRef.parse(request.params).id,request.body??{},owner);});
 app.post('/api/cli/project-sessions/:id/release',async request=>{local(request);return workspaces.release(SessionRef.parse(request.params).id);});
 app.get('/api/cli/projects/:id/channels',async request=>{local(request);return workspaces.groups(ProjectRef.parse(request.params).id);});
 app.post('/api/cli/projects/:id/channels',async(request,reply)=>{
  local(request);
  const {adoptExisting,...input}=z.object({adoptExisting:z.boolean().optional()}).loose().parse(request.body??{});
  return reply.code(201).send(await workspaces.authorize(ProjectRef.parse(request.params).id,input,{kind:'owner'},{adoptExisting:adoptExisting===true}));
 });
 app.delete('/api/cli/project-channels/:id',async request=>{local(request);return workspaces.revoke(SessionRef.parse(request.params).id,{kind:'owner'});});
}
