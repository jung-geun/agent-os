import type {MeetCalendar} from './meet-calendar.ts';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {meetOwner} from './meet-routes.ts';
import type {MeetRetention} from './meet-retention.ts';
import type {MeetMinutes} from './meet-minutes.ts';

const Id=z.object({id:z.uuid()});
export function registerMeetHistoryRoutes(app:FastifyInstance,{auth,history,minutes,calendar}:{auth:Parameters<typeof meetOwner>[0];history:MeetRetention;minutes:MeetMinutes;calendar:MeetCalendar}){
 const owner=meetOwner(auth);
 app.get('/api/meet/history',async(request,reply)=>{const user=await owner(request);reply.header('cache-control','no-store');return history.list(user.id);});
 app.put('/api/meet/history/settings',async request=>history.change((await owner(request,true)).id,z.object({days:z.number()}).strict().parse(request.body).days));
 app.get('/api/meet/history/:id',async(request,reply)=>{
  const user=await owner(request),item=await history.get(user.id,Id.parse(request.params).id);reply.header('cache-control','no-store');
  const {id,title,startedAt,stoppedAt,lines}=item;return {id,title,startedAt,stoppedAt,lines};
 });
 app.delete('/api/meet/history/:id',async request=>history.delete((await owner(request,true)).id,Id.parse(request.params).id));
 app.post('/api/meet/history/:id/minutes',async(request,reply)=>{
  const user=await owner(request,true),item=await history.get(user.id,Id.parse(request.params).id);
  reply.header('cache-control','no-store');return minutes.create(user.id,item,await calendar.participants(item));
 });
}
