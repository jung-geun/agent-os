import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import {AppError} from '@agent-os/contracts';
import {BrowserStreamEvent} from '@agent-os/contracts/browser';
import {BrowserStreamHub,PacketParser,type BrowserViewer,type StreamHost,type StreamProcess} from '../../apps/control/src/browser-stream.ts';
import {registerBrowserRoutes} from '../../apps/control/src/browser-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {authority,engine,service} from './browser-sandbox-fixtures.ts';

const tab='ABCDEF1234567890';
const packet=(type:number,payload:Buffer)=>{const header=Buffer.alloc(5);header[0]=type;header.writeUInt32BE(payload.length,1);return Buffer.concat([header,payload]);};
const framePacket=(seq:number,jpeg=Buffer.from([0xff,0xd8,seq,0xff,0xd9]))=>{const meta=Buffer.from(JSON.stringify({tab,w:1280,h:713,seq})),length=Buffer.alloc(2);length.writeUInt16BE(meta.length);return packet(1,Buffer.concat([length,meta,jpeg]));};
const tabsPacket=()=>packet(2,Buffer.from(JSON.stringify({type:'tabs',active:tab,tabs:[{id:tab,title:'Example',url:'https://example.com/'}]})));

/** A relay stand-in: tests push packets as the container would and read the input lines written to it. */
function fakeRelay(){
 const queue:Buffer[]=[],writes:string[]=[],exited=Promise.withResolvers<void>();
 let wake:(()=>void)|undefined,done=false,killed=false;
 const end=()=>{done=true;wake?.();exited.resolve();};
 const output:AsyncIterable<Buffer>={[Symbol.asyncIterator]:async function*(){for(;;){const chunk=queue.shift();if(chunk){yield chunk;continue;}if(done)return;await new Promise<void>(resolve=>{wake=resolve;});}}};
 const process:StreamProcess={write:line=>{writes.push(line);},kill:()=>{killed=true;end();},output,exited:exited.promise};
 return {process,writes,end,push:(chunk:Buffer)=>{queue.push(chunk);wake?.();},get killed(){return killed;}};
}
type Relay=ReturnType<typeof fakeRelay>;
function fakeViewer(){
 const frames:Buffer[]=[],events:BrowserStreamEvent[]=[],closes:[number,string][]=[];
 let buffered=0;
 const viewer:BrowserViewer={sendFrame:frame=>{frames.push(frame);},sendEvent:event=>{events.push(event);},buffered:()=>buffered,close:(code,reason)=>{closes.push([code,reason]);}};
 return {viewer,frames,events,closes,setBuffered:(value:number)=>{buffered=value;}};
}
function fakeHost(initial:{running:boolean}={running:true}){
 const relays:Relay[]=[],state={running:initial.running,control:{mode:'agent' as 'agent'|'owner',epoch:7},spawned:0,activity:0};
 const host:StreamHost={running:async()=>state.running,spawn:async()=>{const relay=fakeRelay();relays.push(relay);state.spawned++;return relay.process;},control:()=>({...state.control}),activity:()=>{state.activity++;}};
 return {host,relays,state};
}
const flush=()=>vi.advanceTimersByTimeAsync(0);
const owner=(epoch=7)=>({type:'input',epoch});
const key={t:'k',type:'down',key:'a',code:'KeyA',vk:65,text:'a',mods:0};
const move=(x:number)=>({t:'m',type:'move',x,y:10,button:'none',buttons:0,clicks:0,mods:0});
const down={t:'m',type:'down',x:5,y:6,button:'left',buttons:1,clicks:1,mods:0};

describe('relay packet framing',()=>{
 it('reassembles packets across arbitrary chunk boundaries and refuses oversize ones',()=>{
  const parser=new PacketParser(),first=framePacket(1),second=tabsPacket(),all=Buffer.concat([first,second]);
  const seen=[...parser.push(all.subarray(0,3)),...parser.push(all.subarray(3,first.length+2)),...parser.push(all.subarray(first.length+2))];
  expect(seen.map(item=>item.type)).toEqual([1,2]);
  expect(seen[0]!.payload.equals(first.subarray(5))).toBe(true);
  const oversize=Buffer.alloc(5);oversize[0]=1;oversize.writeUInt32BE(8*1024*1024+1,1);
  expect(()=>new PacketParser().push(oversize)).toThrow();
 });
});

