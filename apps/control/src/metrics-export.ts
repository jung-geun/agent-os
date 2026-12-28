import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import type {NativeUsages} from '@agent-os/contracts/native-agent';
import {ownWindows,windowLeft} from '@agent-os/contracts/stored-quota';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import {durationBucketsSeconds,type UsageMeterEntry} from './native-stats.ts';

/*
 * Observability export: GET /metrics (Prometheus text) and an optional OTLP/HTTP JSON push (every 60 s).
 *
 * Formats (no client library is installed, both are written by hand):
 *  - Prometheus text exposition format 0.0.4: https://prometheus.io/docs/instrumenting/exposition_formats/
 *    ("# HELP" / "# TYPE" lines, `name{label="value"} number`, label values escape \ " and newline, HELP escapes \ and newline,
 *    histograms are cumulative `_bucket{le=…}` series ending in le="+Inf" plus `_sum` and `_count`).
 *  - OTLP/HTTP with JSON Protobuf encoding, POST <endpoint>/v1/metrics, Content-Type application/json, 64-bit integers as decimal
 *    strings, lowerCamelCase keys: https://opentelemetry.io/docs/specs/otlp/ (#otlphttp, #json-protobuf-encoding).
 *
 * Data comes from what Control already keeps, never from a query per scrape: the model.usage journal read incrementally by
 * NativeUsageStats (usageMeter), a GROUP BY over native_runs (state index), the tool.result rows appended since the previous scrape,
 * the status bar's cached quota overview and SystemMetricsService (cached 5 s). The whole snapshot is cached for 15 s and shared by
 * concurrent scrapes and by the OTLP push.
 *
 * Labels hold only bounded, non-secret words: states, roles, channels, tool names, provider and model ids, quota window names and a
 * hash of the connection id. Never prompts, tokens, e-mail addresses or file paths (see safeLabel()).
 */

export const metricsCacheMs=15_000,otlpIntervalMs=60_000;
export const prometheusContentType='text/plain; version=0.0.4; charset=utf-8';
const tokenFile='metrics-token.json',scrapeTokenFile='metrics-scrape-token.json',otlpFile='metrics-otlp.json',tokenPrefix='aos_metrics_';

export interface Sample {labels:Record<string,string>;value:number}
export interface HistogramSample {labels:Record<string,string>;bounds:readonly number[];/** Non-cumulative, one more than `bounds` (the +Inf slot). */counts:number[];sum:number;count:number}
export type MetricFamily={name:string;help:string;type:'counter'|'gauge';unit?:string;samples:Sample[]}|{name:string;help:string;type:'histogram';unit?:string;samples:HistogramSample[]};

