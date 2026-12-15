import type {FastifyInstance} from 'fastify';
import type {AuthService} from './auth.ts';
import type {ShellScreenService} from './shell-screen.ts';
import {requestHeaders} from './settings.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {AppError} from '@agent-os/contracts';

/** These routes are also deny-listed centrally for every delegated principal. */
export function registerShellScreenRoutes(app:FastifyInstance,{screen,auth}:{screen:ShellScreenService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const ownerOnly=()=>{if(currentAgentAuthority())throw new AppError('forbidden','A real owner session is required',403);};
 app.get('/api/shell/screen',async(request,reply)=>{
  reply.header('cache-control','no-store');
  ownerOnly();
  await auth.ownerPrincipal(requestHeaders(request));
  return screen.monitor();
 });
 app.post('/api/shell/screen/control',async(request,reply)=>{
  reply.header('cache-control','no-store');
  ownerOnly();
  await auth.requireOwnerMutation(requestHeaders(request));
  return screen.ownerControl(request.body);
 });
 app.post('/api/shell/screen/viewer',async(request,reply)=>{
  reply.header('cache-control','no-store');ownerOnly();
  const owner=await auth.requireOwnerMutation(requestHeaders(request));
  return screen.viewer(owner.id,request.body);
 });
 app.delete('/api/shell/screen/viewer',async(request,reply)=>{
  reply.header('cache-control','no-store');ownerOnly();
  const owner=await auth.requireOwnerMutation(requestHeaders(request));
  return screen.removeViewer(owner.id,request.body);
 });
}
