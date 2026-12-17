import {isLeaderProcess} from './control-generation.ts';
import {join} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import type {NativeUsages} from '@agent-os/contracts/native-agent';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import {rowBool,rowInt,rowInvalid,rowJson} from './settings-rows-common.ts';
import {collectFamilies,controlVersion,nativeMetricsSources,safeLabel,type MetricFamily,type MetricsSources,type MetricsStore,type Sample} from './metrics-export.ts';
import {defaultRetention,MetricsHistoryStore,parseSelector,type Aggregation,type QueryResult,type Retention,type SampleInput,type StoreStatus} from './metrics-history-store.ts';
import type {UsageMeterEntry} from './native-stats.ts';

/*
 * Metrics history: records what GET /metrics shows (and a few more host and agent numbers) into a SQLite file of its own every
 * `intervalSec` seconds, rolls it up (raw → 1 minute → 1 hour), and answers GET /api/metrics/query for the 사용량 통계 > 기록 screen.
 * Storage: metrics-history-store.ts. Everything recorded comes from caches and incremental readers that already exist (SystemMetricsService
 * 5 s cache, the model.usage and tool.result journals read incrementally, the status bar's quota cache); the only queries of its own are
 * two index-only counts over native_runs and one over its active rows.
 */
export const metricsHistoryFile='metrics-history.json';
export const metricsHistoryDefaults={enabled:true,intervalSec:15,maxMB:200};
export interface HistorySettings {enabled:boolean;intervalSec:number;retention:Retention;maxMB:number}
const RetentionSchema=z.object({rawHours:z.number().int().min(1).max(24*30),minuteDays:z.number().int().min(1).max(365),hourDays:z.number().int().min(1).max(3650)});
const StoredSettings=z.object({enabled:z.boolean().catch(true),intervalSec:z.number().int().min(5).max(300).catch(15),retention:RetentionSchema.catch(defaultRetention),maxMB:z.number().int().min(20).max(20480).catch(200)});

export async function readHistorySettings(store:MetricsStore|undefined):Promise<HistorySettings>{
 try{const text=await store?.get(metricsHistoryFile);return StoredSettings.parse(text===undefined?{}:JSON.parse(text));}
 catch{return StoredSettings.parse({});}
}

/** Rows for agentos-settings.ts: `...metricsHistorySettingRows(this.deps.store)`. Changes apply at the next recording tick. */
export function metricsHistorySettingRows(store:MetricsStore){
 const update=async(patch:Partial<HistorySettings>)=>{await store.set(metricsHistoryFile,JSON.stringify({...await readHistorySettings(store),...patch}));};
 const group='관측성',who='manager' as const;
 return [
  {key:'metrics.history.enabled',group,who,description:'시스템·토큰·에이전트 활동 지표를 이 Mac의 전용 SQLite 파일(<home>/metrics/metrics.sqlite)에 기록해 사용량 통계 > 기록 화면에 보여 줍니다. 끄면 기록만 멈추고 이미 쌓인 기록은 남습니다. 프롬프트·비밀·이메일·경로는 기록하지 않습니다.',values:'true | false',
   read:async()=>(await readHistorySettings(store)).enabled,parse:rowBool,write:async(value:unknown)=>update({enabled:value as boolean})},
  {key:'metrics.history.intervalSec',group,who,description:'지표를 기록하는 간격(초). 짧을수록 원본(raw) 기록이 촘촘하고 파일이 커집니다.',values:'5~300 사이 정수 (기본 15)',
   read:async()=>(await readHistorySettings(store)).intervalSec,parse:(input:unknown)=>rowInt(input,5,300),write:async(value:unknown)=>update({intervalSec:value as number})},
  {key:'metrics.history.retention',group,who,description:'계층별 보관 기간: rawHours(원본, 기본 48시간), minuteDays(1분 평균·최대, 기본 14일), hourDays(1시간 평균·최대, 기본 400일). 일부만 적어도 됩니다.',values:'{"rawHours":1~720,"minuteDays":1~365,"hourDays":1~3650}',
   read:async()=>(await readHistorySettings(store)).retention,
   parse:(input:unknown)=>{
    const value=rowJson(input);
    const parsed=RetentionSchema.partial().strict().safeParse(value);
    if(!parsed.success||Object.keys(parsed.data).length===0)throw rowInvalid('{"rawHours":48,"minuteDays":14,"hourDays":400} 형식이어야 합니다 (일부만 적어도 됩니다).');
    return parsed.data;
   },
   risk:(value:unknown,_actor:unknown,current:unknown)=>{const next={...current as Retention,...value as Partial<Retention>},old=current as Retention;return next.rawHours<old.rawHours||next.minuteDays<old.minuteDays||next.hourDays<old.hourDays?'보관 기간을 줄이면 그 기간보다 오래된 기록이 다음 정리 때 삭제됩니다.':null;},
   write:async(value:unknown)=>update({retention:{...(await readHistorySettings(store)).retention,...value as Partial<Retention>}})},
  {key:'metrics.history.maxMB',group,who,description:'기록 파일의 크기 상한(MB). 넘으면 가장 오래된 기록부터 지웁니다.',values:'20~20480 사이 정수 (기본 200)',
   read:async()=>(await readHistorySettings(store)).maxMB,parse:(input:unknown)=>rowInt(input,20,20480),write:async(value:unknown)=>update({maxMB:value as number})},
 ];
}