export interface MetricsSources {
 /** Runs by state, role and channel (console, discord …). */
 runs():Promise<{state:string;role:string;channel:string;count:number}[]>;
 /** Finished tool calls by tool name, counted since Control started. */
 tools():Promise<{tool:string;outcome:'ok'|'error';count:number}[]>;
 /** Model requests per provider, model and outcome with tokens and duration histogram (NativeUsageStats.usageMeter). */
 usage():Promise<UsageMeterEntry[]>;
 /** The quota overview the status bar caches (NativeStatusbarService.quotaUsages). */
 quota():Promise<NativeUsages|null>;
 /** Aggregate host numbers (SystemMetricsService.status: no public address, no processes). */
 system():Promise<SystemMetrics|null>;
 /** More families (the metrics history's own state); a failure only drops them. */
 extra?():Promise<MetricFamily[]>;
 /** The latest per-process sample of the host (SystemMetricsService.processSnapshot); only the busiest names are exported. */
 processes?():SystemMetrics['host']['processes'];
}
export interface MetricsStore {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
export interface MetricsRouteDeps {
 auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;
 store:MetricsStore;
 sources:MetricsSources;
 /** Control's origin, shown on the settings screen as the scrape address. */
 origin?:string;
 version?:string;
 now?:()=>number;
 cacheMs?:number;
 otlp?:{intervalMs?:number;fetch?:typeof fetch;/** Tests set false to push by hand with pushOnce(). */timer?:boolean};
}

/** What Control's package.json says; 'unknown' when it cannot be read. */
export function controlVersion():string{
 try{const value=JSON.parse(readFileSync(new URL('../../../package.json',import.meta.url),'utf8')) as {version?:unknown};return typeof value.version==='string'?value.version:'unknown';}
 catch{return 'unknown';}
}

const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
/** An id stand-in for a label: the first 8 hex digits of its SHA-256 (never the id itself, never an e-mail address). */
export const hashLabel=(value:string)=>'acct-'+sha(value).slice(0,8);
/** A label value that is a bounded plain word; anything that looks like an e-mail address or a file path is replaced by a hash. */
export function safeLabel(value:unknown,max=80):string{
 const text=typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').trim():'';
 if(!text)return 'unknown';
 if(/@/.test(text)||/^(~|\/|[A-Za-z]:[\\/]|\.\.?[\\/])/.test(text)||/\\/.test(text))return 'redacted-'+sha(text).slice(0,8);
 return text.length>max?text.slice(0,max):text;
}

// ---- Prometheus text -------------------------------------------------------------------------------------------------
const escapeLabel=(value:string)=>value.replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/\n/g,'\\n');
const escapeHelp=(value:string)=>value.replace(/\\/g,'\\\\').replace(/\n/g,'\\n');
const number=(value:number)=>Number.isNaN(value)?'NaN':value===Infinity?'+Inf':value===-Infinity?'-Inf':String(value);
const labelText=(labels:Record<string,string>)=>{const keys=Object.keys(labels);return keys.length?'{'+keys.map(key=>key+'="'+escapeLabel(labels[key]!)+'"').join(',')+'}':'';};
export function renderPrometheus(families:readonly MetricFamily[]):string{
 const lines:string[]=[];
 for(const family of families){
  lines.push('# HELP '+family.name+' '+escapeHelp(family.help),'# TYPE '+family.name+' '+family.type);
  if(family.type==='histogram'){
   for(const sample of family.samples){
    let cumulative=0;
    for(const [index,bound] of sample.bounds.entries()){cumulative+=sample.counts[index]??0;lines.push(family.name+'_bucket'+labelText({...sample.labels,le:number(bound)})+' '+cumulative);}
    lines.push(family.name+'_bucket'+labelText({...sample.labels,le:'+Inf'})+' '+sample.count,family.name+'_sum'+labelText(sample.labels)+' '+number(sample.sum),family.name+'_count'+labelText(sample.labels)+' '+sample.count);
   }
  }else for(const sample of family.samples)lines.push(family.name+labelText(sample.labels)+' '+number(sample.value));
 }
 return lines.join('\n')+'\n';
}

// ---- OTLP/HTTP JSON ---------------------------------------------------------------------------------------------------
const attributes=(labels:Record<string,string>)=>Object.entries(labels).map(([key,value])=>({key,value:{stringValue:value}}));
const nanos=(ms:number)=>String(BigInt(Math.round(ms))*1_000_000n);
/** An ExportMetricsServiceRequest in OTLP JSON for the families (cumulative temporality since `startedAt`). */
export function otlpPayload(families:readonly MetricFamily[],input:{version:string;startedAt:number;now:number}){
 const start=nanos(input.startedAt),time=nanos(input.now);
 const metrics=families.map(family=>{
  const base={name:family.name,description:family.help,...family.unit?{unit:family.unit}:{}};
  if(family.type==='histogram')return {...base,histogram:{aggregationTemporality:2,dataPoints:family.samples.map(sample=>({attributes:attributes(sample.labels),startTimeUnixNano:start,timeUnixNano:time,count:String(sample.count),sum:sample.sum,bucketCounts:sample.counts.map(String),explicitBounds:[...sample.bounds]}))}};
  const dataPoints=family.samples.map(sample=>({attributes:attributes(sample.labels),startTimeUnixNano:start,timeUnixNano:time,asDouble:Number.isFinite(sample.value)?sample.value:0}));
  return family.type==='counter'?{...base,sum:{aggregationTemporality:2,isMonotonic:true,dataPoints}}:{...base,gauge:{dataPoints}};
 });
 return {resourceMetrics:[{resource:{attributes:attributes({'service.name':'agentos-control','service.version':input.version})},scopeMetrics:[{scope:{name:'agentos-control-metrics',version:'1'},metrics}]}]};
}