describe('live browser stream hub',()=>{
 beforeEach(()=>{vi.useFakeTimers();});
 afterEach(()=>{vi.useRealTimers();});

 it('starts one relay for the viewers, forwards frames untouched and replays the newest state to late viewers',async()=>{
  const {host,relays,state}=fakeHost(),hub=new BrowserStreamHub(host),first=fakeViewer();
  await hub.join(first.viewer);await flush();
  expect(first.events[0]).toEqual({type:'hello',control:{mode:'agent',epoch:7},running:true});
  expect(state.spawned).toBe(1);
  relays[0]!.push(Buffer.concat([tabsPacket(),framePacket(1),framePacket(2)]));await flush();
  expect(first.frames).toHaveLength(2);
  expect(first.frames[1]![0]).toBe(1);expect(first.frames[1]!.subarray(1).equals(framePacket(2).subarray(5))).toBe(true);
  expect(first.events.at(-1)).toMatchObject({type:'tabs',active:tab});
  const late=fakeViewer();await hub.join(late.viewer);await flush();
  expect(state.spawned).toBe(1);expect(late.frames).toHaveLength(1);expect(late.frames[0]!.equals(first.frames[1]!)).toBe(true);expect(late.events.map(event=>event.type)).toEqual(['hello','tabs']);
 });
 it('does not start anything for a stopped browser until it reports started',async()=>{
  const {host,state}=fakeHost({running:false}),hub=new BrowserStreamHub(host),viewer=fakeViewer();
  await hub.join(viewer.viewer);await flush();
  expect(viewer.events[0]).toMatchObject({type:'hello',running:false});expect(state.spawned).toBe(0);
  state.running=true;hub.started();await flush();
  expect(viewer.events.at(-1)).toEqual({type:'started'});expect(state.spawned).toBe(1);
 });
 it('forwards input only while the owner holds control at the epoch the viewer saw',async()=>{
  const {host,relays,state}=fakeHost(),hub=new BrowserStreamHub(host),viewer=fakeViewer();
  await hub.join(viewer.viewer);await flush();
  hub.input(viewer.viewer,{...owner(),input:key});
  expect(viewer.events.at(-1)).toEqual({type:'rejected',reason:'owner_control_required'});expect(relays[0]!.writes).toEqual([]);
  state.control={mode:'owner',epoch:8};
  hub.input(viewer.viewer,{...owner(7),input:key});
  expect(viewer.events.at(-1)).toEqual({type:'rejected',reason:'owner_control_required'});expect(relays[0]!.writes).toEqual([]);
  hub.input(viewer.viewer,{...owner(8),input:key});
  expect(relays[0]!.writes).toEqual([JSON.stringify(key)+'\n']);expect(state.activity).toBe(1);
  state.control={mode:'agent',epoch:9};
  hub.input(viewer.viewer,{...owner(8),input:key});expect(relays[0]!.writes).toHaveLength(1);
 });
 it('rejects malformed or extra-field input instead of passing it to the browser',async()=>{
  const {host,relays,state}=fakeHost(),hub=new BrowserStreamHub(host),viewer=fakeViewer();
  await hub.join(viewer.viewer);await flush();state.control={mode:'owner',epoch:8};
  expect(()=>hub.input(viewer.viewer,{...owner(8),input:{...key,eval:'1'}})).toThrow();
  expect(()=>hub.input(viewer.viewer,{...owner(8),input:{t:'x',text:''}})).toThrow();
  expect(()=>hub.input(viewer.viewer,{type:'input',epoch:8,input:{t:'m',type:'move',x:-1,y:0,button:'none',buttons:0,clicks:0,mods:0}})).toThrow();
  expect(relays[0]!.writes).toEqual([]);
 });
 it('coalesces pointer moves to the latest one and keeps order against every other event',async()=>{
  const {host,relays,state}=fakeHost(),hub=new BrowserStreamHub(host),viewer=fakeViewer();
  await hub.join(viewer.viewer);await flush();state.control={mode:'owner',epoch:8};
  for(const x of [1,2,3])hub.input(viewer.viewer,{...owner(8),input:move(x)});
  hub.input(viewer.viewer,{...owner(8),input:down});
  expect(relays[0]!.writes).toEqual([JSON.stringify(move(3))+'\n',JSON.stringify(down)+'\n']);
  hub.input(viewer.viewer,{...owner(8),input:move(4)});hub.input(viewer.viewer,{...owner(8),input:move(5)});
  expect(relays[0]!.writes).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(20);
  expect(relays[0]!.writes.slice(2)).toEqual([JSON.stringify(move(5))+'\n']);
 });
 it('lets a slow viewer skip frames but still deliver the newest one, without holding back others',async()=>{
  const {host,relays}=fakeHost(),hub=new BrowserStreamHub(host),slow=fakeViewer(),fast=fakeViewer();
  await hub.join(slow.viewer);await hub.join(fast.viewer);await flush();
  slow.setBuffered(2*1024*1024);
  relays[0]!.push(Buffer.concat([framePacket(1),framePacket(2),framePacket(3)]));await flush();
  expect(slow.frames).toHaveLength(0);expect(fast.frames).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(300);expect(slow.frames).toHaveLength(0);
  slow.setBuffered(0);await vi.advanceTimersByTimeAsync(300);
  expect(slow.frames).toHaveLength(1);expect(slow.frames[0]!.equals(fast.frames[2]!)).toBe(true);
 });
 it('tells viewers when the browser stops and forgets its last frame',async()=>{
  const {host,relays}=fakeHost(),hub=new BrowserStreamHub(host),viewer=fakeViewer();
  await hub.join(viewer.viewer);await flush();
  relays[0]!.push(framePacket(1));await flush();
  hub.stopped();await flush();
  expect(relays[0]!.killed).toBe(true);expect(viewer.events.at(-1)).toEqual({type:'ended',reason:'stopped'});
  const late=fakeViewer();await hub.join(late.viewer);await flush();expect(late.frames).toHaveLength(0);
 });
 it('restarts a relay that died while the browser is still up, but gives up after repeated failures',async()=>{
  const {host,relays,state}=fakeHost(),hub=new BrowserStreamHub(host),viewer=fakeViewer();
  await hub.join(viewer.viewer);await flush();
  relays[0]!.end();await flush();
  expect(viewer.events.at(-1)).toEqual({type:'ended',reason:'failed'});
  await vi.advanceTimersByTimeAsync(1100);expect(state.spawned).toBe(2);
  for(let attempt=0;attempt<8;attempt++){relays.at(-1)!.end();await vi.advanceTimersByTimeAsync(1100);}
  expect(state.spawned).toBe(6);
 });
 it('keeps the relay through a quick reload and stops it once the last viewer has been gone for the grace period',async()=>{
  const {host,relays,state}=fakeHost(),hub=new BrowserStreamHub(host),first=fakeViewer();
  const leave=await hub.join(first.viewer);await flush();
  leave();await vi.advanceTimersByTimeAsync(1000);
  const second=fakeViewer();const leaveSecond=await hub.join(second.viewer);await flush();
  expect(state.spawned).toBe(1);expect(relays[0]!.killed).toBe(false);
  leaveSecond();await vi.advanceTimersByTimeAsync(2900);expect(relays[0]!.killed).toBe(false);
  await vi.advanceTimersByTimeAsync(200);expect(relays[0]!.killed).toBe(true);expect(hub.relaying).toBe(false);
 });
 it('refuses a fifth viewer and answers a message flood with a rate-limit event, not by forwarding it',async()=>{
  const {host,relays,state}=fakeHost(),hub=new BrowserStreamHub(host),viewers=[1,2,3,4,5].map(()=>fakeViewer());
  for(const viewer of viewers)await hub.join(viewer.viewer);await flush();
  expect(viewers[4]!.closes[0]![0]).toBe(1013);expect(hub.viewerCount).toBe(4);
  state.control={mode:'owner',epoch:8};
  for(let index=0;index<700;index++)hub.input(viewers[0]!.viewer,{...owner(8),input:key});
  expect(relays[0]!.writes.length).toBe(600);
  expect(viewers[0]!.events.filter(event=>event.type==='rejected'&&event.reason==='rate_limited').length).toBe(100);
 });
});

