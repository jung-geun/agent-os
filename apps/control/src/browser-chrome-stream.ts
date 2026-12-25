import {PassThrough} from 'node:stream';
import WebSocket from 'ws';
import {z} from 'zod';
import {BrowserFrameMeta,BrowserStreamMessage,type BrowserOwnerInput,type BrowserStreamEvent} from '@agent-os/contracts/browser';
import type {StreamProcess} from './browser-stream.ts';

const pageId=z.string().regex(/^[A-Za-z0-9]{8,64}$/);
const targets=z.array(z.looseObject({id:pageId,type:z.string(),url:z.string(),title:z.string()}));
type Page=z.infer<typeof targets>[number];
type Params=Record<string,unknown>;

/** A separate page CDP socket: no commands or IDs are shared with the agent-browser daemon. */
class PageSession {
 private nextId=0;
 private readonly pending=new Map<number,(result:Params|null)=>void>();
 readonly ready:Promise<boolean>;
 constructor(private readonly socket:WebSocket,event:(method:string,params:Params)=>void,closed:()=>void){
  this.ready=new Promise(resolve=>{socket.once('open',()=>resolve(true));socket.once('close',()=>resolve(false));});
  socket.on('error',()=>socket.terminate());
  socket.on('message',raw=>{
   let msg:{id?:number;error?:unknown;result?:Params;method?:string;params?:Params};
   try{msg=JSON.parse(raw.toString());}catch{socket.terminate();return;}
   if(!msg||typeof msg!=='object')return;
   if(msg.id!==undefined)this.pending.get(msg.id)?.(msg.error?null:msg.result??{});
   else if(msg.method)event(msg.method,msg.params??{});
  });
  socket.once('close',()=>{for(const settle of this.pending.values())settle(null);closed();});
 }
 async send(method:string,params:Params={}):Promise<Params|null>{
  if(this.socket.readyState!==WebSocket.OPEN)return null;
  const id=++this.nextId;
  return new Promise(resolve=>{
   const settle=(result:Params|null)=>{clearTimeout(timer);this.pending.delete(id);resolve(result);};
   const timer=setTimeout(()=>settle(null),1500);timer.unref();
   this.pending.set(id,settle);
   this.socket.send(JSON.stringify({id,method,params}),error=>{if(error)settle(null);});
  });
 }
 close(){this.socket.terminate();}
}

interface Options {
 port():Promise<number|null>;
 preferred(port:number):string|null;
 allowed(url:string):boolean;
 intervalMs?:number;
 owns?(epoch:number):boolean;
 select?(target:string|null):void;
}