// ---- Snapshot ---------------------------------------------------------------------------------------------------------
const quotaRatio=(window:{usedPercent:number;resetsAt:number|null},now:number)=>window.resetsAt!==null&&window.resetsAt*1000<=now?0:Math.min(1,Math.max(0,window.usedPercent/100));
const maxTools=200;
/** Process names exported per family (agentos_host_process_*). */
export const topProcesses=10;

export async function collectFamilies(sources:MetricsSources,version:string,now:number):Promise<MetricFamily[]>{
 const up:Sample[]=[];
 const read=async<T>(name:string,work:()=>Promise<T>,fallback:T):Promise<T>=>{try{const value=await work();up.push({labels:{source:name},value:1});return value;}catch{up.push({labels:{source:name},value:0});return fallback;}};
 const [runs,tools,usage,quota,system]=await Promise.all([
  read('runs',()=>sources.runs(),[]),read('tools',()=>sources.tools(),[]),read('usage',()=>sources.usage(),[]),read('quota',()=>sources.quota(),null),read('system',()=>sources.system(),null),
 ]);
 const families:MetricFamily[]=[];
 families.push({name:'agentos_build_info',help:'AgentOS build information (value is always 1).',type:'gauge',samples:[{labels:{version:safeLabel(version,40)},value:1}]});
 families.push({name:'agentos_runs_total',help:'Agent runs recorded, by state, role and channel.',type:'counter',samples:runs.map(row=>({labels:{state:safeLabel(row.state,20),role:safeLabel(row.role,20),channel:safeLabel(row.channel,20)},value:row.count}))});
 families.push({name:'agentos_runs_active',help:'Runs that are queued or running right now.',type:'gauge',samples:[{labels:{},value:runs.filter(row=>row.state==='queued'||row.state==='running').reduce((sum,row)=>sum+row.count,0)}]});
 const toolRows=new Map<string,number>();
 for(const row of tools){
  let tool=safeLabel(row.tool,64);if(!toolRows.has(tool+'\n'+row.outcome)&&new Set([...toolRows.keys()].map(key=>key.split('\n')[0])).size>=maxTools)tool='other';
  toolRows.set(tool+'\n'+row.outcome,(toolRows.get(tool+'\n'+row.outcome)??0)+row.count);
 }
 families.push({name:'agentos_tool_calls_total',help:'Finished tool calls since Control started, by tool and outcome (ok, error).',type:'counter',samples:[...toolRows].map(([key,value])=>{const [tool,outcome]=key.split('\n');return {labels:{tool:tool!,outcome:outcome!},value};})});
 const requests:Sample[]=[],durations=new Map<string,HistogramSample>();
 for(const entry of usage){
  const provider=safeLabel(entry.provider,64),model=safeLabel(entry.model,100);
  requests.push({labels:{provider,model,outcome:entry.outcome},value:entry.requests});
  const key=provider+'\n'+model,histogram=durations.get(key)??{labels:{provider,model},bounds:durationBucketsSeconds,counts:new Array(durationBucketsSeconds.length+1).fill(0),sum:0,count:0};
  entry.buckets.forEach((count,index)=>{histogram.counts[index]=(histogram.counts[index]??0)+count;});histogram.sum+=entry.durationSum;histogram.count+=entry.durationCount;durations.set(key,histogram);
 }
 // Tokens of every outcome are summed (a failed or aborted reply can still bill input).
 const tokenTotals=new Map<string,Sample>();
 for(const entry of usage){
  const provider=safeLabel(entry.provider,64),model=safeLabel(entry.model,100);
  for(const [kind,value] of [['input',entry.input],['output',entry.output],['cache_read',entry.cacheRead],['cache_write',entry.cacheWrite]] as const){
   const key=provider+'\n'+model+'\n'+kind,sample=tokenTotals.get(key)??{labels:{provider,model,kind},value:0};sample.value+=value;tokenTotals.set(key,sample);
  }
 }
 families.push({name:'agentos_model_requests_total',help:'Model requests, by provider, model and outcome (ok, error, aborted).',type:'counter',samples:requests});
 families.push({name:'agentos_model_tokens_total',help:'Tokens of model requests, by provider, model and kind (input, output, cache_read, cache_write).',type:'counter',samples:[...tokenTotals.values()]});
 families.push({name:'agentos_model_request_duration_seconds',help:'Duration of model requests in seconds.',type:'histogram',unit:'s',samples:[...durations.values()].filter(sample=>sample.count>0)});
 const ratios:Sample[]=[];
 for(const provider of quota?.providers??[])for(const account of provider.accounts)for(const window of ownWindows(account).filter(item=>windowLeft(account,item,now)!==null))
  ratios.push({labels:{provider:safeLabel(provider.key,64),account_label:hashLabel(account.connectionId),window:safeLabel(window.label,24)},value:quotaRatio(window,now)});
 families.push({name:'agentos_quota_used_ratio',help:'Share (0..1) of a provider quota window that is used; account_label is a hash of the connection id.',type:'gauge',samples:ratios});
 const host=system?.host,sys=(name:string,help:string,value:number|null|undefined,labels:Record<string,string>={}):void=>{if(typeof value==='number'&&Number.isFinite(value))families.push({name,help,type:'gauge',samples:[{labels,value}]});};
 sys('agentos_cpu_usage_ratio','Host CPU usage (0..1) averaged over all logical cores.',host?.cpu.usagePercent==null?null:host.cpu.usagePercent/100);
 if(host)families.push({name:'agentos_load_average',help:'Host load average.',type:'gauge',samples:host.cpu.loadAverage.map((value,index)=>({labels:{window:['1m','5m','15m'][index]!},value}))});
 sys('agentos_memory_total_bytes','Host physical memory.',host?.memory.totalBytes);
 sys('agentos_memory_available_bytes','Host memory available without swapping (reclaimable cache included).',host?(host.memory.breakdown?.availableBytes??host.memory.freeBytes):null);
 sys('agentos_disk_total_bytes','Size of the disk that holds the AgentOS home.',host?.disk?.totalBytes);
 sys('agentos_disk_free_bytes','Free space of the disk that holds the AgentOS home.',host?.disk?.availableBytes);
 sys('agentos_process_resident_memory_bytes','Resident memory of the Control process.',system?.control.rssBytes);
 sys('agentos_process_uptime_seconds','Uptime of the Control process.',system?.control.uptimeSeconds);
 // Host sensors node_exporter does not give on macOS (GPU, power, memory pressure and the Darwin memory breakdown), and the busiest
 // processes by name: the local Prometheus collects them next to node_exporter (prometheus-service.ts).
 if(host){
  sys('agentos_memory_used_bytes','Host memory in use.',host.memory.breakdown?.usedBytes??(host.memory.totalBytes-host.memory.freeBytes));
  const breakdown=host.memory.breakdown;
  if(breakdown)families.push({name:'agentos_memory_breakdown_bytes',help:'Host memory by kind (Darwin: wired and compressed overlap used; cached overlaps available).',type:'gauge',samples:(['wired','compressed','cached','free'] as const).map(kind=>({labels:{kind},value:breakdown[(kind+'Bytes') as 'wiredBytes']}))});
  sys('agentos_memory_pressure_level','Host memory pressure: 0 normal, 1 warning, 2 critical.',host.memoryPressure?{normal:0,warning:1,critical:2}[host.memoryPressure]:null);
  sys('agentos_disk_used_ratio','Share (0..1) of the disk holding the AgentOS home that is used.',host.disk&&host.disk.totalBytes>0?1-host.disk.availableBytes/host.disk.totalBytes:null);
  // macOS "important" availability: free space plus what APFS can reclaim (purgeable), the menu bar's 디스크 사용 추정.
  sys('agentos_disk_available_important_bytes','Space available on the disk holding the AgentOS home including what the OS can reclaim (macOS purgeable).',host.disk?.availableImportantBytes);
  sys('agentos_network_receive_bytes_per_second','Host network receive rate.',host.network?.receivedBytesPerSecond);
  sys('agentos_network_transmit_bytes_per_second','Host network send rate.',host.network?.sentBytesPerSecond);
  sys('agentos_gpu_usage_ratio','Host GPU usage (0..1).',host.gpu?host.gpu.usagePercent/100:null);
  sys('agentos_power_watts','Host power draw in watts (system scope).',host.power?.totalWatts);
  // Neural accelerators (Apple Neural Engine, Intel NPU, …): one series per device, by kind and position.
  const npuPower:Sample[]=[],npuUsage:Sample[]=[],npuActive:Sample[]=[];
  for(const [index,accelerator] of (host.accelerators??[]).entries()){
   const labels={kind:accelerator.kind,device:String(index)};
   if(accelerator.powerWatts!==null)npuPower.push({labels,value:accelerator.powerWatts});
   if(accelerator.usagePercent!==null)npuUsage.push({labels,value:accelerator.usagePercent/100});
   if(accelerator.state!==null)npuActive.push({labels,value:accelerator.state==='active'?1:0});
  }
  if(npuPower.length)families.push({name:'agentos_npu_power_watts',help:'Neural accelerator (NPU, Apple Neural Engine) power in watts from its energy counter; 0 when power-gated.',type:'gauge',samples:npuPower});
  if(npuUsage.length)families.push({name:'agentos_npu_usage_ratio',help:'Neural accelerator busy share (0..1) from its busy-time counter (Intel NPU); Apple publishes none.',type:'gauge',samples:npuUsage});
  if(npuActive.length)families.push({name:'agentos_npu_active',help:'1 when the neural accelerator was working in the last sample interval, else 0.',type:'gauge',samples:npuActive});
 }
 const processRows=sources.processes?.()?.rows;
 if(processRows?.length){
  const byName=new Map<string,{cpu:number;rss:number;count:number}>();
  for(const row of processRows){const name=safeLabel(row.name,64),item=byName.get(name)??{cpu:0,rss:0,count:0};item.cpu+=row.cpuPercent??0;item.rss+=row.rssBytes;item.count++;byName.set(name,item);}
  const top=(pick:(item:{cpu:number;rss:number})=>number)=>[...byName].sort((a,b)=>pick(b[1])-pick(a[1])||a[0].localeCompare(b[0])).slice(0,topProcesses);
  families.push({name:'agentos_host_process_cpu_percent',help:'CPU of the busiest host processes, summed by process name (one logical core = 100); the top '+topProcesses+' names only.',type:'gauge',samples:top(item=>item.cpu).map(([process,item])=>({labels:{process},value:Math.round(item.cpu*10)/10}))});
  families.push({name:'agentos_host_process_resident_bytes',help:'Resident memory of the largest host processes, summed by process name; the top '+topProcesses+' names only.',type:'gauge',samples:top(item=>item.rss).map(([process,item])=>({labels:{process},value:item.rss}))});
  families.push({name:'agentos_host_processes',help:'Host processes in the latest sample.',type:'gauge',samples:[{labels:{},value:processRows.length}]});
 }
 if(sources.extra)try{families.push(...await sources.extra());}catch{/* optional */}
 families.push({name:'agentos_metrics_source_up',help:'1 when the data source of the export answered, 0 when it failed (its metrics are then empty).',type:'gauge',samples:up});
 return families;
}

