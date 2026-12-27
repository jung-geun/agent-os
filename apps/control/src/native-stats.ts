import {CliUsageStats,type CliUsageRange} from '@agent-os/contracts/cli-models';
import {RateLimitFacts,type RateLimitRecord} from '@agent-os/contracts/rate-limit';
import {classifyRateLimit} from './rate-limits.ts';
import {tierEntry} from './model-tiers.ts';
import {accountTier} from './native-account-balancer.ts';
import type {RouterConnection} from './native-model-router.ts';
import {CliToolStats} from './cli-tool-stats.ts';
import {z} from 'zod';
import type {NativeStatusbarTokens,NativeStatusbarTokenTotals} from '@agent-os/contracts/native-statusbar';
import type {Database} from '@agent-os/db';
import {NativeModelUsage,NativeStats,NativeStatsQuery,nativeUsageSourceLabels,type NativeStatsRange,type NativeUsageBucket,type NativeUsageError,type NativeUsageErrorKind,type NativeUsageGroup,type NativeUsageRequest,type NativeUsageSource,type NativeUsageTotals} from '@agent-os/contracts/native-stats';
import {isWorkerFailure,parseProviderFailure,providerErrorCodeLabels,providerFailureText} from '@agent-os/providers/provider-errors';

/**
 * Model usage statistics of the native agent (the 사용량 통계 window), aggregated from the hidden `model.usage` records the agent
 * journals for every model request (see NativeModelUsage) and, for failed and older runs, from `native_runs`.
 *
 * The journal has no index on time or type, so the records are not queried per request: they are read once into memory (a few
 * dozen bytes each) and afterwards only the rows appended since (a range on the integer primary key `seq`). Answers are cached 15s.
 */
const minute=60_000,hour=60*minute,day=24*hour;
const spans:Record<Exclude<NativeStatsRange,'all'>,number>={'1h':hour,'24h':day,'2d':2*day,'3d':3*day,'7d':7*day,'30d':30*day,'90d':90*day};
const bucketSizes={'5m':5*minute,hour,day} as const;
const pageSize=5000,latestLimit=50,errorLimit=50,maxRecords=1_000_000;
/** Friendly names of the providers the model catalog uses; anything else is shown by its id. */
const providerNames:Record<string,string>={anthropic:'Anthropic','openai-codex':'OpenAI (ChatGPT)',openai:'OpenAI',google:'Google','google-gemini-cli':'Google (Gemini CLI)','google-vertex':'Google Vertex',xai:'xAI',openrouter:'OpenRouter',groq:'Groq',mistral:'Mistral',deepseek:'DeepSeek','github-copilot':'GitHub Copilot','amazon-bedrock':'Amazon Bedrock'};
export const providerName=(id:string)=>providerNames[id]??id;

interface Price {input:number;output:number;cacheRead:number;cacheWrite:number}
const tokens=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>0?Math.round(value):0;
const Reply=z.looseObject({api:z.string().optional().catch(undefined),provider:z.string().optional().catch(undefined),stopReason:z.string().optional().catch(undefined),errorMessage:z.string().optional().catch(undefined),
 usage:z.looseObject({input:z.unknown(),output:z.unknown(),cacheRead:z.unknown(),cacheWrite:z.unknown(),cost:z.looseObject({total:z.unknown()}).optional().catch(undefined)}).optional().catch(undefined)});
/** API-equivalent cost of the tokens at a price per million tokens. */
export const priceOf=(usage:{input:number;output:number;cacheRead:number;cacheWrite:number},price:Price)=>(usage.input*price.input+usage.output*price.output+usage.cacheRead*price.cacheRead+usage.cacheWrite*price.cacheWrite)/1e6;
/** A timestamp column as milliseconds: the database layer returns Date objects for timestamptz, strings elsewhere. */
const msOf=(value:unknown)=>value instanceof Date?value.getTime():Date.parse(String(value));
const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;
/**
 * The provider code a run's error text carries in its closing bracket ("… [provider_overloaded · overloaded]"), as `errorDetail`. The
 * bracket ends its line: lines after it (the provider's message, the connection hint) do not hide it.
 */
export function providerErrorDetail(message:string|null|undefined):{errorDetail?:string}{
 const code=/\[(provider_[a-z_]{1,40}) · [^\]\n]{1,200}\]$/m.exec(message??'')?.[1];
 return code?{errorDetail:code}:{};
}
/**
 * A failed reply's classification for its usage record. The worker's form (`overloaded_error (529): overloaded`) becomes the Korean
 * text the owner sees; another text (a host-side failure) is kept and only classified.
 */
