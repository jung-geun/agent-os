import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import {FsListQuery,FsPathInput,FsScanInput,FsScanQuery} from '@agent-os/contracts/disk-explorer';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {registerActivityRoutes} from './activity-routes.ts';
import type {DiskExplorer} from './disk-explorer.ts';
import {requestHeaders} from './settings.ts';

/*
 * 파일 탐색기 · 디스크 탐색기 routes (docs/disk-explorer.md, contracts disk-explorer.ts). Every one is the owner's alone
 * (agent-route-policy 'deny'): reads need the owner session, changes the owner CSRF token too; an agent principal, a delegated owner
 * token and a request made inside an agent run are refused. Agents use exec for files.
 */
export const diskExplorerRoutes=[
 ['GET','/api/fs/places'],['GET','/api/fs/list'],['GET','/api/fs/preview'],['GET','/api/fs/raw'],
 ['POST','/api/fs/scan'],['GET','/api/fs/scan/:id'],['DELETE','/api/fs/scan/:id'],['POST','/api/fs/trash'],['POST','/api/fs/reveal'],
] as const;

type OwnerAuth=Parameters<typeof registerActivityRoutes>[1]['auth'];

export function registerDiskExplorerRoutes(app:FastifyInstance,{explorer,auth,implementation}:{explorer:DiskExplorer;implementation?:()=>Promise<'ts'|'rust'>;auth:OwnerAuth}){
 const owner=async(request:FastifyRequest,mutation=false):Promise<Principal>=>{
  const denied=()=>new AppError('forbidden','파일·디스크 탐색기는 소유자만 쓸 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
  return principal;
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/fs/')&&!request.url.startsWith('/api/fs/raw'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/fs/places',async request=>{await owner(request);return explorer.places();});
 app.get('/api/fs/list',async request=>{
  await owner(request);
  const query=FsListQuery.parse(request.query);
  return explorer.list(query.path,{hidden:query.hidden==='1',...query.sort?{sort:query.sort}:{},...query.order?{order:query.order}:{}});
 });
 app.get('/api/fs/preview',async request=>{await owner(request);const query=FsListQuery.parse(request.query);return explorer.preview(query.path);});
 app.get('/api/fs/raw',async(request,reply)=>{
  await owner(request);
  const query=FsListQuery.parse(request.query);
  const file=await explorer.raw(query.path);
  // An SVG opened on its own must not run as a page of this origin: sandboxed, no scripts, never sniffed as something else.
  return reply.header('content-type',file.type).header('x-content-type-options','nosniff').header('content-security-policy',"default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox")
   .header('cache-control','private, max-age=60').send(file.body);
 });
 app.post('/api/fs/scan',async request=>{
  await owner(request,true);
  const input=FsScanInput.parse(request.body);
  const {real}=await explorer.readable(input.path);
  return explorer.scans.start(real,input.force??false,await implementation?.());
 });
 app.get<{Params:{id:string}}>('/api/fs/scan/:id',async request=>{
  await owner(request);
  const query=FsScanQuery.parse(request.query),scan=explorer.scans.get(request.params.id);
  return scan.snapshot(query.path?explorer.absolute(query.path):undefined,query.big??50);
 });
 app.delete<{Params:{id:string}}>('/api/fs/scan/:id',async request=>{await owner(request,true);return explorer.scans.cancel(request.params.id);});
 app.post('/api/fs/trash',async request=>{await owner(request,true);const input=FsPathInput.parse(request.body);return explorer.trash(input.path);});
 app.post('/api/fs/reveal',async request=>{await owner(request,true);const input=FsPathInput.parse(request.body);return explorer.reveal(input.path);});
}