// ---- Default sources over the running services ------------------------------------------------------------------------
/** Counts `tool.result` journal rows appended after the first read (so: since Control started), reading only new rows. */
export class ToolCallMeter {
 private cursor:number|undefined;private reading:Promise<void>|undefined;private readonly counts=new Map<string,number>();
 constructor(private readonly db:Database){}
 private async sync(){
  const [top]=await this.db.sql`SELECT coalesce(max(seq),0) AS top FROM native_events`,end=Number(top?.top??0);
  if(this.cursor===undefined||end<this.cursor){this.cursor=end;return;}
  while(this.cursor<end){
   const rows:Record<string,unknown>[]=await this.db.sql`SELECT seq,json_extract(payload,'$.name') AS name,json_extract(payload,'$.isError') AS failed FROM native_events WHERE seq>${this.cursor} AND seq<=${end} AND type='tool.result' ORDER BY seq LIMIT 5000`;
   for(const row of rows){const failed=row.failed===1||row.failed===true||row.failed==='true',key=safeLabel(row.name===null||row.name===undefined?'unknown':String(row.name),64)+'\n'+(failed?'error':'ok');this.counts.set(key,(this.counts.get(key)??0)+1);}
   this.cursor=rows.length<5000?end:Number(rows.at(-1)!.seq);
  }
 }
 async read():Promise<{tool:string;outcome:'ok'|'error';count:number}[]>{
  this.reading??=this.sync().finally(()=>{this.reading=undefined;});await this.reading;
  return [...this.counts].map(([key,count])=>{const [tool,outcome]=key.split('\n');return {tool:tool!,outcome:outcome==='error'?'error' as const:'ok' as const,count};});
 }
}
export function nativeMetricsSources(input:{db:Database;stats:{usageMeter():Promise<UsageMeterEntry[]>};statusbar:{quotaUsages():Promise<NativeUsages|null>};system:{status():Promise<SystemMetrics>;readonly processSnapshot?:SystemMetrics['host']['processes']}}):MetricsSources{
 const tools=new ToolCallMeter(input.db);
 return {
  runs:async()=>(await input.db.sql`SELECT r.state AS state,r.role AS role,s.channel AS channel,count(*) AS n FROM native_runs r JOIN native_sessions s ON s.id=r.session_id GROUP BY r.state,r.role,s.channel`).map(row=>({state:String(row.state),role:String(row.role),channel:String(row.channel),count:Number(row.n)})),
  tools:()=>tools.read(),
  usage:()=>input.stats.usageMeter(),
  quota:()=>input.statusbar.quotaUsages(),
  system:()=>input.system.status(),
  processes:()=>input.system.processSnapshot??null,
 };
}

