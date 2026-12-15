import {useEffect,useState,useSyncExternalStore} from 'react';
import {
 SHARED_DESKTOP_MAX_OPS,SHARED_DESKTOP_PRESENCE_INTERVAL_MS,SharedDesktopPresenceEvent,SharedDesktopSnapshot,applySharedOperations,
 type SharedDesktopCursor,type SharedDesktopDocument,type SharedDesktopOperation,type SharedDesktopPresence,
} from '@agent-os/contracts/shared-desktop';
import {api,ApiError} from './api.ts';

export type SharedDesktopStatus='connecting'|'connected'|'reconnecting'|'offline';
export interface SharedDesktopView {
 status:SharedDesktopStatus;
 /** Latest server revision accepted by this client; null before the first snapshot. */
 revision:number|null;
 /** Server document with this client's unacknowledged operations rebased on top. */
 document:SharedDesktopDocument|null;
 pending:number;
 peers:SharedDesktopPresence[];
 error:string;
}
export interface SharedDesktopEventSource {
 addEventListener(type:string,listener:(event:MessageEvent<string>)=>void):void;
 close():void;
 onerror:((event:Event)=>void)|null;
}
export interface SharedDesktopTransport {
 load():Promise<unknown>;
 submit(body:{clientId:string;operationId:string;operations:SharedDesktopOperation[]}):Promise<unknown>;
 presence(body:{clientId:string;cursor:SharedDesktopCursor|null}):Promise<unknown>;
 events(clientId:string):SharedDesktopEventSource;
 online():boolean;
}
export interface SharedDesktopClientOptions {
 /** One-time legacy migration payload, offered only when the server has never stored a document. */
 seed?:()=>Extract<SharedDesktopOperation,{op:'seed-once-if-absent'}>|null;
 /** Called once the server has a document (seeded here or elsewhere); the legacy copy is no longer needed. */
 onSeedSettled?:()=>void;
 onUnauthorized?:()=>void;
 /** Ephemeral screen-overlay events (`overlay`, `agent-signal`): parsed JSON, not part of the document (screen-overlay-store.ts). */
 onEvent?:(type:'overlay'|'agent-signal',data:unknown)=>void;
}
interface Batch {operationId:string;operations:SharedDesktopOperation[];sent:boolean}

/** Silence longer than three server heartbeats means a half-open stream. */
const STREAM_SILENCE_MS=45_000;
const MAX_BACKOFF_MS=10_000;
const backoff=(attempt:number)=>Math.min(MAX_BACKOFF_MS,500*2**Math.min(attempt,5))*(0.8+Math.random()*0.4);
function failureStatus(error:unknown){return error instanceof ApiError?error.status:0;}
/** Lost connectivity, rate limits, maintenance and server faults are retried with the same operation id. */
function retryable(error:unknown){const status=failureStatus(error);return status===0||status===408||status===429||status>=500;}
function message(error:unknown){return error instanceof Error?error.message:'공유 화면 요청을 처리하지 못했습니다.';}

/**
 * Client side of the shared display. The server snapshot is the only
 * authority; local intentions are explicit operations that stay pending
 * (rebased on every newer snapshot) until the server acknowledges them.
 * Older or duplicate snapshots are ignored by revision.
 */
export class SharedDesktopClient {
 private server:{revision:number;document:SharedDesktopDocument}|null=null;
 private batches:Batch[]=[];
 private peers:SharedDesktopPresence[]=[];
 private status:SharedDesktopStatus='connecting';
 private error='';
 private cached:SharedDesktopView|null=null;
 private readonly listeners=new Set<()=>void>();
 private source:SharedDesktopEventSource|null=null;
 private running=false;
 private generation=0;
 private attempts=0;
 private reconnectTimer:ReturnType<typeof setTimeout>|undefined;
 private silenceTimer:ReturnType<typeof setTimeout>|undefined;
 private flushTimer:ReturnType<typeof setTimeout>|undefined;
 private inflight=false;
 private submitFailures=0;
 private seedChecked=false;
 private subscribed=false;
 private cursorLatest:SharedDesktopCursor|null=null;
 private cursorSent:SharedDesktopCursor|null=null;
 private cursorAt=-Infinity;
 private cursorTimer:ReturnType<typeof setTimeout>|undefined;
 private cursorBusy=false;
 constructor(readonly clientId:string,private readonly transport:SharedDesktopTransport,private readonly options:SharedDesktopClientOptions={}){}

 subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener);};};
 view=():SharedDesktopView=>{
  if(this.cached)return this.cached;
  let document=this.server?.document??null;
  if(document&&this.server)for(const batch of this.batches){
   // A batch the server will reject is not displayed; it is dropped when its response arrives.
   try{document=applySharedOperations(document,batch.operations,this.server.revision===0);}catch{}
  }
  this.cached={status:this.status,revision:this.server?.revision??null,document,pending:this.batches.length,peers:this.peers.filter(peer=>peer.clientId!==this.clientId),error:this.error};
  return this.cached;
 };

 start(){
  if(this.running)return;
  this.running=true;this.generation++;this.connect();this.flush();
 }
 stop(){
  this.running=false;this.generation++;this.subscribed=false;
  this.source?.close();this.source=null;
  for(const timer of [this.reconnectTimer,this.silenceTimer,this.flushTimer,this.cursorTimer])clearTimeout(timer);
  this.reconnectTimer=this.silenceTimer=this.flushTimer=this.cursorTimer=undefined;
 }

 /** Queue explicit absolute operations. Consecutive unsent operations share one request. */
 submit=(operations:readonly SharedDesktopOperation[])=>{
  if(!operations.length)return;
  for(const operation of operations){
   const tail=this.batches.at(-1);
   if(tail&&!tail.sent&&tail.operations.length<SHARED_DESKTOP_MAX_OPS)tail.operations.push(operation);
   else this.batches.push({operationId:crypto.randomUUID(),operations:[operation],sent:false});
  }
  this.changed();this.flush();
 };

 /** Publish the local pointer in logical canvas coordinates, at most ten times per second. */
 cursor=(cursor:SharedDesktopCursor|null)=>{
  this.cursorLatest=cursor;
  if(this.cursorTimer!==undefined||this.cursorBusy)return;
  const wait=this.cursorAt+SHARED_DESKTOP_PRESENCE_INTERVAL_MS-Date.now();
  if(wait>0){this.cursorTimer=setTimeout(()=>{this.cursorTimer=undefined;this.sendCursor();},wait);return;}
  this.sendCursor();
 };

 private sendCursor(){
  if(!this.running||!this.subscribed)return;
  const cursor=this.cursorLatest;
  if(cursor?.x===this.cursorSent?.x&&cursor?.y===this.cursorSent?.y)return;
  this.cursorBusy=true;this.cursorAt=Date.now();this.cursorSent=cursor;
  void this.transport.presence({clientId:this.clientId,cursor}).catch(()=>{
   // Presence is ephemeral: a dropped sample is superseded by the next one.
   this.cursorSent=null;
  }).finally(()=>{
   this.cursorBusy=false;
   const latest=this.cursorLatest;
   if(latest?.x!==this.cursorSent?.x||latest?.y!==this.cursorSent?.y)this.cursor(latest);
  });
 }

 private changed(){this.cached=null;for(const listener of [...this.listeners])listener();}
 private setStatus(status:SharedDesktopStatus){if(this.status!==status){this.status=status;this.changed();}}

 private accept(value:unknown){
  const parsed=SharedDesktopSnapshot.safeParse(value);
  if(!parsed.success){this.error='공유 화면 응답 형식을 확인하지 못했습니다.';this.changed();return;}
  const first=this.server===null;
  if(!first&&parsed.data.revision<=this.server!.revision)return;
  this.server=parsed.data;this.changed();
  if(!this.seedChecked){
   this.seedChecked=true;
   const seed=parsed.data.revision===0?this.options.seed?.():null;
   if(seed){this.batches.unshift({operationId:crypto.randomUUID(),operations:[seed],sent:false});this.changed();this.flush();}
   else this.options.onSeedSettled?.();
  }
 }

 private connect(){
  if(!this.running)return;
  const generation=this.generation;
  this.source?.close();
  const source=this.transport.events(this.clientId);this.source=source;
  const live=()=>generation===this.generation&&this.source===source;
  const alive=()=>{clearTimeout(this.silenceTimer);this.silenceTimer=setTimeout(()=>{if(live())this.disconnected();},STREAM_SILENCE_MS);};
  alive();
  source.addEventListener('snapshot',event=>{
   if(!live())return;alive();
   let value:unknown;try{value=JSON.parse(event.data);}catch{value=null;}
   this.accept(value);
   if(this.server){this.attempts=0;this.subscribed=true;if(this.error.startsWith('공유 화면 연결'))this.error='';this.setStatus('connected');this.flush();}
  });
  source.addEventListener('presence',event=>{
   if(!live())return;alive();
   let value:unknown;try{value=JSON.parse(event.data);}catch{value=null;}
   const parsed=SharedDesktopPresenceEvent.safeParse(value);
   if(parsed.success){this.peers=parsed.data.peers;this.changed();}
  });
  for(const type of ['overlay','agent-signal'] as const)source.addEventListener(type,event=>{
   if(!live())return;alive();
   let value:unknown;try{value=JSON.parse(event.data);}catch{return;}
   this.options.onEvent?.(type,value);
  });
  source.addEventListener('ping',()=>{if(live())alive();});
  source.onerror=()=>{if(live())this.disconnected();};
 }

 private disconnected(){
  this.source?.close();this.source=null;this.subscribed=false;clearTimeout(this.silenceTimer);
  if(this.peers.length){this.peers=[];this.changed();}
  this.setStatus(!this.transport.online()||this.attempts>=3?'offline':'reconnecting');
  if(!this.running||this.reconnectTimer!==undefined)return;
  const generation=this.generation;
  this.reconnectTimer=setTimeout(()=>{
   this.reconnectTimer=undefined;
   if(generation!==this.generation||!this.running)return;
   this.attempts++;
   // Probe with an ordinary authenticated read: EventSource hides HTTP status codes.
   void this.transport.load().then(value=>{if(generation!==this.generation)return;this.accept(value);this.connect();this.flush();},error=>{
    if(generation!==this.generation)return;
    if(failureStatus(error)===401){this.stop();this.options.onUnauthorized?.();return;}
    this.error='공유 화면 연결을 다시 시도하는 중입니다. '+message(error);this.changed();
    this.disconnected();
   });
  },backoff(this.attempts));
 }

 private flush(){
  if(!this.running||this.inflight||this.flushTimer!==undefined)return;
  // Seeding waits for the server's first answer so it never races a newer document.
  if(!this.seedChecked)return;
  const batch=this.batches[0];if(!batch)return;
  batch.sent=true;this.inflight=true;
  const generation=this.generation;
  void this.transport.submit({clientId:this.clientId,operationId:batch.operationId,operations:batch.operations}).then(value=>{
   this.inflight=false;this.submitFailures=0;
   this.batches=this.batches.filter(entry=>entry!==batch);
   if(batch.operations.some(operation=>operation.op==='seed-once-if-absent'))this.options.onSeedSettled?.();
   if(this.error.startsWith('공유 화면 변경'))this.error='';
   this.changed();this.accept(value);
   if(generation===this.generation)this.flush();
  },error=>{
   this.inflight=false;
   if(failureStatus(error)===401){this.stop();this.options.onUnauthorized?.();return;}
   if(retryable(error)){
    this.submitFailures++;
    this.error='공유 화면 변경을 저장하지 못해 다시 시도합니다 (대기 '+this.batches.length+'건). '+message(error);this.changed();
    if(generation!==this.generation)return;
    this.flushTimer=setTimeout(()=>{this.flushTimer=undefined;this.flush();},backoff(this.submitFailures));
    return;
   }
   // A refused presentation edit is dropped; the display returns to the server state.
   this.batches=this.batches.filter(entry=>entry!==batch);
   // A refused seed leaves the legacy copy in place as the only backup; it is offered again while the server has none.
   this.error='공유 화면 변경이 거부되었습니다. '+message(error);this.changed();
   if(generation===this.generation)this.flush();
  });
 }
}

export const browserSharedDesktopTransport:SharedDesktopTransport={
 load:()=>api('/api/shared-desktop'),
 submit:body=>api('/api/shared-desktop/operations',body),
 presence:body=>api('/api/shared-desktop/presence',body),
 events:clientId=>new EventSource('/api/shared-desktop/events?clientId='+encodeURIComponent(clientId),{withCredentials:true}),
 online:()=>navigator.onLine,
};

export function useSharedDesktop(clientId:string,options:SharedDesktopClientOptions):Pick<SharedDesktopClient,'submit'|'cursor'>&{view:SharedDesktopView}{
 const [client]=useState(()=>new SharedDesktopClient(clientId,browserSharedDesktopTransport,options));
 useEffect(()=>{client.start();return()=>client.stop();},[client]);
 const view=useSyncExternalStore(client.subscribe,client.view);
 return {view,submit:client.submit,cursor:client.cursor};
}
