import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {arenaDecision,type ArenaSettingsView} from '@agent-os/contracts/model-arena';
import {requireOwner} from '@agent-os/contracts/security';
import {z} from 'zod';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {ArenaRecorder} from './model-arena-record.ts';
import type {ModelArena} from './model-arena.ts';
import {requestHeaders} from './settings.ts';

const root='/api/model-arena';
export function registerModelArenaRoutes(app:FastifyInstance,{arena,recorder,auth}:{arena:Pick<ModelArena,'view'|'decide'|'setEnabled'>;recorder:Pick<ArenaRecorder,'cells'> & Partial<Pick<ArenaRecorder,'stats'>>;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','웹에서는 소유자만 Arena 설정을 열 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await (mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.get(root,async(request,reply):Promise<ArenaSettingsView>=>{reply.header('cache-control','no-store');await owner(request);const [stats,cells]=await Promise.all([recorder.stats?.()??[],recorder.cells()]);return {...await arena.view(stats),cells};});
 app.put(root,{bodyLimit:1024},async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,true);const {enabled}=z.object({enabled:z.boolean()}).strict().parse(request.body);await arena.setEnabled(enabled);return {enabled};});
 app.post(`${root}/proposals/:id`,{bodyLimit:262144},async(request,reply)=>{reply.header('cache-control','no-store');await owner(request,true);const {id}=z.object({id:z.uuid()}).parse(request.params);return arena.decide(id,arenaDecision.parse(request.body),'owner');});
}