// ---- Token and OTLP configuration (private store) -------------------------------------------------------------------------
const StoredToken=z.object({hash:z.string().regex(/^[0-9a-f]{64}$/).nullable(),createdAt:z.string().nullable()});
const HeaderName=z.string().regex(/^[A-Za-z0-9-]{1,64}$/),HeaderValue=z.string().min(1).max(2000).regex(/^[\x20-\x7e]+$/);
export const OtlpHeaders=z.record(HeaderName,HeaderValue).refine(value=>Object.keys(value).length<=10,'헤더는 최대 10개입니다.');
const StoredOtlp=z.object({endpoint:z.string().nullable(),headers:OtlpHeaders.default({})});
export const OtlpUpdate=z.object({endpoint:z.string().max(2000).nullable(),headers:OtlpHeaders.optional()}).strict();

/** An OTLP endpoint as the full /v1/metrics URL: http(s) only, no credentials in the URL, a bare origin gets the default path. */
export function normalizeOtlpEndpoint(input:unknown):string|null{
 if(input===null||input==='null'||input==='none'||input==='없음'||(typeof input==='string'&&!input.trim()))return null;
 let url:URL;try{url=new URL(String(input).trim());}catch{throw new AppError('invalid_input','OTLP 주소가 올바른 URL이 아닙니다 (예: http://127.0.0.1:4318).',422);}
 if(url.protocol!=='http:'&&url.protocol!=='https:')throw new AppError('invalid_input','OTLP 주소는 http 또는 https여야 합니다.',422);
 if(url.username||url.password)throw new AppError('invalid_input','OTLP 주소에 사용자 이름이나 비밀번호를 넣지 마세요. 인증 값은 헤더로 설정합니다.',422);
 url.hash='';if(url.pathname===''||url.pathname==='/')url.pathname='/v1/metrics';
 return url.toString();
}

