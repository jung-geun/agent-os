import {test} from 'vitest';
import assert from 'node:assert/strict';
import {ApiError} from '../../apps/web/src/api.ts';
import {ShellLink,shellLinkLimits,shellLinkMessages,type ShellEventSource} from '../../apps/web/src/web-shell-link.ts';

// Fake client id (not a real browser's).
const CLIENT='00000000-0000-4000-8000-00000000fa4e';
const stale=()=>new ApiError('stale_shell_target','바탕화면 연결이 만료되었습니다.',409);
const unavailable=()=>new ApiError('request_failed','서버가 요청을 처리하지 못했습니다 (502).',502);

class FakeSource implements ShellEventSource {
 readyState=0;onerror:((event:Event)=>void)|null=null;closed=false;
 readonly listeners=new Map<string,((event:MessageEvent<string>)=>void)[]>();
 constructor(readonly url:string){}
 addEventListener(type:string,listener:(event:MessageEvent<string>)=>void){this.listeners.set(type,[...this.listeners.get(type)??[],listener]);}
 emit(type:string,data:string){for(const listener of this.listeners.get(type)??[])listener({data} as MessageEvent<string>);}
 connected(){this.readyState=1;this.emit('connected',JSON.stringify({targetId:CLIENT}));}
 /** closed: the browser gave up (an HTTP error answer); otherwise it retries by itself. */
 drop(closed:boolean){this.readyState=closed?2:0;this.onerror?.({} as Event);}
 close(){this.closed=true;this.readyState=2;}
}
const settle=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
class Clock {
 now=0;private seq=0;private tasks:{at:number;id:number;callback:()=>void}[]=[];
 set=(callback:()=>void,ms:number)=>{const id=++this.seq;this.tasks.push({at:this.now+ms,id,callback});return id;};
 clear=(handle:unknown)=>{this.tasks=this.tasks.filter(task=>task.id!==handle);};
 async advance(ms:number){
  const until=this.now+ms;await settle();
  for(;;){this.tasks.sort((a,b)=>a.at-b.at||a.id-b.id);const next=this.tasks[0];if(!next||next.at>until)break;this.tasks.shift();this.now=next.at;next.callback();await settle();}
  this.now=until;await settle();
 }
}
function harness(answer:(body:Record<string,unknown>)=>Promise<unknown>){
 const clock=new Clock(),sources:FakeSource[]=[],problems:string[]=[],posts:Record<string,unknown>[]=[];
 const link=new ShellLink({clientId:CLIENT,open:url=>{const source=new FakeSource(url);sources.push(source);return source;},post:async body=>{posts.push(body);return answer(body);},
  snapshot:()=>({focused:true,windows:[],pins:[]}),onConnected:()=>{},onCommand:()=>{},onCancel:()=>{},onProblem:message=>problems.push(message),timers:{set:clock.set,clear:clock.clear}});
 return {clock,sources,problems,posts,link,last:()=>sources.at(-1)!};
}

test('a desktop reports only once its stream registered, and a stale answer after a generation switch re-registers quietly',async()=>{
 let mode:'ok'|'stale'='ok';
 const h=harness(async()=>{if(mode==='stale')throw stale();return {accepted:true};});
 h.link.start();h.link.schedule(true);await h.clock.advance(1_000);
 assert.equal(h.sources.length,1);assert.equal(h.posts.length,0,'no report before `connected` (it would be answered 409)');
 h.last().connected();await h.clock.advance(0);assert.equal(h.posts.length,1);
 // Zero-downtime update: reports now reach the next generation, which does not hold this registration.
 mode='stale';h.link.acknowledge({id:'00000000-0000-4000-8000-0000000000a1',status:'applied'} as never);await h.clock.advance(500);
 assert.equal(h.sources[0]!.closed,true,'the old stream is closed');assert.equal(h.sources.length,2,'and reopened at once');
 mode='ok';const before=h.posts.length;h.last().connected();await h.clock.advance(0);
 assert.equal(h.posts.length,before+1);assert.ok(h.posts.at(-1)!.ack,'the pending acknowledgement is reported after re-registering');
 assert.deepEqual(h.problems,[],'no owner-visible message for a self-healing switch');
 h.link.stop();
});

test('transient report failures are retried quietly; a lasting failure is told once and cleared on recovery',async()=>{
 let failing=3;
 const h=harness(async()=>{if(failing>0){failing--;throw unavailable();}return {accepted:true};});
 h.link.start();h.last().connected();await h.clock.advance(5_000);
 assert.equal(h.posts.length,4,'three failures, then the retry succeeds');assert.deepEqual(h.problems,[]);
 failing=Infinity;h.link.schedule(true);await h.clock.advance(60_000);
 assert.ok(h.posts.length>4+shellLinkLimits.reportFailures);
 assert.deepEqual(h.problems,[shellLinkMessages.report],'one message, not one per failure');
 failing=0;await h.clock.advance(shellLinkLimits.maxReportBackoffMs);
 assert.deepEqual(h.problems,[shellLinkMessages.report,''],'recovery clears it');
 h.link.stop();
});

test('a dropped stream is reopened (HTTP error) or waited for (browser retry); only a drop past the grace is shown',async()=>{
 const h=harness(async()=>({accepted:true}));
 h.link.start();h.last().connected();await h.clock.advance(0);
 // A generation switch closes the stream and the next generation's router answers an error once: reopen, quietly.
 h.last().drop(true);await h.clock.advance(999);assert.equal(h.sources.length,1);await h.clock.advance(1);assert.equal(h.sources.length,2);
 h.last().connected();await h.clock.advance(0);assert.deepEqual(h.problems,[]);
 // Control restarting: the browser retries by itself; nothing is shown before the grace ends.
 h.last().drop(false);await h.clock.advance(shellLinkLimits.streamGraceMs-1);assert.deepEqual(h.problems,[]);
 const posts=h.posts.length;h.link.schedule(true);await h.clock.advance(0);assert.equal(h.posts.length,posts,'no reports while unregistered');
 await h.clock.advance(1);assert.deepEqual(h.problems,[shellLinkMessages.stream]);
 h.last().connected();await h.clock.advance(0);
 assert.deepEqual(h.problems,[shellLinkMessages.stream,'']);assert.equal(h.posts.length,posts+1,'registration reports the latest state at once');
 h.link.stop();
});

test('real problems are shown once with what to do: a server that never knows this desktop, a signed-out session',async()=>{
 const h=harness(async()=>{throw stale();});
 h.link.start();
 // Each round registers again (the stream reopens with a growing delay, under 10 s here) and is answered stale again.
 for(let round=0;round<shellLinkLimits.staleReconnects+2;round++){
  h.last().connected();await h.clock.advance(10_000);
  if(round<shellLinkLimits.staleReconnects-1)assert.deepEqual(h.problems,[],'round '+round+': still self-healing');
 }
 assert.equal(h.sources.length,shellLinkLimits.staleReconnects+3);
 assert.deepEqual(h.problems,[shellLinkMessages.stale]);assert.match(shellLinkMessages.stale,/새로고침/);
 h.link.stop();
 const signedOut=harness(async()=>{throw new ApiError('unauthorized','Owner authentication required',401);});
 signedOut.link.start();signedOut.last().connected();await signedOut.clock.advance(60_000);
 assert.equal(signedOut.posts.length,1,'no retry loop against a signed-out session');
 assert.deepEqual(signedOut.problems,[shellLinkMessages.signedOut]);assert.match(shellLinkMessages.signedOut,/로그인/);
 signedOut.link.stop();
});
