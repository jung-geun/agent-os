import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {cleanSample,defaultRetention,MetricsHistoryStore,parseSelector} from '../../apps/control/src/metrics-history-store.ts';
import {collectHistoryFamilies,familySamples,MetricsHistoryService,metricsHistorySettingRows,newHistoryMemory,readHistorySettings,registerMetricsHistoryRoutes,type HistoryExtras} from '../../apps/control/src/metrics-history.ts';
import type {MetricFamily,MetricsSources,MetricsStore} from '../../apps/control/src/metrics-export.ts';

const memoryStore=():MetricsStore&{files:Map<string,string>}=>{const files=new Map<string,string>();return {files,get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}};};
/** The history is retired (0.1.28: off by default, Prometheus instead); the recorder tests switch it back on like an owner would. */
const recordingStore=async()=>{const store=memoryStore();await metricsHistorySettingRows(store).find(row=>row.key==='metrics.history.enabled')!.write(true);return store;};
const T0=Date.parse('2026-03-10T00:00:00Z');
let dir='';
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'metrics-history-'));});
afterEach(()=>{rmSync(dir,{recursive:true,force:true});});
const gauge=(name:string,value:number,labels:Record<string,string>={})=>({name,labels,kind:'gauge' as const,value});
const counter=(name:string,value:number,labels:Record<string,string>={})=>({name,labels,kind:'counter' as const,value});
function open(clock:{now:number}){return new MetricsHistoryStore(join(dir,'m','metrics.sqlite'),{now:()=>clock.now});}
const SQL=(store:MetricsHistoryStore)=>(store as unknown as {db:import('node:sqlite').DatabaseSync}).db;