// ---- What is recorded ------------------------------------------------------------------------------------------------
/** Extra numbers over the Prometheus snapshot; each source is read from a cache or an incremental reader. */
export interface HistoryExtras {
 /** Runs that are queued or running, by role, channel and state. */
 activeRuns():Promise<{role:string;channel:string;state:string;count:number;sessions?:number}[]>;
 /** Runs ever recorded per state. */
 runStates():Promise<{state:string;count:number}[]>;
 usage():Promise<UsageMeterEntry[]>;
 system():Promise<SystemMetrics|null>;
 /** The latest per-process sample of the host (Control's own pid is process.pid). */
 processes():SystemMetrics['host']['processes'];
 sessions():Promise<number>;
 /** Step O3: active and paused projects (slug only: a safe label) with their cost (project-usage.ts, cached) and working workers. */
 projects?():Promise<ProjectMetric[]>;
}
export interface ProjectMetric {slug:string;todayUsd:number;monthUsd:number;totalUsd:number;apiKeyTodayUsd:number;todayTokens:number;workers:number}
/** At most this many projects get series of their own (the busiest by cost this month). */
const projectTop=50;
const pressureLevel:Record<string,number>={normal:0,warning:1,critical:2};
const knownRoles=['main','coding','task'],knownStates=['queued','running'];
const toolTop=30;

/**
 * The families one tick records: the Prometheus snapshot (without the two run families that scan native_runs) plus the extras.
 * `memory` carries what must survive between ticks (label sets seen so far, so a finished kind reports 0 instead of vanishing, and the
 * tool names that have a series of their own).
 */