function failureOf(message:string,provider:string):Pick<NativeModelUsage,'errorMessage'|'errorCode'|'errorType'|'errorStatus'>{
 const failure=parseProviderFailure(message),code=providerErrorDetail(message).errorDetail??failure.code;
 return {errorMessage:clip(isWorkerFailure(message)?providerFailureText(failure,providerName(provider)):message,600),errorCode:code,errorType:failure.type,...failure.status!==undefined?{errorStatus:failure.status}:{}};
}

/**
 * The `model.usage` record of one model reply (an assistant message, or the error message of a failed stream). The cost is the one
 * the reply reports when it has one, else the model's catalog price; with neither it is 0 and marked unpriced.
 */
export function modelUsage(input:{source:NativeUsageSource;origin?:string|undefined;connectionId:string;connectionLabel?:string|undefined;model:string;provider?:string|undefined;price?:Price|undefined;message:unknown;startedAt?:number|undefined;firstAt?:number|undefined;endedAt?:number|undefined;/** The facts of a 429 or 529 with their class; else those the message carries are classified here. */rateLimit?:RateLimitRecord|undefined}):NativeModelUsage{
 const parsed=Reply.safeParse(input.message),reply=parsed.success?parsed.data:{} as z.infer<typeof Reply>,usage=reply.usage;
 const counts={input:tokens(usage?.input),output:tokens(usage?.output),cacheRead:tokens(usage?.cacheRead),cacheWrite:tokens(usage?.cacheWrite)};
 const reported=typeof usage?.cost?.total==='number'&&Number.isFinite(usage.cost.total)&&usage.cost.total>0?usage.cost.total:0;
 const catalog=input.price?priceOf(counts,input.price):0;
 const cost=reported||catalog,costSource=reported?'provider' as const:catalog>0||counts.input+counts.output+counts.cacheRead+counts.cacheWrite===0?'catalog' as const:'none' as const;
 const saved=input.price?Math.max(0,counts.cacheRead*(input.price.input-input.price.cacheRead)/1e6):0;
 const {startedAt,firstAt,endedAt}=input;
 const said=RateLimitFacts.safeParse(reply.rateLimit),rateLimit=input.rateLimit??(said.success?{...said.data,kind:classifyRateLimit(said.data,{provider:reply.provider??input.provider,model:input.model}).kind}:undefined);
 return {
  source:input.source,...input.origin?{origin:clip(input.origin,40)}:{},connectionId:clip(input.connectionId,200),...input.connectionLabel?{connectionLabel:clip(input.connectionLabel,200)}:{},
  provider:clip(reply.provider??input.provider??'unknown',200),...reply.api?{api:clip(reply.api,200)}:{},model:clip(input.model,256),
  ...counts,cost,costSource,...input.price&&(catalog>0||counts.input+counts.output+counts.cacheRead+counts.cacheWrite===0)?{listCost:catalog}:{},...saved>0?{cacheSaved:saved}:{},
  stopReason:clip(reply.stopReason??'unknown',40),...reply.errorMessage&&reply.stopReason==='error'?failureOf(reply.errorMessage,reply.provider??input.provider??'unknown'):{},
  ...rateLimit&&reply.stopReason==='error'?{rateLimit}:{},
  ...startedAt&&endedAt&&endedAt>=startedAt?{durationMs:endedAt-startedAt}:{},
  ...startedAt&&firstAt&&firstAt>=startedAt?{ttftMs:firstAt-startedAt}:{},
 };
}

/** Watches one model stream: when it started and when its first token arrived. */
export function streamTimer(){
 const startedAt=Date.now();let firstAt:number|undefined;
 return {startedAt,see(type:string){if(firstAt===undefined&&type.endsWith('_delta'))firstAt=Date.now();},get firstAt(){return firstAt;}};
}

/** Passes a model stream through unchanged while `timer` notes its first token. */
export async function* timed<T extends {type:string}>(timer:{see(type:string):void},events:AsyncIterable<T>):AsyncIterable<T>{
 for await(const event of events){timer.see(event.type);yield event;}
}

/**
 * `origin` of the usage records of Neon plans (neon-plans.ts). Their `source` stays 'side', a value every generation and every open web
 * page knows (NativeUsageSource is a closed list in strict answers); the statistics list them as a source of their own by this origin.
 */