export class MetricsConfig {
 constructor(private readonly store:MetricsStore){}
 private async token(){try{return StoredToken.parse(JSON.parse(await this.store.get(tokenFile)??'null')??{hash:null,createdAt:null});}catch{return {hash:null,createdAt:null};}}
 async tokenStatus(){const {hash,createdAt}=await this.token();return {set:hash!==null,createdAt};}
 /** Issues a new token (replacing the old one) and returns it once; only its SHA-256 is stored. */
 async issueToken(now:Date){const token=tokenPrefix+randomBytes(32).toString('base64url');await this.store.set(tokenFile,JSON.stringify({hash:sha(token),createdAt:now.toISOString()}));return token;}
 async revokeToken(){await this.store.set(tokenFile,JSON.stringify({hash:null,createdAt:null}));}
 /** The owner's token or the local collector's scrape token (prometheus-service.ts). */
 async tokenMatches(candidate:string):Promise<boolean>{
  const left=Buffer.from(sha(candidate),'hex');
  for(const hash of [(await this.token()).hash,(await this.scrapeToken()).hash]){
   if(!hash)continue;const right=Buffer.from(hash,'hex');
   if(left.length===right.length&&timingSafeEqual(left,right))return true;
  }
  return false;
 }
 private async scrapeToken(){try{return StoredToken.parse(JSON.parse(await this.store.get(scrapeTokenFile)??'null')??{hash:null,createdAt:null});}catch{return {hash:null,createdAt:null};}}
 /**
  * The token the local Prometheus sends: a separate token (issuing or revoking the owner's token does not touch it); the plain value
  * lives only in the collector's 0600 credentials file, only its SHA-256 here.
  */
 async issueScrapeToken(now:Date){const token=tokenPrefix+randomBytes(32).toString('base64url');await this.store.set(scrapeTokenFile,JSON.stringify({hash:sha(token),createdAt:now.toISOString()}));return token;}
 async scrapeTokenMatches(candidate:string){const {hash}=await this.scrapeToken();if(!hash)return false;const left=Buffer.from(sha(candidate),'hex'),right=Buffer.from(hash,'hex');return left.length===right.length&&timingSafeEqual(left,right);}
 async otlp():Promise<{endpoint:string|null;headers:Record<string,string>}>{try{return StoredOtlp.parse(JSON.parse(await this.store.get(otlpFile)??'null')??{endpoint:null,headers:{}});}catch{return {endpoint:null,headers:{}};}}
 async setOtlp(update:{endpoint:string|null;headers?:Record<string,string>|undefined}){
  const current=await this.otlp(),endpoint=normalizeOtlpEndpoint(update.endpoint);
  await this.store.set(otlpFile,JSON.stringify({endpoint,headers:endpoint===null&&update.headers===undefined?{}:update.headers??current.headers}));
 }
}