export interface HistoryMemory {channels:Set<string>;tools:Set<string>}
export const newHistoryMemory=():HistoryMemory=>({channels:new Set(['console','discord']),tools:new Set()});
export async function collectHistoryFamilies(sources:MetricsSources,extras:HistoryExtras,memory:HistoryMemory,now:number,version='history'):Promise<MetricFamily[]>{
 const families=(await collectFamilies({...sources,runs:async()=>[]},version,now)).filter(family=>!['agentos_build_info','agentos_runs_total','agentos_runs_active'].includes(family.name));
 const attempt=async<T>(work:()=>Promise<T>,fallback:T):Promise<T>=>{try{return await work();}catch{return fallback;}};
 const [active,states,usage,system,sessions,projects]=await Promise.all([attempt(()=>extras.activeRuns(),null),attempt(()=>extras.runStates(),null),attempt(()=>extras.usage(),[] as UsageMeterEntry[]),attempt(()=>extras.system(),null),attempt(()=>extras.sessions(),null),attempt(()=>extras.projects?.()??Promise.resolve([] as ProjectMetric[]),[] as ProjectMetric[])]);
 const gauge=(name:string,help:string,samples:Sample[])=>{if(samples.length)families.push({name,help,type:'gauge',samples});};
 const counter=(name:string,help:string,samples:Sample[])=>{if(samples.length)families.push({name,help,type:'counter',samples});};
 // tools: top N by calls (a name that once had its own series keeps it), the rest as "other"
 const tools=families.find(family=>family.name==='agentos_tool_calls_total');
 if(tools&&tools.type!=='histogram'){
  const totals=new Map<string,number>();for(const sample of tools.samples)totals.set(sample.labels.tool!,(totals.get(sample.labels.tool!)??0)+sample.value);
  for(const [tool] of [...totals].sort((a,b)=>b[1]-a[1]))if(memory.tools.size<toolTop)memory.tools.add(tool);
  const merged=new Map<string,Sample>();
  for(const sample of tools.samples){
   const tool=memory.tools.has(sample.labels.tool!)?sample.labels.tool!:'other',key=tool+'\n'+sample.labels.outcome,found=merged.get(key)??{labels:{tool,outcome:sample.labels.outcome!},value:0};found.value+=sample.value;merged.set(key,found);
  }
  tools.samples=[...merged.values()];
 }
 if(active){
  for(const row of active)memory.channels.add(safeLabel(row.channel,20));
  const sum=(pick:(row:{role:string;channel:string})=>string,keys:Iterable<string>,label:string)=>{
   const samples:Sample[]=[];
   for(const key of keys)for(const state of knownStates)samples.push({labels:{[label]:key,state},value:active.filter(row=>pick(row)===key&&row.state===state).reduce((total,row)=>total+row.count,0)});
   return samples;
  };
  gauge('agentos_runs_active_by_role','Runs that are queued or running, by role and state.',sum(row=>row.role,knownRoles,'role'));
  gauge('agentos_runs_active_by_channel','Runs that are queued or running, by session channel and state.',sum(row=>safeLabel(row.channel,20),memory.channels,'channel'));
  gauge('agentos_subagents_active','Sub-agent (coding and task) runs that are queued or running.',[{labels:{},value:active.filter(row=>row.role!=='main').reduce((total,row)=>total+row.count,0)}]);
  gauge('agentos_runs_queued','Runs waiting in the queue.',[{labels:{},value:active.filter(row=>row.state==='queued').reduce((total,row)=>total+row.count,0)}]);
 }
 if(sessions!==null)gauge('agentos_sessions_active','Sessions that have a queued or running run.',[{labels:{},value:sessions}]);
 // Projects (step O3): cost shown, never capped (D5). The label is the slug only ([a-z0-9-], through safeLabel like every label).
 if(projects.length){
  const top=[...projects].sort((a,b)=>b.monthUsd-a.monthUsd||a.slug.localeCompare(b.slug)).slice(0,projectTop);
  const label=(item:ProjectMetric)=>({project:safeLabel(item.slug,40)});
  gauge('agentos_project_cost_usd','Cost of a project (orchestrator and workers) in USD at API prices, by window: today, month (local calendar) or total.',top.flatMap(item=>(['today','month','total'] as const).map(window=>({labels:{...label(item),window},value:item[(window+'Usd') as 'todayUsd'|'monthUsd'|'totalUsd']}))));
  gauge('agentos_project_api_key_cost_usd','The part of a project\'s cost today that went through API-key connections (billed).',top.map(item=>({labels:label(item),value:item.apiKeyTodayUsd})));
  gauge('agentos_project_tokens_today','Tokens (input, output, cache writes) a project used today.',top.map(item=>({labels:label(item),value:item.todayTokens})));
  gauge('agentos_project_workers_active','Workers (sub-agents) of a project working now.',top.map(item=>({labels:label(item),value:item.workers})));
 }
 if(states){
  counter('agentos_runs_state_total','Runs ever recorded, by their current state (started = the sum of all states).',states.map(row=>({labels:{state:safeLabel(row.state,20)},value:row.count})));
  counter('agentos_runs_started_total','Runs started or queued, all states summed.',[{labels:{},value:states.reduce((total,row)=>total+row.count,0)}]);
 }
 const cost:Sample[]=[],ttftSum:Sample[]=[],ttftCount:Sample[]=[],errors:Sample[]=[],byModel=new Map<string,{labels:Record<string,string>;cost:number;sum:number;count:number}>();
 for(const entry of usage){
  const labels={provider:safeLabel(entry.provider,64),model:safeLabel(entry.model,100)},key=labels.provider+'\n'+labels.model,sums=byModel.get(key)??{labels,cost:0,sum:0,count:0};
  sums.cost+=entry.cost??0;sums.sum+=entry.ttftSum??0;sums.count+=entry.ttftCount??0;byModel.set(key,sums);
  for(const [kind,count] of Object.entries(entry.errorCodes??{}))errors.push({labels:{...labels,kind:safeLabel(kind,60)},value:count});
 }
 for(const sums of byModel.values()){cost.push({labels:sums.labels,value:sums.cost});ttftSum.push({labels:sums.labels,value:sums.sum});ttftCount.push({labels:sums.labels,value:sums.count});}
 counter('agentos_model_cost_usd_total','API-equivalent cost in USD of model requests (list prices, not a bill).',cost);
 counter('agentos_model_ttft_seconds_sum','Sum of the time to first token of model requests.',ttftSum);
 counter('agentos_model_ttft_seconds_count','Model requests that reported a time to first token.',ttftCount);
 counter('agentos_model_errors_total','Failed model requests by provider, model and error kind.',errors);
 const host=system?.host;
 if(host){
  const one=(name:string,help:string,value:number|null|undefined,labels:Record<string,string>={})=>{if(typeof value==='number'&&Number.isFinite(value))gauge(name,help,[{labels,value}]);};
  one('agentos_memory_used_bytes','Host memory in use.',host.memory.breakdown?.usedBytes??(host.memory.totalBytes-host.memory.freeBytes));
  one('agentos_memory_pressure_level','Host memory pressure: 0 normal, 1 warning, 2 critical.',host.memoryPressure?pressureLevel[host.memoryPressure]:null);
  one('agentos_disk_used_ratio','Share (0..1) of the disk holding the AgentOS home that is used.',host.disk&&host.disk.totalBytes>0?1-host.disk.availableBytes/host.disk.totalBytes:null);
  one('agentos_network_receive_bytes_per_second','Host network receive rate.',host.network?.receivedBytesPerSecond);
  one('agentos_network_transmit_bytes_per_second','Host network send rate.',host.network?.sentBytesPerSecond);
  one('agentos_gpu_usage_ratio','Host GPU usage (0..1).',host.gpu?host.gpu.usagePercent/100:null);
  one('agentos_power_watts','Host power draw in watts (system scope).',host.power?.totalWatts);
 }
 const rows=extras.processes()?.rows??[];
 const control=rows.find(row=>row.pid===process.pid),bridge=rows.filter(row=>/host-?bridge/i.test(row.name));
 const proc=(label:string,list:typeof rows)=>{
  if(!list.length)return;
  const cpu=list.reduce((total,row)=>total+(row.cpuPercent??0),0),rss=list.reduce((total,row)=>total+row.rssBytes,0);
  gauge('agentos_process_cpu_percent','CPU of a AgentOS process (one logical core = 100).',[{labels:{process:label},value:cpu}]);
  gauge('agentos_process_rss_bytes','Resident memory of a AgentOS process.',[{labels:{process:label},value:rss}]);
 };
 if(control)proc('control',[control]);
 proc('host-bridge',bridge);
 return families;
}