export const neonUsageOrigin='neon-plan';
/** `origin` of the auto mode classifier's requests (auto-mode.ts): `source` 'side' for the same reason, listed as a source of its own. */
export const autoModeUsageOrigin='auto-mode';
/** `origin` of the requests that start a 5-hour quota window (window-opener.ts); a source of their own like Neon plans, for the same reason. */
export const windowOpenOrigin='window-open';
/** What the token columns of the Neon source leave out: totals without a split, and requests the CLI gave no count for. */
function neonDetail(neon:{totalOnly:number;totalTokens:number;unknown:number}):string|null{
 return [neon.totalOnly?'입력·출력 구분 없이 합계만: '+neon.totalTokens.toLocaleString('en-US')+' 토큰 ('+neon.totalOnly+'회)':'',neon.unknown?'토큰 수 알 수 없음: '+neon.unknown+'회':''].filter(Boolean).join(' · ')||null;
}

interface UsageRecord {seq:number;at:number;sessionId:string;runId:string;usage:NativeModelUsage}
/** Usage of one session through one connection and model (NativeUsageStats.sessionUsage). */
export interface SessionUsageEntry {sessionId:string;connectionId:string;provider:string;model:string;subscription:boolean|null;/** Its earliest record (ms). */first:number;today:{cost:number;tokens:number;requests:number};month:{cost:number;tokens:number;requests:number};total:{cost:number;tokens:number;requests:number}}
interface Connection {id:string;label?:string|undefined;providerId?:string|undefined;account?:unknown}
export interface NativeStatsOptions {
 connections:()=>Promise<{items:Connection[]}>;
 /** How long the journal keeps records (the agent prunes older events at start). */
 retentionMs:number;
 now?:()=>number;
 cacheMs?:number;
}

/** Upper bounds (seconds) of the request-duration histogram the /metrics export publishes (metrics-export.ts). */
export const durationBucketsSeconds=[0.5,1,2,5,10,20,30,60,120,300] as const;
/** Monotonic per-(provider, model, outcome) request counters kept while records are read (never reduced by journal pruning). */
export interface UsageMeterEntry {provider:string;model:string;outcome:'ok'|'error'|'aborted';requests:number;input:number;output:number;cacheRead:number;cacheWrite:number;
 /** Non-cumulative counts per `durationBucketsSeconds` bound plus a last +Inf slot. */buckets:number[];durationSum:number;durationCount:number;
 /** Optional extras for the metrics history: price in USD, time to first token and failed replies per error code. */
 cost?:number;ttftSum?:number;ttftCount?:number;errorCodes?:Record<string,number>;/** Refusals (429, 529) by class (docs/rate-limits.md). */rateLimits?:Record<string,number>}
const maxMeterEntries=500;

class Sum {
 requests=0;failed=0;input=0;output=0;cacheRead=0;cacheWrite=0;cost=0;cacheSaved=0;unpriced=0;
 private latency=0;private latencyN=0;private ttft=0;private ttftN=0;private generating=0;private generated=0;
 add(usage:NativeModelUsage){
  this.requests++;if(usage.stopReason==='error')this.failed++;
  this.input+=usage.input;this.output+=usage.output;this.cacheRead+=usage.cacheRead;this.cacheWrite+=usage.cacheWrite;
  this.cost+=usage.cost;this.cacheSaved+=usage.cacheSaved??0;if(usage.costSource==='none')this.unpriced++;
  if(usage.durationMs!==undefined&&usage.stopReason!=='error'&&usage.stopReason!=='aborted'){this.latency+=usage.durationMs;this.latencyN++;}
  if(usage.ttftMs!==undefined){this.ttft+=usage.ttftMs;this.ttftN++;}
  // Output speed counts only the streaming part of a reply (after its first token), so a slow start does not hide a fast model.
  if(usage.durationMs!==undefined&&usage.ttftMs!==undefined&&usage.output>0&&usage.durationMs>usage.ttftMs){this.generating+=usage.durationMs-usage.ttftMs;this.generated+=usage.output;}
 }
 totals():NativeUsageTotals{
  return {requests:this.requests,failed:this.failed,input:this.input,output:this.output,cacheRead:this.cacheRead,cacheWrite:this.cacheWrite,cost:this.cost,cacheSaved:this.cacheSaved,unpriced:this.unpriced,
   avgLatencyMs:this.latencyN?this.latency/this.latencyN:null,avgTtftMs:this.ttftN?this.ttft/this.ttftN:null,tokensPerSecond:this.generating>0?this.generated/(this.generating/1000):null};
 }
}
const byWeight=(a:NativeUsageGroup,b:NativeUsageGroup)=>b.cost-a.cost||(b.input+b.output+b.cacheRead+b.cacheWrite)-(a.input+a.output+a.cacheRead+a.cacheWrite)||a.label.localeCompare(b.label);
const statusOf=(stopReason:string):NativeUsageRequest['status']=>stopReason==='error'?'error':stopReason==='aborted'?'aborted':'ok';
const RoleSource=z.enum(['main','coding','task']).catch('main');

