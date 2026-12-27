import {requireOwner} from '@agent-os/contracts/security';
import {AppError} from '@agent-os/contracts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './request-headers.ts';
import type {MeetCalendar} from './meet-calendar.ts';

export function meetOwner(auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>){
 return async(request:FastifyRequest,write=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 Google Meet을 사용할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const headers=requestHeaders(request);
  const principal=await (write?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
  return principal;
 };
}
const Id=z.object({id:z.string().uuid()});
export function registerMeetRoutes(app:FastifyInstance,{auth,calendar}:{auth:Parameters<typeof meetOwner>[0];calendar:MeetCalendar}){
 const owner=meetOwner(auth);
 app.get('/api/meet/calendar',async(request,reply)=>{await owner(request);reply.header('cache-control','no-store');return calendar.list();});
 app.post('/api/meet/calendar',async(request,reply)=>{const principal=await owner(request,true);return reply.code(202).send(await calendar.request(principal.id,request.body));});
 app.get('/api/meet/calendar/:id',async(request,reply)=>{const principal=await owner(request);reply.header('cache-control','no-store');return calendar.status(principal.id,Id.parse(request.params).id);});
 app.addHook('preClose',async()=>{calendar.close();});
}