/** Flattens families into samples: gauges and counters as they are, a histogram as its `_sum` and `_count` counters. */
export function familySamples(families:readonly MetricFamily[]):SampleInput[]{
 const out:SampleInput[]=[];
 for(const family of families){
  if(family.type==='histogram'){
   for(const sample of family.samples){out.push({name:family.name+'_sum',labels:sample.labels,kind:'counter',value:sample.sum},{name:family.name+'_count',labels:sample.labels,kind:'counter',value:sample.count});}
  }else for(const sample of family.samples)out.push({name:family.name,labels:sample.labels,kind:family.type,value:sample.value});
 }
 return out;
}

// ---- The recorder -------------------------------------------------------------------------------------------------------------
export interface MetricsHistoryOptions {
 path:string;
 settings:MetricsStore;
 collect():Promise<MetricFamily[]>;
 now?:()=>number;
 /** Tests set false and call tick() by hand. */
 timer?:boolean;
 maintenanceMs?:number;
}
export class MetricsHistoryService {
 readonly store:MetricsHistoryStore;
 private timer?:NodeJS.Timeout;private running?:Promise<void>;private closed=false;
 private lastMaintenance=0;private lastPrune=0;private lastRecordAt:number|null=null;private lastError:string|null=null;
 constructor(private readonly options:MetricsHistoryOptions){this.store=new MetricsHistoryStore(options.path,{now:options.now});}
 private now(){return this.options.now?.()??Date.now();}
 settings(){return readHistorySettings(this.options.settings);}
 /** Starts the loop; the interval is re-read after every tick, so a setting applies within one interval. */
 start(){
  if(this.options.timer===false||this.timer||this.closed)return;
  const schedule=async()=>{
   if(this.closed)return;
   let delay=15_000;
   try{delay=(await this.settings()).intervalSec*1000;if(isLeaderProcess())await this.tick();}catch{/* recorded in lastError */}
   if(!this.closed){this.timer=setTimeout(()=>{void schedule();},delay);this.timer.unref();}
  };
  this.timer=setTimeout(()=>{void schedule();},2000);this.timer.unref();
 }
 /** One recording step (one at a time): collect, write in one batch, roll up and prune about once a minute. */
 tick():Promise<void>{
  this.running??=this.step().finally(()=>{this.running=undefined;});
  return this.running;
 }
 private async step(){
  const settings=await this.settings();
  if(!settings.enabled)return;
  try{
   const at=this.now(),families=await this.options.collect();
   this.store.append(familySamples(families));
   this.store.flush(at);this.lastRecordAt=at;this.lastError=null;
   const every=this.options.maintenanceMs??60_000;
   if(at-this.lastMaintenance>=every){
    this.lastMaintenance=at;
    this.store.rollup(at);
    // Pruning walks every series, so it runs every ten minutes; the size cap is checked every round (a stat call).
    if(at-this.lastPrune>=10*every){this.lastPrune=at;this.store.prune(settings.retention,at);}
    if(this.store.sizeBytes()>settings.maxMB*1024*1024)this.store.enforceCap(settings.maxMB*1024*1024,at);
   }
  }catch(error){this.lastError=error instanceof Error?error.message.slice(0,200):'recording failed';throw error;}
 }
 async status():Promise<StoreStatus&{enabled:boolean;intervalSec:number;maxMB:number;retention:Retention;lastRecordAt:number|null;lastError:string|null}>{
  const settings=await this.settings();
  return {...this.store.status(),enabled:settings.enabled,intervalSec:settings.intervalSec,maxMB:settings.maxMB,retention:settings.retention,lastRecordAt:this.lastRecordAt,lastError:this.lastError};
 }
 async query(input:Parameters<MetricsHistoryStore['query']>[0]):Promise<QueryResult>{return this.store.query(input,(await this.settings()).retention);}
 /** Gauges for GET /metrics about the history itself. */
 async selfFamilies():Promise<MetricFamily[]>{
  const status=await this.status();
  return [
   {name:'agentos_metrics_history_db_bytes',help:'Size of the metrics history database files.',type:'gauge',samples:[{labels:{},value:status.sizeBytes}]},
   {name:'agentos_metrics_history_series',help:'Series in the metrics history.',type:'gauge',samples:[{labels:{},value:status.series}]},
   {name:'agentos_metrics_history_samples',help:'Samples (all tiers) in the metrics history.',type:'gauge',samples:[{labels:{},value:status.samples}]},
   {name:'agentos_metrics_history_rejected_total',help:'Samples refused (bad name or label) since Control started.',type:'counter',samples:[{labels:{},value:status.rejected}]},
  ];
 }
 async close(){
  this.closed=true;if(this.timer)clearTimeout(this.timer);
  try{await this.running;}catch{/* already recorded */}
  this.store.close();
 }
}