export class NativeUsageStats {
 private records:UsageRecord[]=[];
 private meter=new Map<string,UsageMeterEntry>();
 /** The journal is read up to this `seq`. */
 private scanned=0;
 private syncing:Promise<void>|undefined;
 private readonly cache=new Map<string,{at:number;value:Promise<NativeStats>}>();
 private readonly cliCache=new Map<CliUsageRange,{at:number;value:Promise<CliUsageStats>}>();
 private readonly tools:CliToolStats;
 constructor(private readonly db:Database,private readonly options:NativeStatsOptions){this.tools=new CliToolStats(db);}
 cliStats(range:CliUsageRange):Promise<CliUsageStats>{
  const now=this.now(),cached=this.cliCache.get(range),ttl=this.options.cacheMs??15_000;
  if(cached&&now-cached.at<ttl)return cached.value;
  const value=this.computeCli(range,now,ttl);
  this.cliCache.set(range,{at:now,value});
  value.catch(()=>{if(this.cliCache.get(range)?.value===value)this.cliCache.delete(range);});
  return value;
 }
 private async computeCli(range:CliUsageRange,now:number,ttl:number):Promise<CliUsageStats>{
  const from=range==='all'?-Infinity:now-spans[range];
  const tools=this.tools.read(from,now,ttl).then(data=>({...data,toolsProblem:null}),()=>({tools:[],toolsTruncated:false,toolsProblem:'도구 기록을 읽지 못했습니다.'}));
  await this.sync();
  const connections=new Map((await this.options.connections().catch(()=>({items:[] as Connection[]}))).items.map(item=>[item.id,accountTier({...item,models:[],status:'configured'} as RouterConnection)]));
  const blank=()=>({requests:0,failed:0,tokens:0,priced:0,cost:0,unpriced:0,included:0,unknown:0});
  type Totals=ReturnType<typeof blank>;
  const total=blank(),models=new Map<string,Totals>(),providers=new Map<string,Totals>(),accountKinds=new Map<string,Totals>();
  const safe=(name:string)=>/^[\p{L}\p{N} ._:/()+-]{1,256}$/u.test(name)?name:'이름 가림';
  const group=(map:Map<string,Totals>,name:string)=>{const row=map.get(name)??blank();map.set(name,row);return row;};
  for(const {at,usage} of this.records){
   if(at<from||at>now)continue;
   const kind=connections.get(usage.connectionId),name=kind==='subscription'?'구독 포함':kind==='api'?'API':'알 수 없음';
   const price=tierEntry({id:usage.model})?.price;
   const counts=usage.input+usage.output+usage.cacheRead+usage.cacheWrite;
   const cost=usage.listCost??(usage.costSource==='catalog'?usage.cost:price&&!usage.cacheRead&&!usage.cacheWrite?(usage.input*price.input+usage.output*price.output)/1e6:null);
   const provider=safe(providerName(usage.provider));
   for(const sum of [total,group(models,safe(usage.model)+' ('+provider+')'),group(providers,provider),group(accountKinds,name)]){
    sum.requests++;sum.failed+=Number(usage.stopReason==='error');sum.tokens+=counts;
    if(kind==='subscription')sum.included++;
    else if(!kind)sum.unknown++;
    else if(cost===null)sum.unpriced++;
    else{sum.cost+=cost;sum.priced++;}
   }
  }
  const view=({priced,cost,...sum}:Totals)=>({...sum,cost:priced?cost:null,share:total.requests?100*sum.requests/total.requests:0});
  const groups=(map:Map<string,Totals>)=>[...map].map(([name,sum])=>({name,...view(sum)})).sort((a,b)=>b.requests-a.requests||a.name.localeCompare(b.name));
  return CliUsageStats.parse({range,totals:view(total),models:groups(models),providers:groups(providers),accountKinds:groups(accountKinds),...await tools});
 }

 private now(){return this.options.now?.()??Date.now();}

