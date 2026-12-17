import {createHash} from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import {createServer,type Server} from 'node:http';
import {mkdir,mkdtemp,readdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {MetricsConfig,registerMetricsRoutes,type MetricsStore} from '../../apps/control/src/metrics-export.ts';
import {
 CollectorError,collectorAsset,collectorDefaultEnabled,collectorDefaults,collectorDefaultsFor,collectorPaths,collectorReleases,exporterArgs,installCollector,installedBinary,liveCollector,platformKey,
 prometheusArgs,renderPrometheusConfig,startCollector,stopCollector,stopMetricsCollectors,
} from '../../apps/control/src/prometheus-runtime.ts';
import {PrometheusCollector,collectorSettingsFile,prometheusSettingRows,readCollectorSettings,registerPrometheusRoutes} from '../../apps/control/src/prometheus-service.ts';

/*
 * The background metrics collector (prometheus-runtime.ts, prometheus-service.ts) without the network: a local HTTP server stands in for
 * the GitHub release download and for the Prometheus HTTP API, /bin/sleep stands in for a running collector process. The real binaries
 * were exercised by hand (docs/metrics-collector.md, "실측").
 */
const memoryStore=():MetricsStore&{files:Map<string,string>}=>{const files=new Map<string,string>();return {files,get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}};};
let homes:string[]=[],servers:Server[]=[],apps:FastifyInstance[]=[],children:number[]=[];
afterEach(async()=>{
 for(const pid of children)try{process.kill(pid,'SIGKILL');}catch{/* gone */}
 await Promise.all(apps.map(app=>app.close()));
 await Promise.all(servers.map(server=>new Promise<void>(resolve=>server.close(()=>resolve()))));
 await Promise.all(homes.map(home=>rm(home,{recursive:true,force:true})));
 homes=[];servers=[];apps=[];children=[];
});
async function tempHome(){const home=await mkdtemp(join(tmpdir(),'aos-collector-'));homes.push(home);return home;}
async function serve(handler:(url:URL)=>{status?:number;type?:string;body:string|Buffer}){
 const server=createServer((request,response)=>{const result=handler(new URL(request.url!,'http://127.0.0.1'));response.writeHead(result.status??200,{'content-type':result.type??'application/json'}).end(result.body);});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));servers.push(server);
 return {server,port:(server.address() as AddressInfo).port};
}
const owner={id:'owner:1',kind:'owner',permissions:['*'],prefixes:['']};

