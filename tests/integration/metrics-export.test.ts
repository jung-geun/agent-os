import {createHash,randomUUID} from 'node:crypto';
import {createServer,type Server,type IncomingHttpHeaders} from 'node:http';
import type {AddressInfo} from 'node:net';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import type {NativeUsages} from '@agent-os/contracts/native-agent';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {durationBucketsSeconds,modelUsage,NativeUsageStats,type UsageMeterEntry} from '../../apps/control/src/native-stats.ts';
import {collectFamilies,hashLabel,metricsSettingRows,nativeMetricsSources,normalizeOtlpEndpoint,otlpPayload,registerMetricsRoutes,renderPrometheus,safeLabel,type MetricsSources,type MetricsStore} from '../../apps/control/src/metrics-export.ts';
import {integrationFixture} from './fixtures.ts';

const memoryStore=():MetricsStore&{files:Map<string,string>}=>{const files=new Map<string,string>();return {files,get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}};};
const buckets=(...counts:number[])=>[...counts,...new Array(durationBucketsSeconds.length+1-counts.length).fill(0)] as number[];
const email='owner.secret@example.com',path='/Users/owner/secret-project/key.pem',apiKey='sk-ant-SECRETKEY123456';
const usages:NativeUsages={checkedAt:'2026-03-10T12:00:00.000Z',providers:[{key:'anthropic',name:'Anthropic',state:'ok',accounts:[{connectionId:'conn-'+email,label:email,plan:'max',state:'ok',checkedAt:null,preferred:true,cooling:false,windows:[{key:'5h',label:'5h',usedPercent:42,resetsAt:null},{key:'7d',label:'7d',usedPercent:90,resetsAt:1}]}]}]};
const meter:UsageMeterEntry[]=[
 {provider:'anthropic',model:'claude-sonnet-4-5',outcome:'ok',requests:3,input:1000,output:500,cacheRead:10,cacheWrite:5,buckets:buckets(1,1,1),durationSum:3.2,durationCount:3},
 {provider:'anthropic',model:'claude-sonnet-4-5',outcome:'error',requests:1,input:7,output:0,cacheRead:0,cacheWrite:0,buckets:buckets(0,0,0,0,0,0,0,0,0,0,1),durationSum:400,durationCount:1},
 {provider:'openai@'+email,model:path,outcome:'ok',requests:1,input:1,output:1,cacheRead:0,cacheWrite:0,buckets:buckets(),durationSum:0,durationCount:0},
];
function sources(overrides:Partial<MetricsSources>={}):MetricsSources&{calls:Record<string,number>}{
 const calls:Record<string,number>={runs:0,tools:0,usage:0,quota:0,system:0},count=<T>(name:string,value:T)=>async()=>{calls[name]!++;return value;};
 return {calls,
  runs:count('runs',[{state:'succeeded',role:'main',channel:'console',count:5},{state:'running',role:'coding',channel:'discord',count:2},{state:'queued',role:'main',channel:'console',count:1}]),
  tools:count('tools',[{tool:'read_file',outcome:'ok' as const,count:9},{tool:'exec',outcome:'error' as const,count:2},{tool:path,outcome:'ok' as const,count:1}]),
  usage:count('usage',meter),quota:count('quota',usages),
  system:count('system',{sampledAt:1,reportedAt:1,host:{platform:'darwin',architecture:'arm64',uptimeSeconds:100,publicIp:'203.0.113.9',cpu:{logicalCores:8,usagePercent:25,userPercent:20,systemPercent:5,loadAverage:[1,2,3]},memory:{totalBytes:16e9,freeBytes:2e9,breakdown:null},memoryPressure:null,processes:null,disk:{totalBytes:500e9,availableBytes:100e9,availableImportantBytes:null},gpu:null,network:null,power:null},control:{rssBytes:123456,uptimeSeconds:50},compute:null,issues:[]} as never),
  ...overrides};
}
let apps:FastifyInstance[]=[],servers:Server[]=[];
afterEach(async()=>{await Promise.all(apps.map(app=>app.close()));await Promise.all(servers.map(server=>new Promise<void>(resolve=>server.close(()=>resolve()))));apps=[];servers=[];});

