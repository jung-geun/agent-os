import {readFile} from 'node:fs/promises';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {CollectorKind,CollectorPhase,CollectorProcessView,CollectorStatus,CollectorTargetView,PromQueryResult,PromSeries} from '@agent-os/contracts/metrics-collector';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {isLeaderProcess} from './control-generation.ts';
import {MetricsConfig,type MetricsStore} from './metrics-export.ts';
import {requestHeaders} from './settings.ts';
import {rowBool,rowInt,rowInvalid,rowJson,type SettingRow} from './settings-rows-common.ts';
import {
 CollectorError,binaryPath,collectorDefaultsFor,collectorEnv,collectorKinds,collectorPaths,collectorReleases,directoryBytes,exporterArgs,fingerprint,installCollector,installedBinary,liveCollector,
 logTail,platformKey,portInUse,prepareCollectorDirs,processRss,prometheusArgs,reloadCollector,renderPrometheusConfig,startCollector,stopCollector,writePrivateFile,
 type CollectorPaths,type CollectorSettings,type InstallOptions,
} from './prometheus-runtime.ts';

/*
 * Background metrics collection (docs/metrics-collector.md): a real Prometheus server (LTS) and node_exporter, installed from the
 * official releases (pinned SHA-256) under <home>/runtime/prometheus and bound to 127.0.0.1. Prometheus scrapes node_exporter (OS
 * metrics), AgentOS GET /metrics (agents, tokens, GPU, power, memory pressure and the busiest processes from host-sensors, with a scrape
 * token of its own) and itself.
 *
 * Who runs it: the leader Control generation (isLeaderProcess(), like the other once-per-installation work) reconciles every 30 s:
 * install → write config (SIGHUP on change) → start what is not running → restart what runs with other flags. The processes are
 * detached and recorded, so a zero-downtime update's new generation adopts them without a gap, and `agentos down` stops them. Every
 * generation can read them (status, PromQL) for the 작업 관리자; when Prometheus is off or not answering the web draws Control's live
 * 5 s samples from browser memory only (no history; the SQLite history of metrics-history.ts is retired).
 */
export const collectorSettingsFile='metrics-prometheus.json';
/** main.ts points this at the running collector, so a settings change (agentos-settings.ts rows) reconciles at once. */
export const collectorHooks:{poke:()=>void}={poke:()=>{}};
/**
 * The stored file holds only what the owner changed (`v: 2`). Up to 0.1.27 every change wrote the whole settings object, freezing the
 * defaults of that time into the file; such a file's `scrapeIntervalSec: 15` was the old default, not a choice, so it is dropped and the
 * current default (5 s) applies. Everything else in an old file (on/off, retention, size, ports) is kept as the owner left it.
 */
const storedVersion=2,legacyDefaultInterval=15;
function storedObject(text:string|undefined):Record<string,unknown>{
 if(text===undefined)return {};
 const value:unknown=JSON.parse(text);
 if(!value||typeof value!=='object'||Array.isArray(value))return {};
 const raw={...value as Record<string,unknown>};
 if(raw.v!==storedVersion&&raw.scrapeIntervalSec===legacyDefaultInterval)delete raw.scrapeIntervalSec;
 return raw;
}
function settingsSchema(defaults:CollectorSettings){
 return z.object({
  enabled:z.boolean().catch(defaults.enabled),scrapeIntervalSec:z.number().int().min(5).max(300).catch(defaults.scrapeIntervalSec),
  retentionDays:z.number().int().min(1).max(365).catch(defaults.retentionDays),maxMB:z.number().int().min(256).max(204800).catch(defaults.maxMB),
  memoryLimitMB:z.number().int().min(64).max(4096).catch(defaults.memoryLimitMB),
  prometheusPort:z.number().int().min(1024).max(65535).catch(defaults.prometheusPort),exporterPort:z.number().int().min(1024).max(65535).catch(defaults.exporterPort),
 });
}
export async function readCollectorSettings(store:MetricsStore,env:NodeJS.ProcessEnv=process.env):Promise<CollectorSettings>{
 const schema=settingsSchema(collectorDefaultsFor(env));
 try{return schema.parse(storedObject(await store.get(collectorSettingsFile)));}catch{return schema.parse({});}
}
/** Writes a change: the keys the owner set so far plus the patch (never the defaults), marked as the current file version. */
async function writeCollectorPatch(store:MetricsStore,patch:Partial<CollectorSettings>){
 let raw:Record<string,unknown>={};
 try{raw=storedObject(await store.get(collectorSettingsFile));}catch{/* unreadable: start over */}
 await store.set(collectorSettingsFile,JSON.stringify({...raw,...patch,v:storedVersion}));
}

