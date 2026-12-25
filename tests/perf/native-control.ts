/** Node 24: node --import tsx tests/perf/native-control.ts 30. See docs/native-event-performance.md. */
import Fastify from 'fastify';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {loadavg} from 'node:os';
import {readFileSync,readdirSync} from 'node:fs';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {agentLimitsFile} from '../../apps/control/src/native-limits.ts';
import {ChatLane,LiveView} from '../../apps/control/src/channel-common.ts';
import {applyEvent,emptyChat} from '../../scripts/agentos-cli/chat-model.ts';
import {ConsoleEvent,consoleHistoryReducer,type ConsoleHistory} from '../../apps/web/src/task-console-model.ts';
import {NativeEvent} from '@agent-os/contracts/native-agent';
import {integrationFixture} from '../integration/fixtures.ts';
import {nativeSpec,nativeLightSpec,connectionId,scriptedModel,systemPromptOf,toolResults} from '../integration/native-model.ts';

const n=Number(process.argv[2]);if(![1,10,30,60].includes(n))throw Error('expected 1, 10, 30 or 60');
if(process.env.AGENT_OS_TEST_HOME)throw Error('use a fresh temporary home');
const fixture=await integrationFixture(),app=Fastify(),abort=new AbortController();
// The shipping main-run ceiling is 32. For 60 simultaneous agents use 30 real parent/child pairs.
const pairs=process.argv.includes('--pairs');if(pairs&&n!==60)throw Error('--pairs needs 60 runs');
const mains=pairs?n/2:n;
const model=scriptedModel(request=>{
 if(pairs&&!systemPromptOf(request).includes('agent started by AgentOS Agent')&&!toolResults(request).length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'read the fixture'}}]};
 return {hold:pause(180),text:'progress',tools:[{name:'read_file',args:{path:'sample.txt'}}]};
},[nativeSpec,nativeLightSpec]);
const workspace=join(fixture.root,'workspace');await mkdir(workspace);await writeFile(join(workspace,'sample.txt'),'fixture');
await fixture.store.set(agentLimitsFile,JSON.stringify({concurrentMainRuns:32,perAccount:64}));
const agent=new NativeAgentService(fixture.db,{home:fixture.config.home,workspaceRoot:workspace,protectedRoots:[fixture.config.privateDir],environment:{kind:'vm',evidence:['test']},models:model.api,store:fixture.store,audit:async()=>{}});
const loop=monitorEventLoopDelay({resolution:10}),samples=new Map<string,number[]>(),streams:Promise<void>[]=[];
const add=(name:string,ms:number)=>{const a=samples.get(name)??[];a.push(ms);samples.set(name,a);};
function children(pid:number):number{if(process.platform!=='linux')return 0;const ids=new Set<number>();for(const thread of readdirSync(`/proc/${pid}/task`))try{for(const id of readFileSync(`/proc/${pid}/task/${thread}/children`,'utf8').trim().split(/\s+/).map(Number))if(id)ids.add(id);}catch{}let count=ids.size;for(const id of ids)try{count+=children(id);}catch{}return count;}
try{
 await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:true});
 const owner=async()=>fixture.owner;registerNativeAgentRoutes(app,{agent,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
 app.get('/api/health',async()=>({status:'ok'}));const base=await app.listen({host:'127.0.0.1',port:0});
 const call=async(name:string,path:string,body?:unknown,method=body?'POST':'GET')=>{const t=performance.now();const r=await fetch(base+path,{method,...body?{headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{},signal:AbortSignal.timeout(60_000)});const value=await r.json();if(!r.ok)throw Error(`${name} ${r.status}: ${JSON.stringify(value)}`);add(name,performance.now()-t);return value;};
 const root='/api/native-agent',ids:string[]=[];
 for(let i=0;i<mains;i++)ids.push((await call('setup',root+'/sessions',{title:'load '+i})).id);
 const insert=fixture.db.raw.prepare("INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(?,?,'main','seed',?,'succeeded')");
 const seed=fixture.db.raw.prepare("WITH RECURSIVE series(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM series WHERE i<?) INSERT INTO native_events(session_id,run_id,type,payload) SELECT ?,?,'message.delta','{\"text\":\"seed\"}' FROM series");
 await fixture.db.tx(async()=>{for(const id of ids){const run=crypto.randomUUID();insert.run(run,id,'0'.repeat(64));seed.run(300000/mains,id,run);}});
 const after=Number(fixture.db.raw.prepare('SELECT MAX(seq) AS seq FROM native_events').get()!.seq),sid=ids[0]!,path=root+'/sessions/'+sid;
 const published=new Map<number,number>();const tui=emptyChat(sid);let web:ConsoleHistory|null={sessionId:sid,lastSeq:after,events:[],runs:new Map(),truncated:false};
 for(const client of ['web','tui']){
  const r=await fetch(base+path+'/events?after='+after,{signal:abort.signal});if(!r.ok)throw Error('SSE '+r.status);
  streams.push((async()=>{let buffer='';const reader=r.body!.pipeThrough(new TextDecoderStream()).getReader();try{for(;;){const {value,done}=await reader.read();if(done)break;buffer+=value;let end;while((end=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);if(!frame.startsWith('event: native\n'))continue;const e=NativeEvent.parse(JSON.parse(frame.slice(frame.indexOf('data: ')+6)));if(client==='web'){const parsed=ConsoleEvent.safeParse(e);if(parsed.success)web=consoleHistoryReducer(web,{type:'event',event:parsed.data});}else applyEvent(tui,e);const at=published.get(e.seq);if(at!==undefined)add(client+'Delivery',performance.now()-at);}}}catch(error){if(!abort.signal.aborted)throw error;}})());
 }
 const view=new LiveView({send:async()=>'1',edit:async(_id,text)=>{add('fakeDiscordEdit',performance.now()-Number(text.split(':')[1]));}},new ChatLane(100,abort.signal),2000,reason=>{throw Error(reason);});
 const unsub=agent.subscribe(sid,e=>{const at=performance.now();published.set(e.seq,at);view.set(e.seq+':'+at);});
 // Benchmark process only. Measure synchronous statement time, not mutex wait or setup/seed.
 const totals=new Map<string,number>(),probe=fixture.db.raw.prepare('SELECT 1'),prototype=Object.getPrototypeOf(probe);let sqlMs=0;
 for(const op of ['run','all','get']){const original=prototype[op];prototype[op]=function(this:{sourceSQL:string},...args:unknown[]){const begin=performance.now();try{return original.apply(this,args);}finally{const ms=performance.now()-begin;sqlMs+=ms;const key=this.sourceSQL;totals.set(key,(totals.get(key)??0)+ms);}};}
 samples.clear();loop.enable();const runs=await Promise.all(ids.map(id=>call('messageAccepted',root+'/sessions/'+id+'/messages',{message:'work',idempotencyKey:crypto.randomUUID()})));
 let active=0,rss=0,processes=1;
 const running=pairs?fixture.db.raw.prepare("SELECT count(*) AS n FROM native_runs WHERE state='running'"):null;
 for(let i=0;i<20;i++){
  await Promise.all([call('health','/api/health'),call('sessions',root+'/sessions'),call('dashboard',root+'/dashboard'),call('mode',path+'/permission-mode',{mode:i%2?'auto':'plan'},'PUT'),call('model',path+'/model',{connectionId,model:i%2?nativeSpec.id:nativeLightSpec.id},'PUT')]);
  active=Math.max(active,running?Number(running.get()!.n):agent.liveRunCount());rss=Math.max(rss,process.memoryUsage().rss);processes=Math.max(processes,1+children(process.pid));await pause(30);
 }
 await Promise.all(runs.map(run=>call('stop',root+'/runs/'+run.runId+'/cancel',{})));await view.flush();unsub();
 console.log(JSON.stringify({offered:n,...pairs?{mains,children:n-mains}:{},sqlMs,topSql:[...totals].sort((a,b)=>b[1]-a[1]).slice(0,5).map(([sql,ms])=>({sql:sql.slice(0,400),ms})),peakLive:active,modelRequests:model.requests.length,load:loadavg(),peakSampledRss:rss,peakSampledProcesses:processes,loopP99Ms:loop.percentile(99)/1e6,loopMaxMs:loop.max/1e6,ms:Object.fromEntries([...samples].map(([k,a])=>{a.sort((x,y)=>x-y);return [k,{count:a.length,p50:a[Math.ceil(.5*a.length)-1],p95:a[Math.ceil(.95*a.length)-1],p99:a[Math.ceil(.99*a.length)-1]}];}))}));
 if(pairs&&active!==n)throw Error(`only ${active} of ${n} simultaneous agents reached`);
}finally{loop.disable();abort.abort();await Promise.allSettled(streams);await agent.close();await app.close();await fixture.close();}