describe('storage',()=>{
 it('batches writes and answers a query with the raw tier',()=>{
  const clock={now:T0},store=open(clock);
  for(let i=0;i<20;i++){clock.now=T0+i*15_000;store.append([gauge('agentos_cpu_usage_ratio',i/20),gauge('agentos_runs_active_by_role',i,{role:'main',state:'running'})]);expect(store.queued).toBe(2);store.flush();}
  const result=store.query({name:'agentos_cpu_usage_ratio',from:T0/1000,to:(T0+300_000)/1000,step:15});
  expect(result.tier).toBe('raw');expect(result.series).toHaveLength(1);expect(result.series[0]!.points).toHaveLength(20);
  expect(result.series[0]!.points[3]).toEqual([(T0+45_000),3/20]);
  // selectors and label matching
  expect(store.query({name:'agentos_runs_active_by_role',match:{role:'task'},from:T0/1000,to:T0/1000+300,step:15}).series).toHaveLength(0);
  expect(parseSelector('agentos_runs_active_by_role{role="main",state="running"}')).toEqual({name:'agentos_runs_active_by_role',match:{role:'main',state:'running'}});
  expect(parseSelector('bad name')).toBeNull();expect(parseSelector('a{b=c}')).toBeNull();
  store.close();
 });
 it('rolls up average, maximum and last, and derives counter rates with resets',()=>{
  const clock={now:T0},store=open(clock);
  // gauge 1..4 within minute one (every 15 s), counter 0,10,20,30 then reset to 5,15 in minute two
  const gv=[1,2,3,4,10,0,5,5],cv=[0,10,20,30,5,15,25,35];
  for(let i=0;i<8;i++){clock.now=T0+i*15_000;store.append([gauge('g',gv[i]!),counter('c_total',cv[i]!)]);store.flush();}
  clock.now=T0+3*60_000;store.rollup();
  const db=SQL(store);
  const rows=db.prepare("SELECT ts,avg,max,last FROM minute WHERE series_id=(SELECT id FROM series WHERE name='g') ORDER BY ts").all();
  expect(rows).toEqual([{ts:T0/1000,avg:2.5,max:4,last:4},{ts:T0/1000+60,avg:5,max:10,last:5}]);
  expect(Number(db.prepare("SELECT value FROM meta WHERE key='minute_done'").get()!.value)).toBe(T0/1000+180);
  // rate over a 60 s step from the minute tier: minute two's last (35) vs minute one's last (30) → 5/60
  const rate=store.query({name:'c_total',from:T0/1000,to:T0/1000+179,step:60,agg:'rate'});
  expect(rate.tier).toBe('minute');expect(rate.series[0]!.points).toEqual([[(T0/1000+60)*1000,5/60]]);
  const sum=store.query({name:'c_total',from:T0/1000,to:T0/1000+179,step:60,agg:'sum'});expect(sum.series[0]!.points).toEqual([[(T0/1000+60)*1000,5]]);
  // counter reset between buckets counts the new value from zero
  const reset=store.query({name:'c_total',from:T0/1000,to:T0/1000+119,step:15,agg:'rate'});
  expect(reset.series[0]!.points.map(p=>p[1]).map(v=>Math.round(v*15))).toEqual([10,10,10,5,10,10,10]);
  const max=store.query({name:'g',from:T0/1000,to:T0/1000+179,step:60,agg:'max'});expect(max.series[0]!.points.map(p=>p[1])).toEqual([4,10]);
  const avg=store.query({name:'g',from:T0/1000,to:T0/1000+179,step:60,agg:'avg'});expect(avg.series[0]!.points.map(p=>p[1])).toEqual([2.5,5]);
  // grouping across series adds rates
  store.close();
 });
 it('sums grouped series and keeps hour roll-ups of minute rows',()=>{
  const clock={now:T0},store=open(clock);
  for(let i=0;i<240;i++){clock.now=T0+i*30_000;store.append([counter('t_total',i*2,{tool:'a'}),counter('t_total',i,{tool:'b'}),gauge('x',i%60)]);store.flush();}
  clock.now=T0+3*3600_000;store.rollup();
  const hours=SQL(store).prepare("SELECT ts,avg,max FROM hour WHERE series_id=(SELECT id FROM series WHERE name='x') ORDER BY ts").all();
  expect(hours).toHaveLength(2);expect(hours[0]).toMatchObject({ts:T0/1000,max:59});expect(Number((hours[0] as {avg:number}).avg)).toBeCloseTo(29.5,5);
  const grouped=store.query({name:'t_total',from:T0/1000,to:T0/1000+7200,step:600,agg:'rate',by:[]});
  expect(grouped.series).toHaveLength(1);expect(grouped.series[0]!.points[2]![1]).toBeCloseTo(3/30,6);
  expect(store.query({name:'t_total',from:T0/1000,to:T0/1000+7200,step:600,agg:'rate',by:['tool']}).series.map(s=>s.labels.tool)).toEqual(['a','b']);
  store.close();
 });
 it('continues after a restart and keeps the roll-up watermark',()=>{
  const clock={now:T0},first=open(clock);
  for(let i=0;i<8;i++){clock.now=T0+i*15_000;first.append([gauge('g',i)]);first.flush();}
  clock.now=T0+120_000;first.rollup();first.close();
  const second=open(clock);
  expect(second.listSeries().map(s=>s.name)).toEqual(['g']);
  clock.now=T0+135_000;second.append([gauge('g',99)]);second.flush();clock.now=T0+240_000;second.rollup();
  const rows=SQL(second).prepare('SELECT ts,max FROM minute ORDER BY ts').all();
  expect(rows).toEqual([{ts:T0/1000,max:3},{ts:T0/1000+60,max:7},{ts:T0/1000+120,max:99}]);
  expect(second.status().series).toBe(1);
  second.close();
 });
 it('rejects unsafe names and labels, and hashes secrets, e-mail addresses and paths',()=>{
  expect(cleanSample(gauge('Bad-Name',1))).toBeNull();
  expect(cleanSample(gauge('ok',Number.NaN))).toBeNull();
  expect(cleanSample(gauge('ok',1,{'Bad Key':'x'}))).toBeNull();
  expect(cleanSample(gauge('ok',1,Object.fromEntries(Array.from({length:9},(_,i)=>['k'+i,'v']))))).toBeNull();
  const labels=cleanSample(gauge('ok',1,{a:'owner@example.com',b:'/Users/owner/.ssh/id_rsa',c:'C:\\Users\\x',d:'sk-ant-api03-fake0SECRET1234567890',e:'claude-sonnet-4-5',f:'~/notes',g:'ghp_fake'+'a'.repeat(32),h:'word '.repeat(60)}))!.labels;
  for(const key of ['a','b','c','d','f','g'])expect(labels[key]).toMatch(/^redacted-[0-9a-f]{8}$/);
  expect(labels.e).toBe('claude-sonnet-4-5');expect(labels.h).toHaveLength(100);
  const store=open({now:T0});expect(store.append([gauge('Bad',1),gauge('good',1,{a:'a@b.c'})])).toBe(1);store.flush();
  expect(JSON.stringify(store.listSeries())).not.toContain('a@b.c');expect(store.status().rejected).toBe(1);
  store.close();
 });
 it('prunes by tier retention',()=>{
  const clock={now:T0},store=open(clock);
  for(let h=0;h<100;h++){clock.now=T0+h*3600_000;store.append([gauge('g',h)]);store.flush();}
  clock.now=T0+100*3600_000;store.rollup();
  const count=(table:string)=>Number(SQL(store).prepare('SELECT count(*) AS n FROM '+table).get()!.n);
  expect(count('raw')).toBe(100);
  const deleted=store.prune({rawHours:48,minuteDays:2,hourDays:1},clock.now);
  expect(count('raw')).toBeLessThanOrEqual(49);expect(count('minute')).toBeLessThanOrEqual(49);expect(count('hour')).toBeLessThanOrEqual(25);
  expect(deleted).toBeGreaterThan(100);
  // a series without recent data goes with the oldest tier
  clock.now=T0+30*86400_000;store.prune({rawHours:1,minuteDays:1,hourDays:1},clock.now);expect(store.listSeries()).toHaveLength(0);
  store.close();
 });
 it('keeps the files under the size cap by deleting the oldest rows first',()=>{
  const clock={now:T0},store=open(clock);
  // This test exercises retention, not ingestion. Seed the same volume without
  // 4,000 commits and label normalization dominating the test under CI load.
  store.append(Array.from({length:30},(_,s)=>gauge('g',s,{n:String(s)})));store.flush();
  const db=SQL(store),ids=db.prepare('SELECT id FROM series ORDER BY id').all().map(row=>Number(row.id));
  db.exec('BEGIN');
  const sample=db.prepare('INSERT INTO raw(series_id,ts,v) VALUES(?,?,?)');
  for(let i=1;i<4000;i++)for(const [s,id] of ids.entries())sample.run(id,T0/1000+i*15,i+s);
  db.prepare('UPDATE series SET last_ts=?').run(T0/1000+3999*15);
  db.exec('COMMIT');
  clock.now=T0+4000*15_000;store.rollup();
  store.enforceCap(Number.MAX_SAFE_INTEGER,clock.now);
  const before=store.sizeBytes();expect(before).toBeGreaterThan(1_000_000);
  const firstTs=()=>Number(SQL(store).prepare('SELECT min(ts) AS t FROM raw').get()!.t);
  const oldestBefore=firstTs();
  const deleted=store.enforceCap(Math.floor(before/2),clock.now);
  expect(deleted).toBeGreaterThan(0);expect(store.sizeBytes()).toBeLessThanOrEqual(Math.floor(before/2)+65536);
  // the newest data survives
  expect(Number(SQL(store).prepare('SELECT max(ts) AS t FROM raw').get()!.t)).toBe((T0+3999*15_000)/1000);
  expect(store.status().lastCapAt).not.toBeNull();expect(firstTs()>=oldestBefore).toBe(true);
  store.close();
 });
 it('chooses the tier from the step and what the retention still covers',()=>{
  const store=open({now:T0}),nowSec=T0/1000;
  expect(store.pickTier(nowSec-3600,30,defaultRetention,nowSec)).toEqual({tier:'raw',step:30});
  expect(store.pickTier(nowSec-6*3600,120,defaultRetention,nowSec)).toEqual({tier:'minute',step:120});
  expect(store.pickTier(nowSec-24*3600,720,defaultRetention,nowSec)).toEqual({tier:'minute',step:720});
  expect(store.pickTier(nowSec-30*86400,3600*6,defaultRetention,nowSec)).toEqual({tier:'hour',step:21600});
  // a fine step over a range that raw no longer covers falls to the next tier and raises the step
  expect(store.pickTier(nowSec-5*86400,15,defaultRetention,nowSec)).toEqual({tier:'minute',step:60});
  expect(store.pickTier(nowSec-60*86400,60,defaultRetention,nowSec)).toEqual({tier:'hour',step:3600});
  store.close();
 });
 it('queries 30 days of a few hundred series quickly',()=>{
  const clock={now:T0+30*86400_000},store=open(clock);
  const series=300,hours=30*24;
  store.append(Array.from({length:series},(_,s)=>gauge('perf_metric',0,{n:String(s)})));store.flush(T0);
  const db=SQL(store);db.exec('BEGIN');
  const insert=db.prepare('INSERT OR REPLACE INTO hour(series_id,ts,avg,max,last) VALUES(?,?,?,?,?)');
  for(let s=1;s<=series;s++)for(let h=0;h<hours;h++)insert.run(s,T0/1000+h*3600,h%7,h%11,h%5);
  db.exec('COMMIT');
  const started=performance.now();
  const result=store.query({name:'perf_metric',from:T0/1000,to:clock.now/1000,step:3600,agg:'avg'});
  const took=performance.now()-started;if(process.env.METRICS_PERF)console.log('30d query ms',took.toFixed(1));
  expect(result.tier).toBe('hour');expect(result.series).toHaveLength(300);expect(result.series[0]!.points.length).toBeGreaterThanOrEqual(719);
  expect(took).toBeLessThan(200);
  store.close();
 });
});