/** Rows of the agentos_settings catalogue (웹 설정, CLI, 채팅): `metrics.prometheus.*`. `onChange` reconciles at once. */
export function prometheusSettingRows(store:MetricsStore,onChange?:()=>void):SettingRow[]{
 const update=async(patch:Partial<CollectorSettings>)=>{await writeCollectorPatch(store,patch);onChange?.();};
 const group='관측성';
 const read=<K extends keyof CollectorSettings>(key:K)=>async()=>(await readCollectorSettings(store))[key];
 return [
  {key:'metrics.prometheus.enabled',group,who:'owner',
   description:'백그라운드 지표 수집기: Prometheus(LTS)와 node_exporter 공식 바이너리를 내려받아(약 115 MB, SHA-256 확인) <home>/runtime/prometheus에 두고 127.0.0.1에서만 실행합니다. OS 지표와 AgentOS 지표(GPU·전력·상위 프로세스·에이전트·토큰)를 모아 작업 관리자의 리소스 그래프·모니터·기록과 사용량 통계 > 기록에 보여 줍니다. 처음 켜질 때 백그라운드로 내려받고, 메모리 약 50~100 MB(실측 Prometheus 44 MB + node_exporter 20 MB), 디스크는 보관 상한까지 씁니다. 끄면 프로세스를 멈추고 쌓인 데이터는 남기며, 작업 관리자는 실시간 표본만 보여 줍니다(기록 없음).',
   values:'true | false (기본 true, Docker 이미지는 false)',read:read('enabled'),parse:rowBool,
   risk:(value,_actor,current)=>value===true&&current!==true?'Prometheus와 node_exporter를 GitHub 공식 릴리스에서 내려받아(약 115 MB) 이 컴퓨터에서 상주 실행합니다(메모리 약 50~100 MB, 디스크는 metrics.prometheus.maxMB까지). 외부에는 열지 않습니다(127.0.0.1).':null,
   write:async value=>update({enabled:value as boolean})},
  {key:'metrics.prometheus.scrapeIntervalSec',group,who:'manager',description:'OS 지표(node_exporter) 수집 간격(초). 작업 관리자의 실시간 그래프가 이 간격으로 움직입니다. 짧을수록 촘촘하지만 저장 공간과 CPU를 더 씁니다. AgentOS·Prometheus 자체 지표는 15초보다 짧게 모으지 않습니다.',values:'5~300 사이 정수 (기본 5)',
   read:read('scrapeIntervalSec'),parse:input=>rowInt(input,5,300),write:async value=>update({scrapeIntervalSec:value as number})},
  {key:'metrics.prometheus.retentionDays',group,who:'manager',description:'Prometheus가 지표를 보관하는 기간(일). 용량 상한(maxMB)에 먼저 닿으면 그보다 일찍 지웁니다. 바꾸면 Prometheus가 다시 시작합니다(수집이 몇 초 끊깁니다).',values:'1~365 사이 정수 (기본 15)',
   read:read('retentionDays'),parse:input=>rowInt(input,1,365),
   risk:(value,_actor,current)=>typeof value==='number'&&typeof current==='number'&&value<current?'보관 기간을 줄이면 그보다 오래된 지표가 곧 지워집니다.':null,
   write:async value=>update({retentionDays:value as number})},
  {key:'metrics.prometheus.maxMB',group,who:'manager',description:'Prometheus 저장소(TSDB) 용량 상한(MB). 넘으면 가장 오래된 블록부터 지웁니다. 바꾸면 Prometheus가 다시 시작합니다.',values:'256~204800 사이 정수 (기본 2048)',
   read:read('maxMB'),parse:input=>rowInt(input,256,204800),
   risk:(value,_actor,current)=>typeof value==='number'&&typeof current==='number'&&value<current?'용량 상한을 줄이면 오래된 지표가 곧 지워집니다.':null,
   write:async value=>update({maxMB:value as number})},
  {key:'metrics.prometheus.memoryLimitMB',group,who:'manager',description:'Prometheus의 메모리 목표(GOMEMLIMIT, MB). 이 값에 가까워지면 Go 런타임이 더 자주 메모리를 회수합니다(넘을 수는 있는 부드러운 상한). 바꾸면 다시 시작합니다.',values:'64~4096 사이 정수 (기본 256)',
   read:read('memoryLimitMB'),parse:input=>rowInt(input,64,4096),write:async value=>update({memoryLimitMB:value as number})},
  {key:'metrics.prometheus.ports',group,who:'manager',description:'Prometheus와 node_exporter가 127.0.0.1에서 쓰는 포트. 다른 프로그램과 겹칠 때만 바꾸세요.',values:'{"prometheus":39090,"nodeExporter":39100} (1024~65535, 일부만 적어도 됩니다)',
   read:async()=>{const settings=await readCollectorSettings(store);return {prometheus:settings.prometheusPort,nodeExporter:settings.exporterPort};},
   parse:input=>{
    const parsed=z.object({prometheus:z.number().int().min(1024).max(65535),nodeExporter:z.number().int().min(1024).max(65535)}).partial().strict().safeParse(rowJson(input));
    if(!parsed.success||!Object.keys(parsed.data).length)throw rowInvalid('{"prometheus":39090,"nodeExporter":39100} 형식이어야 합니다 (1024~65535).');
    if(parsed.data.prometheus!==undefined&&parsed.data.prometheus===parsed.data.nodeExporter)throw rowInvalid('두 포트는 달라야 합니다.');
    return parsed.data;
   },
   write:async value=>{const ports=value as {prometheus?:number;nodeExporter?:number},current=await readCollectorSettings(store);const next={prometheusPort:ports.prometheus??current.prometheusPort,exporterPort:ports.nodeExporter??current.exporterPort};if(next.prometheusPort===next.exporterPort)throw rowInvalid('두 포트는 달라야 합니다.');await update(next);}},
 ];
}

