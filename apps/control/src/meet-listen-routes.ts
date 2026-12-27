import type {MeetQuestions} from './meet-questions.ts';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {meetOwner} from './meet-routes.ts';
import type {MeetListening} from './meet-listen.ts';

const Id=z.object({id:z.uuid()});
export function registerMeetListenRoutes(app:FastifyInstance,{auth,listening,questions}:{auth:Parameters<typeof meetOwner>[0];listening:MeetListening;questions:MeetQuestions}){
 const owner=meetOwner(auth);
 app.post('/api/meet/listen',async(request,reply)=>{
  const principal=await owner(request,true);reply.header('cache-control','no-store');return listening.start(principal.id,request.body);
 });
 app.post('/api/meet/listen/:id/ptt',{bodyLimit:520_000},async(request,reply)=>{
  const principal=await owner(request,true);reply.header('cache-control','no-store');return listening.pushToTalk(principal.id,Id.parse(request.params).id,request.body);
 });
 app.post('/api/meet/listen/:id/ask',async(request,reply)=>{
  const {id:ownerId}=await owner(request,true),{id}=Id.parse(request.params);
  const {question}=z.object({question:z.string().trim().min(1).max(2000)}).strict().parse(request.body);
  reply.header('cache-control','no-store');return questions.answer(ownerId,listening.current(ownerId,id),question);
 });
 app.post('/api/meet/listen/:id/heartbeat',async request=>listening.heartbeat((await owner(request,true)).id,Id.parse(request.params).id));
 app.post('/api/meet/listen/:id/stop',async request=>listening.stop((await owner(request,true)).id,Id.parse(request.params).id));
 app.post('/api/meet/listen/:id/chunk',{bodyLimit:1_120_000},async(request,reply)=>{
  const principal=await owner(request,true);reply.header('cache-control','no-store');return listening.chunk(principal.id,Id.parse(request.params).id,request.body);
 });
 app.addHook('preClose',async()=>{await listening.close();});
}
