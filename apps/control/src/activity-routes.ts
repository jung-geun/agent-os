import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import {ActivityExportQuery,ActivitySummaryQuery} from '@agent-os/contracts/personal-activity';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {ActivityService} from './activity.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';

/*
 * The 활동 app's routes. Every one is the owner's alone (agent-route-policy: 'deny'): reads need the owner session, changes the owner
 * CSRF token too; an agent credential, a delegated owner credential and a request made inside an agent run are refused, so raw
 * records never reach an agent. Agents get at most the summary of the `activity` tool (activity-tool.ts).
 *   GET    /api/activity/status    settings, collector state and permissions, storage, focus timer
 *   PUT    /api/activity/settings  change settings (partial)
 *   GET    /api/activity/summary   ?range=day|week&date=YYYY-MM-DD (local time)
 *   GET    /api/activity/export    ?format=json|csv[&from=ms&to=ms] as a download
 *   DELETE /api/activity/data      delete every record
 *   POST   /api/activity/focus     start a focus timer {minutes, label?}
 *   DELETE /api/activity/focus     stop it
 */
export const activityRoutes=[
 ['GET','/api/activity/status'],['PUT','/api/activity/settings'],['GET','/api/activity/summary'],['GET','/api/activity/export'],
 ['DELETE','/api/activity/data'],['POST','/api/activity/focus'],['DELETE','/api/activity/focus'],
] as const;

export function registerActivityRoutes(app:FastifyInstance,{activity,auth}:{activity:ActivityService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false):Promise<Principal>=>{
  const denied=()=>new AppError('forbidden','활동 기록은 소유자만 볼 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
  return principal;
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/activity/'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/activity/status',async request=>{await owner(request);return activity.status();});
 app.put('/api/activity/settings',{bodyLimit:256*1024},async request=>{await owner(request,true);await activity.updateSettings(request.body);return activity.status();});
 app.get('/api/activity/summary',async request=>{await owner(request);const query=ActivitySummaryQuery.parse(request.query);return activity.summary(query);});
 app.get('/api/activity/export',async(request,reply)=>{
  await owner(request);
  const query=ActivityExportQuery.parse(request.query);
  const file=await activity.export(query.format,query.from,query.to);
  return reply.header('content-type',file.contentType).header('content-disposition','attachment; filename="'+file.filename+'"').header('x-content-type-options','nosniff').send(file.body);
 });
 app.delete('/api/activity/data',async request=>{await owner(request,true);return activity.clear();});
 app.post('/api/activity/focus',async request=>{await owner(request,true);return activity.startFocus(request.body);});
 app.delete('/api/activity/focus',async request=>{await owner(request,true);return activity.stopFocus();});
}