/**
 * The `metrics.otlp.endpoint` row of the agentos_settings catalogue (agentos-settings.ts). Headers (often an API key) are never part of
 * a setting: only the owner's web screen sets them, into the private store. Only the web console owner may change it, because it
 * decides where run counts and model names are sent.
 */
export function metricsSettingRows(store:MetricsStore){
 const config=new MetricsConfig(store);
 return [{
  key:'metrics.otlp.endpoint',group:'관측성',
  description:'모델 요청·실행·도구 호출 지표를 60초마다 OTLP/HTTP JSON으로 보낼 수신 주소. 비우면(null) 끄기. 인증 헤더는 웹 설정 화면에서만 넣을 수 있습니다. Prometheus용 GET /metrics는 이 값과 무관하게 항상 켜져 있습니다.',
  values:'http(s) URL (경로가 없으면 /v1/metrics가 붙습니다) 또는 null (끄기)',who:'owner' as const,
  read:async()=>(await config.otlp()).endpoint,
  parse:(input:unknown)=>normalizeOtlpEndpoint(input),
  risk:(value:unknown,_actor:unknown,current:unknown)=>typeof value==='string'&&value!==current?'지표(실행 수, 모델·도구 이름, 토큰 수, 쿼터 사용률)가 '+new URL(value).origin+'(으)로 전송됩니다. 프롬프트와 비밀은 포함되지 않습니다.':null,
  write:async(value:unknown)=>{await config.setOtlp({endpoint:value as string|null});},
 }];
}

// ---- Routes --------------------------------------------------------------------------------------------------------------
const loopbackPeers=new Set(['127.0.0.1','::1','::ffff:127.0.0.1']);
/** The raw socket peer is loopback and the request was not forwarded (the public ingress is also a loopback peer but adds forwarding headers). */
function directLoopback(request:FastifyRequest):boolean{
 if(!loopbackPeers.has(request.raw.socket.remoteAddress??''))return false;
 return !Object.keys(request.headers).some(name=>name==='forwarded'||name==='x-real-ip'||name.startsWith('x-forwarded-'));
}
export interface OtlpPushStatus {at:string|null;ok:boolean|null;status:number|null;error:string|null}