async function setup(options:{sources?:MetricsSources&{calls:Record<string,number>};clock?:{now:number};store?:ReturnType<typeof memoryStore>;otlp?:{fetch?:typeof fetch}}={}){
 const app=Fastify(),store=options.store??memoryStore(),src=options.sources??sources(),clock=options.clock??{now:Date.parse('2026-03-10T12:00:00Z')};
 // A fake owner session: the cookie "owner=1" (mutations also need the x-csrf header).
 const auth={ownerPrincipal:async(headers:Headers)=>{if(!headers.get('cookie')?.includes('owner=1'))throw new AppError('unauthorized','Owner sign-in required',401);return {id:'owner:1',kind:'owner',permissions:['*'],prefixes:['']} as never;},
  requireOwnerMutation:async(headers:Headers)=>{if(!headers.get('cookie')?.includes('owner=1')||headers.get('x-csrf')!=='ok')throw new AppError('forbidden','csrf',403);return {id:'owner:1',kind:'owner',permissions:['*'],prefixes:['']} as never;}};
 app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});throw error;});
 const metrics=registerMetricsRoutes(app,{auth,store,sources:src,version:'1.2.3',now:()=>clock.now,origin:'https://agentos.example',otlp:{timer:false,...options.otlp}});
 apps.push(app);await app.ready();
 return {app,store,src,clock,metrics};
}
const scrape=(app:FastifyInstance,input:{remote?:boolean;headers?:Record<string,string>}={})=>app.inject({method:'GET',url:'/metrics',remoteAddress:input.remote?'203.0.113.50':'127.0.0.1',headers:input.headers??{}});

