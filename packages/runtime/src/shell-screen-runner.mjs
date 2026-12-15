import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

// Network namespace has no interfaces except loopback. Origin HTTP and SSE use
// the joined docker-exec pipe; Chromium has no host mounts or TCP host route.
const origin='http://127.0.0.1:8080';
const responses=new Map();let httpSequence=0;
const proxy=createServer((request,response)=>{
 if(request.headers.host!=='127.0.0.1:8080'){response.writeHead(403).end();return;}
 const id=++httpSequence,chunks=[];let bytes=0;
 responses.set(id,response);
 response.on('close',()=>{responses.delete(id);process.stdout.write(JSON.stringify({httpCancel:id})+'\n');});
 request.on('data',chunk=>{bytes+=chunk.length;if(bytes>16*1024*1024){request.destroy();return;}chunks.push(chunk);});
 request.on('end',()=>process.stdout.write(JSON.stringify({http:{id,method:request.method,path:request.url,headers:request.headers,body:Buffer.concat(chunks).toString('base64')}})+'\n'));
});
const listening=Promise.withResolvers();proxy.once('error',listening.reject);proxy.listen(8080,'127.0.0.1',listening.resolve);await listening.promise;
const chrome=spawn('/usr/bin/chromium',[
 '--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking',
 '--disable-component-update','--disable-sync','--password-store=basic','--disable-breakpad',
 '--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir=/tmp/chromium',
 '--window-size=1280,720','about:blank',
],{stdio:['ignore','ignore','pipe']});
chrome.stderr.resume();
chrome.once('exit',()=>process.exit(1));
let port;
for(let i=0;i<200;i++){
 try{port=Number((await readFile('/tmp/chromium/DevToolsActivePort','utf8')).split('\n')[0]);break;}catch{}
 await delay(50);
}
if(!port)throw new Error('Chromium failed to start');
const targets=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page=targets.find(value=>value.type==='page');
const socket=new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
const pending=new Map();let sequence=0;
function command(method,params={}){
 const id=++sequence;
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{pending.delete(id);reject(new Error('CDP timeout'));},15000);
  pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));
 });
}
socket.onmessage=({data})=>{
 const message=JSON.parse(data),request=pending.get(message.id);
 if(request){pending.delete(message.id);clearTimeout(request.timer);message.error?request.reject(new Error('CDP rejected command')):request.resolve(message.result);}
 if(message.method==='Fetch.requestPaused'){
  const {requestId,request:paused}=message.params;
  let allowed=false;try{allowed=new URL(paused.url).origin===origin;}catch{}
  void command(allowed?'Fetch.continueRequest':'Fetch.failRequest',allowed?{requestId}:{requestId,errorReason:'BlockedByClient'}).catch(()=>{});
 }
};
await command('Page.enable');
await command('Page.navigate',{url:'chrome://sandbox/'});
let sandbox=false;
for(let i=0;i<100;i++){
 const result=await command('Runtime.evaluate',{expression:`JSON.stringify(Array.from(document.querySelectorAll('tr')).map(r=>Array.from(r.querySelectorAll('td')).map(c=>c.textContent.trim())))`,returnByValue:true});
 const rows=JSON.parse(result.result.value??'[]'),yes=label=>rows.some(([name,value])=>name===label&&value==='Yes');
 sandbox=(yes('Namespace sandbox')||rows.some(([name,value])=>name==='Layer 1 Sandbox'&&value==='Namespace'))&&yes('PID namespaces')&&yes('Network namespaces')&&yes('Seccomp-BPF sandbox');
 if(sandbox)break;await delay(50);
}
if(!sandbox)throw new Error('Chromium sandbox is not active');
await command('Emulation.setDeviceMetricsOverride',{width:1280,height:720,deviceScaleFactor:1,mobile:false});
// A presentation-only cursor lives inside this isolated target, so both the
// tool screenshot and the owner monitor show the actual dispatched position.
// Its DOM is never accepted as evidence of authority or successful work.
await command('Page.addScriptToEvaluateOnNewDocument',{source:`(()=>{
 const mount=()=>{
  const cursor=document.createElement('div');
  cursor.setAttribute('aria-hidden','true');
  Object.assign(cursor.style,{position:'fixed',left:'0',top:'0',width:'22px',height:'30px',pointerEvents:'none',zIndex:'2147483647',display:'none'});
  const shadow=cursor.attachShadow({mode:'closed'}),svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 22 30');svg.setAttribute('width','22');svg.setAttribute('height','30');
  const path=document.createElementNS('http://www.w3.org/2000/svg','path');
  path.setAttribute('d','M2 2v23l6-6 5 10 4-2-5-10h8Z');path.setAttribute('fill','#1266dc');path.setAttribute('stroke','#fff');path.setAttribute('stroke-width','2');
  svg.append(path);shadow.append(svg);document.documentElement.append(cursor);
  document.addEventListener('pointermove',event=>{if(!event.isTrusted)return;cursor.style.display='block';cursor.style.transform='translate('+event.clientX+'px,'+event.clientY+'px)';},{capture:true,passive:true});
  window.addEventListener('resize',()=>{cursor.style.display='none';},{passive:true});
 };
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount,{once:true});else mount();
})()`});
await command('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
lines.on('line',line=>{
 const input=JSON.parse(line);
 if(input.httpResponse){
  const value=input.httpResponse,response=responses.get(value.id);if(!response)return;
  if(value.status)response.writeHead(value.status,value.headers);
  if(value.chunk)response.write(Buffer.from(value.chunk,'base64'));
  if(value.end){response.end();responses.delete(value.id);}return;
 }
 void command(input.method,input.params).then(result=>process.stdout.write(JSON.stringify({id:input.id,result})+'\n'),()=>process.stdout.write(JSON.stringify({id:input.id,error:'screen_protocol_failed'})+'\n'));
});
lines.on('close',()=>{socket.close();for(const response of responses.values())response.destroy();proxy.close();chrome.kill('SIGTERM');});
await command('Page.navigate',{url:origin});
process.stdout.write(JSON.stringify({ready:true,sandbox:true})+'\n');