describe('release pins and generated files',()=>{
 it('pins official archives with a SHA-256 for macOS and Linux on both CPU kinds',()=>{
  expect(platformKey('darwin','arm64')).toBe('darwin-arm64');expect(platformKey('linux','x64')).toBe('linux-amd64');expect(platformKey('win32','x64')).toBeNull();
  for(const kind of ['prometheus','node_exporter'] as const)for(const platform of ['darwin-arm64','darwin-amd64','linux-amd64','linux-arm64']){
   const asset=collectorAsset(kind,platform)!;
   expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
   expect(asset.url).toBe('https://github.com/prometheus/'+kind+'/releases/download/v'+collectorReleases[kind].version+'/'+kind+'-'+collectorReleases[kind].version+'.'+platform+'.tar.gz');
   expect(asset.member).toBe(kind+'-'+collectorReleases[kind].version+'.'+platform+'/'+kind);
  }
  expect(collectorAsset('prometheus','windows-amd64')).toBeNull();
 });
 it('binds everything to loopback, keeps the scrape token out of the config and caps retention and memory',()=>{
  const paths=collectorPaths('/home/x'),settings={...collectorDefaults,enabled:true};
  const config=renderPrometheusConfig({settings,controlPort:4310,tokenFile:paths.token});
  const parsed=JSON.parse(config.slice(config.indexOf('{')));
  expect(parsed.scrape_configs.map((item:{job_name:string})=>item.job_name)).toEqual(['node','agentos','prometheus']);
  for(const job of parsed.scrape_configs)for(const target of job.static_configs[0].targets)expect(target).toMatch(/^127\.0\.0\.1:\d+$/);
  const agentos=parsed.scrape_configs[1];
  expect(agentos).toMatchObject({metrics_path:'/metrics',authorization:{type:'Bearer',credentials_file:'/home/x/runtime/prometheus/agentos-scrape-token'},static_configs:[{targets:['127.0.0.1:4310']}]});
  expect(config).not.toContain('aos_metrics_');
  // A 5 s interval still scrapes AgentOS (a 15 s cached snapshot) every 15 s.
  const fast=JSON.parse(renderPrometheusConfig({settings:{...settings,scrapeIntervalSec:5},controlPort:4310,tokenFile:paths.token}).replace(/^#.*\n/,''));
  expect(fast.global.scrape_interval).toBe('5s');expect(fast.scrape_configs[1].scrape_interval).toBe('15s');
  // Prometheus's own ~800 series are scraped every 15 s too (only the host moves every 5 s).
  expect(fast.scrape_configs[0].scrape_interval).toBeUndefined();expect(fast.scrape_configs[2].scrape_interval).toBe('15s');
  const args=prometheusArgs(paths,settings);
  expect(args).toEqual(expect.arrayContaining(['--storage.tsdb.retention.time=15d','--storage.tsdb.retention.size=2048MB','--web.listen-address=127.0.0.1:39090','--storage.tsdb.path=/home/x/runtime/prometheus/data']));
  expect(args.some(arg=>arg.startsWith('--web.enable-lifecycle')||arg.startsWith('--web.enable-admin-api'))).toBe(false);
  expect(exporterArgs(settings)).toContain('--web.listen-address=127.0.0.1:39100');
 });
});

describe('install from the release archive',()=>{
 async function archive(kind:'prometheus'|'node_exporter',platform:string){
  const source=await tempHome(),asset=collectorAsset(kind,platform)!;
  await mkdir(join(source,asset.member,'..'),{recursive:true});
  await writeFile(join(source,asset.member),'#!/bin/sh\necho fake '+kind+'\n',{mode:0o644});
  await writeFile(join(source,asset.member+'.extra'),'not extracted');
  const file=join(source,'out.tar.gz');execFileSync('tar',['-czf',file,'-C',source,asset.member.split('/')[0]!]);
  const bytes=await readFile(file);
  return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')};
 }
 it('installs only the binary after the checksum matches, and refuses a mismatch without leaving files',async()=>{
  const home=await tempHome(),paths=collectorPaths(home),good=await archive('prometheus','darwin-arm64'),requests:string[]=[];
  const {port}=await serve(url=>{requests.push(url.pathname);return {type:'application/gzip',body:good.bytes};});
  const progress:number[]=[];
  const installed=await installCollector(paths,'prometheus',{platform:'darwin-arm64',url:()=>'http://127.0.0.1:'+port+'/p.tar.gz',sha256:()=>good.sha256,onProgress:received=>progress.push(received)});
  expect(installed).toBe(join(home,'runtime','prometheus','bin','prometheus-'+collectorReleases.prometheus.version,'prometheus'));
  expect(await readFile(installed,'utf8')).toContain('fake prometheus');
  expect((await stat(installed)).mode&0o777).toBe(0o755);expect((await stat(paths.root)).mode&0o777).toBe(0o700);
  expect(progress.at(-1)).toBe(good.bytes.byteLength);
  expect(await installedBinary(paths,'prometheus')).toBe(installed);
  // An installed binary is kept (no second download).
  await installCollector(paths,'prometheus',{platform:'darwin-arm64',url:()=>'http://127.0.0.1:'+port+'/p.tar.gz',sha256:()=>good.sha256});expect(requests).toHaveLength(1);
  // The pinned checksum does not match this archive: nothing is installed, nothing is left in downloads.
  const exporter=await archive('node_exporter','darwin-arm64');
  const {port:port2}=await serve(()=>({type:'application/gzip',body:exporter.bytes}));
  const error=await installCollector(paths,'node_exporter',{platform:'darwin-arm64',url:()=>'http://127.0.0.1:'+port2+'/n.tar.gz'}).catch(caught=>caught);
  expect(error).toBeInstanceOf(CollectorError);expect((error as CollectorError).code).toBe('checksum_mismatch');
  expect(await installedBinary(paths,'node_exporter')).toBeNull();expect(await readdir(paths.downloads)).toEqual([]);
  const failed=await installCollector(paths,'node_exporter',{platform:'darwin-arm64',url:()=>'http://127.0.0.1:'+port2+'/missing',fetch:async()=>new Response('nope',{status:404})}).catch(caught=>caught);
  expect((failed as CollectorError).code).toBe('download_failed');
  expect(((await installCollector(paths,'node_exporter',{platform:null}).catch(caught=>caught)) as CollectorError).code).toBe('unsupported_platform');
 });
});

describe('collector processes',()=>{
 it('records a detached process, adopts it by pid and command, ignores a reused pid and stops it',async()=>{
  const home=await tempHome(),paths=collectorPaths(home);
  const record=await startCollector(paths,{kind:'node_exporter',binary:'/bin/sleep',args:['30'],env:{PATH:'/usr/bin:/bin'},fingerprint:'abc',port:1});
  children.push(record.pid);
  expect(record).toMatchObject({kind:'node_exporter',binary:'/bin/sleep',fingerprint:'abc'});
  expect((await stat(join(paths.state,'node_exporter.json'))).mode&0o777).toBe(0o600);
  // The next Control generation finds the same process (no restart).
  expect(await liveCollector(paths,'node_exporter')).toMatchObject({pid:record.pid});
  // A record whose pid now runs another program is not "ours".
  await writeFile(join(paths.state,'prometheus.json'),JSON.stringify({...record,kind:'prometheus',binary:'/usr/bin/false'}),{mode:0o600});
  expect(await liveCollector(paths,'prometheus')).toBeNull();
  expect(await stopCollector(paths,'prometheus')).toBe(false);
  expect(await stopMetricsCollectors(home)).toEqual(['node_exporter']);
  expect(await liveCollector(paths,'node_exporter')).toBeNull();
  expect(()=>process.kill(record.pid,0)).toThrow();
 },30_000);
});

describe('settings rows',()=>{
 it('is on by default (5 s host scrapes), except in the Docker image or when the environment turns it off',async()=>{
  expect(collectorDefaultsFor({})).toEqual({enabled:true,scrapeIntervalSec:5,retentionDays:15,maxMB:2048,memoryLimitMB:256,prometheusPort:39090,exporterPort:39100});
  expect(collectorDefaultEnabled({AGENTOS_EDITION:'container'})).toBe(false);
  for(const off of ['off','0','false','NO'])expect(collectorDefaultEnabled({AGENTOS_METRICS_COLLECTOR:off})).toBe(false);
  expect(collectorDefaultEnabled({AGENTOS_METRICS_COLLECTOR:'on'})).toBe(true);
  // the test suite itself runs with AGENTOS_METRICS_COLLECTOR=off (tests/setup-bridge-binary.ts): no test downloads Prometheus
  expect(collectorDefaults.enabled).toBe(false);
  const store=memoryStore();
  expect(await readCollectorSettings(store,{})).toMatchObject({enabled:true,scrapeIntervalSec:5});
  // an owner's choice wins over the default
  store.files.set(collectorSettingsFile,JSON.stringify({v:2,enabled:false}));expect((await readCollectorSettings(store,{})).enabled).toBe(false);
 });
 it('migrates a 0.1.27 settings file: the frozen 15 s default interval becomes 5 s, every other choice stays',async()=>{
  const store=memoryStore();
  store.files.set(collectorSettingsFile,JSON.stringify({enabled:true,scrapeIntervalSec:15,retentionDays:30,maxMB:2048,memoryLimitMB:256,prometheusPort:39090,exporterPort:39100}));
  expect(await readCollectorSettings(store,{})).toMatchObject({enabled:true,scrapeIntervalSec:5,retentionDays:30});
  // an interval the owner picked (not the old default) is kept
  store.files.set(collectorSettingsFile,JSON.stringify({enabled:true,scrapeIntervalSec:30}));expect((await readCollectorSettings(store,{})).scrapeIntervalSec).toBe(30);
  // the current format keeps an explicit 15
  store.files.set(collectorSettingsFile,JSON.stringify({v:2,scrapeIntervalSec:15}));expect((await readCollectorSettings(store,{})).scrapeIntervalSec).toBe(15);
  // a change writes only what the owner set (plus the version), never the defaults
  store.files.set(collectorSettingsFile,JSON.stringify({enabled:true,scrapeIntervalSec:15,retentionDays:30}));
  await prometheusSettingRows(store).find(row=>row.key==='metrics.prometheus.maxMB')!.write(4096);
  expect(JSON.parse(store.files.get(collectorSettingsFile)!)).toEqual({enabled:true,retentionDays:30,maxMB:4096,v:2});
 });
 it('asks before turning on, validates ports and reconciles on change',async()=>{
  const store=memoryStore();let pokes=0;
  expect(await readCollectorSettings(store)).toEqual(collectorDefaults);
  const rows=prometheusSettingRows(store,()=>{pokes++;}),row=(key:string)=>rows.find(item=>item.key===key)!;
  expect(rows.map(item=>item.key)).toEqual(['metrics.prometheus.enabled','metrics.prometheus.scrapeIntervalSec','metrics.prometheus.retentionDays','metrics.prometheus.maxMB','metrics.prometheus.memoryLimitMB','metrics.prometheus.ports']);
  expect(row('metrics.prometheus.enabled').who).toBe('owner');
  for(const item of rows)expect(item.group).toBe('관측성');
  expect(await row('metrics.prometheus.enabled').read()).toBe(false);
  expect(row('metrics.prometheus.enabled').risk!(true,{} as never,false)).toContain('127.0.0.1');
  expect(row('metrics.prometheus.enabled').risk!(false,{} as never,true)).toBeNull();
  await row('metrics.prometheus.enabled').write(row('metrics.prometheus.enabled').parse('켜기'));
  expect(pokes).toBe(1);expect(JSON.parse(store.files.get(collectorSettingsFile)!)).toEqual({enabled:true,v:2});expect(await readCollectorSettings(store)).toMatchObject({enabled:true,retentionDays:15});
  expect(()=>row('metrics.prometheus.scrapeIntervalSec').parse('2')).toThrow();expect(row('metrics.prometheus.retentionDays').parse('30')).toBe(30);
  expect(row('metrics.prometheus.retentionDays').risk!(7,{} as never,15)).toContain('지워');
  const ports=row('metrics.prometheus.ports');
  expect(ports.parse('{"prometheus":40000}')).toEqual({prometheus:40000});
  for(const bad of ['{"prometheus":80}','{"prometheus":40000,"nodeExporter":40000}','{}','{"other":1}','x'])expect(()=>ports.parse(bad),bad).toThrow();
  await ports.write({prometheus:40000});expect(await ports.read()).toEqual({prometheus:40000,nodeExporter:39100});
  await expect(ports.write({nodeExporter:40000})).rejects.toThrow();
  // A broken file falls back to the defaults.
  store.files.set(collectorSettingsFile,'{not json');expect(await readCollectorSettings(store)).toEqual(collectorDefaults);
 });
});

describe('PromQL proxy and status for the 작업 관리자',()=>{
 async function fakePrometheus(){
  const seen:URL[]=[];
  const {port}=await serve(url=>{
   seen.push(url);
   const ok=(data:unknown)=>({body:JSON.stringify({status:'success',data})});
   const query=url.searchParams.get('query')??'';
   if(query.includes('sum(('))return {status:400,body:JSON.stringify({status:'error',errorType:'bad_data',error:'1:6: parse error: unexpected end of input'})};
   if(url.pathname==='/api/v1/targets')return ok({activeTargets:[
    {labels:{job:'node'},health:'up',lastScrape:'2026-12-17T03:00:00Z',lastScrapeDuration:0.012,lastError:''},
    {labels:{job:'agentos'},health:'down',lastScrape:'2026-12-17T03:00:00Z',lastScrapeDuration:0.1,lastError:'server returned HTTP status 401 (Bearer aos_metrics_SECRETVALUE)'},
   ]});
   if(url.pathname==='/api/v1/status/tsdb')return ok({headStats:{numSeries:4321}});
   if(url.pathname==='/api/v1/query'&&query.startsWith('min(prometheus_tsdb_lowest'))return ok({resultType:'vector',result:[{metric:{},value:[1765940000,'1765930000']}]});
   if(url.pathname==='/api/v1/query')return ok({resultType:'vector',result:[{metric:{__name__:'up',job:'node'},value:[1765940000,'1']}]});
   if(url.pathname==='/api/v1/query_range')return ok({resultType:'matrix',result:[{metric:{mode:'user'},values:[[1765940000,'1.5'],[1765940015,'NaN'],[1765940030,'2']]}]});
   return {status:404,body:'{}'};
  });
  return {port,seen};
 }
 async function setup(options:{port:number;delegated?:boolean;signedIn?:boolean}){
  const home=await tempHome(),store=memoryStore();
  await store.set(collectorSettingsFile,JSON.stringify({enabled:true,prometheusPort:options.port,exporterPort:options.port+1}));
  const collector=new PrometheusCollector({home,controlPort:4310,store,timer:false,isLeader:()=>true});
  const app=Fastify();apps.push(app);
  app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});throw error;});
  const auth={ownerPrincipal:async()=>{if(options.signedIn===false)throw new AppError('unauthorized','Owner sign-in required',401);return {...owner,...options.delegated?{delegated:true}:{}} as never;}};
  registerPrometheusRoutes(app,{collector,auth});await app.ready();
  return {app,collector,home,store};
 }
 it('proxies read-only range and instant queries, normalised, and maps errors',async()=>{
  const fake=await fakePrometheus(),{app}=await setup({port:fake.port});
  const range=await app.inject({url:'/api/system/task-manager/prometheus/query_range?query='+encodeURIComponent('rate(node_cpu_seconds_total[1m])')+'&start=1765939000&end=1765940100&step=15'});
  expect(range.statusCode).toBe(200);expect(range.headers['cache-control']).toBe('no-store');
  expect(range.json()).toEqual({resultType:'matrix',series:[{labels:{mode:'user'},points:[[1765940000000,1.5],[1765940030000,2]]}],truncated:false,warnings:[]});
  const forwarded=fake.seen.find(url=>url.pathname==='/api/v1/query_range')!;
  expect(Object.fromEntries(forwarded.searchParams)).toMatchObject({query:'rate(node_cpu_seconds_total[1m])',start:'1765939000',end:'1765940100',step:'15'});
  const instant=await app.inject({url:'/api/system/task-manager/prometheus/query?query=up'});
  expect(instant.json().series).toEqual([{labels:{__name__:'up',job:'node'},points:[[1765940000000,1]]}]);
  expect((await app.inject({url:'/api/system/task-manager/prometheus/query?query='+encodeURIComponent('sum((')})).statusCode).toBe(422);
  for(const bad of ['','?query=','?query=up&start=10&end=5','?query=up&start=0&end=86400&step=1','?query=up&step=0.5','?query=up&end=abc'])
   expect((await app.inject({url:'/api/system/task-manager/prometheus/query_range'+bad})).statusCode,bad).toBe(422);
 });
 it('says 503 when Prometheus does not answer (the web then draws only live samples)',async()=>{
  const {port}=await serve(()=>({body:'{}'}));const closed=port;await new Promise<void>(resolve=>servers.pop()!.close(()=>resolve()));
  const {app,collector}=await setup({port:closed});
  const response=await app.inject({url:'/api/system/task-manager/prometheus/query?query=up'});
  expect(response.statusCode).toBe(503);expect(response.json().error.message).toContain('실시간 표본');
  const status=await collector.status();
  expect(status).toMatchObject({enabled:true,queryable:false,leader:true});expect(status.processes.every(item=>!item.running)).toBe(true);
 });
 it('is for the signed-in, undelegated owner only and denied to agents by the route policy',async()=>{
  const fake=await fakePrometheus();
  expect((await (await setup({port:fake.port,signedIn:false})).app.inject({url:'/api/system/task-manager/prometheus'})).statusCode).toBe(401);
  expect((await (await setup({port:fake.port,delegated:true})).app.inject({url:'/api/system/task-manager/prometheus/query?query=up'})).statusCode).toBe(403);
  for(const url of ['/api/system/task-manager/prometheus','/api/system/task-manager/prometheus/query_range','/api/system/task-manager/prometheus/query'])expect(agentRoutePolicy('GET',url)).toBe('deny');
 });
 it('reports processes, targets (token masked), storage and series while Prometheus runs',async()=>{
  const fake=await fakePrometheus(),{app,home}=await setup({port:fake.port}),paths=collectorPaths(home);
  const sleeper=await startCollector(paths,{kind:'prometheus',binary:'/bin/sleep',args:['30'],env:{PATH:'/usr/bin:/bin'},fingerprint:'x',port:fake.port});children.push(sleeper.pid);
  const status=(await app.inject({url:'/api/system/task-manager/prometheus'})).json();
  expect(status).toMatchObject({enabled:true,phase:'running',queryable:true,storage:{headSeries:4321,oldestAt:1765930000000},settings:{retentionDays:15,maxMB:2048,prometheusPort:fake.port}});
  expect(status.processes.find((item:{kind:string})=>item.kind==='prometheus')).toMatchObject({running:true,pid:sleeper.pid,version:collectorReleases.prometheus.version});
  expect(status.processes.find((item:{kind:string})=>item.kind==='node_exporter')).toMatchObject({running:false,installed:false});
  expect(status.targets.map((item:{job:string;health:string})=>item.job+'='+item.health)).toEqual(['node=up','agentos=down']);
  expect(JSON.stringify(status)).not.toContain('SECRETVALUE');expect(status.targets[1].lastError).toContain('Bearer ***');
 },30_000);
});