describe('recording service',()=>{
 const families=(value:number):MetricFamily[]=>[{name:'agentos_cpu_usage_ratio',help:'',type:'gauge',samples:[{labels:{},value}]},{name:'agentos_model_tokens_total',help:'',type:'counter',samples:[{labels:{provider:'anthropic',model:'m',kind:'input'},value:value*100}]},{name:'agentos_model_request_duration_seconds',help:'',type:'histogram',samples:[{labels:{provider:'anthropic',model:'m'},bounds:[1],counts:[1,0],sum:0.5*value,count:value}]}];
 it('records ticks, honours the enabled setting and survives restarts',async()=>{
  const clock={now:T0},settings=await recordingStore();let n=0;
  const make=()=>new MetricsHistoryService({path:join(dir,'svc','metrics.sqlite'),settings,now:()=>clock.now,timer:false,collect:async()=>families(++n)});
  const service=make();
  await service.tick();clock.now+=15_000;await service.tick();
  expect(service.store.listSeries().map(s=>s.name).sort()).toEqual(['agentos_cpu_usage_ratio','agentos_model_request_duration_seconds_count','agentos_model_request_duration_seconds_sum','agentos_model_tokens_total']);
  expect((await service.status()).lastRecordAt).toBe(clock.now);
  await metricsHistorySettingRows(settings).find(row=>row.key==='metrics.history.enabled')!.write(false);
  clock.now+=15_000;await service.tick();
  expect(service.store.query({name:'agentos_cpu_usage_ratio',from:T0/1000-1,to:clock.now/1000,step:1}).series[0]!.points).toHaveLength(2);
  await metricsHistorySettingRows(settings).find(row=>row.key==='metrics.history.enabled')!.write(true);
  await service.close();
  const again=make();clock.now+=15_000;await again.tick();
  expect(again.store.query({name:'agentos_cpu_usage_ratio',from:T0/1000-1,to:clock.now/1000,step:1}).series[0]!.points).toHaveLength(3);
  expect(statSync(join(dir,'svc','metrics.sqlite')).size).toBeGreaterThan(0);
  await again.close();
 });
 it('rolls up and prunes on its maintenance rounds and reports a failing collector',async()=>{
  const clock={now:T0},settings=await recordingStore();let fail=false;
  const service=new MetricsHistoryService({path:join(dir,'svc2','metrics.sqlite'),settings,now:()=>clock.now,timer:false,maintenanceMs:60_000,collect:async()=>{if(fail)throw new Error('boom');return families(1);}});
  for(let i=0;i<10;i++){clock.now=T0+i*15_000;await service.tick();}
  expect(Number(SQL(service.store).prepare('SELECT count(*) AS n FROM minute').get()!.n)).toBeGreaterThan(0);
  fail=true;await expect(service.tick()).rejects.toThrow('boom');expect((await service.status()).lastError).toBe('boom');
  await service.close();
 });
 it('is retired: off by default, an old enabled:true does not record, only the setting turns it back on',async()=>{
  const settings=memoryStore(),row=metricsHistorySettingRows(settings).find(item=>item.key==='metrics.history.enabled')!;
  expect(await readHistorySettings(settings)).toMatchObject({enabled:false});
  expect(row.description).toContain('폐기');
  // a file written by 0.1.27 or earlier (every change saved the whole object, enabled:true included)
  settings.files.set('metrics-history.json',JSON.stringify({enabled:true,intervalSec:30,retention:defaultRetention,maxMB:500}));
  expect(await readHistorySettings(settings)).toEqual({enabled:false,intervalSec:30,retention:defaultRetention,maxMB:500});
  await row.write(true);expect(await readHistorySettings(settings)).toMatchObject({enabled:true,intervalSec:30});
  expect(JSON.parse(settings.files.get('metrics-history.json')!)).toMatchObject({recording:true,intervalSec:30});
  await row.write(false);expect(await readHistorySettings(settings)).toMatchObject({enabled:false});
 });
 it('never creates the SQLite file while off, and still reads one that exists',async()=>{
  const path=join(dir,'retired','metrics.sqlite'),{existsSync}=await import('node:fs');
  const service=new MetricsHistoryService({path,settings:memoryStore(),timer:false,collect:async()=>{throw new Error('must not collect');}});
  await service.tick();
  expect(await service.status()).toMatchObject({enabled:false,series:0,sizeBytes:0});
  expect(await service.query({name:'agentos_cpu_usage_ratio',from:0,to:60,step:15})).toMatchObject({series:[]});
  expect(await service.selfFamilies()).toEqual([]);
  expect(existsSync(path)).toBe(false);
  await service.close();
  // data recorded before the retirement stays readable (nothing deletes it)
  const old=new MetricsHistoryStore(path);old.append([gauge('agentos_cpu_usage_ratio',0.5)]);old.flush(T0);old.close();
  const again=new MetricsHistoryService({path,settings:memoryStore(),timer:false,collect:async()=>[]});
  expect((await again.status()).series).toBe(1);
  await again.close();
 });
 it('setting rows validate and merge',async()=>{
  const settings=memoryStore(),rows=Object.fromEntries(metricsHistorySettingRows(settings).map(row=>[row.key,row]));
  expect(Object.keys(rows)).toEqual(['metrics.history.enabled','metrics.history.intervalSec','metrics.history.retention','metrics.history.maxMB']);
  expect(await readHistorySettings(settings)).toEqual({enabled:false,intervalSec:15,retention:defaultRetention,maxMB:200});
  expect(()=>rows['metrics.history.intervalSec']!.parse(2)).toThrow();expect(()=>rows['metrics.history.maxMB']!.parse(5)).toThrow();
  expect(()=>rows['metrics.history.retention']!.parse('{"bogus":1}')).toThrow();expect(()=>rows['metrics.history.retention']!.parse({})).toThrow();
  await rows['metrics.history.retention']!.write(await rows['metrics.history.retention']!.parse('{"minuteDays":7}'));
  await rows['metrics.history.intervalSec']!.write(30);
  expect(await readHistorySettings(settings)).toEqual({enabled:false,intervalSec:30,retention:{...defaultRetention,minuteDays:7},maxMB:200});
  settings.files.set('metrics-history.json','{broken');expect((await readHistorySettings(settings)).intervalSec).toBe(15);
 });
 it('collects system, token and agent activity families without secrets',async()=>{
  const base:MetricsSources={runs:async()=>{throw new Error('must not scan runs');},tools:async()=>Array.from({length:40},(_,i)=>({tool:'tool'+i,outcome:'ok' as 'ok'|'error',count:100-i})).concat([{tool:'/Users/x/secret',outcome:'error' as const,count:1}]),usage:async()=>[],quota:async()=>null,system:async()=>null};
  const extras:HistoryExtras={
   activeRuns:async()=>[{role:'main',channel:'console',state:'running',count:2},{role:'task',channel:'discord',state:'queued',count:1}],runStates:async()=>[{state:'succeeded',count:7},{state:'failed',count:1}],sessions:async()=>2,
   usage:async()=>[{provider:'anthropic',model:'m',outcome:'error' as const,requests:2,input:1,output:1,cacheRead:0,cacheWrite:0,buckets:[],durationSum:0,durationCount:0,cost:1.5,ttftSum:2,ttftCount:2,errorCodes:{overloaded:2},rateLimits:{burst:3}}],
   system:async()=>({sampledAt:1,reportedAt:1,host:{platform:'darwin',architecture:'arm64',uptimeSeconds:1,publicIp:null,cpu:{logicalCores:8,usagePercent:10,userPercent:5,systemPercent:5,loadAverage:[1,1,1]},memory:{totalBytes:100,freeBytes:40},memoryPressure:'warning',processes:null,disk:{totalBytes:100,availableBytes:25,availableImportantBytes:null},gpu:null,network:{receivedBytesPerSecond:5,sentBytesPerSecond:7,interfaceCount:1},power:null},control:{rssBytes:1,uptimeSeconds:1},compute:null,issues:[]} as never),
   processes:()=>({rows:[{pid:process.pid,name:'node',cpuPercent:12,rssBytes:500,cpuTimeSeconds:1,threadCount:1,user:null,disk:null,network:null,diskTotals:null,networkTotals:null}],omittedCount:0}),
  };
  // Host families come from the shared /metrics collector (metrics-export.ts), which reads `system` from the sources.
  base.system=async()=>(await extras.system())!;
  const result=await collectHistoryFamilies(base,extras,newHistoryMemory(),T0);
  const names=result.map(f=>f.name);
  expect(names).not.toContain('agentos_runs_total');expect(names).not.toContain('agentos_build_info');
  for(const wanted of ['agentos_runs_active_by_role','agentos_runs_active_by_channel','agentos_subagents_active','agentos_runs_queued','agentos_sessions_active','agentos_runs_started_total','agentos_model_cost_usd_total','agentos_model_ttft_seconds_sum','agentos_model_errors_total','agentos_memory_pressure_level','agentos_disk_used_ratio','agentos_network_receive_bytes_per_second','agentos_process_rss_bytes'])expect(names).toContain(wanted);
  const samples=familySamples(result);
  const tools=samples.filter(s=>s.name==='agentos_tool_calls_total');
  expect(new Set(tools.map(s=>s.labels.tool)).size).toBeLessThanOrEqual(31);expect(tools.map(s=>s.labels.tool)).toContain('other');
  expect(samples.find(s=>s.name==='agentos_runs_active_by_role'&&s.labels.role==='main'&&s.labels.state==='running')!.value).toBe(2);
  expect(samples.find(s=>s.name==='agentos_runs_active_by_role'&&s.labels.role==='coding'&&s.labels.state==='running')!.value).toBe(0);
  expect(samples.find(s=>s.name==='agentos_disk_used_ratio')!.value).toBe(0.75);
  expect(samples.find(s=>s.name==='agentos_memory_pressure_level')!.value).toBe(1);
  // Refusals by kind of limit (docs/rate-limits.md): one family, or Prometheus refuses the page.
  expect(names.filter(name=>name==='agentos_model_rate_limits_total')).toHaveLength(1);
  expect(samples.find(s=>s.name==='agentos_model_rate_limits_total')).toMatchObject({labels:{provider:'anthropic',model:'m',kind:'burst'},value:3});
  expect(JSON.stringify(samples)).not.toContain('/Users/x');
  // every produced sample passes the label rules
  const dirty=samples.filter(s=>cleanSample(s)===null);expect(dirty).toEqual([]);
 });
});

