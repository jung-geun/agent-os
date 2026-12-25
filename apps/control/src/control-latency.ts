import {monitorEventLoopDelay} from 'node:perf_hooks';
import type {FastifyInstance} from 'fastify';

// A fixed vocabulary. Never retain URLs, IDs, SQL, model output, request bodies or headers.
const operations=new Map(Object.entries({
 'POST /api/native-agent/sessions/:id/messages':'message',
 'POST /api/native-agent/runs/:id/cancel':'stop',
 'GET /api/native-agent/sessions':'sessions',
 'GET /api/native-agent/dashboard':'dashboard',
 'PUT /api/native-agent/sessions/:id/permission-mode':'permission-mode',
 'PUT /api/native-agent/sessions/:id/model':'model',
 'GET /api/health':'health',
}));
export class LatencyWindow {
 private warned=-Infinity;
 private highest=new Map<string,number>();
 private latest='Control 지연: 수집 중';
 request(method:string,template:string|undefined,ms:number){const op=operations.get(method+' '+template);if(op)this.highest.set(op,Math.max(this.highest.get(op)??0,ms));}
 sample(now:number,p99:number,max:number,warn:(delayMs:number)=>void){
  const slow=[...this.highest].sort((a,b)=>b[1]-a[1]).slice(0,3).map(([op,ms])=>op+' '+Math.round(ms)+'ms');this.highest.clear();
  this.latest=`Control 지연 (최근 표본): 루프 p99 ${Math.round(p99)}ms · 최대 ${Math.round(max)}ms · 요청별 최대: ${slow.join(', ')||'없음'}`;
  if(max>250&&now-this.warned>=60_000){this.warned=now;warn(Math.round(max));}
 }
 summary(){return this.latest;}
}
export function registerControlLatency(app:FastifyInstance){
 const window=new LatencyWindow(),loop=monitorEventLoopDelay({resolution:20});loop.enable();
 app.addHook('onResponse',(req,reply,done)=>{window.request(req.method,req.routeOptions.url,reply.elapsedTime);done();});
 const timer=setInterval(()=>{if(loop.count){window.sample(performance.now(),loop.percentile(99)/1e6,loop.max/1e6,delayMs=>app.log.warn({delayMs},'Control event loop stalled'));loop.reset();}},5_000);timer.unref();
 app.addHook('onClose',async()=>{clearInterval(timer);loop.disable();});return window;
}
