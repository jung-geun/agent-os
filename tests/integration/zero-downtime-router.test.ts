import {createServer,request as httpRequest,type IncomingMessage,type Server} from 'node:http';
import {afterEach,describe,expect,it} from 'vitest';
import {implementations,newRouter} from './rust-supervisor.ts';

/*
 * The L4 router in front of 127.0.0.1:<controlPort> (docs/zero-downtime-update.md §1): new connections go to the current target,
 * a connection already open (a streaming response, a WebSocket upgrade) stays with the generation it was joined to.
 */
describe.each(implementations)('Control router (%s)',implementation=>{
 const servers:Server[]=[],sockets=new Set<import('node:net').Socket>();let router:ReturnType<typeof newRouter>|undefined;
 afterEach(async()=>{await router?.close(true);for(const socket of sockets)socket.destroy();sockets.clear();for(const server of servers.splice(0)){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}});
 async function generation(name:string){
  const server=createServer((request,response)=>{
   if(request.url==='/stream'){response.writeHead(200,{'content-type':'text/event-stream'});response.write('data: '+name+'-1\n\n');const timer=setInterval(()=>response.write('data: '+name+'-tick\n\n'),30);request.once('close',()=>clearInterval(timer));return;}
   response.writeHead(200,{'content-type':'application/json',connection:'close'});response.end(JSON.stringify({name}));
  });
  server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});
  server.on('upgrade',(_request,socket)=>{socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n');socket.on('data',data=>socket.write(name+':'+data.toString()));});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));servers.push(server);
  const address=server.address();return {name,port:typeof address==='object'&&address?address.port:0};
 }
 const get=(port:number,path:string)=>new Promise<IncomingMessage>((resolve,reject)=>{const request=httpRequest({host:'127.0.0.1',port,path,agent:false},resolve);request.once('error',reject);request.end();});
 const body=async(response:IncomingMessage)=>{let text='';for await(const chunk of response)text+=chunk;return text;};

 it('switches new connections, keeps an open stream and an upgraded connection on the old generation, refuses without a target',async()=>{
  const a=await generation('a'),b=await generation('b');
  router=newRouter(implementation,{port:0});const port=await router.listen();
  // No target yet: the connection is refused (closed) rather than parked.
  await expect(get(port,'/')).rejects.toThrow();
  await router.setTarget({id:'a',port:a.port});
  expect(JSON.parse(await body(await get(port,'/')))).toEqual({name:'a'});
  const stream=await get(port,'/stream');
  const received:string[]=[];stream.on('data',chunk=>received.push(String(chunk)));
  const upgraded=await new Promise<import('node:net').Socket>((resolve,reject)=>{const request=httpRequest({host:'127.0.0.1',port,path:'/ws',agent:false,headers:{connection:'Upgrade',upgrade:'test'}});request.once('upgrade',(_response,socket)=>resolve(socket));request.once('error',reject);request.end();});
  await router.setTarget({id:'b',port:b.port});
  expect(JSON.parse(await body(await get(port,'/')))).toEqual({name:'b'});
  expect(await router.openConnections('a')).toBe(2);
  await new Promise(resolve=>setTimeout(resolve,150));
  expect(received.join('')).toContain('a-tick');
  expect(received.join('')).not.toContain('b-');
  const echoed=new Promise<string>(resolve=>upgraded.once('data',data=>resolve(String(data))));upgraded.write('hello');
  expect(await echoed).toBe('a:hello');
  stream.destroy();upgraded.destroy();
  await new Promise(resolve=>setTimeout(resolve,100));
  expect(await router.openConnections('a')).toBe(0);
  expect(await router.stats()).toMatchObject({target:{id:'b'},refused:1});
 });
});
