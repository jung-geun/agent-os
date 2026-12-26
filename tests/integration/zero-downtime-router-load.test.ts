import {createHash,randomBytes} from 'node:crypto';
import {createConnection,createServer,type Server,type Socket} from 'node:net';
import {afterEach,describe,expect,it} from 'vitest';
import {implementations,newRouter} from './rust-supervisor.ts';

/* The Control router under load, the same cases for the TypeScript and the Rust one: many connections, large transfers, a slow reader. */
describe.each(implementations)('Control router under load (%s)',implementation=>{
 const servers:Server[]=[],sockets=new Set<Socket>();let router:ReturnType<typeof newRouter>|undefined;
 afterEach(async()=>{for(const socket of sockets)socket.destroy();sockets.clear();await router?.close(true);for(const server of servers.splice(0))await new Promise(resolve=>server.close(resolve));});
 const keep=(socket:Socket)=>{sockets.add(socket);socket.on('error',()=>undefined);socket.once('close',()=>sockets.delete(socket));return socket;};
 async function backend(serve:(socket:Socket)=>void){
  const server=createServer({allowHalfOpen:true},socket=>serve(keep(socket)));servers.push(server);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));return (server.address() as {port:number}).port;
 }
 async function start(port:number,id='a'){router=newRouter(implementation,{port:0});const listening=await router.listen();await router.setTarget({id,port});return listening;}
 const dial=(port:number)=>new Promise<Socket>((resolve,reject)=>{const socket=keep(createConnection({host:'127.0.0.1',port,allowHalfOpen:true},()=>resolve(socket)));socket.once('error',reject);});
 const until=async(holds:()=>boolean|Promise<boolean>,ms=10_000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await holds())return true;await new Promise(resolve=>setTimeout(resolve,20));}return false;};
 const next=(socket:Socket)=>new Promise<string>(resolve=>socket.once('data',data=>resolve(String(data))));

 it('joins 400 connections open at once, answers on each, and counts them down to none',async()=>{
  const port=await start(await backend(socket=>{socket.on('data',data=>socket.write('re:'+data));socket.on('end',()=>socket.end());}));
  // macOS resets some of a burst of about 100 or more connections, to a plain Node server too: there they are opened 50 at a time.
  const clients:Socket[]=[],wave=process.platform==='darwin'?50:400;
  // (Each lot is answered before the next, so that the router's own connections to the generation come in the same lots.)
  const answers:string[]=[];
  while(clients.length<400){
   const from=clients.length,lot=await Promise.all(Array.from({length:wave},()=>dial(port)));clients.push(...lot);
   answers.push(...await Promise.all(lot.map((client,index)=>{const answer=next(client);client.write('n'+(from+index));return answer;})));
  }
  expect(answers).toEqual(clients.map((_,index)=>'re:n'+index));
  expect(await router!.openConnections('a')).toBe(400);
  for(const client of clients)client.destroy();
  expect(await until(async()=>await router!.openConnections('a')===0)).toBe(true);
 },30_000);

 it('carries 64 MiB in both directions at the same time without changing a byte',async()=>{
  const up=randomBytes(1<<20),down=randomBytes(1<<20),rounds=64,hashOf=(block:Buffer)=>{const hash=createHash('sha256');for(let index=0;index<rounds;index++)hash.update(block);return hash.digest('hex');};
  const pour=async(socket:Socket,block:Buffer)=>{for(let index=0;index<rounds;index++)if(!socket.write(block))await new Promise(resolve=>socket.once('drain',resolve));};
  const received=createHash('sha256');let receivedBytes=0;
  const port=await start(await backend(socket=>{void pour(socket,down);socket.on('data',data=>{received.update(data);receivedBytes+=data.length;});}));
  const client=await dial(port),got=createHash('sha256');let gotBytes=0;client.on('data',data=>{got.update(data);gotBytes+=data.length;});
  await pour(client,up);
  expect(await until(()=>gotBytes>=rounds<<20&&receivedBytes>=rounds<<20,30_000)).toBe(true);
  expect(got.digest('hex')).toBe(hashOf(down));expect(received.digest('hex')).toBe(hashOf(up));
 },60_000);

 it('a reader that stops slows only its own sender; others go on, and it gets everything once it reads again',async()=>{
  const total=48<<20,block=Buffer.alloc(1<<16,7);let sent=0;
  const port=await start(await backend(socket=>{socket.once('data',data=>{
   if(String(data)!=='bulk'){socket.end('quick');return;}
   const more=()=>{while(sent<total){sent+=block.length;if(!socket.write(block)){socket.once('drain',more);return;}}socket.end();};more();
  });}));
  const slow=await dial(port);slow.pause();slow.write('bulk');
  // Socket buffers fill, then the sender is held back: what is under way stays far below the whole.
  let before=-1;expect(await until(async()=>{const same=sent>0&&sent===before;before=sent;await new Promise(resolve=>setTimeout(resolve,200));return same;})).toBe(true);
  expect(sent).toBeLessThan(total/2);
  const quick=await dial(port),answer=next(quick);quick.write('x');expect(await answer).toBe('quick');
  let got=0;const ended=new Promise(resolve=>slow.once('end',resolve));slow.on('data',data=>{got+=data.length;});slow.resume();await ended;
  expect(got).toBe(total);
 },60_000);

 it('a generation that closes after a large answer: the client still gets all of it',async()=>{
  const size=24<<20,port=await start(await backend(socket=>{socket.once('data',()=>socket.end(Buffer.alloc(size,1)));}));
  const client=await dial(port);let got=0;client.write('x');client.on('data',data=>{got+=data.length;});
  await new Promise(resolve=>client.once('end',resolve));expect(got).toBe(size);client.end();
  expect(await until(async()=>await router!.openConnections('a')===0)).toBe(true);
 },30_000);

 it('a large stream that was running at the switch ends in the old generation, unchanged; a dead generation ends its connections',async()=>{
  const pace=(name:string)=>backend(socket=>{socket.on('data',()=>{let count=0;const timer=setInterval(()=>{socket.write(name.repeat(1<<16));if(++count===40){clearInterval(timer);socket.end();}},5);});});
  const old=await pace('a'),fresh=await pace('b'),port=await start(old,'old');
  const read=async()=>{const client=await dial(port);let count=0;const kinds=new Set<number>();client.on('data',(data:Buffer)=>{count+=data.length;kinds.add(data[0]!);kinds.add(data.at(-1)!);});client.write('go');return {client,done:new Promise<{count:number;kinds:string}>(resolve=>client.once('end',()=>resolve({count,kinds:String.fromCharCode(...kinds)}))),count:()=>count};};
  const first=await read();expect(await until(()=>first.count()>0)).toBe(true);
  await router!.setTarget({id:'new',port:fresh});const second=await read();
  expect(await first.done).toEqual({count:40<<16,kinds:'a'});expect(await second.done).toEqual({count:40<<16,kinds:'b'});
  // Nothing listens there any more: a new client is let go instead of waiting.
  const gone=await backend(()=>undefined);await new Promise(resolve=>servers.pop()!.close(resolve));await router!.setTarget({id:'gone',port:gone});
  const client=await dial(port);await new Promise(resolve=>{client.once('close',resolve);client.once('end',()=>client.destroy());client.resume();});
  expect(await until(async()=>await router!.openConnections('gone')===0)).toBe(true);
 },30_000);
});

describe.runIf(implementations.includes('Rust'))('Control router (Rust): half-close',()=>{
 it('passes the end of the request on while the answer is still to come',async()=>{
  // The TypeScript router closes the client side as soon as the client ended its own (allowHalfOpen is off there).
  const server=createServer({allowHalfOpen:true},socket=>{let text='';socket.on('data',data=>{text+=data;});socket.on('end',()=>setTimeout(()=>socket.end('got '+text),100));});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const router=newRouter('Rust',{port:0});
  try{
   const port=await router.listen();await router.setTarget({id:'a',port:(server.address() as {port:number}).port});
   const answer=await new Promise<string>((resolve,reject)=>{let text='';const client=createConnection({host:'127.0.0.1',port,allowHalfOpen:true},()=>client.end('question'));client.on('data',data=>{text+=data;});client.once('end',()=>resolve(text));client.once('error',reject);});
   expect(answer).toBe('got question');
  }finally{await router.close(true);await new Promise(resolve=>server.close(resolve));}
 },15_000);
});