describe('routes',()=>{
 let app:FastifyInstance;
 afterEach(async()=>{await app?.close();});
 async function setup(){
  app=Fastify();const clock={now:T0+3600_000};
  const auth={ownerPrincipal:async(headers:Headers)=>{if(!headers.get('cookie')?.includes('owner=1'))throw new AppError('forbidden','Owner sign-in required',403);return {id:'owner:1',kind:'owner',permissions:['*']} as never;}};
  app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});throw error;});
  const history=new MetricsHistoryService({path:join(dir,'routes','metrics.sqlite'),settings:memoryStore(),now:()=>clock.now,timer:false,collect:async()=>[]});
  for(let i=0;i<40;i++){history.store.append([gauge('agentos_cpu_usage_ratio',i/40),counter('agentos_x_total',i*3,{kind:'a'})]);history.store.flush(T0+i*15_000);}
  registerMetricsHistoryRoutes(app,{auth,history,now:()=>clock.now});await app.ready();return {history};
 }
 const owner={cookie:'owner=1'};
 it('serves series and queries to the owner only',async()=>{
  await setup();
  for(const url of ['/api/metrics/series','/api/metrics/history/status','/api/metrics/query?series=agentos_cpu_usage_ratio'])expect((await app.inject({method:'GET',url})).statusCode).toBe(403);
  const list=(await app.inject({method:'GET',url:'/api/metrics/series',headers:owner})).json();
  expect(list.names).toEqual(['agentos_cpu_usage_ratio','agentos_x_total']);
  const q=(await app.inject({method:'GET',url:'/api/metrics/query?series=agentos_cpu_usage_ratio&series='+encodeURIComponent('agentos_x_total{kind="a"}')+'&from='+T0+'&to='+(T0+600_000)+'&step=15',headers:owner})).json();
  expect(q.results).toHaveLength(2);expect(q.results[0].series[0].points).toHaveLength(40);expect(q.results[1].agg).toBe('rate');expect(q.results[1].series[0].points[0][1]).toBeCloseTo(3/15,6);
  expect((await app.inject({method:'GET',url:'/api/metrics/query?series=BAD NAME',headers:owner})).statusCode).toBe(422);
  expect((await app.inject({method:'GET',url:'/api/metrics/query?series=a&agg=median',headers:owner})).statusCode).toBe(422);
  expect((await app.inject({method:'GET',url:'/api/metrics/query',headers:owner})).statusCode).toBe(422);
  expect((await app.inject({method:'GET',url:'/api/metrics/query?series=a&from=-1h&to=-2h',headers:owner})).statusCode).toBe(422);
  const status=(await app.inject({method:'GET',url:'/api/metrics/history/status',headers:owner})).json();
  expect(status).toMatchObject({enabled:false,series:2,intervalSec:15,maxMB:200});expect(status.sizeBytes).toBeGreaterThan(0);
 });
 it('is denied to agents by the route policy',()=>{
  for(const url of ['/api/metrics/query','/api/metrics/series','/api/metrics/history/status'])expect(agentRoutePolicy('GET',url)).toBe('deny');
 });
});