/**
 * The history service over the running services (main.ts). `extra` adds families recorded and exported as they are (the realtime
 * voice usage by time, native-voice-live.ts VoiceUsageMeter); a failure only drops them.
 */
export function createMetricsHistory(input:{home:string;settings:MetricsStore;db:Database;stats:{usageMeter():Promise<UsageMeterEntry[]>};statusbar:{quotaUsages():Promise<NativeUsages|null>};system:{status():Promise<SystemMetrics>;readonly processSnapshot?:SystemMetrics['host']['processes']};version?:string;timer?:boolean;extra?:()=>Promise<MetricFamily[]>;projects?:()=>Promise<ProjectMetric[]>}){
 const sources={...nativeMetricsSources({db:input.db,stats:input.stats,statusbar:input.statusbar,system:input.system}),...input.extra?{extra:input.extra}:{}},memory=newHistoryMemory(),version=input.version??controlVersion();
 const extras:HistoryExtras={
  activeRuns:async()=>(await input.db.sql`SELECT r.role AS role,s.channel AS channel,r.state AS state,count(*) AS n FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.state IN ('queued','running') GROUP BY r.role,s.channel,r.state`).map(row=>({role:String(row.role),channel:String(row.channel),state:String(row.state),count:Number(row.n)})),
  runStates:async()=>(await input.db.sql`SELECT state,count(*) AS n FROM native_runs GROUP BY state`).map(row=>({state:String(row.state),count:Number(row.n)})),
  sessions:async()=>Number((await input.db.sql`SELECT count(DISTINCT session_id) AS n FROM native_runs WHERE state IN ('queued','running')`)[0]?.n??0),
  usage:()=>input.stats.usageMeter(),
  system:()=>input.system.status(),
  processes:()=>input.system.processSnapshot??null,
  ...input.projects?{projects:input.projects}:{},
 };
 const service=new MetricsHistoryService({path:join(input.home,'metrics','metrics.sqlite'),settings:input.settings,timer:input.timer,collect:()=>collectHistoryFamilies(sources,extras,memory,Date.now(),version)});
 return {service,sources:{...sources,extra:async()=>[...await service.selfFamilies(),...input.extra?await input.extra().catch(()=>[]):[]]} satisfies MetricsSources};
}

