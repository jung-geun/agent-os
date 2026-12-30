// Independent fake gateway clock: the measured application's event loop cannot delay this server.
const {parentPort}=require('node:worker_threads');
const {createServer}=require('node:http');
const {WebSocketServer}=require('ws');
const {performance}=require('node:perf_hooks');
const {DatabaseSync}=require('node:sqlite');
let previous;const gaps=[];let connections=0;
const http=createServer((req,res)=>{
 res.setHeader('content-type','application/json');
 res.end(JSON.stringify(req.url==='/gateway/bot'?{url:`ws://127.0.0.1:${http.address().port}`}:{id:'999000111',username:'agentbot'}));
});
const sockets=new WebSocketServer({server:http});
sockets.on('connection',socket=>{
 connections++;
 socket.send(JSON.stringify({op:10,d:{heartbeat_interval:100}}));
 socket.on('message',raw=>{
  const frame=JSON.parse(String(raw));
  if(frame.op===2)socket.send(JSON.stringify({op:0,t:'READY',s:1,d:{resume_gateway_url:`ws://127.0.0.1:${http.address().port}`,session_id:'test',user:{id:'999000111',username:'agentbot'}}}));
  if(frame.op===1){const now=performance.now();if(previous!==undefined)gaps.push(now-previous);previous=now;socket.send(JSON.stringify({op:11,d:null}));}
 });
});
http.listen(0,'127.0.0.1',()=>parentPort.postMessage({port:http.address().port}));
parentPort.on('message',message=>{
 if(message.lock){const db=new DatabaseSync(message.lock);db.exec('BEGIN IMMEDIATE');parentPort.postMessage({locked:true});setTimeout(()=>{db.exec('COMMIT');db.close();},message.duration);}
 if(message==='reset'){gaps.length=0;previous=undefined;parentPort.postMessage({reset:true});}
 if(message==='report')parentPort.postMessage({gaps,connections});
 if(message==='close'){for(const socket of sockets.clients)socket.terminate();sockets.close();http.close();}
});
