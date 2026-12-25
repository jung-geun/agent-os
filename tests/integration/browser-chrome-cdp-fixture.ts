import {createServer} from 'node:http';
import {WebSocketServer,type WebSocket} from 'ws';

export const first='FIRSTTAB123',second='SECONDTAB123';
export const fixtureUrl='https://fixture.example/';

export async function fakeCdp(){
 const tabs=[{id:first,type:'page',url:fixtureUrl,title:'First'},{id:second,type:'page',url:fixtureUrl+'two',title:'Second'}];
 const calls:{tab:string;method:string;params:Record<string,unknown>}[]=[];
 const sockets=new Map<string,WebSocket>();
 const server=createServer((request,response)=>{
  if(request.url==='/json/list')response.end(JSON.stringify(tabs.map(tab=>({...tab,webSocketDebuggerUrl:'ws://not-loopback.invalid'}))));
  else{response.statusCode=404;response.end();}
 });
 const wss=new WebSocketServer({server});
 const emit=(tab:string,method:string,params:unknown)=>sockets.get(tab)?.send(JSON.stringify({method,params}));
 const frame=(tab:string,data='jpeg')=>emit(tab,'Page.screencastFrame',{sessionId:7,data:Buffer.from(data).toString('base64'),metadata:{deviceWidth:800,deviceHeight:600}});
 const navigate=(tab:string,url:string)=>{
  tabs.find(page=>page.id===tab)!.url=url;
  emit(tab,'Page.frameNavigated',{frame:{id:tab,url}});
 };
 wss.on('connection',(socket,request)=>{
  const tab=request.url!.split('/').at(-1)!;
  sockets.set(tab,socket);socket.once('close',()=>{if(sockets.get(tab)===socket)sockets.delete(tab);});
  socket.on('message',raw=>{
   const {id,method,params}=JSON.parse(raw.toString());calls.push({tab,method,params});
   const result=method==='Page.getFrameTree'?{frameTree:{frame:{id:tab,url:tabs.find(page=>page.id===tab)!.url}}}:{};
   socket.send(JSON.stringify({id,result}));
   if(method==='Page.startScreencast')frame(tab);
  });
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 return {port:(server.address() as {port:number}).port,calls,sockets,tabs,frame,navigate,close:async()=>{
  for(const socket of wss.clients)socket.terminate();wss.close();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
 }};
}