describe('Prometheus exposition format',()=>{
 it('has HELP/TYPE for every family, escapes label values and accumulates histogram buckets',async()=>{
  const {app}=await setup();
  const response=await scrape(app);
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toBe('text/plain; version=0.0.4; charset=utf-8');
  const body=response.body;expect(body.endsWith('\n')).toBe(true);
  const names=[...body.matchAll(/^# TYPE (\S+) (counter|gauge|histogram)$/gm)].map(match=>match[1]!);
  for(const name of ['agentos_runs_total','agentos_runs_active','agentos_tool_calls_total','agentos_model_requests_total','agentos_model_tokens_total','agentos_model_request_duration_seconds','agentos_quota_used_ratio','agentos_cpu_usage_ratio','agentos_memory_available_bytes','agentos_disk_free_bytes','agentos_build_info'])expect(names).toContain(name);
  for(const name of names)expect(body).toMatch(new RegExp('^# HELP '+name+' .+$','m'));
  // Every sample line is `name{labels} number` of a declared family (histogram suffixes included).
  for(const line of body.split('\n').filter(item=>item&&!item.startsWith('#')))expect(line).toMatch(/^[a-z_][a-z0-9_]*(\{([a-z_]+="([^"\\\n]|\\["\\n])*",?)*\})? (-?\d+(\.\d+)?(e[+-]?\d+)?|NaN|\+Inf)$/);
  expect(body).toContain('agentos_build_info{version="1.2.3"} 1');
  expect(body).toContain('agentos_runs_total{state="succeeded",role="main",channel="console"} 5');
  expect(body).toContain('agentos_runs_active 3');
  expect(body).toContain('agentos_tool_calls_total{tool="exec",outcome="error"} 2');
  expect(body).toContain('agentos_model_requests_total{provider="anthropic",model="claude-sonnet-4-5",outcome="error"} 1');
  expect(body).toContain('agentos_model_tokens_total{provider="anthropic",model="claude-sonnet-4-5",kind="input"} 1007');
  expect(body).toContain('agentos_model_tokens_total{provider="anthropic",model="claude-sonnet-4-5",kind="cache_write"} 5');
  expect(body).toContain('agentos_cpu_usage_ratio 0.25');
  expect(body).toContain('agentos_disk_free_bytes 100000000000');
  expect(body).toContain('agentos_memory_available_bytes 2000000000');
  // Histogram: cumulative, +Inf equals _count (the 400 s request lands only in +Inf).
  const bucket=(le:string)=>Number(new RegExp('agentos_model_request_duration_seconds_bucket\\{provider="anthropic",model="claude-sonnet-4-5",le="'+le.replace('+','\\+')+'"\\} (\\d+)').exec(body)?.[1]);
  expect([bucket('0.5'),bucket('1'),bucket('2'),bucket('5'),bucket('300'),bucket('+Inf')]).toEqual([1,2,3,3,3,4]);
  expect(body).toContain('agentos_model_request_duration_seconds_count{provider="anthropic",model="claude-sonnet-4-5"} 4');
  expect(body).toMatch(/agentos_model_request_duration_seconds_sum\{provider="anthropic",model="claude-sonnet-4-5"\} 403\.2/);
  // Quota: ratio of used share; a window that already reset is 0.
  expect(body).toContain('window="5h"} 0.42');expect(body).toContain('window="7d"} 0');
 });
 it('escapes backslash, quote and newline in label values and HELP text',()=>{
  const text=renderPrometheus([{name:'x_total',help:'line1\nline2 \\ end',type:'counter',samples:[{labels:{a:'q"uote\\back\nnl'},value:1}]}]);
  expect(text).toBe('# HELP x_total line1\\nline2 \\\\ end\n# TYPE x_total counter\nx_total{a="q\\"uote\\\\back\\nnl"} 1\n');
  const histogram=renderPrometheus([{name:'h_seconds',help:'h',type:'histogram',samples:[{labels:{},bounds:[1,2],counts:[1,2,3],sum:7.5,count:6}]}]);
  expect(histogram).toContain('h_seconds_bucket{le="1"} 1\n');expect(histogram).toContain('h_seconds_bucket{le="2"} 3\n');expect(histogram).toContain('h_seconds_bucket{le="+Inf"} 6\n');
  expect(histogram).toContain('h_seconds_sum 7.5\n');expect(histogram).toContain('h_seconds_count 6\n');
 });
});

describe('what never appears in a label',()=>{
 it('exports no e-mail address, file path, secret or public address',async()=>{
  const {app}=await setup();
  const body=(await scrape(app)).body;
  for(const secret of [email,'owner','/Users','secret-project','key.pem',apiKey,'203.0.113.9','conn-'])expect(body).not.toContain(secret);
  // The account is a hash of the connection id; an e-mail or path turned into a word is replaced by a hash.
  expect(body).toContain('account_label="'+hashLabel('conn-'+email)+'"');
  expect(hashLabel('conn-'+email)).toMatch(/^acct-[0-9a-f]{8}$/);
  expect(safeLabel(email)).toMatch(/^redacted-[0-9a-f]{8}$/);expect(safeLabel(path)).toMatch(/^redacted-/);expect(safeLabel('C:\\Users\\me')).toMatch(/^redacted-/);
  expect(safeLabel('openrouter/anthropic/claude-3')).toBe('openrouter/anthropic/claude-3');expect(safeLabel('a\nb')).toBe('a b');
  // Every label name used is from the fixed vocabulary.
  const labelNames=new Set([...body.matchAll(/[{,]([a-z_]+)="/g)].map(match=>match[1]));
  expect([...labelNames].sort()).toEqual(['account_label','channel','kind','le','model','outcome','provider','role','source','state','tool','version','window']);
 });
 it('keeps the OTLP payload free of them too',async()=>{
  const families=await collectFamilies(sources(),'1.2.3',Date.parse('2026-03-10T12:00:00Z'));
  const text=JSON.stringify(otlpPayload(families,{version:'1.2.3',startedAt:0,now:1}));
  for(const secret of [email,'/Users','key.pem','203.0.113.9'])expect(text).not.toContain(secret);
 });
 it('survives a failing data source and says so',async()=>{
  const {app}=await setup({sources:sources({tools:async()=>{throw new Error('database says '+email);}})});
  const response=await scrape(app);
  expect(response.statusCode).toBe(200);expect(response.body).toContain('agentos_metrics_source_up{source="tools"} 0');expect(response.body).toContain('agentos_metrics_source_up{source="runs"} 1');expect(response.body).not.toContain(email);
 });
});

describe('authentication',()=>{
 it('allows direct loopback, refuses remote and proxied requests without a token, and accepts the owner session',async()=>{
  const {app}=await setup();
  expect((await scrape(app)).statusCode).toBe(200);
  expect((await scrape(app,{headers:{cookie:'owner=1'},remote:true})).statusCode).toBe(200);
  const remote=await scrape(app,{remote:true});expect(remote.statusCode).toBe(401);expect(remote.headers['www-authenticate']).toBe('Bearer realm="agentos-metrics"');
  expect((await scrape(app,{remote:true,headers:{cookie:'owner=0'}})).statusCode).toBe(401);
  // The public ingress is a loopback peer but forwards: that is not "local".
  expect((await scrape(app,{headers:{'x-forwarded-for':'198.51.100.4'}})).statusCode).toBe(401);
  expect((await scrape(app,{headers:{'x-real-ip':'198.51.100.4'}})).statusCode).toBe(401);
 });
 it('issues a token once, stores only its hash, accepts it remotely and refuses wrong or revoked ones',async()=>{
  const {app,store}=await setup(),owner={cookie:'owner=1','x-csrf':'ok'};
  expect((await app.inject({method:'POST',url:'/api/metrics/token',headers:{cookie:'owner=1'}})).statusCode).toBe(403);
  const issued=(await app.inject({method:'POST',url:'/api/metrics/token',headers:owner})).json() as {issuedToken:string;token:{set:boolean}};
  expect(issued.issuedToken).toMatch(/^aos_metrics_[A-Za-z0-9_-]{43}$/);expect(issued.token.set).toBe(true);
  const stored=store.files.get('metrics-token.json')!;
  expect(stored).not.toContain(issued.issuedToken);expect(JSON.parse(stored).hash).toBe(createHash('sha256').update(issued.issuedToken).digest('hex'));
  expect((await scrape(app,{remote:true,headers:{authorization:'Bearer '+issued.issuedToken}})).statusCode).toBe(200);
  // A wrong token is a 401 even from loopback or with an owner cookie: a presented credential is always checked.
  expect((await scrape(app,{remote:true,headers:{authorization:'Bearer aos_metrics_wrong'}})).statusCode).toBe(401);
  expect((await scrape(app,{headers:{authorization:'Bearer aos_metrics_wrong'}})).statusCode).toBe(401);
  expect((await scrape(app,{headers:{authorization:'Basic abc'}})).statusCode).toBe(401);
  // Settings never show the token again.
  const settings=(await app.inject({method:'GET',url:'/api/metrics/settings',headers:{cookie:'owner=1'}})).json();
  expect(JSON.stringify(settings)).not.toContain(issued.issuedToken);expect(settings).toMatchObject({path:'/metrics',url:'https://agentos.example/metrics',token:{set:true}});
  expect((await app.inject({method:'GET',url:'/api/metrics/settings'})).statusCode).toBe(401);
  // A new token replaces the old one; revoking leaves none.
  const second=(await app.inject({method:'POST',url:'/api/metrics/token',headers:owner})).json() as {issuedToken:string};
  expect((await scrape(app,{remote:true,headers:{authorization:'Bearer '+issued.issuedToken}})).statusCode).toBe(401);
  expect((await scrape(app,{remote:true,headers:{authorization:'Bearer '+second.issuedToken}})).statusCode).toBe(200);
  expect((await app.inject({method:'DELETE',url:'/api/metrics/token',headers:owner})).json()).toMatchObject({token:{set:false}});
  expect((await scrape(app,{remote:true,headers:{authorization:'Bearer '+second.issuedToken}})).statusCode).toBe(401);
 });
 it('classifies its routes for the agent route policy (all denied)',()=>{
  // The route policy file is the parent's to edit; this documents the lines it needs.
  for(const [method,url] of [['GET','/metrics'],['GET','/api/metrics/settings'],['POST','/api/metrics/token'],['DELETE','/api/metrics/token'],['PUT','/api/metrics/otlp']] as const)expect(['deny',undefined]).toContain(agentRoutePolicy(method,url));
 });
});

describe('snapshot cache',()=>{
 it('reads the sources once per 15 seconds however often it is scraped',async()=>{
  const src=sources(),{app,clock}=await setup({sources:src});
  await Promise.all([scrape(app),scrape(app),scrape(app)]);await scrape(app);
  expect(src.calls).toEqual({runs:1,tools:1,usage:1,quota:1,system:1});
  clock.now+=14_000;await scrape(app);expect(src.calls.runs).toBe(1);
  clock.now+=2_000;await scrape(app);expect(src.calls).toEqual({runs:2,tools:2,usage:2,quota:2,system:2});
 });
});

describe('OTLP push',()=>{
 async function receiver(status=200){
  const received:{url:string;headers:IncomingHttpHeaders;body:any}[]=[];
  const server=createServer((request,response)=>{const chunks:Buffer[]=[];request.on('data',chunk=>chunks.push(chunk));request.on('end',()=>{received.push({url:request.url!,headers:request.headers,body:JSON.parse(Buffer.concat(chunks).toString())});response.writeHead(status,{'content-type':'application/json'}).end('{}');});});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));servers.push(server);
  return {received,url:'http://127.0.0.1:'+(server.address() as AddressInfo).port};
 }
 it('does nothing until an endpoint is configured, then POSTs OTLP/HTTP JSON with the private headers',async()=>{
  const sink=await receiver(),{app,metrics,store}=await setup(),owner={cookie:'owner=1','x-csrf':'ok'};
  await metrics.pushOnce();expect(sink.received).toHaveLength(0);
  const put=await app.inject({method:'PUT',url:'/api/metrics/otlp',headers:owner,payload:{endpoint:sink.url,headers:{authorization:'Bearer collector-secret','x-scope-orgid':'agentos'}}});
  expect(put.statusCode).toBe(200);
  // The header values live only in the private store; the screen gets their names.
  expect(JSON.stringify(put.json())).not.toContain('collector-secret');expect(put.json().otlp).toMatchObject({endpoint:sink.url+'/v1/metrics',headerNames:['authorization','x-scope-orgid'],intervalSeconds:60});
  expect(store.files.get('metrics-otlp.json')).toContain('collector-secret');
  const result=await metrics.pushOnce();
  expect(result).toMatchObject({ok:true,status:200,error:null});expect(sink.received).toHaveLength(1);
  const [request]=sink.received;
  expect(request!.url).toBe('/v1/metrics');expect(request!.headers['content-type']).toBe('application/json');expect(request!.headers.authorization).toBe('Bearer collector-secret');expect(request!.headers['x-scope-orgid']).toBe('agentos');
  const {resourceMetrics:[resource]}=request!.body;
  expect(resource.resource.attributes).toEqual([{key:'service.name',value:{stringValue:'agentos-control'}},{key:'service.version',value:{stringValue:'1.2.3'}}]);
  const metrics_=resource.scopeMetrics[0].metrics as any[],byName=(name:string)=>metrics_.find(metric=>metric.name===name);
  expect(byName('agentos_runs_total').sum).toMatchObject({aggregationTemporality:2,isMonotonic:true});
  expect(byName('agentos_runs_total').sum.dataPoints[0]).toMatchObject({attributes:[{key:'state',value:{stringValue:'succeeded'}},{key:'role',value:{stringValue:'main'}},{key:'channel',value:{stringValue:'console'}}],asDouble:5,timeUnixNano:String(BigInt(Date.parse('2026-03-10T12:00:00Z'))*1_000_000n)});
  expect(byName('agentos_runs_active').gauge.dataPoints[0].asDouble).toBe(3);
  const histogram=byName('agentos_model_request_duration_seconds');
  expect(histogram.unit).toBe('s');expect(histogram.histogram.aggregationTemporality).toBe(2);
  expect(histogram.histogram.dataPoints[0]).toMatchObject({count:'4',explicitBounds:[...durationBucketsSeconds]});expect(histogram.histogram.dataPoints[0].bucketCounts).toHaveLength(durationBucketsSeconds.length+1);
  expect(histogram.histogram.dataPoints[0].bucketCounts.reduce((sum:number,value:string)=>sum+Number(value),0)).toBe(4);
  // The status shows the last push; the settings row shows the endpoint and nothing secret.
  expect((await app.inject({method:'GET',url:'/api/metrics/settings',headers:{cookie:'owner=1'}})).json().otlp.lastPush).toMatchObject({ok:true,status:200});
  const [row]=metricsSettingRows(store);expect(row!.key).toBe('metrics.otlp.endpoint');expect(await row!.read()).toBe(sink.url+'/v1/metrics');expect(JSON.stringify(await row!.read())).not.toContain('collector-secret');
  // Switching off stops pushing but keeps nothing running.
  await app.inject({method:'PUT',url:'/api/metrics/otlp',headers:owner,payload:{endpoint:null}});
  await metrics.pushOnce();expect(sink.received).toHaveLength(1);
 });
 it('records a refusal or an unreachable receiver without throwing, and validates its input',async()=>{
  const sink=await receiver(503),{app,metrics}=await setup(),owner={cookie:'owner=1','x-csrf':'ok'};
  await app.inject({method:'PUT',url:'/api/metrics/otlp',headers:owner,payload:{endpoint:sink.url+'/custom/path'}});
  expect(await metrics.pushOnce()).toMatchObject({ok:false,status:503,error:expect.stringContaining('503')});expect(sink.received[0]!.url).toBe('/custom/path');
  await app.inject({method:'PUT',url:'/api/metrics/otlp',headers:owner,payload:{endpoint:'http://127.0.0.1:1'}});
  expect(await metrics.pushOnce()).toMatchObject({ok:false,status:null});
  for(const bad of [{endpoint:'ftp://x'},{endpoint:'http://user:pw@host'},{endpoint:'nonsense'},{endpoint:'http://a',headers:{'bad header':'x'}},{endpoint:'http://a',headers:{x:'line\nbreak'}},{endpoint:'http://a',extra:1}])
   expect((await app.inject({method:'PUT',url:'/api/metrics/otlp',headers:owner,payload:bad})).statusCode,JSON.stringify(bad)).toBe(422);
  expect(normalizeOtlpEndpoint('http://localhost:4318')).toBe('http://localhost:4318/v1/metrics');expect(normalizeOtlpEndpoint('')).toBeNull();
 });
 it('pushes on its own timer when enabled',async()=>{
  const sink=await receiver(),app=Fastify(),store=memoryStore();
  await store.set('metrics-otlp.json',JSON.stringify({endpoint:sink.url+'/v1/metrics',headers:{}}));
  registerMetricsRoutes(app,{auth:{ownerPrincipal:async()=>{throw new Error('no');},requireOwnerMutation:async()=>{throw new Error('no');}} as never,store,sources:sources(),version:'1',otlp:{intervalMs:50}});
  apps.push(app);await app.ready();
  for(let waited=0;waited<2000&&sink.received.length===0;waited+=25)await new Promise(resolve=>setTimeout(resolve,25));
  expect(sink.received.length).toBeGreaterThan(0);
 });
});

describe('default sources over the real database',()=>{
 it('counts runs, model requests (monotonic meter) and tool results appended after the first scrape',async()=>{
  const f=await integrationFixture();
  try{
   const sessionId=randomUUID(),runId=randomUUID(),prompt='비밀 프롬프트 '+email;
   await f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${sessionId},'대화','console')`;
   await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,turns) VALUES(${runId},${sessionId},'main',${prompt},${createHash('sha256').update(prompt).digest('hex')},'running',1)`;
   const usage=(stopReason:string,durationMs:number)=>modelUsage({source:'main',connectionId:'c1',model:'claude-sonnet-4-5',provider:'anthropic',message:{role:'assistant',provider:'anthropic',stopReason,...stopReason==='error'?{errorMessage:'429 Too Many Requests'}:{},usage:{input:100,output:50,cacheRead:10,cacheWrite:0,totalTokens:160,cost:{total:0.01}}},startedAt:1000,endedAt:1000+durationMs});
   const event=async(type:string,payload:unknown)=>{await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${sessionId},${runId},${type},${f.db.sql.json(payload as never)})`;};
   await event('model.usage',usage('stop',1500));await event('model.usage',usage('error',700));
   await event('tool.result',{name:'before_start',isError:false});
   const stats=new NativeUsageStats(f.db,{connections:async()=>({items:[]}),retentionMs:30*86_400_000});
   const src=nativeMetricsSources({db:f.db,stats,statusbar:{quotaUsages:async()=>null},system:{status:async()=>{throw new Error('unused');}}});
   // First read: tool counting starts "now" (the earlier tool.result is not counted), the journal's model usage is counted.
   expect(await src.tools()).toEqual([]);
   const rows=await src.usage();
   expect(rows.map(row=>[row.outcome,row.requests,row.input,row.output,row.cacheRead])).toEqual(expect.arrayContaining([['ok',1,100,50,10],['error',1,100,50,10]]));
   expect(rows.find(row=>row.outcome==='ok')).toMatchObject({durationCount:1,durationSum:1.5,buckets:expect.arrayContaining([1])});
   expect(await src.runs()).toEqual([{state:'running',role:'main',channel:'console',count:1}]);
   await event('tool.result',{name:'read_file',isError:false});await event('tool.result',{name:'exec',isError:true});await event('tool.result',{name:'read_file',isError:false});await event('model.usage',usage('stop',20_000));
   expect((await src.tools()).sort((a,b)=>a.tool.localeCompare(b.tool))).toEqual([{tool:'exec',outcome:'error',count:1},{tool:'read_file',outcome:'ok',count:2}]);
   const after=await src.usage();expect(after.find(row=>row.outcome==='ok')).toMatchObject({requests:2,input:200});
   // End to end through the families: nothing of the prompt (with its e-mail address) is exported.
   const text=renderPrometheus(await collectFamilies(src,'1.0.0',Date.now()));
   expect(text).toContain('agentos_runs_active 1');expect(text).toContain('agentos_tool_calls_total{tool="read_file",outcome="ok"} 2');
   expect(text).not.toContain('비밀');expect(text).not.toContain(email);
   expect(text).toContain('agentos_metrics_source_up{source="system"} 0');
  }finally{await f.close();}
 },60000);
});