/** Viewer-lifetime discovery and screencast. It never starts Chrome or opens a tab. */
export class ChromeStream implements StreamProcess {
 readonly output=new PassThrough();
 readonly exited=new Promise<void>(resolve=>{this.output.once('close',resolve);});
 private readonly abort=new AbortController();
 private timer?:NodeJS.Timeout;
 private port:number|null=null;
 private pages:Page[]=[];
 private active:string|null=null;
 private page:PageSession|null=null;
 private mainFrame:string|null=null;
 private frameAllowed=false;
 private lastTabs='';
 private seq=0;
 private readonly pendingGestures=new Set<Promise<Params|null>>();
 get running(){return this.port!==null&&!this.abort.signal.aborted;}
 get activeTab(){return this.active;}
 constructor(private readonly options:Options){void this.tick();}
 /** Only the hub writes here. Payloads go to CDP, not to a child process, journal, or tool result. */
 write(line:string):void{
  const {epoch,tab,input}=BrowserStreamMessage.parse(JSON.parse(line));
  const page=this.page;
  if(!page||!tab||tab!==this.active||!this.frameAllowed||!this.options.owns?.(epoch)||this.pendingGestures.size>=64)return;
  let task:Promise<Params|null>;
  switch(input.t){
   case 'm':task=page.send('Input.dispatchMouseEvent',{type:{move:'mouseMoved',down:'mousePressed',up:'mouseReleased'}[input.type],x:input.x,y:input.y,button:input.button,buttons:input.buttons,clickCount:input.clicks,modifiers:input.mods});break;
   case 'w':task=page.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:input.x,y:input.y,deltaX:input.dx,deltaY:input.dy,modifiers:input.mods});break;
   case 'k':{
    const down=input.type==='down',text=down?input.text:undefined;
    task=page.send('Input.dispatchKeyEvent',{type:down?(text?'keyDown':'rawKeyDown'):'keyUp',key:input.key,code:input.code,windowsVirtualKeyCode:input.vk,nativeVirtualKeyCode:input.vk,modifiers:input.mods,...text?{text,unmodifiedText:text}:{},...down&&input.commands?{commands:input.commands}:{}});break;
   }
   case 'x':task=page.send('Input.insertText',{text:input.text});break;
  }
  this.pendingGestures.add(task);void task.then(()=>this.pendingGestures.delete(task));
 }
 async drainInput(){await Promise.all(this.pendingGestures);}
 async toolbar(input:BrowserOwnerInput,epoch:number):Promise<boolean>{
  const page=this.page,port=this.port;
  const owns=()=>this.port===port&&!this.abort.signal.aborted&&this.options.owns?.(epoch)===true;
  const current=()=>owns()&&page===this.page&&this.frameAllowed;
  if(!port||!owns())return false;
  switch(input.kind){
   case 'new':{
    const url=input.url??'about:blank';
    if(!this.options.allowed(url))return false;
    let created:unknown;
    if(page)created=(await page.send('Target.createTarget',{url}))?.targetId;
    else{
     const response=await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,{method:'PUT',redirect:'error',signal:AbortSignal.any([this.abort.signal,AbortSignal.timeout(1500)])}).catch(()=>null);
     if(response?.ok)created=(await response.json() as {id?:unknown}).id;
    }
    if(!owns()||!pageId.safeParse(created).success)return false;
    this.options.select?.(created as string);return true;
   }
   case 'activate':case 'close':{
    if(!page||!this.pages.some(tab=>tab.id===input.tab))return false;
    const result=await page.send(input.kind==='activate'?'Target.activateTarget':'Target.closeTarget',{targetId:input.tab});
    if(!result||result.success===false)return false;
    if(owns()&&input.kind==='activate')this.options.select?.(input.tab);
    return true;
   }
   case 'navigate':{
    if(!page||!current()||!this.options.allowed(input.url))return false;
    const result=await page.send('Page.navigate',{url:input.url});return !!result&&!result.errorText;
   }
   case 'reload':return !!page&&current()&&!!await page.send('Page.reload');
   case 'back':case 'forward':{
    if(!page||!current())return false;
    const history=await page.send('Page.getNavigationHistory') as {currentIndex:number;entries:{id:number;url:string}[]}|null;
    if(!history||!current())return false;
    const entry=history.entries[history.currentIndex+(input.kind==='back'?-1:1)];
    return !entry||this.options.allowed(entry.url)&&!!await page.send('Page.navigateToHistoryEntry',{entryId:entry.id});
   }
   default:return false; // Text and gestures are WebSocket-only.
  }
 }
 kill():void{
  this.abort.abort();clearTimeout(this.timer);this.detach();this.output.destroy();
 }
 private packet(type:number,payload:Buffer){
  if(this.abort.signal.aborted)return;
  const header=Buffer.alloc(5);header[0]=type;header.writeUInt32BE(payload.length,1);
  this.output.write(Buffer.concat([header,payload]));
 }
 private event(value:BrowserStreamEvent){this.packet(2,Buffer.from(JSON.stringify(value)));}
 private detach(){
  const page=this.page;this.page=null;this.mainFrame=null;this.frameAllowed=false;page?.close();
 }
 private publishTabs(){
  const event={type:'tabs',active:this.active,tabs:this.pages.map(({id,title,url})=>({id,title:title.slice(0,2000),url:url.slice(0,4096)}))} as const;
  const encoded=JSON.stringify(event);
  if(encoded!==this.lastTabs){this.lastTabs=encoded;this.packet(2,Buffer.from(encoded));}
 }
 private async tick(){
  const signal=this.abort.signal;
  if(signal.aborted)return;
  try{
   const port=await this.options.port();
   let pages:Page[]|null=null;
   if(port&&!signal.aborted){
    const response=await fetch(`http://127.0.0.1:${port}/json/list`,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(1200)])});
    if(response.ok)pages=targets.parse(await response.json()).filter(page=>page.type==='page');
   }
   if(!signal.aborted)await this.update(pages?port:null,pages??[]);
  }catch{if(!signal.aborted)await this.update(null,[]);}
  finally{if(!signal.aborted){this.timer=setTimeout(()=>void this.tick(),this.options.intervalMs??450);this.timer.unref();}}
 }
 private async update(port:number|null,pages:Page[]){
  if(this.port!==port){
   this.detach();this.active=null;this.lastTabs='';
   if(this.port!==null)this.event({type:'ended',reason:'stopped'});
   this.port=port;
   if(port!==null)this.event({type:'started'});
  }
  this.pages=pages.filter(page=>this.options.allowed(page.url));
  const preferred=port!==null?this.options.preferred(port):null;
  // When the agent's target is known but blocked, never substitute another tab's pixels.
  const selected=(preferred&&pages.some(page=>page.id===preferred)?this.pages.find(page=>page.id===preferred):this.pages.find(page=>page.id===this.active)??this.pages[0])??null;
  this.pages=this.pages.slice(0,64);
  if(selected&&!this.pages.includes(selected))this.pages[63]=selected;
  if((selected?.id??null)!==this.active){this.detach();this.active=selected?.id??null;this.event({type:'frame_reset'});}
  this.publishTabs();
  if(port&&selected&&!this.page)await this.attach(port,selected.id);
 }
 private async attach(port:number,tab:string){
  // Never trust a WebSocket URL advertised by /json/list. Construct the loopback endpoint ourselves.
  const page=new PageSession(new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${tab}`,{handshakeTimeout:1200,maxPayload:8*1024*1024,perMessageDeflate:false}), (method,params)=>{
   if(this.page!==page)return;
   if(method==='Page.frameNavigated'){
    const frame=params.frame as {id:string;parentId?:string;url:string}|undefined;
    if(frame&&!frame.parentId){
     this.mainFrame=frame.id;this.frameAllowed=this.options.allowed(frame.url);this.event({type:'frame_reset'});
    }
   }else if(method==='Page.navigatedWithinDocument'&&params.frameId===this.mainFrame){
    this.frameAllowed=typeof params.url==='string'&&this.options.allowed(params.url);
   }else if(method==='Page.screencastFrame'){
    // Ack independently of viewer speed and even when the frame is discarded.
    void page.send('Page.screencastFrameAck',{sessionId:params.sessionId});
    if(!this.frameAllowed||this.output.writableNeedDrain||typeof params.data!=='string')return;
    const dimensions=params.metadata as {deviceWidth?:number;deviceHeight?:number}|undefined;
    const meta=BrowserFrameMeta.safeParse({tab,w:Math.round(dimensions?.deviceWidth??0),h:Math.round(dimensions?.deviceHeight??0),seq:++this.seq});
    if(!meta.success)return;
    const json=Buffer.from(JSON.stringify(meta.data)),length=Buffer.alloc(2);length.writeUInt16BE(json.length);
    this.packet(1,Buffer.concat([length,json,Buffer.from(params.data,'base64')]));
   }
  },()=>{if(this.page===page){this.detach();this.event({type:'frame_reset'});}});
  this.page=page;
  if(!await page.ready||this.page!==page)return;
  if(!await page.send('Page.enable')||this.page!==page){page.close();return;}
  const tree=await page.send('Page.getFrameTree');
  if(this.page!==page)return;
  const frame=(tree?.frameTree as {frame?:{id:string;url:string}}|undefined)?.frame;
  if(!frame){page.close();return;}
  this.mainFrame=frame.id;this.frameAllowed=this.options.allowed(frame.url);
  if(!await page.send('Page.startScreencast',{format:'jpeg',quality:72,maxWidth:1280,maxHeight:960,everyNthFrame:1}))page.close();
 }
}
