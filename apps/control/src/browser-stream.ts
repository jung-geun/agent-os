import {BrowserStreamEvent,BrowserStreamMessage,type BrowserStreamInput} from '@agent-os/contracts/browser';

const MiB=1024*1024;
const maxViewers=4,maxBuffered=Math.floor(1.5*MiB),maxPacket=8*MiB,maxMessagesPerSecond=600,moveIntervalMs=16,graceMs=3000,flushMs=100,retryMs=1000,maxRetries=5;

/** A running controller relay inside the browser container: binary packets out, one JSON input per line in. */
export interface StreamProcess {write(line:string):void;kill():void;readonly output:AsyncIterable<Buffer>;readonly exited:Promise<void>}
export interface BrowserViewer {
 sendFrame(frame:Buffer):void;
 sendEvent(event:BrowserStreamEvent):void;
 buffered():number;
 close(code:number,reason:string):void;
}
export interface StreamHost {
 running():Promise<boolean>;
 spawn():Promise<StreamProcess>;
 control():{mode:'agent'|'owner';epoch:number};
 activity():void;
}

/** Splits the relay's byte stream into `[type u8][length u32 BE][payload]` packets. */
export class PacketParser {
 private pending:Buffer=Buffer.alloc(0);
 push(chunk:Buffer):{type:number;payload:Buffer}[]{
  this.pending=this.pending.length?Buffer.concat([this.pending,chunk]):chunk;
  const packets:{type:number;payload:Buffer}[]=[];
  for(;;){
   if(this.pending.length<5)break;
   const length=this.pending.readUInt32BE(1);
   if(length>maxPacket)throw new Error('Relay packet exceeds the limit');
   if(this.pending.length<5+length)break;
   packets.push({type:this.pending[0]!,payload:this.pending.subarray(5,5+length)});
   this.pending=this.pending.subarray(5+length);
  }
  return packets;
 }
}

interface ViewerState {windowStart:number;count:number}

/**
 * Fans one relay out to the owner's viewers. The relay runs only while someone watches and the container is up.
 * Slow viewers never slow the others or the browser: they keep only the newest frame they have not been sent.
 */
export class BrowserStreamHub {
 private readonly viewers=new Map<BrowserViewer,ViewerState>();
 private readonly deferred=new Map<BrowserViewer,Buffer>();
 private relay:{process:StreamProcess;generation:number}|null=null;
 private generation=0;private starting=false;private disposed=false;
 private latestFrame:Buffer|null=null;private latestTabs:BrowserStreamEvent|null=null;
 private retries:number[]=[];
 private idleTimer?:NodeJS.Timeout;private flushTimer?:NodeJS.Timeout;private retryTimer?:NodeJS.Timeout;
 private pendingMove?:string;private moveTimer?:NodeJS.Timeout;

 constructor(private readonly host:StreamHost){}

 get viewerCount():number{return this.viewers.size;}
 get relaying():boolean{return this.relay!==null;}

 async join(viewer:BrowserViewer):Promise<()=>void>{
  if(this.disposed||this.viewers.size>=maxViewers){viewer.close(1013,'Too many browser viewers');return ()=>undefined;}
  this.viewers.set(viewer,{windowStart:Date.now(),count:0});
  clearTimeout(this.idleTimer);
  const running=await this.host.running().catch(()=>false);
  viewer.sendEvent({type:'hello',control:this.host.control(),running});
  if(this.latestTabs)viewer.sendEvent(this.latestTabs);
  if(this.latestFrame)viewer.sendFrame(this.latestFrame);
  if(running)void this.startRelay();
  return ()=>this.leave(viewer);
 }
 private leave(viewer:BrowserViewer){
  this.viewers.delete(viewer);this.deferred.delete(viewer);
  if(this.viewers.size===0){
   clearTimeout(this.idleTimer);
   this.idleTimer=setTimeout(()=>this.stopRelay(),graceMs);this.idleTimer.unref();
  }
 }

 /** The container became ready. */
 started():void{
  this.broadcast({type:'started'});
  void this.startRelay();
 }
 /** The container is gone: end the relay and tell every viewer. */
 stopped(reason:'stopped'|'failed'='stopped'):void{
  this.stopRelay();
  this.latestFrame=null;this.latestTabs=null;
  this.broadcast({type:'ended',reason});
 }
 controlChanged():void{
  this.broadcast({type:'control',control:this.host.control()});
 }
 dispose():void{
  this.disposed=true;
  this.stopRelay();
  for(const viewer of this.viewers.keys())viewer.close(1001,'Browser service closed');
  this.viewers.clear();this.deferred.clear();
 }

