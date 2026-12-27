import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import type {MeetCalendar} from './meet-calendar.ts';

export function registerMeetCliRoutes(app:FastifyInstance,local:(request:FastifyRequest)=>void,calendar:MeetCalendar){
 const owner='local-cli',id=z.object({id:z.uuid()});
 app.get('/api/cli/meet/calendar',async request=>{local(request);return calendar.list();});
 app.post('/api/cli/meet/calendar',async(request,reply)=>{local(request);return reply.code(202).send(await calendar.request(owner,request.body));});
 app.get('/api/cli/meet/calendar/:id',async request=>{local(request);return calendar.status(owner,id.parse(request.params).id);});
}
