// Measurement-only gateway client, not a production connector: no message delivery or resume protocol.
const {parentPort,workerData}=require('node:worker_threads');
const socket=new WebSocket(workerData.url);
let timer;let awaiting=false;
const beat=()=>{
 if(awaiting){socket.close();return;}
 socket.send(JSON.stringify({op:1,d:null}));awaiting=true;
 timer=setTimeout(beat,100);
};
socket.addEventListener('message',event=>{
 const frame=JSON.parse(String(event.data));
 if(frame.op===10){
  socket.send(JSON.stringify({op:2,d:{token:'measurement-only',intents:0,properties:{}}}));
  timer=setTimeout(beat,frame.d.heartbeat_interval);
 }else if(frame.op===11)awaiting=false;
 else if(frame.op===0&&frame.t==='READY')parentPort.postMessage({ready:true});
});
socket.addEventListener('close',()=>{clearTimeout(timer);parentPort.postMessage({closed:true});});
socket.addEventListener('error',()=>parentPort.postMessage({error:true}));
parentPort.on('message',message=>{if(message==='close'){clearTimeout(timer);socket.close();}});
