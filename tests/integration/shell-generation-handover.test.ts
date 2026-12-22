import {afterEach,beforeEach,expect,test} from 'vitest';
import {randomUUID} from 'node:crypto';
import {Agent,createServer,request as httpRequest,type IncomingMessage} from 'node:http';
import Fastify,{type FastifyInstance} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {ControlGeneration,registerGenerationRoutes} from '../../apps/control/src/control-generation.ts';
import {ShellService,registerShellRoutes} from '../../apps/control/src/shell.ts';
import {ControlRouter} from '../../scripts/control-router.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/*
 * "바탕화면 연결이 만료되었습니다" (409 stale_shell_target) after every zero-downtime update: the desktop's shell stream stayed on the
 * draining generation (the router is layer 4, so a kept-alive connection keeps its generation), while its reports went to the new one,
 * which had no registration. Draining now ends the streams over their connections and refuses new ones, so the browser registers again
 * on the active generation and its reports are accepted there.
 */
interface Generation {gen:ControlGeneration;app:FastifyInstance;shell:ShellService;port:number}
let f:IntegrationFixture,router:ControlRouter,routerPort:number;const generations:Generation[]=[],agents:Agent[]=[];
beforeEach(async()=>{f=await integrationFixture();router=new ControlRouter({port:0});routerPort=await router.listen();},60_000);
afterEach(async()=>{for(const agent of agents.splice(0))agent.destroy();for(const item of generations.splice(0)){item.shell.close();await item.app.close().catch(()=>undefined);await item.gen.close().catch(()=>undefined);}await router.close(true);await f?.close();},60_000);

const freePort=()=>new Promise<number>((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const address=server.address();server.close(()=>resolve(typeof address==='object'&&address?address.port:0));});});
async function generation(id:string,role:'active'|'standby'):Promise<Generation>{
 const app=Fastify(),principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db)),port=await freePort();
 const gen=new ControlGeneration(f.db,{id,version:id,root:'/fake/'+id,port,pid:process.pid},role,f.store);
 principals.install(app);
 app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});throw error;});
 await registerGenerationRoutes(app,{generation:gen,store:f.store});
 // As main.ts wires it.
 const shell=new ShellService(f.db);registerShellRoutes(app,{shell,auth,origin:f.config.origin,draining:()=>gen.draining()});
 gen.releaseOnDrain.push(()=>{shell.releaseTransports();});
 await gen.start();await app.listen({host:'127.0.0.1',port});gen.server=app.server;
 const item={gen,app,shell,port};generations.push(item);return item;
}
/** The browser keeps one connection pool per origin: a keep-alive agent with room for the stream and a report. */
const browser=()=>{const agent=new Agent({keepAlive:true,maxSockets:4});agents.push(agent);return agent;};
interface Stream {response:IncomingMessage;text:()=>string;closed:Promise<void>}
function openStream(agent:Agent,port:number,clientId:string,token:string):Promise<Stream>{
 return new Promise((resolve,reject)=>{
  const request=httpRequest({host:'127.0.0.1',port,path:'/api/shell/events?clientId='+clientId,agent,headers:{authorization:'Bearer '+token,accept:'text/event-stream'}});
  request.once('error',error=>reject(Object.assign(new Error('shell stream: '+error.message,{cause:error}),{code:(error as NodeJS.ErrnoException).code})));
  request.once('response',response=>{
   // A released stream may end with a reset through the router; EventSource treats both as "reconnect".
   let text='';const closed=new Promise<void>(done=>response.once('close',()=>done()));response.on('error',()=>undefined);
   if(response.statusCode!==200){response.resume();resolve({response,text:()=>text,closed});return;}
   response.setEncoding('utf8');response.on('data',chunk=>{text+=chunk;if(text.includes('event: connected'))resolve({response,text:()=>text,closed});});
  });
  request.end();
 });
}
/** EventSource after an error: waits its `retry` and opens again (a reused idle socket the draining generation just closed resets). */
async function reconnect(agent:Agent,port:number,clientId:string,token:string):Promise<Stream>{
 for(let attempt=0;;attempt++){
  try{const stream=await openStream(agent,port,clientId,token);if(stream.response.statusCode===200||attempt>=5)return stream;}
  catch(error){if(attempt>=5||(error as NodeJS.ErrnoException).code!=='ECONNRESET')throw error;}
  await new Promise(resolve=>setTimeout(resolve,100));
 }
}
function report(agent:Agent,clientId:string,token:string):Promise<{status:number;body:string}>{
 return new Promise((resolve,reject)=>{
  const body=JSON.stringify({clientId,focused:true,windows:[]});
  const request=httpRequest({host:'127.0.0.1',port:routerPort,path:'/api/shell/state',method:'POST',agent,headers:{authorization:'Bearer '+token,'content-type':'application/json','content-length':Buffer.byteLength(body)}});
  request.once('error',error=>reject(new Error('shell report: '+error.message)));
  request.once('response',response=>{let text='';response.setEncoding('utf8');response.on('data',chunk=>{text+=chunk;});response.once('end',()=>resolve({status:response.statusCode??0,body:text}));});
  request.end(body);
 });
}