export function registerMetricsRoutes(app:FastifyInstance,deps:MetricsRouteDeps){
 const config=new MetricsConfig(deps.store),now=()=>deps.now?.()??Date.now(),version=deps.version??controlVersion(),startedAt=now(),cacheMs=deps.cacheMs??metricsCacheMs;
 let cached:{at:number;value:Promise<MetricFamily[]>}|undefined,collections=0;
 /** The snapshot, shared for 15 s (and between concurrent callers); a failed collection is not kept. */
 const collect=():Promise<MetricFamily[]>=>{
  if(cached&&now()-cached.at<cacheMs)return cached.value;
  collections++;
  const value=collectFamilies(deps.sources,version,now());cached={at:now(),value};
  value.catch(()=>{if(cached?.value===value)cached=undefined;});
  return value;
 };

 async function authorize(request:FastifyRequest){
  const header=request.headers.authorization;
  if(header!==undefined){
   const candidate=/^Bearer\s+(\S+)$/i.exec(header)?.[1];
   if(candidate&&await config.tokenMatches(candidate))return;
   throw new AppError('unauthorized','metrics 토큰이 올바르지 않거나 폐기되었습니다.',401);
  }
  if(!currentAgentAuthority()&&request.headers.cookie&&await deps.auth.ownerPrincipal(requestHeaders(request)).then(()=>true,()=>false))return;
  if(directLoopback(request))return;
  throw new AppError('unauthorized','원격에서 지표를 읽으려면 metrics 토큰(Authorization: Bearer)이 필요합니다.',401);
 }
 app.get('/metrics',async(request,reply)=>{
  try{await authorize(request);}catch(error){if(error instanceof AppError&&error.status===401)void reply.header('www-authenticate','Bearer realm="agentos-metrics"');throw error;}
  const families=await collect();
  return reply.header('content-type',prometheusContentType).header('cache-control','no-store').send(renderPrometheus(families));
 });

 const owner=async(request:FastifyRequest,mutation:boolean)=>{
  if(currentAgentAuthority())throw new AppError('forbidden','에이전트 자격으로는 지표 설정을 바꿀 수 없습니다.',403);
  return mutation?deps.auth.requireOwnerMutation(requestHeaders(request)):deps.auth.ownerPrincipal(requestHeaders(request));
 };
 let lastPush:OtlpPushStatus={at:null,ok:null,status:null,error:null};
 const status=async()=>{const otlp=await config.otlp();return {path:'/metrics',url:(deps.origin??'')+'/metrics',token:await config.tokenStatus(),otlp:{endpoint:otlp.endpoint,headerNames:Object.keys(otlp.headers).sort(),intervalSeconds:Math.round((deps.otlp?.intervalMs??otlpIntervalMs)/1000),lastPush}};};
 app.get('/api/metrics/settings',async request=>{await owner(request,false);return status();});
 app.post('/api/metrics/token',async request=>{await owner(request,true);const token=await config.issueToken(new Date(now()));return {...await status(),issuedToken:token};});
 app.delete('/api/metrics/token',async request=>{await owner(request,true);await config.revokeToken();return status();});
 app.put('/api/metrics/otlp',async request=>{
  await owner(request,true);
  const parsed=OtlpUpdate.safeParse(request.body);if(!parsed.success)throw new AppError('invalid_input','OTLP 설정이 올바르지 않습니다: '+parsed.error.issues.map(issue=>issue.message).join('; ').slice(0,300),422);
  await config.setOtlp(parsed.data);return status();
 });

 // OTLP push: reads its configuration at every tick, so a change on the screen applies within a minute; one push at a time.
 let pushing:Promise<OtlpPushStatus>|undefined;
 const push=async():Promise<OtlpPushStatus>=>{
  const {endpoint,headers}=await config.otlp();if(!endpoint)return lastPush;
  const at=new Date(now()).toISOString();
  try{
   const body=JSON.stringify(otlpPayload(await collect(),{version,startedAt,now:now()}));
   const response=await (deps.otlp?.fetch??fetch)(endpoint,{method:'POST',headers:{...headers,'content-type':'application/json'},body,redirect:'error',signal:AbortSignal.timeout(10_000)});
   await response.arrayBuffer().catch(()=>undefined);
   lastPush=response.ok?{at,ok:true,status:response.status,error:null}:{at,ok:false,status:response.status,error:'수신 서버가 HTTP '+response.status+'(으)로 거절했습니다.'};
  }catch(error){lastPush={at,ok:false,status:null,error:error instanceof Error?error.name+(error.name==='TimeoutError'?' (10초 초과)':''):'전송 실패'};}
  return lastPush;
 };
 const pushOnce=()=>{pushing??=push().finally(()=>{pushing=undefined;});return pushing;};
 let timer:NodeJS.Timeout|undefined;
 if(deps.otlp?.timer!==false){const every=deps.otlp?.intervalMs;timer=setInterval(()=>{void pushOnce();},typeof every==='number'&&every>0?every:otlpIntervalMs);timer.unref();}
 const close=()=>{if(timer)clearInterval(timer);timer=undefined;};
 app.addHook('onClose',async()=>{close();});
 return {collect,pushOnce,close,config,collections:()=>collections};
}