 /** Reads the records appended since the last read; concurrent callers share one read. */
 private sync():Promise<void>{
  this.syncing??=(async()=>{
   try{
    const [top]=await this.db.sql`SELECT coalesce(max(seq),0) AS top FROM native_events`;
    const end=Number(top?.top??0);
    if(end<this.scanned){this.records=[];this.meter.clear();this.scanned=0;}
    let ordered=true;
    while(this.scanned<end){
     const rows=await this.db.sql`SELECT seq,session_id,run_id,payload,created_at FROM native_events WHERE seq>${this.scanned} AND seq<=${end} AND type='model.usage' ORDER BY seq LIMIT ${pageSize}`;
     for(const row of rows){
      const usage=NativeModelUsage.safeParse(row.payload),at=msOf(row.created_at);
      if(!usage.success||!Number.isFinite(at))continue;
      if(at<(this.records.at(-1)?.at??-Infinity))ordered=false;
      this.records.push({seq:Number(row.seq),at,sessionId:String(row.session_id),runId:String(row.run_id),usage:usage.data});
      this.count(usage.data);
     }
     this.scanned=rows.length<pageSize?end:Number(rows.at(-1)!.seq);
    }
    // Journal order is time order in practice (one writer stamps each row as it inserts it); records are kept sorted by time regardless.
    if(!ordered)this.records.sort((a,b)=>a.at-b.at||a.seq-b.seq);
    // Pruned journal rows (older than the retention) leave memory too; the newest million records at most are kept.
    const cutoff=this.now()-this.options.retentionMs-day;
    let drop=0;while(drop<this.records.length&&this.records[drop]!.at<cutoff)drop++;
    drop=Math.max(drop,this.records.length-maxRecords);
    if(drop>0)this.records.splice(0,drop);
   }finally{this.syncing=undefined;}
  })();
  return this.syncing;
 }

 private count(usage:NativeModelUsage){
  const outcome=statusOf(usage.stopReason);
  let key=usage.provider+'\n'+usage.model+'\n'+outcome,entry=this.meter.get(key);
  if(!entry&&this.meter.size>=maxMeterEntries){key='other\nother\n'+outcome;entry=this.meter.get(key);}
  if(!entry){const other=key.startsWith('other\n');entry={provider:other?'other':usage.provider,model:other?'other':usage.model,outcome,requests:0,input:0,output:0,cacheRead:0,cacheWrite:0,buckets:new Array(durationBucketsSeconds.length+1).fill(0),durationSum:0,durationCount:0};this.meter.set(key,entry);}
  entry.requests++;entry.cost=(entry.cost??0)+usage.cost;
  if(usage.ttftMs!==undefined){entry.ttftSum=(entry.ttftSum??0)+usage.ttftMs/1000;entry.ttftCount=(entry.ttftCount??0)+1;}
  if(usage.rateLimit){const kinds=entry.rateLimits??={};kinds[usage.rateLimit.kind]=(kinds[usage.rateLimit.kind]??0)+1;}
  if(outcome==='error'){const codes=entry.errorCodes??={},code=(usage.errorCode??usage.errorType??'unknown').slice(0,60);if(code in codes||Object.keys(codes).length<30)codes[code]=(codes[code]??0)+1;}
  entry.input+=usage.input;entry.output+=usage.output;entry.cacheRead+=usage.cacheRead;entry.cacheWrite+=usage.cacheWrite;
  if(usage.durationMs!==undefined){
   const seconds=usage.durationMs/1000;let slot=durationBucketsSeconds.findIndex(bound=>seconds<=bound);if(slot<0)slot=durationBucketsSeconds.length;
   entry.buckets[slot]!++;entry.durationSum+=seconds;entry.durationCount++;
  }
 }
 /**
  * Model usage of the given sessions (a project's conversation and its workers, project-usage.ts) per session, connection and model,
  * from the records already in memory: no query of its own beyond the incremental read. Windows: since `today` and `month`
  * (milliseconds) and everything the journal still has (from `after`: older records are archived, project_usage_archive). `subscription`: the connection is a subscription account (its cost is
  * API-equivalent), false an API key (billed), null a connection no longer configured. Tokens: input + output + cache writes.
  */
 async sessionUsage(sessions:ReadonlySet<string>,bounds:{today:number;month:number;after?:number}):Promise<{entries:SessionUsageEntry[];first:number|null;subscriptions:ReadonlyMap<string,boolean>}>{
  await this.sync();
  const connections=new Map((await this.options.connections().catch(()=>({items:[] as Connection[]}))).items.map(item=>[item.id,item.account!==undefined&&item.account!==null]));
  const entries=new Map<string,SessionUsageEntry>();
  let first:number|null=null;
  for(const record of this.records){
   if(!sessions.has(record.sessionId)||bounds.after!==undefined&&record.at<bounds.after)continue;
   const {usage}=record,key=record.sessionId+'\n'+usage.connectionId+'\n'+usage.provider+'\n'+usage.model;
   let entry=entries.get(key);
   if(!entry){entry={sessionId:record.sessionId,connectionId:usage.connectionId,provider:usage.provider,model:usage.model,subscription:connections.get(usage.connectionId)??null,first:record.at,today:{cost:0,tokens:0,requests:0},month:{cost:0,tokens:0,requests:0},total:{cost:0,tokens:0,requests:0}};entries.set(key,entry);}
   const tokens=usage.input+usage.output+usage.cacheWrite;
   const add=(sum:{cost:number;tokens:number;requests:number})=>{sum.cost+=usage.cost;sum.tokens+=tokens;sum.requests++;};
   add(entry.total);if(record.at>=bounds.month)add(entry.month);if(record.at>=bounds.today)add(entry.today);
   if(record.at<entry.first)entry.first=record.at;
   if(first===null||record.at<first)first=record.at;
  }
  return {entries:[...entries.values()],first,subscriptions:connections};
 }
 /** Status-bar projection. No per-account/model groups, failed-run lookups or latest-request lists.
  * sync() keeps records sorted by time even after a late journal append. Skip history before the week. */
 async statusbarTokens(now:number,tzOffset:number,since:number):Promise<Omit<NativeStatusbarTokens,'error'>>{
  await this.sync();
  const zero=():NativeStatusbarTokenTotals=>({requests:0,input:0,output:0,cacheRead:0,cacheWrite:0,cost:0});
  const h=zero(),d=zero(),w=zero(),from=now-7*day,shift=-tzOffset*minute;
  const start=(Math.floor((now+shift)/hour)-23)*hour-shift;
  const hourly=Array.from({length:24},(_,i)=>({start:new Date(start+i*hour).toISOString(),tokens:0}));
  const add=(sum:NativeStatusbarTokenTotals,u:NativeModelUsage)=>{sum.requests++;sum.input+=u.input;sum.output+=u.output;sum.cacheRead+=u.cacheRead;sum.cacheWrite+=u.cacheWrite;sum.cost+=u.cost;};
  let low=0,high=this.records.length,unpriced=0;
  while(low<high){const mid=(low+high)>>>1;if(this.records[mid]!.at<from)low=mid+1;else high=mid;}
  for(let i=low;i<this.records.length;i++){
   const {at,usage}=this.records[i]!;if(at>now)break;
   add(w,usage);if(usage.costSource==='none')unpriced++;
   if(at>=now-hour)add(h,usage);if(at>=since)add(d,usage);
   if(at>=start)hourly[Math.floor((at-start)/hour)]!.tokens+=usage.input+usage.output+usage.cacheRead+usage.cacheWrite;
  }
  return {hour:h,day:d,week:w,hourly,unpriced};
 }
 /** Counters of every model request read so far (the journal is read incrementally, so this costs only the rows appended since the last call). */
 async usageMeter():Promise<UsageMeterEntry[]>{await this.sync();return [...this.meter.values()].map(entry=>({...entry,buckets:[...entry.buckets],...entry.errorCodes?{errorCodes:{...entry.errorCodes}}:{},...entry.rateLimits?{rateLimits:{...entry.rateLimits}}:{}}));}

