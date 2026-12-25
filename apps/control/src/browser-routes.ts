import type {FastifyInstance} from 'fastify';
import type {RawData} from 'ws';
import WebSocket from 'ws';
import {z} from 'zod';
import type {AuthService} from './auth.ts';
import type {BrowserSandboxService} from './browser-sandbox.ts';
import type {RealChromeBrowser} from './browser-chrome.ts';
import {BrowserLiveConnection,type ChromeLiveSource} from './browser-live.ts';
import type {BrowserViewer} from './browser-stream.ts';
import {requestHeaders} from './settings.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {AppError} from '@agent-os/contracts';
import {LiveBrowserEngine} from '@agent-os/contracts/browser';

const maxMessageBytes=65536,maxQueuedMessages=128;
function browserPublicStatus(status:Awaited<ReturnType<RealChromeBrowser['engineStatus']>>){
 const {port:_port,...settings}=status.settings,{port:_debugPort,...chrome}=status.chrome;
 return {...status,settings,chrome};
}
const requestEngine=z.object({engine:LiveBrowserEngine.default('sandbox')}).strict();
const sizeOf=(data:RawData)=>Array.isArray(data)?data.reduce((sum,part)=>sum+part.length,0):data.byteLength;
/** Pure pointer moves are the only messages that skip the per-message owner recheck; the periodic recheck still covers them. */
const isPointerMove=(raw:unknown)=>typeof raw==='object'&&raw!==null&&'input' in raw&&typeof raw.input==='object'&&raw.input!==null&&'t' in raw.input&&raw.input.t==='m'&&'type' in raw.input&&raw.input.type==='move';

/** Owner-only window routes. Agents use the capability-gated `agent_os_browser` tool; these are deny-listed for every delegated principal. */
export function registerBrowserRoutes(app:FastifyInstance,{browser,engine,live,auth,origin}:{live?:ChromeLiveSource&Pick<RealChromeBrowser,'ownerControl'|'ownerInput'>;browser:BrowserSandboxService;engine?:Pick<RealChromeBrowser,'engineStatus'|'updateSettings'>;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;origin:string}){
 const ownerOnly=()=>{if(currentAgentAuthority())throw new AppError('forbidden','A real owner session is required',403);};
 app.get('/api/browser',async(request,reply)=>{
  reply.header('cache-control','no-store');ownerOnly();
  await auth.ownerPrincipal(requestHeaders(request));
  const query=z.object({image:z.enum(['true','false']).default('true')}).strict().parse(request.query);
  return browser.monitor(undefined,query.image==='true');
 });
 app.post('/api/browser/control',async(request,reply)=>{
  reply.header('cache-control','no-store');ownerOnly();
  await auth.requireOwnerMutation(requestHeaders(request));
  const {engine}=requestEngine.parse(request.query);
  if(engine==='chrome'&&!live)throw new AppError('runtime_unavailable','Chrome live control is unavailable',503);
  return (engine==='chrome'?live!:browser).ownerControl(request.body);
 });
 app.post('/api/browser/input',async(request,reply)=>{
  reply.header('cache-control','no-store');ownerOnly();
  await auth.requireOwnerMutation(requestHeaders(request));
  const {engine}=requestEngine.parse(request.query);
  if(engine==='chrome'&&!live)throw new AppError('runtime_unavailable','Chrome live control is unavailable',503);
  return (engine==='chrome'?live!:browser).ownerInput(request.body);
 });
 // Native agent browser engine (agent-browser + real Chrome, or the sandbox): owner-only settings and status. Reading never launches Chrome.
 if(engine){
  app.get('/api/browser/engine',async(request,reply)=>{
   reply.header('cache-control','no-store');ownerOnly();
   await auth.ownerPrincipal(requestHeaders(request));
   return browserPublicStatus(await engine.engineStatus());
  });
  app.put('/api/browser/engine',async(request,reply)=>{
   reply.header('cache-control','no-store');ownerOnly();
   await auth.requireOwnerMutation(requestHeaders(request));
   return browserPublicStatus(await engine.updateSettings(request.body));
  });
 }
 // Live view: Chromium pushes compositor frames, the owner's input goes straight back. Same transport rules as the terminal stream.
 app.get('/api/browser/stream',{websocket:true,preValidation:async request=>{
  ownerOnly();
  if(request.headers.origin!==origin||request.headers.host!==new URL(origin).host)throw new AppError('forbidden','Browser stream Origin or Host is not allowed',403);
  if(new URL(request.url,origin).search)throw new AppError('invalid_input','Browser stream does not accept query credentials');
  await auth.ownerPrincipal(requestHeaders(request));
 }},(socket,request)=>{
  let closed=false;
  const viewer:BrowserViewer={
   sendFrame:frame=>{if(socket.readyState===WebSocket.OPEN)socket.send(frame,{binary:true});},
   sendEvent:event=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(event));},
   buffered:()=>socket.bufferedAmount,
   close:(code,reason)=>{if(!closed)socket.close(code,reason);},
  };
  const authTimer=setInterval(()=>{void auth.ownerPrincipal(requestHeaders(request)).catch(()=>viewer.close(1008,'Owner session expired'));},5000);
  const connection=new BrowserLiveConnection(viewer,browser,live);
  const finish=()=>{closed=true;clearInterval(authTimer);connection.close();};
  socket.once('close',finish);socket.on('error',finish);
  const joined=connection.start().catch(()=>viewer.close(1011,'Browser stream is unavailable'));
  // One queue keeps every message in arrival order even though some of them wait for the owner recheck.
  let queue=joined,depth=0;
  socket.on('message',(data,binary)=>{
   if(closed)return;
   if(depth>=maxQueuedMessages){finish();socket.close(1013,'Browser input queue full');return;}
   if(binary||sizeOf(data)>maxMessageBytes){viewer.close(1009,'Input limit exceeded');return;}
   depth++;queue=queue.then(async()=>{
    if(closed)return;
    try{
     const raw:unknown=JSON.parse(data.toString());
     if(!isPointerMove(raw))await auth.ownerPrincipal(requestHeaders(request));
     if(!closed)connection.input(raw);
    }catch(error){viewer.close(error instanceof AppError?1008:1007,'Invalid browser input');}
   }).finally(()=>{depth--;});
  });
 });
}