describe('reconcile',()=>{
 it('stands by on a follower generation and stops the processes when switched off',async()=>{
  const home=await tempHome(),store=memoryStore(),paths=collectorPaths(home);let leader=false;
  await store.set(collectorSettingsFile,JSON.stringify({enabled:true}));
  const collector=new PrometheusCollector({home,controlPort:4310,store,timer:false,isLeader:()=>leader});
  const sleeper=await startCollector(paths,{kind:'node_exporter',binary:'/bin/sleep',args:['30'],env:{PATH:'/usr/bin:/bin'},fingerprint:'x',port:1});children.push(sleeper.pid);
  await collector.reconcile();
  // A follower never touches the processes.
  expect(await liveCollector(paths,'node_exporter')).not.toBeNull();expect((await collector.status()).phase).toBe('standby');
  leader=true;await store.set(collectorSettingsFile,JSON.stringify({enabled:false}));
  await collector.reconcile();
  expect(await liveCollector(paths,'node_exporter')).toBeNull();expect((await collector.status()).phase).toBe('disabled');
  await collector.close();
 },30_000);
});

describe('scrape token',()=>{
 it('is separate from the owner token and opens GET /metrics from anywhere',async()=>{
  const store=memoryStore(),config=new MetricsConfig(store),token=await config.issueScrapeToken(new Date());
  expect(token).toMatch(/^aos_metrics_/);expect(JSON.stringify([...store.files.values()])).not.toContain(token);
  expect(await config.scrapeTokenMatches(token)).toBe(true);
  const app=Fastify();apps.push(app);
  registerMetricsRoutes(app,{auth:{ownerPrincipal:async()=>{throw new AppError('unauthorized','no',401);},requireOwnerMutation:async()=>{throw new AppError('forbidden','no',403);}} as never,store,sources:{runs:async()=>[],tools:async()=>[],usage:async()=>[],quota:async()=>null,system:async()=>null},otlp:{timer:false}});
  app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});throw error;});
  await app.ready();
  expect((await app.inject({url:'/metrics',remoteAddress:'203.0.113.5',headers:{authorization:'Bearer '+token}})).statusCode).toBe(200);
  // Issuing or revoking the owner's token does not touch it.
  await config.issueToken(new Date());await config.revokeToken();
  expect((await app.inject({url:'/metrics',remoteAddress:'203.0.113.5',headers:{authorization:'Bearer '+token}})).statusCode).toBe(200);
  expect((await app.inject({url:'/metrics',remoteAddress:'203.0.113.5'})).statusCode).toBe(401);
 });
});
