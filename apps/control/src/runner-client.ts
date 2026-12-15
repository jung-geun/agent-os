import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {AppError,RunnerFrame,type Principal,type ModelStreamRequest,type ModelStreamEvent} from '@agent-os/contracts';
import type {SandboxRuntime,SandboxRef,RunnerIdentity,RunnerActiveRun,RunnerEventRecord,RunnerConnection,ForwardHandle} from '@agent-os/contracts/runtime';
import type {StartCommand,ToolRequest} from '../../../packages/runner/src/storage.ts';
import {ModelRequestSchema} from '../../../packages/runner/src/model-stream.ts';
import {connectSandboxDocker} from './docker-transport.ts';
import type {DockerProxyService} from './docker-proxy.ts';
import type {DockerStreamHandle} from '../../../packages/runtime/src/docker-stream.ts';
export type RunnerModelRequest=ModelStreamRequest&{agentId:string;sandboxId:string;generation:number;runId:string;leaseEpoch:number;requestId:string};
export type RunnerToolRequest=ToolRequest&{agentId:string;sandboxId:string;generation:number};
export type RunnerClientOptions={onEvent:(record:RunnerEventRecord)=>Promise<void>;onToolRequest:(request:RunnerToolRequest)=>Promise<unknown>;onModelRequest?:(request:RunnerModelRequest,signal:AbortSignal)=>AsyncIterable<ModelStreamEvent>;docker?:DockerProxyService};
type ToolOutcome={result?:unknown;error?:{code:string;message:string}};
type ToolDelivery={request:RunnerToolRequest;outcome?:Promise<ToolOutcome>;delivery?:Promise<void>;delivered:boolean};
type CommandType='run.inspect'|'run.start'|'run.adopt'|'run.cancel'|'event.ack'|'tool.result'|'tool.request'|'model.event';
const nilRun='00000000-0000-0000-0000-000000000000';
export class RunnerClient implements RunnerConnection{
 private forward?:ForwardHandle;
 private dockerTransport?:DockerStreamHandle;
 private socket?:WebSocket;
 private epoch=0;
 private runId=nilRun;
 private eventChain:Promise<void>=Promise.resolve();
 private tools=new Map<string,ToolDelivery>();
 private modelRequests=new Map<string,AbortController>();private modelSeen=new Set<string>();
 private pending=new Map<string,{resolve:(value:unknown)=>void;reject:(error:unknown)=>void;timer:NodeJS.Timeout}>();
 private connecting?:Promise<void>;
 private reconnectTimer?:NodeJS.Timeout;
 private stopped=false;
 private connectionVersion=0;
 private adopting=false;
 constructor(readonly runtime:SandboxRuntime,readonly ref:SandboxRef,public identity:RunnerIdentity,readonly options:RunnerClientOptions){if(ref.id!==identity.sandboxId||ref.agentId!==identity.agentId||ref.generation!==identity.generation)throw new AppError('runtime_identity_mismatch','Runner connection identity differs from sandbox',409);}
 async connect(){
  this.stopped=false;
  if(this.socket?.readyState===WebSocket.OPEN)return;
  if(this.connecting)return this.connecting;
  this.connecting=this.open();
  try{await this.connecting;}finally{this.connecting=undefined;}
 }
 private scheduleReconnect(){
  if(this.stopped||this.reconnectTimer)return;
  this.reconnectTimer=setTimeout(()=>{
   this.reconnectTimer=undefined;
   if(!this.stopped)void this.connect().catch(()=>this.scheduleReconnect());
  },250);
  this.reconnectTimer.unref();
 }
 private rejectPending(message:string){
  for(const pending of this.pending.values()){
   clearTimeout(pending.timer);
   pending.reject(new AppError('operation_uncertain',message,503));
  }
  this.pending.clear();
 }
 private async open(){
  const version=this.connectionVersion;
  const forward=await this.runtime.forwardRunner(this.ref);
  if(this.stopped||version!==this.connectionVersion){await forward.close();throw new AppError('operation_uncertain','Runner connection was closed while forwarding',503);}
  this.forward=forward;
  const ready=Promise.withResolvers<void>();
  const socket=new WebSocket('ws://127.0.0.1:'+forward.localPort+'/control',{headers:{authorization:'Bearer '+this.identity.credential},maxPayload:4*1024*1024});
  this.socket=socket;
  // A failed callback invalidates this entire socket's queued delivery batch.
  // New sockets replay the durable runner outbox after the old chain drains.
  const events=new Set<string>();
  let failed=false;
  socket.once('open',ready.resolve);
  socket.once('error',ready.reject);
  socket.on('message',bytes=>{
   if(this.socket!==socket||failed)return;
   try{
    const frame=RunnerFrame.parse(JSON.parse(bytes.toString()));
    if(frame.sandboxId!==this.ref.id||frame.generation!==this.ref.generation)throw new AppError('runtime_identity_mismatch','Runner event identity differs from authenticated connection',409);
    const replyTo=frame.payload.replyTo;
    if(typeof replyTo==='string'){
     const pending=this.pending.get(replyTo);if(!pending)return;
     clearTimeout(pending.timer);this.pending.delete(replyTo);
     if(frame.payload.error){const error=frame.payload.error as {code:string;message:string};pending.reject(new AppError(error.code,error.message));}
     else pending.resolve(frame.payload.result);
     return;
    }
    if(this.adopting)return;
    if(frame.type==='model.cancel'){const id=frame.payload.modelRequestId;if(typeof id==='string')this.modelRequests.get(id)?.abort(new AppError('operation_uncertain','Runner cancelled its model turn',503));return;}
    if(frame.type==='model.request'){this.deliverModel(socket,frame);return;}
    if(frame.type==='event'){
     const key=frame.runId+':'+frame.sourceSeq;
     if(events.has(key))return;
     events.add(key);
     this.eventChain=this.eventChain.then(async()=>{
      if(this.socket!==socket||failed)return;
      try{
       await this.options.onEvent({sandboxId:this.ref.id,generation:this.ref.generation,runId:frame.runId,sourceSeq:frame.sourceSeq,event:frame.payload.event as RunnerEventRecord['event']});
      }catch{
       failed=true;
       socket.terminate();
      }
     });
    }else if(frame.type==='tool.request'){
     const tool=frame.payload as unknown as ToolRequest;
     if(tool.runId!==frame.runId||tool.leaseEpoch!==frame.leaseEpoch||typeof tool.requestId!=='string')throw new AppError('runtime_identity_mismatch','Tool request identity differs from its frame',409);
     const key=tool.runId+':'+tool.requestId;
     let delivery=this.tools.get(key);
     if(!delivery){delivery={request:{...tool,agentId:this.identity.agentId,sandboxId:this.ref.id,generation:this.ref.generation},delivered:false};this.tools.set(key,delivery);}
     else delivery.request={...delivery.request,leaseEpoch:tool.leaseEpoch};
     this.deliverTool(socket,delivery);
    }
   }catch{failed=true;socket.close(1008,'Invalid runner protocol');}
  });
  socket.on('close',()=>{
   ready.reject(new AppError('operation_uncertain','Runner WebSocket closed before ready',503));
   if(this.socket!==socket)return;
   this.rejectPending('Runner transport disconnected; command outcome must be inspected');
   for(const controller of this.modelRequests.values())controller.abort(new AppError('operation_uncertain','Host model transport disconnected; request is not replayable',503));
   this.socket=undefined;
   if(this.forward===forward)this.forward=undefined;
   void forward.close().catch(()=>{});
   this.scheduleReconnect();
  });
  try{await ready.promise;}catch(error){socket.terminate();throw error;}
  if(this.options.docker&&!this.dockerTransport)this.dockerTransport=await connectSandboxDocker(this.runtime,this.ref,'agent',this.identity.credential,this.options.docker);
 }
 private deliverTool(socket:WebSocket,entry:ToolDelivery){
  if(entry.delivered||entry.delivery)return;
  entry.delivery=(async()=>{
   if(!entry.outcome){
    await this.rpcOnSocket(socket,'tool.request',{toolRequestId:entry.request.requestId},entry.request.runId,entry.request.leaseEpoch);
    if(this.socket!==socket||this.adopting)return;
    // Invocation ownership belongs to the run/request, never to a WebSocket.
    // Transport failures must not replace this live invocation with an error.
    const request=entry.request;
    entry.outcome=Promise.resolve().then(()=>this.options.onToolRequest(request)).then(
     result=>({result}),
     failure=>({error:{code:failure instanceof AppError?failure.code:'tool_error',message:failure instanceof Error?failure.message:'Tool failed'}}),
    );
   }
   const outcome=await entry.outcome;
   if(this.socket!==socket||this.adopting)return;
   await this.rpcOnSocket(socket,'tool.result',{toolRequestId:entry.request.requestId,...outcome},entry.request.runId,entry.request.leaseEpoch);
   entry.delivered=true;
  })().catch(()=>{
   // Dispatch/result RPCs are idempotent. The next outbox resend retries delivery
   // with the current authenticated epoch, retaining the original outcome.
  }).finally(()=>{entry.delivery=undefined;});
 }
 private deliverModel(socket:WebSocket,frame:RunnerFrame){
  const requestId=frame.payload.requestId;
  if(typeof requestId!=='string'||this.modelSeen.has(requestId)){socket.close(1008,'Repeated model request');return;}
  this.modelSeen.add(requestId);const abort=new AbortController();this.modelRequests.set(requestId,abort);
  void(async()=>{
   let eventSeq=0;
   const send=async(packet:Record<string,unknown>)=>{if(abort.signal.aborted||this.socket!==socket)throw new AppError('operation_uncertain','Model request lost its transport',503);if(socket.bufferedAmount>4*1024*1024)throw new AppError('operation_uncertain','Model stream backpressure limit',503);await this.rpcOnSocket(socket,'model.event',{packet:{requestId,eventSeq:++eventSeq,...packet}},frame.runId,frame.leaseEpoch);};
   try{
    if(frame.runId!==this.runId||frame.leaseEpoch!==this.epoch||this.adopting)throw new AppError('stale_execution_epoch','Model request does not own this run',409);
    const request=ModelRequestSchema.parse({context:frame.payload.context,options:frame.payload.options});
    if(!this.options.onModelRequest)throw new AppError('provider_not_configured','Host provider runtime is unavailable',503);
    for await(const event of this.options.onModelRequest({...request,requestId,agentId:this.identity.agentId,sandboxId:this.ref.id,generation:this.ref.generation,runId:frame.runId,leaseEpoch:frame.leaseEpoch},abort.signal)){await send({event});}
    await send({done:true});
   }catch(error){if(!abort.signal.aborted&&this.socket===socket){try{await send({error:{code:error instanceof AppError?error.code:'operation_uncertain',message:error instanceof AppError?error.message:'Host model request failed; inspect connection status before a new run'}});}catch{socket.terminate();}}}
   finally{abort.abort();this.modelRequests.delete(requestId);}
  })();
 }
 private rpcOnSocket(socket:WebSocket,type:CommandType,payload:Record<string,unknown>,runId:string,leaseEpoch:number):Promise<unknown>{
  if(this.socket!==socket||socket.readyState!==WebSocket.OPEN)return Promise.reject(new AppError('operation_uncertain','Runner transport is not connected',503));
  const requestId=typeof payload.requestId==='string'?payload.requestId:randomUUID();
  const done=Promise.withResolvers<unknown>();
  const timer=setTimeout(()=>{this.pending.delete(requestId);done.reject(new AppError('operation_uncertain','Runner command acknowledgement timed out; inspect before replay',503));},20000);
  this.pending.set(requestId,{...done,timer});
  socket.send(JSON.stringify({protocol:1,sandboxId:this.ref.id,generation:this.ref.generation,runId,leaseEpoch,sourceSeq:0,type,payload:{...payload,requestId}}),error=>{
   if(error&&this.pending.get(requestId)?.timer===timer){clearTimeout(timer);this.pending.delete(requestId);done.reject(error);}
  });
  return done.promise;
 }
 private async rpc(type:CommandType,payload:Record<string,unknown>,runId=this.runId,leaseEpoch=this.epoch):Promise<unknown>{
  await this.connect();
  return this.rpcOnSocket(this.socket!,type,payload,runId,leaseEpoch);
 }
 async inspect(){const active=await this.rpc('run.inspect',{}) as RunnerActiveRun|null;if(active){this.runId=active.runId;this.epoch=active.leaseEpoch;}return active;}
 async start(command:StartCommand){if(command.input.runId!==this.runId)this.modelSeen.clear();this.runId=command.input.runId;this.epoch=command.leaseEpoch;await this.rpc('run.start',command as unknown as Record<string,unknown>);}
 async adopt(runId:string,expectedEpoch:number,newEpoch:number,credential:string){
  this.adopting=true;
  try{
   const active=await this.rpc('run.adopt',{newEpoch,credential},runId,expectedEpoch) as RunnerActiveRun;
   this.runId=runId;this.epoch=newEpoch;this.identity={...this.identity,credential};
   for(const entry of this.tools.values())if(entry.request.runId===runId)entry.request={...entry.request,leaseEpoch:newEpoch};
   await this.close();await this.connect();return active;
  }finally{this.adopting=false;}
 }
 async cancel(runId:string,leaseEpoch:number){await this.rpc('run.cancel',{},runId,leaseEpoch);}
 async ack(runId:string,sourceSeq:number){await this.rpc('event.ack',{sourceSeq},runId,this.epoch);}
 async readLocalMemory(owner:Principal,agentId:string,input:{path:string}){return this.localMemory(owner,agentId,'read',input) as Promise<{path:string;content:string;revision:string|null}>;}
 async writeLocalMemory(owner:Principal,agentId:string,input:{path:string;expected_revision:string|null;content:string}){return this.localMemory(owner,agentId,'write',input) as Promise<{path:string;revision:string;bytes:number}>;}
 async nativeAuth(owner:Principal,agentId:string,harness:'claude'|'codex',operation:'status'|'start'|'input'|'cancel'|'logout'|'models',input?:unknown){if(owner.kind!=='owner'||agentId!==this.identity.agentId)throw new AppError('forbidden','Owner native-auth RPC identity mismatch',403);if(!['claude','codex'].includes(harness)||!['status','start','input','cancel','logout','models'].includes(operation))throw new AppError('invalid_input','Invalid native authentication operation');await this.connect();let response:Response;try{response=await fetch('http://127.0.0.1:'+this.forward!.localPort+'/owner/auth/'+operation,{method:'POST',headers:{authorization:'Bearer '+this.identity.credential,'content-type':'application/json'},body:JSON.stringify({agentId,harness,input}),signal:AbortSignal.timeout(30000)});}catch{throw new AppError('operation_uncertain','Native authentication transport was interrupted; inspect authentication status before retrying',503);}const result=await response.json() as {error?:{code:string;message:string}};if(!response.ok)throw new AppError(result.error?.code??'runner_error',result.error?.message??'Native authentication operation failed',response.status);return result;}
 private async localMemory(owner:Principal,agentId:string,operation:'read'|'write',input:unknown){if(owner.kind!=='owner'||agentId!==this.identity.agentId)throw new AppError('forbidden','Owner private-memory RPC identity mismatch',403);await this.connect();const response=await fetch('http://127.0.0.1:'+this.forward!.localPort+'/owner/memory/'+operation,{method:'POST',headers:{authorization:'Bearer '+this.identity.credential,'content-type':'application/json'},body:JSON.stringify({agentId,input}),signal:AbortSignal.timeout(20000)});const result=await response.json() as {error?:{code:string;message:string}};if(!response.ok)throw new AppError(result.error?.code??'runner_error',result.error?.message??'Private memory operation failed',response.status);return result;}
 async fetchArtifact(opaqueId:string){if(!/^[0-9a-f-]{36}$/i.test(opaqueId))throw new AppError('invalid_input','Invalid artifact ID');await this.connect();const response=await fetch('http://127.0.0.1:'+this.forward!.localPort+'/artifacts/'+opaqueId,{headers:{authorization:'Bearer '+this.identity.credential},signal:AbortSignal.timeout(120000)});if(!response.ok)throw new AppError('artifact_unavailable','Runner artifact download failed',response.status);return response;}
 async close(){
  this.stopped=true;this.connectionVersion++;
  await this.dockerTransport?.close();this.dockerTransport=undefined;
  for(const controller of this.modelRequests.values())controller.abort(new AppError('operation_uncertain','Model connection closed',503));
  if(this.reconnectTimer){clearTimeout(this.reconnectTimer);this.reconnectTimer=undefined;}
  const socket=this.socket;this.socket=undefined;
  if(socket){socket.close();socket.terminate();}
  this.rejectPending('Runner connection closed');
  const forward=this.forward;this.forward=undefined;await forward?.close();
 }
}