describe('sandbox service with the live stream',()=>{
 it('runs the relay as a long-lived exec that keeps stdin free, and ends it when the browser stops',async()=>{
  const docker=engine(),relay=fakeRelay(),spawned:string[][]=[];
  const browser=service(docker,{spawnStream:args=>{spawned.push(args);return relay.process;}}),viewer=fakeViewer();
  await browser.joinViewer(viewer.viewer);
  expect(viewer.events[0]).toMatchObject({type:'hello',running:false});expect(spawned).toEqual([]);
  await browser.ownerControl({action:'start'});
  await vi.waitFor(()=>expect(spawned).toHaveLength(1));
  const args=spawned[0]!;
  expect(args.slice(0,3)).toEqual(['exec','-i','--env']);expect(args).toContain('AOS_BROWSER_STREAM=1');expect(args).toContain('AOS_BROWSER_NO_LAUNCH=1');
  expect(args[args.indexOf('-e')+1]).toMatch(/^#!\/usr\/bin\/env node/);expect(args).not.toContain('-');
  const taken=(await browser.ownerControl({action:'takeover',expectedEpoch:(await browser.monitor(undefined,false)).control.epoch})).control;
  expect(viewer.events.at(-1)).toEqual({type:'control',control:taken});
  browser.viewerInput(viewer.viewer,{type:'input',epoch:taken.epoch,input:key});
  expect(relay.writes).toEqual([JSON.stringify(key)+'\n']);
  await browser.ownerControl({action:'stop'});
  expect(relay.killed).toBe(true);expect(viewer.events.some(event=>event.type==='ended')).toBe(true);
 });
 it('monitor without an image reads tabs only and never takes a screenshot',async()=>{
  const docker=engine(),browser=service(docker);
  await browser.ownerControl({action:'start'});
  const before=docker.exec().length;
  const monitor=await browser.monitor(undefined,false);
  expect(monitor.image).toBeNull();expect(docker.exec().slice(before).every(call=>!call.includes('screenshot'))).toBe(true);
  await browser.agentAction(authority,{action:'status'});
 });
});

describe('browser stream route',()=>{
 const origin='http://127.0.0.1:4310',host='127.0.0.1:4310';
 async function harness(){
  const docker=engine(),relay=fakeRelay(),browser=service(docker,{spawnStream:()=>relay.process});
  await browser.ownerControl({action:'start'});
  const app=Fastify();await app.register(websocket,{options:{maxPayload:2*1024*1024}});
  const auth={ownerPrincipal:async(headers:Headers)=>{if(headers.get('cookie')!=='owner')throw new AppError('unauthorized','Owner sign-in required',401);return {id:'owner:1',kind:'owner' as const,permissions:['*'],prefixes:[]};},requireOwnerMutation:async()=>{throw new Error('not used');}};
  const engineStatus=async()=>({settings:{engine:'chrome' as const,headless:true,profileDir:null,port:49201},defaults:{profileDir:'/tmp/fixture'},
   chrome:{path:null,running:true,owned:true,port:49202,headless:true},agentBrowser:{path:null,version:null},lastError:null});
  registerBrowserRoutes(app,{browser,engine:{engineStatus,updateSettings:engineStatus},auth:auth as never,origin});await app.ready();
  const connect=async(headers:Record<string,string>,path='/api/browser/stream')=>{
   const messages:{data:Buffer;binary:boolean}[]=[];
   const ws=await app.injectWS(path,{headers},{onInit:socket=>{socket.on('message',(data:Buffer,binary:boolean)=>messages.push({data,binary}));}});
   return {ws,messages,closed:new Promise<number>(resolve=>ws.once('close',code=>resolve(code)))};
  };
  return {app,browser,relay,connect,async close(){await app.close();await browser.close();}};
 }
 const valid={origin,host,cookie:'owner'};
 it('refuses a foreign origin, query credentials and a missing owner session before upgrading',async()=>{
  const h=await harness();
  try{
   await expect(h.connect({...valid,origin:'http://evil.example'})).rejects.toThrow();
   await expect(h.connect({...valid,host:'evil.example'})).rejects.toThrow();
   await expect(h.connect(valid,'/api/browser/stream?token=x')).rejects.toThrow();
   await expect(h.connect({origin,host})).rejects.toThrow();
  }finally{await h.close();}
 });
 it('streams frames as binary and accepts owner input only at the current epoch',async()=>{
  const h=await harness();
  try{
   const client=await h.connect(valid);
   await vi.waitFor(()=>expect(client.messages.length).toBeGreaterThan(0));
   const hello=BrowserStreamEvent.parse(JSON.parse(client.messages[0]!.data.toString()));
   expect(hello).toMatchObject({type:'hello',running:true});
   await vi.waitFor(()=>expect(h.relay.process).toBeTruthy());
   h.relay.push(framePacket(1));
   await vi.waitFor(()=>expect(client.messages.some(message=>message.binary&&message.data[0]===1)).toBe(true));
   const taken=(await h.browser.ownerControl({action:'takeover',expectedEpoch:hello.type==='hello'?hello.control.epoch:0})).control;
   await vi.waitFor(()=>expect(client.messages.some(message=>!message.binary&&message.data.toString().includes('"control"'))).toBe(true));
   client.ws.send(JSON.stringify({type:'input',epoch:taken.epoch-1,input:key}));
   await vi.waitFor(()=>expect(client.messages.some(message=>message.data.toString().includes('owner_control_required'))).toBe(true));
   expect(h.relay.writes).toEqual([]);
   client.ws.send(JSON.stringify({type:'input',epoch:taken.epoch,input:key}));
   await vi.waitFor(()=>expect(h.relay.writes).toEqual([JSON.stringify(key)+'\n']));
   client.ws.close();
  }finally{await h.close();}
 });
 it('closes a viewer that sends binary data or invalid input',async()=>{
  const h=await harness();
  try{
   const binary=await h.connect(valid);binary.ws.send(Buffer.from([1,2,3]));expect(await binary.closed).toBe(1009);
   const invalid=await h.connect(valid);invalid.ws.send('not json');expect(await invalid.closed).toBe(1007);
   const extra=await h.connect(valid);extra.ws.send(JSON.stringify({type:'input',epoch:1,input:{t:'k',type:'down',key:'a',code:'KeyA',vk:65,mods:0,eval:'1'}}));expect(await extra.closed).toBe(1007);
  }finally{await h.close();}
 });
 it('returns owner engine status without disclosing configured or live DevTools ports',async()=>{
  const h=await harness();
  try{
   const accepted=await h.app.inject({url:'/api/browser/engine',headers:valid});
   expect(accepted.statusCode).toBe(200);
   expect(accepted.json()).toMatchObject({settings:{engine:'chrome'},chrome:{running:true}});
   expect(accepted.json()).not.toHaveProperty('settings.port');
   expect(accepted.json()).not.toHaveProperty('chrome.port');
   const denied=await h.app.inject({url:'/api/browser/engine',headers:{origin,host,cookie:'member'}});
   expect(denied.statusCode).toBe(401);
  }finally{await h.close();}
 });
 it('deny-lists every owner browser endpoint for delegated principals',()=>{
  for(const [method,route] of [['GET',''],['GET','/stream'],['GET','/engine'],['PUT','/engine'],['POST','/control'],['POST','/input']] as const){
   expect(agentRoutePolicy(method,'/api/browser'+route)).toBe('deny');
  }
 });
});