// ---- The collector --------------------------------------------------------------------------------------------------------------
export interface PrometheusCollectorOptions {
 home:string;
 /** The port AgentOS GET /metrics answers on (the router port in generation mode). */
 controlPort:number;
 store:MetricsStore;
 fetch?:typeof fetch;
 install?:Omit<InstallOptions,'onProgress'|'signal'>;
 /** Tests set false and call reconcile() by hand. */
 timer?:boolean;
 intervalMs?:number;
 isLeader?:()=>boolean;
 now?:()=>number;
 onError?:(error:unknown)=>void;
}
const readyTimeoutMs=30_000;
const kindLabel:Record<CollectorKind,string>={prometheus:'Prometheus',node_exporter:'node_exporter'};

export class PrometheusCollector {
 readonly paths:CollectorPaths;
 #timer?:NodeJS.Timeout;#running?:Promise<void>;#closed=false;
 #phase:CollectorPhase='disabled';#message:string|null=null;#lastError:string|null=null;#progress:CollectorStatus['progress']=null;
 #failures=0;#nextAttempt=0;#storage?:{at:number;bytes:number|null};
 constructor(private readonly options:PrometheusCollectorOptions){this.paths=collectorPaths(options.home);}
 private now(){return this.options.now?.()??Date.now();}
 private leader(){return (this.options.isLeader??isLeaderProcess)();}
 settings(){return readCollectorSettings(this.options.store);}
 /** The reconcile loop (every 30 s on the leader; a settings change calls poke()). */
 start(){
  if(this.options.timer===false||this.#timer||this.#closed)return;
  const every=this.options.intervalMs??30_000;
  const tick=()=>{if(this.#closed)return;void this.reconcile().catch(error=>this.options.onError?.(error)).finally(()=>{if(!this.#closed){this.#timer=setTimeout(tick,every);this.#timer.unref();}});};
  this.#timer=setTimeout(tick,5_000);this.#timer.unref();
 }
 /** A settings change: reconcile now (without waiting for the backoff). */
 poke(){this.#nextAttempt=0;void this.reconcile().catch(error=>this.options.onError?.(error));}
 reconcile():Promise<void>{this.#running??=this.step().finally(()=>{this.#running=undefined;});return this.#running;}
 private async step(){
  if(this.#closed)return;
  const settings=await this.settings();
  if(!this.leader()){this.#phase=settings.enabled?'standby':'disabled';return;}
  if(!settings.enabled){
   for(const kind of collectorKinds)await stopCollector(this.paths,kind);
   this.#phase='disabled';this.#message=null;this.#lastError=null;this.#failures=0;return;
  }
  if(!platformKey()&&this.options.install?.platform===undefined){this.#phase='unsupported';this.#message='이 플랫폼('+process.platform+'/'+process.arch+')용 공식 바이너리가 없습니다.';return;}
  if(this.now()<this.#nextAttempt)return;
  try{
   await prepareCollectorDirs(this.paths);
   for(const kind of collectorKinds)if(!await installedBinary(this.paths,kind)){
    this.#phase='installing';this.#message=kindLabel[kind]+' '+collectorReleases[kind].version+' 내려받는 중';
    await installCollector(this.paths,kind,{...this.options.install,fetch:this.options.fetch??this.options.install?.fetch,onProgress:(receivedBytes,totalBytes)=>{this.#progress={kind,receivedBytes,totalBytes};}});
    this.#progress=null;
   }
   const configChanged=await this.writeConfig(settings);
   const started:CollectorKind[]=[];
   for(const kind of ['node_exporter','prometheus'] as const){
    const binary=binaryPath(this.paths,kind),args=kind==='prometheus'?prometheusArgs(this.paths,settings):exporterArgs(settings),env=collectorEnv(kind,settings),print=fingerprint(binary,args,env);
    const port=kind==='prometheus'?settings.prometheusPort:settings.exporterPort;
    let live=await liveCollector(this.paths,kind);
    if(live&&live.fingerprint!==print){this.#message=kindLabel[kind]+' 설정이 바뀌어 다시 시작하는 중';await stopCollector(this.paths,kind);live=null;}
    if(live){if(kind==='prometheus'&&configChanged)await reloadCollector(this.paths,kind);continue;}
    if(await portInUse(port))throw new CollectorError('port_in_use','127.0.0.1:'+port+' 포트를 다른 프로그램이 쓰고 있어 '+kindLabel[kind]+'을(를) 시작하지 못했습니다. 설정 metrics.prometheus.ports로 바꾸세요.');
    this.#phase='starting';this.#message=kindLabel[kind]+' 시작하는 중';
    await startCollector(this.paths,{kind,binary,args,env,fingerprint:print,port});started.push(kind);
   }
   for(const kind of started)await this.awaitReady(kind,settings);
   this.#phase='running';this.#message=null;this.#lastError=null;this.#failures=0;
  }catch(error){
   this.#progress=null;this.#failures++;
   this.#nextAttempt=this.now()+Math.min(10*60_000,30_000*2**Math.min(5,this.#failures-1));
   this.#phase='error';this.#message=null;
   this.#lastError=(error instanceof Error?error.message:String(error)).slice(0,400);
   throw error;
  }
 }
 /** prometheus.yml and the scrape token file (both 0600); a token is (re)issued when the file is missing or no longer matches. */
 private async writeConfig(settings:CollectorSettings):Promise<boolean>{
  const config=new MetricsConfig(this.options.store);
  const current=(await readFile(this.paths.token,'utf8').catch(()=>'')).trim();
  if(!current||!await config.scrapeTokenMatches(current))await writePrivateFile(this.paths.token,await config.issueScrapeToken(new Date(this.now()))+'\n');
  return writePrivateFile(this.paths.config,renderPrometheusConfig({settings,controlPort:this.options.controlPort,tokenFile:this.paths.token}));
 }
 private async awaitReady(kind:CollectorKind,settings:CollectorSettings){
  const url=kind==='prometheus'?'http://127.0.0.1:'+settings.prometheusPort+'/-/ready':'http://127.0.0.1:'+settings.exporterPort+'/metrics';
  const until=this.now()+readyTimeoutMs;
  while(this.now()<until){
   if(!await liveCollector(this.paths,kind)){const tail=await logTail(this.paths,kind,300);throw new CollectorError('start_failed',kindLabel[kind]+'이(가) 시작 직후 종료했습니다.'+(tail?' 로그: '+tail:''));}
   try{const response=await (this.options.fetch??fetch)(url,{signal:AbortSignal.timeout(2000)});await response.arrayBuffer();if(response.ok)return;}catch{/* not yet */}
   await new Promise(resolve=>setTimeout(resolve,500));
  }
  throw new CollectorError('not_ready',kindLabel[kind]+'이(가) '+readyTimeoutMs/1000+'초 안에 준비되지 않았습니다.');
 }
 private async prometheus<T>(path:string,params:Record<string,string>,timeoutMs=25_000):Promise<T>{
  const settings=await this.settings();
  const url=new URL('http://127.0.0.1:'+settings.prometheusPort+path);
  for(const [key,value] of Object.entries(params))url.searchParams.set(key,value);
  let response:Response;
  try{response=await (this.options.fetch??fetch)(url,{redirect:'error',signal:AbortSignal.timeout(timeoutMs)});}
  catch(error){throw new AppError('service_unavailable','Prometheus가 응답하지 않습니다'+(error instanceof Error&&error.name==='TimeoutError'?' (시간 초과)':'')+'. 작업 관리자는 실시간 표본만 보여 줍니다.',503,true);}
  const body=await response.json().catch(()=>null) as {status?:string;data?:T;error?:string;errorType?:string;warnings?:string[]}|null;
  if(!response.ok||body?.status!=='success'){
   if(response.status===400||response.status===422||body?.errorType==='bad_data')throw new AppError('invalid_input','PromQL 오류: '+String(body?.error??'잘못된 질의').slice(0,300),422);
   throw new AppError('service_unavailable','Prometheus 오류: '+String(body?.error??'HTTP '+response.status).slice(0,300),503,true);
  }
  return Object.assign(body.data as T&object,{__warnings:body.warnings??[]});
 }
 /** GET /api/v1/query_range, normalised: points in milliseconds, non-finite values dropped, at most 200 series. */
 async queryRange(input:{query:string;start:number;end:number;step:number}):Promise<PromQueryResult>{
  const data=await this.prometheus<{resultType:string;result:{metric:Record<string,string>;values?:[number,string][]}[]}&{__warnings:string[]}>('/api/v1/query_range',{query:input.query,start:String(input.start),end:String(input.end),step:String(input.step),timeout:'20s'});
  return normalise(data.resultType,data.result.map(item=>({metric:item.metric,values:item.values??[]})),data.__warnings);
 }
 async queryInstant(input:{query:string;time?:number}):Promise<PromQueryResult>{
  const data=await this.prometheus<{resultType:string;result:unknown}&{__warnings:string[]}>('/api/v1/query',{query:input.query,...input.time?{time:String(input.time)}:{},timeout:'20s'});
  if(data.resultType==='vector')return normalise('vector',(data.result as {metric:Record<string,string>;value:[number,string]}[]).map(item=>({metric:item.metric,values:[item.value]})),data.__warnings);
  if(data.resultType==='matrix')return normalise('matrix',(data.result as {metric:Record<string,string>;values:[number,string][]}[]).map(item=>({metric:item.metric,values:item.values})),data.__warnings);
  const value=data.result as [number,string];
  return normalise(data.resultType,[{metric:{},values:[value]}],data.__warnings);
 }
 async status():Promise<CollectorStatus>{
  const settings=await this.settings(),leader=this.leader();
  const processes:CollectorProcessView[]=await Promise.all(collectorKinds.map(async kind=>{
   const live=await liveCollector(this.paths,kind);
   return {kind,version:collectorReleases[kind].version,installed:Boolean(await installedBinary(this.paths,kind)),running:Boolean(live),pid:live?.pid??null,port:kind==='prometheus'?settings.prometheusPort:settings.exporterPort,rssBytes:live?await processRss(live.pid):null,startedAt:live?.startedAt??null};
  }));
  const prometheusLive=processes.find(item=>item.kind==='prometheus')?.running??false;
  let targets:CollectorTargetView[]=[],headSeries:number|null=null,oldestAt:number|null=null,queryable=false;
  if(prometheusLive){
   try{
    const data=await this.prometheus<{activeTargets:{labels:Record<string,string>;health:string;lastScrape:string;lastScrapeDuration:number;lastError:string}[]}>('/api/v1/targets',{state:'active'},5000);
    queryable=true;
    targets=data.activeTargets.map(target=>({job:target.labels.job??'unknown',health:target.health==='up'?'up':target.health==='down'?'down':'unknown',lastScrapeAt:Date.parse(target.lastScrape)>0?Date.parse(target.lastScrape):null,lastScrapeSeconds:Number.isFinite(target.lastScrapeDuration)?target.lastScrapeDuration:null,lastError:target.lastError?target.lastError.replace(/(aos_metrics_|Bearer\s+)[A-Za-z0-9_\-.]+/g,'$1***').slice(0,200):null}));
    const tsdb=await this.prometheus<{headStats?:{numSeries?:number;minTime?:number}}>('/api/v1/status/tsdb',{},5000).catch(()=>null);
    headSeries=tsdb?.headStats?.numSeries??null;
    const oldest=await this.queryInstant({query:'min(prometheus_tsdb_lowest_timestamp_seconds)'}).catch(()=>null);
    const value=oldest?.series[0]?.points[0]?.[1];oldestAt=typeof value==='number'&&value>0?value*1000:null;
    // ps may be unavailable (a sandbox); both collectors report their own resident memory.
    if(processes.some(item=>item.running&&item.rssBytes===null)){
     // On macOS Prometheus has no process collector: the Go runtime's total (go_memstats_sys_bytes) stands in, marked approximate.
     const own=await this.queryInstant({query:'process_resident_memory_bytes{job=~"node|prometheus"} or go_memstats_sys_bytes{job=~"node|prometheus"}'}).catch(()=>null);
     for(const item of processes)if(item.running&&item.rssBytes===null){const found=own?.series.find(series=>series.labels.job===(item.kind==='prometheus'?'prometheus':'node')),value=found?.points[0]?.[1];if(typeof value==='number'){item.rssBytes=value;item.rssApproximate=found?.labels.__name__!=='process_resident_memory_bytes';}}
    }
   }catch{queryable=false;}
  }
  if(!this.#storage||this.now()-this.#storage.at>60_000)this.#storage={at:this.now(),bytes:await directoryBytes(this.paths.data)};
  // A follower generation does not run the loop; it reports what the processes say.
  const phase:CollectorPhase=!settings.enabled?'disabled':leader?this.#phase==='disabled'||this.#phase==='standby'?(prometheusLive?'running':'starting'):this.#phase:prometheusLive?'running':'standby';
  return {enabled:settings.enabled,phase,queryable,message:this.#message,lastError:this.#lastError,progress:this.#progress,
   settings:{scrapeIntervalSec:settings.scrapeIntervalSec,retentionDays:settings.retentionDays,maxMB:settings.maxMB,memoryLimitMB:settings.memoryLimitMB,prometheusPort:settings.prometheusPort,exporterPort:settings.exporterPort},
   processes,targets,storage:{path:this.paths.data,bytes:this.#storage.bytes,headSeries,oldestAt},leader,platform:platformKey()};
 }
 /** Stops the loop; the processes keep running (the next generation adopts them, `agentos down` stops them). */
 async close(){this.#closed=true;if(this.#timer)clearTimeout(this.#timer);try{await this.#running;}catch{/* recorded */}}
}

const maxSeries=200;
function normalise(resultType:string,items:{metric:Record<string,string>;values:[number,string][]}[],warnings:string[]):PromQueryResult{
 const series:PromSeries[]=[];
 for(const item of items.slice(0,maxSeries)){
  const points:[number,number][]=[];
  for(const [at,text] of item.values){const value=Number(text);if(Number.isFinite(value))points.push([Math.round(at*1000),value]);}
  series.push({labels:item.metric??{},points});
 }
 return {resultType:(['matrix','vector','scalar','string'].includes(resultType)?resultType:'matrix') as PromQueryResult['resultType'],series,truncated:items.length>maxSeries,warnings:warnings.map(String).slice(0,5)};
}

// ---- Routes ---------------------------------------------------------------------------------------------------------------------
const PromQL=z.string().trim().min(1).max(4000);
const seconds=(input:unknown,name:string)=>{const value=Number(input);if(!Number.isFinite(value)||value<0)throw new AppError('invalid_input',name+'은(는) 초 단위 숫자여야 합니다.',422);return value;};
/** At most this many points per series (Prometheus refuses more than 11,000). */
export const maxPoints=11_000;

/**
 * /api/system/task-manager/prometheus/*: the human owner only (agent credentials are denied by the route policy and here; delegated
 * projections too), read-only PromQL against the local Prometheus. Changing the collector goes through the settings catalogue.
 */
export function registerPrometheusRoutes(app:FastifyInstance,{collector,auth}:{collector:PrometheusCollector;auth:Pick<AuthService,'ownerPrincipal'>}){
 async function owner(request:FastifyRequest,reply:FastifyReply){
  reply.header('cache-control','no-store');
  if(currentAgentAuthority())throw new AppError('forbidden','에이전트 자격으로는 지표 수집기를 쓸 수 없습니다.',403);
  const principal=await auth.ownerPrincipal(requestHeaders(request));
  if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','위임된 소유자 자격으로는 지표 수집기를 쓸 수 없습니다.',403);
 }
 app.get('/api/system/task-manager/prometheus',async(request,reply)=>{await owner(request,reply);return collector.status();});
 app.get('/api/system/task-manager/prometheus/query_range',async(request,reply)=>{
  await owner(request,reply);
  const query=request.query as Record<string,unknown>;
  const expr=PromQL.safeParse(query.query);if(!expr.success)throw new AppError('invalid_input','query는 1~4000자 PromQL이어야 합니다.',422);
  const end=query.end===undefined?Date.now()/1000:seconds(query.end,'end'),start=query.start===undefined?end-3600:seconds(query.start,'start'),step=query.step===undefined?Math.max(1,Math.ceil((end-start)/300)):seconds(query.step,'step');
  if(start>=end)throw new AppError('invalid_input','start는 end보다 앞서야 합니다.',422);
  if(step<1)throw new AppError('invalid_input','step은 1초 이상이어야 합니다.',422);
  if((end-start)/step>maxPoints)throw new AppError('invalid_input','기간에 비해 step이 너무 작습니다 (최대 '+maxPoints+'개 점).',422);
  return collector.queryRange({query:expr.data,start,end,step});
 });
 app.get('/api/system/task-manager/prometheus/query',async(request,reply)=>{
  await owner(request,reply);
  const query=request.query as Record<string,unknown>;
  const expr=PromQL.safeParse(query.query);if(!expr.success)throw new AppError('invalid_input','query는 1~4000자 PromQL이어야 합니다.',422);
  return collector.queryInstant({query:expr.data,...query.time===undefined?{}:{time:seconds(query.time,'time')}});
 });
}
