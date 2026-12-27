import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {StorageApply,StorageRestore,StoragePreviewRequest,StorageWorktreesRequest} from '@agent-os/contracts/storage-clean';
import {currentAgentAuthority} from './agent-principal.ts';
import {requireLocalMaintenance} from './operator.ts';
import {requestHeaders} from './settings.ts';
import type {registerHousekeepingRoutes} from './housekeeping-routes.ts';
import type {StorageCleaner} from './storage-clean.ts';

type OwnerAuth=Parameters<typeof registerHousekeepingRoutes>[1]['auth'];
export function registerStorageCleanRoutes(app:FastifyInstance,{service,auth}:{service:StorageCleaner;auth:OwnerAuth}){
 const path='/api/housekeeping/storage';
 const owner=async(request:FastifyRequest,write=true)=>{
  const denied=()=>new AppError('forbidden','저장 공간 정리는 소유자 전용입니다.',403);
  if(currentAgentAuthority())throw denied();
  const headers=requestHeaders(request),principal=await(write?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.get(path,async(request,reply)=>{await owner(request,false);reply.header('cache-control','no-store');return service.view();});
 app.get(path+'/worktrees',async(request,reply)=>{await owner(request,false);reply.header('cache-control','no-store');return service.worktrees();});
 app.put(path+'/worktrees',{bodyLimit:1024},async request=>{await owner(request);return service.worktrees(StorageWorktreesRequest.parse(request.body).limit);});
 app.post(path+'/preview',{bodyLimit:8192},async(request,reply)=>{
  await owner(request);reply.header('cache-control','no-store');return service.preview(StoragePreviewRequest.parse(request.body??{}).areas);
 });
 app.post(path+'/apply',{bodyLimit:64*1024},async request=>{
  await owner(request);const {previewId,ids}=StorageApply.parse(request.body);return service.apply(previewId,ids,'owner');
 });
 app.post(path+'/cancel',async request=>{await owner(request);return {cancelled:service.cancel()};});
 app.post(path+'/restore',{bodyLimit:8192},async request=>{
  await owner(request);const {entry,item}=StorageRestore.parse(request.body);return service.restore(entry,item);
 });
 app.put(path+'/settings',{bodyLimit:8192},async request=>{await owner(request);return service.settings(request.body);});
}

export function registerStorageOperatorRoutes(app:FastifyInstance,{service,store,accepting}:{service:StorageCleaner;store:{get(name:string):Promise<string|undefined>};accepting:()=>boolean}){
 const guard=async(request:FastifyRequest)=>{
  if(currentAgentAuthority())throw new AppError('forbidden','Local maintenance authorization required',403);
  requireLocalMaintenance(request,await store.get('maintenance-token'));
 };
 app.post('/api/operator/storage/preview',{bodyLimit:8192},async(request,reply)=>{
  await guard(request);reply.header('cache-control','no-store');return service.preview(StoragePreviewRequest.parse(request.body??{}).areas);
 });
 app.post('/api/operator/storage/worktrees',{bodyLimit:1024},async(request,reply)=>{await guard(request);reply.header('cache-control','no-store');return service.worktrees();});
 app.post('/api/operator/storage/apply',{bodyLimit:64*1024},async request=>{
  await guard(request);if(!accepting())throw new AppError('busy','Control이 유지보수 중입니다.',409,true);
  const {previewId,ids}=StorageApply.parse(request.body);return service.apply(previewId,ids,'cli');
 });
}