test('reconnect retries a socket hang up and receives the next connected event',async()=>{
 let attempts=0;
 const server=createServer((_request,response)=>{
  attempts++;
  if(attempts===1){response.socket!.destroy();return;}
  response.writeHead(200,{'content-type':'text/event-stream'});
  response.write('retry: 1000\nevent: connected\ndata: {}\n\n');
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const address=server.address();if(!address||typeof address==='string')throw new Error('missing server address');
  const stream=await reconnect(browser(),address.port,randomUUID(),'test');
  expect(attempts).toBe(2);expect(stream.response.statusCode).toBe(200);expect(stream.text()).toContain('event: connected');
  stream.response.destroy();
 }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
});

test('a zero-downtime switch moves the desktop shell stream to the active generation; reports there are accepted, not 409',async()=>{
 const old=await generation('shell-gen-old-01','active'),principals=new AgentPrincipalService(f.db,f.config.origin);
 const {token}=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'screen'}),clientId=randomUUID(),agent=browser();
 router.setTarget({id:old.gen.id,port:old.port});
 const first=await openStream(agent,routerPort,clientId,token);
 expect(first.text()).toContain('retry: 1000');expect(old.shell.targets.targets.has(clientId)).toBe(true);
 expect((await report(agent,clientId,token)).status).toBe(200);

 // The supervisor starts the next generation, points the router at it and drains the old one.
 const next=await generation('shell-gen-new-01','standby');await next.gen.promote();
 router.setTarget({id:next.gen.id,port:next.port});await old.gen.drain(next.gen.id);
 await first.closed;
 expect(old.shell.targets.targets.size).toBe(0);

 // EventSource reconnects by itself, through the same keep-alive pool: the released connection is gone, so it reaches the new one.
 const second=await reconnect(agent,routerPort,clientId,token);
 expect(second.response.statusCode).toBe(200);
 expect(next.shell.targets.targets.has(clientId)).toBe(true);expect(old.shell.targets.targets.size).toBe(0);
 const accepted=await report(agent,clientId,token);
 expect(accepted.status).toBe(200);expect(accepted.body).not.toContain('stale_shell_target');
 // Agent shell commands find the desktop on the active generation (before: no_shell_target until the old process exited).
 const issued=await next.shell.command({kind:'main',id:randomUUID()},{kind:'show-desktop'});
 expect(issued.command.targetId).toBe(clientId);
 second.response.destroy();
});

test('a draining generation registers no new shell stream and closes the connection that asked',async()=>{
 const old=await generation('shell-gen-old-02','active'),next=await generation('shell-gen-new-02','standby');
 const {token}=await new AgentPrincipalService(f.db,f.config.origin).mint({actor:{kind:'main',id:randomUUID()},purpose:'screen'});
 await next.gen.promote();await old.gen.drain(next.gen.id);
 const clientId=randomUUID(),refused=await openStream(browser(),old.port,clientId,token);
 expect(refused.response.statusCode).toBe(503);expect(refused.response.headers.connection).toBe('close');
 expect(old.shell.targets.targets.size).toBe(0);
 // Rollback: reactivated, it registers again.
 await old.gen.reactivate();
 const accepted=await openStream(browser(),old.port,clientId,token);
 expect(accepted.response.statusCode).toBe(200);expect(old.shell.targets.targets.has(clientId)).toBe(true);
 accepted.response.destroy();
});

test('releasing transports ends every registered stream and its registration',async()=>{
 const shell=new ShellService(f.db),closed:string[]=[];
 try{
  const a=randomUUID(),b=randomUUID();
  await shell.connect({id:a,kind:'screen',identity:'screen-a',send:()=>{},close:()=>{closed.push(a);}});
  const stopB=await shell.connect({id:b,kind:'screen',identity:'screen-b',send:()=>{},close:()=>{closed.push(b);stopB();}});
  expect(shell.releaseTransports()).toBe(2);expect(closed.sort()).toEqual([a,b].sort());
  expect(shell.targets.targets.has(b)).toBe(false);
 }finally{shell.close();}
});