 /** One viewer message. Input is forwarded only while the owner holds control at the epoch the viewer last saw. */
 input(viewer:BrowserViewer,raw:unknown):void{
  const state=this.viewers.get(viewer);
  if(!state)return;
  const now=Date.now();
  if(now-state.windowStart>=1000){state.windowStart=now;state.count=0;}
  if(++state.count>maxMessagesPerSecond){viewer.sendEvent({type:'rejected',reason:'rate_limited'});return;}
  const message=BrowserStreamMessage.parse(raw);
  const control=this.host.control();
  if(control.mode!=='owner'||control.epoch!==message.epoch||!this.relay){viewer.sendEvent({type:'rejected',reason:'owner_control_required'});return;}
  this.host.activity();
  this.forward(message.input);
 }
 private forward(input:BrowserStreamInput){
  const line=JSON.stringify(input)+'\n';
  // Pointer moves are coalesced to one per frame interval; every other event flushes the pending move first, so order is kept.
  if(input.t==='m'&&input.type==='move'){
   this.pendingMove=line;
   this.moveTimer??=setTimeout(()=>this.flushMove(),moveIntervalMs);
   return;
  }
  this.flushMove();
  this.relay?.process.write(line);
 }
 private flushMove(){
  clearTimeout(this.moveTimer);this.moveTimer=undefined;
  const line=this.pendingMove;this.pendingMove=undefined;
  if(line)this.relay?.process.write(line);
 }

 private async startRelay():Promise<void>{
  if(this.disposed||this.relay||this.starting||this.viewers.size===0)return;
  this.starting=true;
  let process:StreamProcess;
  try{process=await this.host.spawn();}catch{this.starting=false;this.scheduleRetry();return;}
  this.starting=false;
  if(this.disposed||this.viewers.size===0||this.relay){process.kill();return;}
  const generation=++this.generation;
  this.relay={process,generation};
  void this.read(process,generation);
 }
 private stopRelay(){
  clearTimeout(this.retryTimer);clearTimeout(this.moveTimer);this.moveTimer=undefined;this.pendingMove=undefined;
  const relay=this.relay;this.relay=null;
  relay?.process.kill();
 }
 private async read(process:StreamProcess,generation:number){
  const parser=new PacketParser();
  try{
   for await(const chunk of process.output)for(const packet of parser.push(chunk))this.packet(packet.type,packet.payload);
  }catch{process.kill();}
  await process.exited.catch(()=>undefined);
  if(this.relay?.generation!==generation)return;
  this.relay=null;this.latestFrame=null;
  this.broadcast({type:'ended',reason:'failed'});
  this.scheduleRetry();
 }
 private scheduleRetry(){
  const now=Date.now();
  this.retries=this.retries.filter(at=>now-at<60_000);
  if(this.disposed||this.viewers.size===0||this.retries.length>=maxRetries)return;
  this.retries.push(now);
  clearTimeout(this.retryTimer);
  this.retryTimer=setTimeout(()=>{void this.host.running().then(running=>{if(running)return this.startRelay();},()=>undefined);},retryMs);this.retryTimer.unref();
 }
 private packet(type:number,payload:Buffer){
  if(type===1){
   const frame=Buffer.concat([Buffer.from([1]),payload]);
   this.latestFrame=frame;
   for(const viewer of this.viewers.keys()){
    if(viewer.buffered()>maxBuffered)this.defer(viewer,frame);
    else{this.deferred.delete(viewer);viewer.sendFrame(frame);}
   }
   return;
  }
  if(type===2){
   const event=BrowserStreamEvent.safeParse(JSON.parse(payload.toString('utf8')));
   if(event.success&&event.data.type==='tabs'){this.latestTabs=event.data;this.broadcast(event.data);}
  }
 }
 private defer(viewer:BrowserViewer,frame:Buffer){
  this.deferred.set(viewer,frame);
  this.flushTimer??=setInterval(()=>this.flushDeferred(),flushMs);
 }
 private flushDeferred(){
  for(const [viewer,frame] of this.deferred){
   if(viewer.buffered()>maxBuffered/2)continue;
   this.deferred.delete(viewer);viewer.sendFrame(frame);
  }
  if(this.deferred.size===0){clearInterval(this.flushTimer);this.flushTimer=undefined;}
 }
 private broadcast(event:BrowserStreamEvent){
  for(const viewer of this.viewers.keys())viewer.sendEvent(event);
 }
}