// ---- Routes ------------------------------------------------------------------------------------------------------------------
const Aggs=z.enum(['avg','max','sum','rate']);
function timeValue(input:unknown,now:number):number|undefined{
 if(input===undefined||input==='')return undefined;
 const fallback=now;
 const text=String(input).trim();
 if(/^\d+(\.\d+)?$/.test(text)){const value=Number(text);return value<1e11?value*1000:value;} // seconds or milliseconds
 const relative=/^-(\d+)([smhd])$/.exec(text);
 if(relative)return fallback-Number(relative[1])*({s:1,m:60,h:3600,d:86400}[relative[2] as 's'|'m'|'h'|'d'])*1000;
 const parsed=Date.parse(text);
 if(!Number.isFinite(parsed))throw new AppError('invalid_input','시각은 밀리초·초 단위 숫자, ISO 시각 또는 -6h 같은 상대 값이어야 합니다.',422);
 return parsed;
}
export function registerMetricsHistoryRoutes(app:FastifyInstance,deps:{auth:Pick<AuthService,'ownerPrincipal'>;history:MetricsHistoryService;now?:()=>number}){
 const owner=async(request:FastifyRequest)=>{
  if(currentAgentAuthority())throw new AppError('forbidden','에이전트 자격으로는 지표 기록을 읽을 수 없습니다.',403);
  await deps.auth.ownerPrincipal(requestHeaders(request));
 };
 app.get('/api/metrics/series',async request=>{
  await owner(request);
  const {name}=request.query as {name?:string};
  const series=deps.history.store.listSeries(typeof name==='string'&&name?name:undefined).slice(0,5000).map(info=>({name:info.name,kind:info.kind,labels:info.labels,lastAt:info.lastAt*1000}));
  return {series,names:[...new Set(series.map(item=>item.name))]};
 });
 app.get('/api/metrics/history/status',async request=>{await owner(request);return deps.history.status();});
 app.get('/api/metrics/query',async request=>{
  await owner(request);
  const query=request.query as Record<string,unknown>,now=deps.now?.()??Date.now();
  const expressions=(Array.isArray(query.series)?query.series:query.series===undefined?[]:[query.series]).map(String);
  if(!expressions.length||expressions.length>20)throw new AppError('invalid_input','series는 1~20개의 지표 이름이어야 합니다 (예: series=agentos_cpu_usage_ratio).',422);
  const to=timeValue(query.to,now)??now,from=timeValue(query.from,now)??to-3600_000;
  if(from>=to)throw new AppError('invalid_input','from은 to보다 앞서야 합니다.',422);
  const agg=query.agg===undefined||query.agg===''?undefined:Aggs.safeParse(query.agg);
  if(agg&&!agg.success)throw new AppError('invalid_input','agg는 avg, max, sum, rate 중 하나입니다.',422);
  const stepText=query.step===undefined||query.step===''?undefined:Number(query.step);
  if(stepText!==undefined&&(!Number.isFinite(stepText)||stepText<1||stepText>86400*31))throw new AppError('invalid_input','step은 1~2678400 초여야 합니다.',422);
  const by=query.by===undefined?undefined:String(query.by).split(',').map(item=>item.trim()).filter(Boolean);
  if(by&&by.some(key=>!/^[a-z_][a-z0-9_]*$/.test(key)))throw new AppError('invalid_input','by는 쉼표로 구분한 라벨 이름이어야 합니다.',422);
  const step=stepText??Math.max(1,Math.ceil((to-from)/1000/300));
  const results:(QueryResult&{expr:string})[]=[];
  for(const expression of expressions){
   const selector=parseSelector(expression);
   if(!selector)throw new AppError('invalid_input','series 형식이 올바르지 않습니다: '+expression.slice(0,80),422);
   const result=await deps.history.query({name:selector.name,match:selector.match,from:from/1000,to:to/1000,step,agg:agg?.data as Aggregation|undefined,by});
   results.push({expr:expression,...result});
  }
  return {from,to,results:results.map(result=>({...result,from:result.from*1000,to:result.to*1000}))};
 });
 app.addHook('onClose',async()=>{await deps.history.close();});
}
