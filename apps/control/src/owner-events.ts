import type {FastifyInstance} from 'fastify';
import type {ServerResponse} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';

export function registerOwnerEventRoutes(app:FastifyInstance,{auth,db}:{auth:AuthService;db:Database}):void{
 const streams=new Set<ServerResponse>();
 app.addHook('preClose',async()=>{for(const stream of streams)stream.destroy();streams.clear();});
 app.get('/api/events',async(request,reply)=>{
  const headers=requestHeaders(request);await auth.ownerPrincipal(headers);
  const query=z.object({after:z.string().regex(/^[0-9]+$/).optional()}).parse(request.query);
  let cursor=String(request.headers['last-event-id']??query.after??'0');
  if(!/^[0-9]+$/.test(cursor))throw new AppError('invalid_input','Invalid event cursor');
  reply.hijack();reply.raw.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache','connection':'keep-alive','x-accel-buffering':'no'});
  streams.add(reply.raw);let stopped=false;reply.raw.once('close',()=>{stopped=true;streams.delete(reply.raw);});
  try{while(!stopped){
   const events=await db.sql`SELECT * FROM events WHERE seq>${cursor} ORDER BY seq LIMIT 200`;
   if(stopped)break;
   // A cookie authenticated at connect time is not authority for later batches.
   await auth.ownerPrincipal(headers);
   for(const event of events){
    if(stopped)break;
    const line='id: '+event.seq+'\ndata: '+JSON.stringify(event)+'\n\n';
    if(!reply.raw.write(line)){
     let drained=false,wake=Promise.withResolvers<void>();
     const done=()=>{drained=true;wake.resolve();};reply.raw.once('drain',done);reply.raw.once('close',done);
     try{while(!stopped&&!drained){
      const timer=setTimeout(()=>wake.resolve(),500);
      try{await wake.promise;}finally{clearTimeout(timer);}
      if(stopped)break;
      // A slow reader must neither retain revoked access nor resume a stale batch.
      await auth.ownerPrincipal(headers);wake=Promise.withResolvers<void>();
     }}finally{reply.raw.off('drain',done);reply.raw.off('close',done);}
    }
    cursor=String(event.seq);
   }
   if(!events.length)reply.raw.write(': keepalive\n\n');
   await delay(500);
  }}catch(error){
   if(error instanceof AppError&&(error.status===401||error.status===403))reply.raw.destroy();else throw error;
  }finally{if(!reply.raw.destroyed)reply.raw.end();}
 });
}
