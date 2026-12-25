/** Linux disposable Control workload. See docs/populated-control.md. Never accepts a database path. */
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {loadavg} from 'node:os';
import {get} from 'node:http';
import {Session} from 'node:inspector/promises';
import {setTimeout as pause} from 'node:timers/promises';
import Fastify from 'fastify';
import {integrationFixture} from '../integration/fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from '../integration/native-model.ts';
import {FakeDiscord,OWNER,TOKEN} from '../integration/fake-discord.ts';
import {FakeSlack,SLACK_BOT_TOKEN,SLACK_APP_TOKEN} from '../integration/fake-slack.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {SlackChannelService} from '../../apps/control/src/slack-channel.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {agentLimitsFile} from '../../apps/control/src/native-limits.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {collectUsagePage} from '../../apps/control/src/native-dashboard-usage.ts';
import {createMetricsHistory} from '../../apps/control/src/metrics-history.ts';
import {registerMetricsRoutes} from '../../apps/control/src/metrics-export.ts';
const n=Number(process.argv[2]),out=process.argv[3];
assert([0,2,8].includes(n)&&out&&!process.env.AGENT_OS_TEST_HOME,'use 0/2/8 and a profile output directory; no external home');
await mkdir(out,{recursive:true});
const f=await integrationFixture(),workspace=join(f.root,'ws');await mkdir(workspace);
const id=(i:number)=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
const db=f.db.raw;
function seed(){
 const session=db.prepare("INSERT INTO native_sessions(id,title,channel) VALUES(?,'Fixture','console')"),run=db.prepare("INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(?,?,'main','fixture',?,'succeeded')");
 const events=db.prepare(`WITH RECURSIVE series(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM series WHERE i<?) INSERT INTO native_events(session_id,run_id,type,payload) SELECT ?,?,CASE WHEN i%100=0 THEN 'model.usage' WHEN i%20=0 THEN 'tool.result' ELSE 'assistant.delta' END,CASE WHEN i%100=0 THEN ? WHEN i%20=0 THEN '{"name":"todo_write","isError":false}' ELSE '{"text":"synthetic journal delta for a completed conversation"}' END FROM series`);
 const usage=JSON.stringify({source:'main',connectionId,provider:'fixture',model:'fixture',input:10000,output:250,cacheRead:0,cacheWrite:0,cost:0,costSource:'none',stopReason:'stop'});
 db.exec('BEGIN');try{for(let i=0;i<600;i++){session.run(id(i));run.run(id(i+600),id(i),'a'.repeat(64));events.run(i<400?667:666,id(i),id(i+600),usage);}db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
 assert.equal(db.prepare('SELECT count(*) n FROM native_events').get()!.n,400000);
}
// Count executed JS-level global timers (not libuv/internal timers) and prepared SQLite statement calls.
let measuring=false,queries=0,timers=0,sqlMs=0;
for(const key of ['setInterval','setTimeout'] as const){
 const wrapped=new Proxy(globalThis[key],{apply(target,receiver,[fn,...args]){
  return Reflect.apply(target,receiver,[function(this:unknown,...a:unknown[]){if(measuring)timers++;return Reflect.apply(fn,this,a);},...args]);
 }});
 Reflect.set(globalThis,key,wrapped);
}
const statements=new Map<string,{n:number;ms:number}>();
const proto=Object.getPrototypeOf(db.prepare('SELECT 1'));
for(const op of ['get','all','run']){const original=proto[op];proto[op]=function(...args:unknown[]){if(!measuring)return original.apply(this,args);queries++;const at=performance.now();try{return original.apply(this,args);}finally{const ms=performance.now()-at;sqlMs+=ms;const sql=this.sourceSQL;const r=statements.get(sql)??{n:0,ms:0};r.n++;r.ms+=ms;statements.set(sql,r);}};}
let done=false,deltas=0,tools=0;
const model=scriptedModel(()=>done?{text:'finished'}:{text:'synthetic output. '.repeat(32),tools:[{name:'todo_write',args:{todos:[{content:'step',status:'in_progress'}]}}]});
const stream=model.api.streamApproved;
model.api.streamApproved=async function*(...args){for await(const event of stream(...args)){
 if(event.type==='text_delta'&&event.delta==='synthetic output. '.repeat(32)){
  for(let i=0;i<32;i++){if(!done)await pause(200);deltas++;yield {...event,delta:'synthetic output. ',partial:{...event.partial as object,content:[{type:'text',text:'synthetic output. '.repeat(i+1)}]}};}
 }else{if(event.type==='toolcall_end')tools++;yield event;}
}};
const generation={id:'fixture-control',alive:async()=>new Set(['fixture-control']),activeId:async()=>'fixture-control',isActive:()=>true,draining:()=>false,forwardCancel:async()=>null,forwardSteer:async()=>null};
const agent=new NativeAgentService(f.db,{generation,home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],models:model.api,environment:{kind:'vm',evidence:['fixture']},store:f.store,audit:async()=>{}});
const discord=new FakeDiscord(),slack=new FakeSlack(),app=Fastify(),abort=new AbortController(),prof=new Session();
const wait=async(fn:()=>boolean)=>{for(let i=0;i<400&&!fn();i++)await pause(50);assert(fn(),'fixture not ready: '+JSON.stringify({requests:model.requests.length,runs:db.prepare('SELECT state,error_code,error_message FROM native_runs WHERE rowid>600').all(),discord:[...discord.messages.values()].map(m=>m.content.slice(0,250)),slack:slack.posted('D0OWNER01').at(-1)?.params.text}));};
let dc:DiscordChannelService|undefined,sc:SlackChannelService|undefined;
try{
 seed();while(await collectUsagePage(f.db)){} // not a first-boot backfill benchmark
 await f.store.set(agentLimitsFile,JSON.stringify({concurrentMainRuns:16,perAccount:16}));
 await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:true});
 // Active sessions start with saved synthetic context, not an empty provider request.
 const dir=join(f.config.home,'native-agent','sessions');await mkdir(dir,{recursive:true});
 const historyText='This is synthetic historical conversation text. '.repeat(160);
 for(let i=0;i<n;i++)await writeFile(join(dir,id(i)+'.json'),JSON.stringify(Array.from({length:24},(_,turn)=>({role:'user',content:`Turn ${turn}: `+historyText,timestamp:1700000000000+turn}))));
 // Rebind two populated history rows to the incoming loopback DMs before submitting them normally.
 const submit=agent.submitExternal.bind(agent);agent.submitExternal=async input=>{
  db.prepare('UPDATE native_sessions SET channel=?,external_ref=? WHERE id=?').run(input.channel,input.externalRef,id(input.externalRef.startsWith('slack:')?1:0));return submit(input);
 };
 await discord.listen();await slack.listen();dc=new DiscordChannelService(f.store,agent,{apiBase:discord.apiBase});sc=new SlackChannelService(f.store,agent,{apiBase:slack.apiBase});
 await dc.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});await sc.update({enabled:true,botToken:SLACK_BOT_TOKEN,appToken:SLACK_APP_TOKEN,allowedUserIds:['U0OWNER01']});await wait(()=>dc!.status().state==='ready'&&sc!.status().state==='ready');
 const auth={ownerPrincipal:async()=>f.owner,requireOwnerMutation:async()=>f.owner};registerNativeAgentRoutes(app,{agent,auth});
 const history=createMetricsHistory({db:f.db,settings:f.store,home:f.config.home,stats:agent,statusbar:{quotaUsages:async()=>null},system:{status:async()=>{throw Error('fixture has no host sampler');}}});
 const metrics=registerMetricsRoutes(app,{auth,store:f.store,sources:history.sources});const token=await metrics.config.issueScrapeToken(new Date());
 const origin=await app.listen({host:'127.0.0.1',port:0});let bytes=0;
 const sse=async(path:string)=>new Promise<void>((resolve,reject)=>{const req=get(origin+path,{signal:abort.signal},res=>{if(res.statusCode!==200)return reject(Error('SSE '+res.statusCode));res.on('data',(chunk:Buffer)=>{if(measuring)bytes+=chunk.length;});resolve();});req.on('error',reject);});
 const scrape=async()=>{const res=await app.inject({url:'/metrics',headers:{authorization:'Bearer '+token}});assert.equal(res.statusCode,200);assert.match(res.payload,/agentos_build_info/);};
 const sidebar=async()=>{const res=await app.inject('/api/native-agent/sessions?background=1');assert.equal(res.statusCode,200,res.payload);};
 await scrape();await sidebar();
 if(n){const prompt='Review this synthetic context. '+'example context '.repeat(110);discord.message(prompt);slack.message('U0OWNER01',prompt);for(let i=2;i<n;i++){await agent.submit(id(i),{message:prompt,idempotencyKey:'bench'+i});}await wait(()=>agent.liveRunCount()===n&&model.requests.length>=n);}
 // Fail in setup, not halfway through a profile, if a channel starts a fresh session or the saved history is discarded.
 for(const request of model.requests.slice(0,n)){
  const context=JSON.stringify(request.context);
  assert(context.includes('Turn 0: '+historyText)&&context.includes('Turn 23: '+historyText),'model did not receive the seeded history');
 }
 const watched=n?String(db.prepare("SELECT session_id FROM native_runs WHERE state='running' ORDER BY rowid LIMIT 1").get()!.session_id):id(0);
 await sse('/api/native-agent/sessions/'+watched+'/events?after='+await agent.lastSeq(watched));await sse('/api/native-agent/dashboard/inbox-events');
 const profiling=!process.argv.includes('--counts-only');global.gc?.();prof.connect();if(profiling){await prof.post('HeapProfiler.startSampling',{samplingInterval:32768,includeObjectsCollectedByMajorGC:true,includeObjectsCollectedByMinorGC:true});await prof.post('Profiler.enable');await prof.post('Profiler.start');}
 const start=performance.now(),cpu=process.cpuUsage(),m0=process.memoryUsage();let peak=m0.rss;deltas=tools=0;measuring=true;
 for(let t=0;t<30;t++){await pause(Math.max(0,start+t*1000-performance.now()));if(t===0){const bar=await app.inject('/api/native-agent/statusbar?background=1&storedQuota=1&waitReasons=1&tzOffset=0');assert.equal(bar.statusCode,200,bar.payload);}if(t%15===0)await scrape();if(t%(n?3:8)===0)await sidebar();peak=Math.max(peak,process.memoryUsage.rss());}
 await pause(Math.max(0,start+30000-performance.now()));measuring=false;const elapsed=performance.now()-start,cost=process.cpuUsage(cpu),end=process.memoryUsage();assert.equal(agent.liveRunCount(),n);assert(!n||tools>=n);
 if(profiling){const {profile}=await prof.post('Profiler.stop'),heap=await prof.post('HeapProfiler.stopSampling');
 await writeFile(join(out,`${n}.cpuprofile`),JSON.stringify(profile));await writeFile(join(out,`${n}.heapprofile`),JSON.stringify(heap.profile));}
 await writeFile(join(out,`${n}.sql.json`),JSON.stringify([...statements].sort((a,b)=>b[1].ms-a[1].ms),null,2));
 const result={n,elapsed,cpuPct:(cost.user+cost.system)/(elapsed*10),queries,timers,sqlMs,peak,processMaxKiB:process.resourceUsage().maxRSS,startMemory:m0,endMemory:end,tools,deltas,bytes,load:loadavg()};console.log(JSON.stringify(result));await writeFile(join(out,`${n}.json`),JSON.stringify(result,null,2));
}finally{done=true;abort.abort();prof.disconnect();await app.close();await dc?.close();await sc?.close();await agent.close();await discord.close();await slack.close();await f.close();}
