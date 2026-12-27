import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {projectImportLimits} from '@agent-os/contracts/project-import';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {createAuth} from './auth.ts';
import type {ProjectImportService} from './project-imports.ts';
import {requestHeaders} from './settings.ts';

/*
 * /api/project-imports (docs/project-import.md): a folder of the owner's own computer, sent by the browser.
 *  - POST /             start: the manifest (ProjectImportCreate)
 *  - GET  /:id          status;  GET /:id/files: what the server has of each file (where to go on)
 *  - POST /:id/files    parts of files (ProjectImportBatch)
 *  - POST /:id/commit   put the files in their place (ProjectImportCommit)
 *  - DELETE /:id        cancel
 * The owner's own session only; changes also need its CSRF token. Every row is `deny` in agent-route-policy.ts.
 */
const Id=z.object({id:z.uuid()});
type Auth=Pick<Awaited<ReturnType<typeof createAuth>>,'ownerPrincipal'|'requireOwnerMutation'>;

export function registerProjectImportRoutes(app:FastifyInstance,{imports,auth}:{imports:ProjectImportService;auth:Auth}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','폴더 올리기는 소유자만 할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 const id=(request:FastifyRequest)=>Id.parse(request.params).id;
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/project-imports'))reply.header('cache-control','no-store');return payload;});
 app.post('/api/project-imports',{bodyLimit:projectImportLimits.manifestBodyBytes},async(request,reply)=>{await owner(request,true);return reply.code(201).send(await imports.create(request.body));});
 app.get('/api/project-imports/:id',async request=>{await owner(request);return imports.status(id(request));});
 app.get('/api/project-imports/:id/files',async request=>{await owner(request);return imports.progress(id(request));});
 app.post('/api/project-imports/:id/files',{bodyLimit:projectImportLimits.batchBodyBytes},async request=>{await owner(request,true);return imports.receive(id(request),request.body);});
 app.post('/api/project-imports/:id/commit',async request=>{await owner(request,true);return imports.commit(id(request),request.body);});
 app.delete('/api/project-imports/:id',async request=>{await owner(request,true);return imports.cancel(id(request));});
}
