/*
 * Numbers for docs/rust-supervisor.md, both supervisors: router throughput, added latency, memory and CPU with 200 connections.
 *   node --import tsx tests/perf/supervisor.ts <supervisor_diff>
 * The router runs in a process of its own (the TypeScript one as `router` of this file) between a backend and this client.
 */
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createConnection,createServer,type Socket} from 'node:net';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {ControlRouter} from '../../scripts/control-router.ts';

const own=fileURLToPath(import.meta.url),pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
if(process.argv[2]==='router'){
 const router=new ControlRouter({port:0});console.log(JSON.stringify({port:await router.listen()}));
 createInterface({input:process.stdin}).on('line',line=>{const {id,port}=JSON.parse(line) as {id:string;port:number};router.setTarget({id,port});console.log('{}');}).on('close',()=>process.exit());
}else{
 const server=createServer(socket=>{socket.setNoDelay(true);socket.on('error',()=>undefined);let first=true,sink=false;socket.on('data',data=>{
  if(first){first=false;if(data[0]===68){const block=Buffer.alloc(1<<18,1);let left=4096;const more=()=>{while(left-->0)if(!socket.write(block)){socket.once('drain',more);return;}socket.end();};more();return;}if(data[0]===85)sink=true;}
  if(!sink)socket.write(data);});socket.on('end',()=>socket.end('done'));});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const backend=(server.address() as {port:number}).port;
 const dial=(port:number)=>new Promise<Socket>((resolve,reject)=>{const socket=createConnection({host:'127.0.0.1',port,allowHalfOpen:true},()=>{socket.setNoDelay(true);resolve(socket);});socket.once('error',reject);});
 const usage=(pid:number)=>{const stat=readFileSync('/proc/'+pid+'/stat','utf8').split(') ')[1]!.split(' '),status=readFileSync('/proc/'+pid+'/status','utf8');return {cpu:(Number(stat[11])+Number(stat[12]))*10,rss:Number(/VmRSS:\s+(\d+)/.exec(status)![1])/1024,peak:Number(/VmHWM:\s+(\d+)/.exec(status)![1])/1024,pss:Number(/^Pss:\s+(\d+)/m.exec(readFileSync('/proc/'+pid+'/smaps_rollup','utf8'))![1])/1024};};
 const echo=(socket:Socket,data:Buffer)=>new Promise<void>(resolve=>{socket.once('data',()=>resolve());socket.write(data);});
 const latency=async(port:number)=>{const socket=await dial(port),times:number[]=[];await echo(socket,Buffer.alloc(128,65));for(let index=0;index<5000;index++){const from=process.hrtime.bigint();await echo(socket,Buffer.alloc(128,65));times.push(Number(process.hrtime.bigint()-from)/1000);}socket.destroy();times.sort((a,b)=>a-b);return {p50:times[2500]!.toFixed(0),p99:times[4950]!.toFixed(0)};};
 const down=async(port:number)=>{const socket=await dial(port);let bytes=0;const from=Date.now();socket.on('data',data=>{bytes+=data.length;});socket.write('D');await new Promise(resolve=>socket.once('end',resolve));socket.end();return Math.round(bytes/1048576/((Date.now()-from)/1000));};
 const up=async(port:number)=>{const socket=await dial(port),block=Buffer.alloc(1<<18,1);const from=Date.now();socket.write('U');await pause(20);for(let left=0;left<4096;left++)if(!socket.write(block))await new Promise(resolve=>socket.once('drain',resolve));socket.end();socket.resume();await new Promise(resolve=>socket.once('end',resolve));return Math.round(1024/((Date.now()-from)/1000));};
 const connects=async(port:number)=>{const from=Date.now();let done=0;await Promise.all(Array.from({length:32},async()=>{while(done++<4000){const socket=await dial(port);await echo(socket,Buffer.from('A'));socket.destroy();}}));return Math.round(4000/((Date.now()-from)/1000));};
 console.log('direct',JSON.stringify({latencyUs:await latency(backend),downMiBs:await down(backend),upMiBs:await up(backend),connectsPerSecond:await connects(backend)}));
 for(const [name,command] of [['TypeScript',[process.execPath,'--import','tsx',own,'router']],['Rust',[process.argv[2]!,'router','0']]] as [string,string[]][]){
  const from=Date.now(),child=spawn(command[0]!,command.slice(1),{stdio:['pipe','pipe','inherit']}),lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const {port}=JSON.parse((await lines.next()).value as string) as {port:number},startMs=Date.now()-from;
  child.stdin.write(JSON.stringify({op:'target',id:'a',port:backend})+'\n');await lines.next();
  const pid=child.pid!,start=usage(pid);await pause(10_000);const idle=usage(pid);
  const sockets=await Promise.all(Array.from({length:200},()=>dial(port)));await Promise.all(sockets.map(socket=>echo(socket,Buffer.from('A'))));
  const joined=usage(pid);await pause(10_000);const quiet=usage(pid);
  const until=Date.now()+10_000;let messages=0;await Promise.all(sockets.map(async socket=>{while(Date.now()<until){await echo(socket,Buffer.alloc(512,65));messages++;await pause(50);}}));const busy=usage(pid);
  for(const socket of sockets)socket.destroy();
  const result={startMs,idleRssMiB:idle.rss.toFixed(1),idlePssMiB:idle.pss.toFixed(1),idleCpuPercent:(idle.cpu-start.cpu)/100,rss200MiB:quiet.rss.toFixed(1),cpu200QuietPercent:(quiet.cpu-joined.cpu)/100,cpu200BusyPercent:(busy.cpu-quiet.cpu)/100,messagesPerSecond:Math.round(messages/10),
   latencyUs:await latency(port),downMiBs:await down(port),upMiBs:await up(port),connectsPerSecond:await connects(port)};
  console.log(name,JSON.stringify({...result,peakRssMiB:usage(pid).peak.toFixed(1)}));child.kill();
 }
 server.close();process.exit();
}