 async stats(input:unknown):Promise<NativeStats>{
  const query=NativeStatsQuery.parse(input??{}),withSeries=query.accountSeries==='1',key=query.range+'|'+query.tzOffset+'|'+query.accountSeries,now=this.now();
  const cached=this.cache.get(key);
  if(cached&&now-cached.at<(this.options.cacheMs??15_000))return cached.value;
  for(const [name,entry] of this.cache)if(now-entry.at>=(this.options.cacheMs??15_000))this.cache.delete(name);
  const value=this.compute(query.range,query.tzOffset,now,withSeries);
  this.cache.set(key,{at:now,value});
  value.catch(()=>{if(this.cache.get(key)?.value===value)this.cache.delete(key);});
  return value;
 }

 private async compute(range:NativeStatsRange,tzOffset:number,now:number,withSeries=false):Promise<NativeStats>{
  await this.sync();
  const records=this.records,first=records[0]?.at;
  const bucket=range==='1h'?'5m' as const:range==='24h'||range==='2d'||range==='3d'?'hour' as const:'day' as const,size=bucketSizes[bucket];
  // Buckets start on the owner's local clock: the shift turns UTC milliseconds into local ones.
  const shift=-tzOffset*minute,floor=(at:number)=>Math.floor((at+shift)/size)*size-shift;
  const from=range==='all'?Math.min(first??now-day,now):now-spans[range],to=now;
  const start=floor(from),series:NativeUsageBucket[]=[];
  for(let at=start;at<=to;at+=size)series.push({start:new Date(at).toISOString(),requests:0,failed:0,input:0,output:0,cacheRead:0,cacheWrite:0,cost:0});
  const connections=new Map((await this.options.connections().catch(()=>({items:[] as Connection[]}))).items.map(item=>[item.id,item]));
  const total=new Sum(),models=new Map<string,{sum:Sum;label:string;detail:string}>(),providers=new Map<string,{sum:Sum;accounts:Set<string>}>(),accounts=new Map<string,{sum:Sum;label:string;provider:string}>(),sources=new Map<string,Sum>();
  // Neon plans (origin 'neon-plan') are a source of their own; the CLI often names only a total or nothing, which is said, never shown as 0.
  const neon={totalOnly:0,totalTokens:0,unknown:0};
  const accountTokens=new Map<string,number[]>();
  const inRange:UsageRecord[]=[];
  for(const record of records){
   if(record.at<from||record.at>to)continue;
   inRange.push(record);
   const {usage}=record;
   total.add(usage);
   const index=Math.floor((record.at-start)/size),slot=series[index];
   if(slot&&withSeries){
    let row=accountTokens.get(usage.connectionId);
    if(!row){row=series.map(()=>0);accountTokens.set(usage.connectionId,row);}
    row[index]=row[index]!+usage.input+usage.output+usage.cacheRead+usage.cacheWrite;
   }
   if(slot){slot.requests++;if(usage.stopReason==='error')slot.failed++;slot.input+=usage.input;slot.output+=usage.output;slot.cacheRead+=usage.cacheRead;slot.cacheWrite+=usage.cacheWrite;slot.cost+=usage.cost;}
   const modelKey=usage.provider+'/'+usage.model;
   const model=models.get(modelKey)??{sum:new Sum(),label:usage.model,detail:providerName(usage.provider)};model.sum.add(usage);models.set(modelKey,model);
   const provider=providers.get(usage.provider)??{sum:new Sum(),accounts:new Set<string>()};provider.sum.add(usage);provider.accounts.add(usage.connectionId);providers.set(usage.provider,provider);
   const account=accounts.get(usage.connectionId)??{sum:new Sum(),label:usage.connectionLabel??'',provider:usage.provider};account.sum.add(usage);if(usage.connectionLabel)account.label=usage.connectionLabel;accounts.set(usage.connectionId,account);
   const sourceKey=usage.origin===neonUsageOrigin||usage.origin===autoModeUsageOrigin||usage.origin===windowOpenOrigin?usage.origin:usage.source,source=sources.get(sourceKey)??new Sum();source.add(usage);sources.set(sourceKey,source);
   if(sourceKey===neonUsageOrigin&&usage.input+usage.output===0){if(typeof usage.totalTokens==='number'){neon.totalOnly++;neon.totalTokens+=usage.totalTokens;}else neon.unknown++;}
  }
  const accountLabel=(id:string,stored?:string)=>connections.get(id)?.label||stored||'삭제된 연결 ('+id.slice(0,8)+')';
  const latest:NativeUsageRequest[]=inRange.slice(-latestLimit).reverse().map(({at,sessionId,runId,usage})=>({at:new Date(at).toISOString(),sessionId,runId,source:usage.source,model:usage.model,provider:providerName(usage.provider),account:accountLabel(usage.connectionId,usage.connectionLabel),
   input:usage.input,output:usage.output,cacheRead:usage.cacheRead,cacheWrite:usage.cacheWrite,cost:usage.cost,costSource:usage.costSource,durationMs:usage.durationMs??null,ttftMs:usage.ttftMs??null,status:statusOf(usage.stopReason),stopReason:usage.stopReason}));
  const requestErrors:NativeUsageError[]=inRange.filter(record=>record.usage.stopReason==='error').slice(-errorLimit).map(({at,sessionId,runId,usage})=>({at:new Date(at).toISOString(),kind:'request',sessionId,runId,source:usage.source,model:usage.model,account:accountLabel(usage.connectionId,usage.connectionLabel),code:usage.errorCode??null,message:usage.errorMessage??'모델 요청이 실패했습니다.'}));
  // Every failed request of the range by kind; records from before the classification are classified from their text.
  const kinds=new Map<string,NativeUsageErrorKind>();
  for(const {at,usage} of inRange){
   if(usage.stopReason!=='error')continue;
   const failure=usage.errorCode?undefined:parseProviderFailure(usage.errorMessage??'');
   const code=usage.errorCode??failure!.code,status=usage.errorStatus??failure?.status,when=new Date(at).toISOString();
   const kind=kinds.get(code)??{code,label:providerErrorCodeLabels[code]??code,type:usage.errorType??failure?.type??null,count:0,statuses:[],lastAt:when};
   kind.count++;if(status!==undefined&&!kind.statuses.includes(status))kind.statuses.push(status);if(when>kind.lastAt)kind.lastAt=when;
   kinds.set(code,kind);
  }
  // Failed runs come from the runs table (its state index): a run can fail without a failed request (budget, time limit, tool).
  const fromIso=new Date(from).toISOString(),toIso=new Date(to).toISOString();
  const [failedCount]=await this.db.sql`SELECT count(*) AS n FROM native_runs WHERE state='failed' AND finished_at>=${fromIso} AND finished_at<=${toIso}`;
  const failedRows=await this.db.sql`SELECT id,session_id,role,model,error_code,error_message,finished_at FROM native_runs WHERE state='failed' AND finished_at>=${fromIso} AND finished_at<=${toIso} ORDER BY finished_at DESC LIMIT ${errorLimit}`;
  const runErrors:NativeUsageError[]=failedRows.map(row=>({at:new Date(msOf(row.finished_at)).toISOString(),kind:'run',sessionId:String(row.session_id),runId:String(row.id),source:RoleSource.parse(row.role),model:row.model===null||row.model===undefined?null:String(row.model),account:null,code:providerErrorDetail(String(row.error_message??'')).errorDetail??(row.error_code===null||row.error_code===undefined?null:String(row.error_code)),message:clip(String(row.error_message??row.error_code??'실행이 실패했습니다.'),600)}));
  // Runs finished before request records were kept have only their token total. Once records exist, runs created after the first
  // record always have their own, so the runs table is read only for a range that reaches back before it.
  let unrecorded={runs:0,tokens:0};
  if(first===undefined||from<first){
   const before=first===undefined?toIso:new Date(first).toISOString(),recorded=new Set(records.map(record=>record.runId));
   const rows=await this.db.sql`SELECT id,total_tokens FROM native_runs WHERE turns>0 AND finished_at>=${fromIso} AND finished_at<=${toIso} AND created_at<=${before}`;
   for(const row of rows)if(!recorded.has(String(row.id)))unrecorded={runs:unrecorded.runs+1,tokens:unrecorded.tokens+Number(row.total_tokens??0)};
  }
  const group=(key:string,label:string,detail:string|null,sum:Sum,extra:{subscription?:boolean}={}):NativeUsageGroup=>({key,label,detail,...extra,...sum.totals()});
  return NativeStats.parse({
   range,from:fromIso,to:toIso,bucket,generatedAt:new Date(now).toISOString(),retentionDays:Math.round(this.options.retentionMs/day),since:first===undefined?null:new Date(first).toISOString(),
   totals:total.totals(),series,
   ...withSeries?{accountSeries:[...accountTokens].map(([key,tokens])=>({key,tokens}))}:{},
   models:[...models].map(([key,item])=>group(key,item.label,item.detail,item.sum)).sort(byWeight),
   providers:[...providers].map(([key,item])=>group(key,providerName(key),item.accounts.size+'개 계정',item.sum)).sort(byWeight),
   accounts:[...accounts].map(([key,item])=>{const connection=connections.get(key);return group(key,accountLabel(key,item.label),providerName(item.provider),item.sum,connection?{subscription:connection.account!==undefined&&connection.account!==null}:{});}).sort(byWeight),
   sources:[...sources].map(([key,sum])=>key===neonUsageOrigin?group(key,'Neon 계획 (/neon)',neonDetail(neon),sum):key===autoModeUsageOrigin?group(key,'자동 모드 분류기',null,sum):key===windowOpenOrigin?group(key,'5시간 창 미리 열기','AgentOS가 새 창을 시작하려고 스스로 보낸 요청',sum):group(key,nativeUsageSourceLabels[key as NativeUsageSource],null,sum)).sort(byWeight),
   latest,
   errors:[...requestErrors,...runErrors].sort((a,b)=>b.at.localeCompare(a.at)).slice(0,errorLimit),
   errorKinds:[...kinds.values()].map(kind=>({...kind,statuses:kind.statuses.sort((a,b)=>a-b)})).sort((a,b)=>b.count-a.count||b.lastAt.localeCompare(a.lastAt)),
   failedRuns:Number(failedCount?.n??0),
   unrecorded,
   compaction:(()=>{const sum=sources.get('compaction')?.totals();return sum?{count:sum.requests-sum.failed,failed:sum.failed,tokens:sum.input+sum.output+sum.cacheRead+sum.cacheWrite,cost:sum.cost}:{count:0,failed:0,tokens:0,cost:0};})(),
  });
 }
}