describe('over the real database',()=>{
 it('records run activity and model usage from the Control database and never scans all runs',async()=>{
  const {randomUUID,createHash}=await import('node:crypto');
  const {integrationFixture}=await import('./fixtures.ts');
  const {createMetricsHistory}=await import('../../apps/control/src/metrics-history.ts');
  const f=await integrationFixture();
  try{
   const sessionId=randomUUID(),runId=randomUUID(),prompt='secret prompt owner@example.com';
   await f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${sessionId},'chat','console')`;
   await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,turns) VALUES(${runId},${sessionId},'main',${prompt},${createHash('sha256').update(prompt).digest('hex')},'running',1)`;
   const {service,sources}=createMetricsHistory({home:dir,settings:await recordingStore(),db:f.db,stats:{usageMeter:async()=>[]},statusbar:{quotaUsages:async()=>null},system:{status:async()=>{throw new Error('no host');}},timer:false});
   await service.tick();
   const names=service.store.listSeries().map(s=>s.name);
   expect(names).toEqual(expect.arrayContaining(['agentos_runs_active_by_role','agentos_runs_active_by_channel','agentos_sessions_active','agentos_runs_started_total','agentos_runs_state_total','agentos_runs_queued']));
   const running=service.store.listSeries('agentos_runs_active_by_role').find(s=>s.labels.role==='main'&&s.labels.state==='running')!;
   const now=Date.now()/1000,result=service.store.query({name:'agentos_runs_active_by_role',match:{role:'main',state:'running'},from:now-60,to:now+5,step:1});
   expect(running).toBeTruthy();expect(result.series[0]!.points.at(-1)![1]).toBe(1);
   expect(JSON.stringify(service.store.listSeries())).not.toContain('owner@example.com');
   // GET /metrics carries the agent-activity families too, so Prometheus records what the retired history did
   const exported=(await sources.extra!()).map(family=>family.name);
   expect(exported).toEqual(expect.arrayContaining(['agentos_runs_active_by_role','agentos_sessions_active','agentos_runs_state_total','agentos_subagents_active']));
   await service.close();
  }finally{await f.close?.();}
 });
});
