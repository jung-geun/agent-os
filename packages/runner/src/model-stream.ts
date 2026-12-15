import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {z} from 'zod';
import {AppError,type ModelStreamRequest,type ModelStreamEvent} from '@agent-os/contracts';
import type {JournalStore} from './storage.ts';

export const ModelRequestSchema=z.object({context:z.unknown(),options:z.object({maxTokens:z.number().int().positive().optional(),temperature:z.number().finite().optional(),reasoning:z.string().optional(),sessionId:z.string().optional()}).strict()}).strict();
export const ModelPacketSchema=z.object({requestId:z.uuid(),eventSeq:z.number().int().positive(),event:z.record(z.string(),z.unknown()).optional(),done:z.boolean().optional(),error:z.object({code:z.string(),message:z.string()}).optional()}).strict();
export type ModelPacket=z.infer<typeof ModelPacketSchema>;
const uncertain=()=>new AppError('operation_uncertain','Model transport was interrupted; the paid request will not be replayed',503);

/** One outstanding packet, acknowledged only when the harness consumes it. No prompt is journaled. */
export async function* workerModelStream(store:JournalStore,request:ModelStreamRequest,signal:AbortSignal):AsyncGenerator<ModelStreamEvent>{
 signal.throwIfAborted();ModelRequestSchema.parse(request);
 const requestId=randomUUID(),runId=store.value.active.runId,leaseEpoch=store.value.active.leaseEpoch;
 await store.update(j=>{if(j.active.state!=='running'||j.active.leaseEpoch!==leaseEpoch)throw new AppError('stale_execution_epoch','Model request lost its run authority',409);if((j.modelRequestIds?.length??0)>=j.command.input.limits.maxTurns)throw new AppError('budget_exceeded','Model turn budget is exhausted',422);(j.modelRequestIds??=[]).push(requestId);});
 const ws=new WebSocket('ws://127.0.0.1:8080/model',{headers:{authorization:'Bearer '+store.value.workerToken},maxPayload:4*1024*1024});
 let packet:ModelPacket|undefined,failure:unknown,closed=false,expected=1,wake:(()=>void)|undefined;
 const abort=()=>{failure=signal.reason instanceof Error?signal.reason:new DOMException('Model request cancelled','AbortError');ws.terminate();wake?.();};
 signal.addEventListener('abort',abort,{once:true});
 ws.on('error',()=>{failure??=uncertain();wake?.();});
 ws.on('close',()=>{closed=true;wake?.();});
 ws.on('message',bytes=>{try{const next=ModelPacketSchema.parse(JSON.parse(bytes.toString()));if(packet||next.requestId!==requestId||next.eventSeq!==expected++)throw uncertain();packet=next;wake?.();}catch(error){failure=error;ws.terminate();wake?.();}});
 ws.on('open',()=>{if(signal.aborted){abort();return;}ws.send(JSON.stringify({requestId,runId,leaseEpoch,...request}));});
 try{
  for(;;){
   if(failure)throw failure;
   if(!packet){if(closed)throw uncertain();const waiting=Promise.withResolvers<void>();wake=waiting.resolve;await waiting.promise;wake=undefined;continue;}
   const next=packet;packet=undefined;
   if(next.done||next.error){const sent=Promise.withResolvers<void>();ws.send(JSON.stringify({ack:next.eventSeq}),error=>error?sent.reject(uncertain()):sent.resolve());await sent.promise;if(next.error)throw new AppError(next.error.code,next.error.message,503);return;}
   if(!next.event||typeof next.event.type!=='string')throw uncertain();
   yield {...next.event,type:next.event.type};
   if(ws.readyState!==WebSocket.OPEN)throw uncertain();
   ws.send(JSON.stringify({ack:next.eventSeq}));
  }
 }finally{signal.removeEventListener('abort',abort);ws.close();}
}
