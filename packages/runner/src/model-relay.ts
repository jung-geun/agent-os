import {WebSocket} from 'ws';
import {AppError,type RunnerFrame} from '@agent-os/contracts';
import {ModelPacketSchema} from './model-stream.ts';

type Relay={local:WebSocket;control:WebSocket;runId:string;epoch:number;nextSeq:number;pending?:{seq:number;resolve:()=>void;reject:(error:unknown)=>void;timer:NodeJS.Timeout}};
/** Ephemeral stop-and-wait relay. Losing either endpoint irrevocably ends its model request. */
export class ModelRelay{
 private streams=new Map<string,Relay>();
 get active(){return this.streams.size>0;}
 constructor(private readonly identity:{sandboxId:string;generation:number}){}
 attach(requestId:string,local:WebSocket,control:WebSocket,runId:string,epoch:number){
  if(this.streams.size)throw new AppError('capacity_exceeded','Only one model turn may be in flight per agent',409);
  const entry:Relay={local,control,runId,epoch,nextSeq:1};this.streams.set(requestId,entry);
  local.on('message',bytes=>{try{const value=JSON.parse(bytes.toString()) as {ack?:unknown};if(!entry.pending||value.ack!==entry.pending.seq)throw new Error('Invalid model acknowledgement');const pending=entry.pending;entry.pending=undefined;clearTimeout(pending.timer);pending.resolve();}catch{this.abort(requestId);}});
  local.once('close',()=>this.abort(requestId));local.on('error',()=>this.abort(requestId));
 }
 async deliver(control:WebSocket,frame:RunnerFrame){
  const packet=ModelPacketSchema.parse(frame.payload.packet),entry=this.streams.get(packet.requestId);
  if(!entry||entry.control!==control||entry.runId!==frame.runId||entry.epoch!==frame.leaseEpoch)throw new AppError('stale_execution_epoch','Model stream does not belong to this transport and run',409);
  if(packet.eventSeq!==entry.nextSeq||entry.pending)throw new AppError('operation_uncertain','Model stream sequence or backpressure violation',409);
  if(entry.local.readyState!==WebSocket.OPEN||entry.local.bufferedAmount>4*1024*1024)throw new AppError('operation_uncertain','Model consumer disconnected',503);
  const done=Promise.withResolvers<void>();const timer=setTimeout(()=>this.abort(packet.requestId),20000);timer.unref();
  entry.pending={seq:packet.eventSeq,...done,timer};entry.nextSeq++;
  entry.local.send(JSON.stringify(packet),error=>{if(error)this.abort(packet.requestId);});
  await done.promise;
  if(packet.done||packet.error){this.streams.delete(packet.requestId);entry.local.close();}
 }
 abort(requestId:string){
  const entry=this.streams.get(requestId);if(!entry)return;this.streams.delete(requestId);
  if(entry.pending){clearTimeout(entry.pending.timer);entry.pending.reject(new AppError('operation_uncertain','Model stream disconnected; paid request cannot be replayed',503));}
  if(entry.control.readyState===WebSocket.OPEN)entry.control.send(JSON.stringify({protocol:1,...this.identity,runId:entry.runId,leaseEpoch:entry.epoch,type:'model.cancel',sourceSeq:0,payload:{modelRequestId:requestId}}));
  entry.local.terminate();
 }
 abortAll(control?:WebSocket){for(const [id,entry]of this.streams)if(!control||entry.control===control)this.abort(id);}
}
