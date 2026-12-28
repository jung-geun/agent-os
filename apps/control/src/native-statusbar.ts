import type {Database} from '@agent-os/db';
import type {NativeUsages} from '@agent-os/contracts/native-agent';
import type {NativeStats,NativeStatsRange,NativeUsageTotals} from '@agent-os/contracts/native-stats';
import {NativeStatusbar,NativeStatusbarQuery,quotaSummary,statusbarChannel,type NativeStatusbarActivity,type NativeStatusbarQuota,type NativeStatusbarSession,type NativeStatusbarSubagent,type NativeStatusbarTokenTotals,type NativeStatusbarTokens} from '@agent-os/contracts/native-statusbar';

/**
 * The agent part of the desktop's top status bar (GET /api/native-agent/statusbar). Every part reuses what already exists and is
 * cached on its own, so a bar polling every minute from several desktops costs almost nothing:
 *  - work in progress: the queued/running runs (the runs table's state index), 5 s;
 *  - today's activity: main runs that overlap today (a small read of the runs table), 30 s;
 *  - tokens: the 사용량 통계 aggregation (NativeUsageStats, itself cached 15 s and reading only new journal rows), 30 s;
 *  - quota: the `/usages` overview, which reads a provider again only when its reading is older than 10 minutes (and tries each
 *    account at most that often); Control re-reads the overview at most once a minute, in the background after the first answer.
 */
const minute=60_000,day=24*60*minute,listLimit=20,scanLimit=500;
export interface NativeStatusbarOptions {
 db:Database;
 waitingReason?:(runId:string)=>string|undefined;
 /** The 사용량 통계 answer for a range (NativeAgentService.stats). */
 tokenPeriods?:(now:number,tzOffset:number,since:number)=>Promise<Omit<NativeStatusbarTokens,'error'>>;
 stats:(query:{range:NativeStatsRange;tzOffset:number})=>Promise<NativeStats>;
 /** The `/usages` overview (NativeAgentService.sideCommand('/usages')); refreshes provider readings older than 10 minutes. */
 usages:()=>Promise<NativeUsages|undefined>;
 now?:()=>number;
 runsCacheMs?:number;activityCacheMs?:number;tokensCacheMs?:number;quotaCacheMs?:number;
 /** How long the very first answer waits for the quota overview before it says "확인 중". */
 quotaWaitMs?:number;
}

const iso=(at:number)=>new Date(at).toISOString();
const msOf=(value:unknown)=>value instanceof Date?value.getTime():value===null||value===undefined?Number.NaN:Date.parse(String(value));
const text=(value:unknown)=>typeof value==='string'?value:value===null||value===undefined?null:String(value);
const clip=(value:string,max:number)=>{if(value.length<=max)return value;let out='';for(const point of value){if(out.length+point.length>max-1)break;out+=point;}return out+'…';};
const firstLine=(value:string)=>value.split('\n').map(line=>line.trim()).find(Boolean)??'';
const message=(error:unknown)=>clip(error instanceof Error?error.message:'읽지 못했습니다.',300);
/** Local midnight of `now` for a browser whose `getTimezoneOffset()` is `tzOffset`. */
export function localDayStart(now:number,tzOffset:number){const shift=-tzOffset*minute;return Math.floor((now+shift)/day)*day-shift;}

/** Total length of the union of intervals (overlapping runs count once), each clipped to [from, to]. */
export function unionMs(intervals:readonly (readonly [number,number])[],from:number,to:number){
 const clipped=intervals.map(([start,end])=>[Math.max(start,from),Math.min(end,to)] as const).filter(([start,end])=>Number.isFinite(start)&&Number.isFinite(end)&&end>start).sort((a,b)=>a[0]-b[0]);
 let total=0,start=-Infinity,end=-Infinity;
 for(const [a,b] of clipped){if(a>end){if(end>start)total+=end-start;start=a;end=b;}else end=Math.max(end,b);}
 if(end>start)total+=end-start;
 return total;
}

interface RunRow {id:string;sessionId:string;parentSessionId:string|null;role:string;state:'queued'|'running';model:string|null;sessionModel:string|null;prompt:string;title:string;channel:string;externalRef:string|null;createdAt:number;startedAt:number}
/** Conversations at work (grouped by session: its running run, else its first queued one) and child agents, longest working first. */
export function groupRuns(rows:readonly RunRow[]):{sessions:(Omit<NativeStatusbarSession,'model'>&{model:string|null})[];children:RunRow[]}{
 const bySession=new Map<string,RunRow[]>(),children:RunRow[]=[];
 for(const row of rows){if(row.role==='main'){const list=bySession.get(row.sessionId)??[];list.push(row);bySession.set(row.sessionId,list);}else children.push(row);}
 const sessions=[...bySession.values()].map(list=>{
  const running=list.filter(row=>row.state==='running').sort((a,b)=>(a.startedAt||a.createdAt)-(b.startedAt||b.createdAt))[0];
  const shown=running??[...list].sort((a,b)=>a.createdAt-b.createdAt)[0]!;
  return {sessionId:shown.sessionId,runId:shown.id,title:clip(shown.title||firstLine(shown.prompt)||'대화',200),channel:statusbarChannel(shown.channel,shown.externalRef),model:shown.model??shown.sessionModel,
   state:shown.state,startedAt:running&&Number.isFinite(running.startedAt)?iso(running.startedAt):null,createdAt:iso(shown.createdAt),waiting:list.filter(row=>row.state==='queued'&&row!==shown).length};
 });
 const order=(item:{state:string;startedAt:string|null;createdAt:string})=>item.state==='running'&&item.startedAt?Date.parse(item.startedAt):Infinity;
 sessions.sort((a,b)=>order(a)-order(b)||a.createdAt.localeCompare(b.createdAt));
 children.sort((a,b)=>(a.state==='running'?0:1)-(b.state==='running'?0:1)||(a.startedAt||a.createdAt)-(b.startedAt||b.createdAt));
 return {sessions,children};
}

const totalsOf=(value:Pick<NativeUsageTotals,'requests'|'input'|'output'|'cacheRead'|'cacheWrite'|'cost'>):NativeStatusbarTokenTotals=>({requests:value.requests,input:value.input,output:value.output,cacheRead:value.cacheRead,cacheWrite:value.cacheWrite,cost:value.cost});
const zero:NativeStatusbarTokenTotals={requests:0,input:0,output:0,cacheRead:0,cacheWrite:0,cost:0};
/**
 * Tokens in the last hour, today and the last 7 days from three 사용량 통계 answers: the hour and the week are their totals, today
 * is the sum of the 24-hour answer's hourly buckets from local midnight (buckets start on the owner's clock), which also give the
 * 24-hour sparkline.
 */
export function tokenPeriods(hour:NativeStats,day:NativeStats,week:NativeStats,since:number):Omit<NativeStatusbarTokens,'error'>{
 const today={...zero};
 for(const bucket of day.series)if(Date.parse(bucket.start)>=since){today.requests+=bucket.requests;today.input+=bucket.input;today.output+=bucket.output;today.cacheRead+=bucket.cacheRead;today.cacheWrite+=bucket.cacheWrite;today.cost+=bucket.cost;}
 return {hour:totalsOf(hour.totals),day:today,week:totalsOf(week.totals),hourly:day.series.slice(-24).map(bucket=>({start:bucket.start,tokens:bucket.input+bucket.output+bucket.cacheRead+bucket.cacheWrite})),unpriced:week.totals.unpriced};
}

/** A value per key, kept `ms`; callers within that time (or while it is being read) share one read; a failed read is not kept. */
class Cached<T> {
 private readonly entries=new Map<string,{at:number;value:Promise<T>}>();
 constructor(private readonly ms:number,private readonly now:()=>number){}
 get(key:string,read:()=>Promise<T>):Promise<T>{
  const now=this.now(),entry=this.entries.get(key);
  if(entry&&now-entry.at<this.ms)return entry.value;
  for(const [name,item] of this.entries)if(now-item.at>=this.ms)this.entries.delete(name);
  const value=read();this.entries.set(key,{at:now,value});
  value.catch(()=>{if(this.entries.get(key)?.value===value)this.entries.delete(key);});
  return value;
 }
}

export class NativeStatusbarService {
 private readonly runs:Cached<{sessions:NativeStatusbarSession[];sessionCount:number;subagents:NativeStatusbarSubagent[];subagentCount:number}>;
 private readonly activity:Cached<NativeStatusbarActivity>;
 private readonly tokens:Cached<NativeStatusbarTokens>;
 private quota:{at:number;usages:NativeUsages|null;readAt:string|null;error:string|null}|null=null;
 private quotaReading:Promise<void>|undefined;
 constructor(private readonly options:NativeStatusbarOptions){
  const now=()=>this.now();
  this.runs=new Cached(options.runsCacheMs??5_000,now);
  this.activity=new Cached(options.activityCacheMs??30_000,now);
  this.tokens=new Cached(options.tokensCacheMs??30_000,now);
 }
 private now(){return this.options.now?.()??Date.now();}

 async read(input:unknown):Promise<NativeStatusbar>{
  const {tzOffset,waitReasons}=NativeStatusbarQuery.parse(input??{}),now=this.now(),since=localDayStart(now,tzOffset);
  const [runs,activity,tokens,quota]=await Promise.all([
   this.runs.get('runs',()=>this.readRuns()),
   this.activity.get(String(tzOffset),()=>this.readActivity(since,now)),
   this.tokens.get(String(tzOffset),()=>this.readTokens(now,tzOffset,since)),
   this.readQuota(),
  ]);
  return NativeStatusbar.parse({generatedAt:iso(now),sessions:{count:runs.sessionCount,items:runs.sessions},subagents:{count:runs.subagentCount,items:waitReasons==='1'?runs.subagents:runs.subagents.map(({waitReason:_reason,...legacy})=>legacy)},activity,quota,tokens});
 }

 /** The last quota overview (the same cached reading the bar shows), for the metrics export. */
 async quotaUsages():Promise<NativeUsages|null>{await this.readQuota();return this.quota?.usages??null;}

 private async readRuns(){
  const rows=await this.options.db.sql`SELECT r.id,r.session_id,r.role,r.state,r.model,substr(r.prompt,1,400) AS prompt,r.created_at,r.started_at,s.title,s.channel,s.external_ref,s.parent_session_id,s.model AS session_model
   FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.state IN ('queued','running') ORDER BY r.created_at LIMIT ${scanLimit}`;
  const parsed:RunRow[]=rows.map(row=>({id:String(row.id),sessionId:String(row.session_id),parentSessionId:text(row.parent_session_id),role:String(row.role),state:row.state==='running'?'running':'queued',
   model:text(row.model),sessionModel:text(row.session_model),prompt:text(row.prompt)??'',title:text(row.title)??'',channel:String(row.channel),externalRef:text(row.external_ref),createdAt:msOf(row.created_at),startedAt:msOf(row.started_at)}));
  const {sessions,children}=groupRuns(parsed);
  // The tier a child runs at is recorded in its newest run.started (it can rise on a retry); read for the listed children only.
  const subagents=await Promise.all(children.slice(0,listLimit).map(async(row):Promise<NativeStatusbarSubagent>=>{
   const [started]=row.state==='running'?await this.options.db.sql`SELECT json_extract(payload,'$.tier') AS tier,json_extract(payload,'$.model') AS model FROM native_events WHERE session_id=${row.sessionId} AND run_id=${row.id} AND type='run.started' ORDER BY seq DESC LIMIT 1`:[];
   const reason=row.state==='queued'?this.options.waitingReason?.(row.id):undefined;
   return {...reason?{waitReason:reason}:{},sessionId:row.sessionId,runId:row.id,parentSessionId:row.parentSessionId,title:clip(row.title||firstLine(row.prompt)||'하위 에이전트',200),role:row.role==='coding'?'coding':'task',
    tier:text(started?.tier),model:text(started?.model)??row.model,state:row.state,startedAt:Number.isFinite(row.startedAt)?iso(row.startedAt):null,createdAt:iso(row.createdAt)};
  }));
  return {sessions:sessions.slice(0,listLimit),sessionCount:sessions.length,subagents,subagentCount:children.length};
 }

 private async readActivity(since:number,now:number):Promise<NativeStatusbarActivity>{
  const rows=await this.options.db.sql`SELECT state,turns,started_at,finished_at FROM native_runs WHERE role='main' AND started_at IS NOT NULL AND started_at<=${iso(now)} AND (finished_at IS NULL OR finished_at>=${iso(since)})`;
  let runs=0;const intervals:[number,number][]=[];
  for(const row of rows){
   const start=msOf(row.started_at),end=row.finished_at===null||row.finished_at===undefined?(row.state==='running'?now:start):msOf(row.finished_at);
   // Commands (/usages, /model …) are main runs without a model turn: they are not counted as work.
   if(start>=since&&(Number(row.turns??0)>0||row.state==='running'))runs++;
   intervals.push([start,end]);
  }
  return {since:iso(since),runs,activeMs:unionMs(intervals,since,now)};
 }

 private async readTokens(now:number,tzOffset:number,since:number):Promise<NativeStatusbarTokens>{
  try{
   if(this.options.tokenPeriods)return {...await this.options.tokenPeriods(now,tzOffset,since),error:null};
   const [hour,day,week]=await Promise.all((['1h','24h','7d'] as const).map(range=>this.options.stats({range,tzOffset})));
   return {...tokenPeriods(hour!,day!,week!,since),error:null};
  }catch(error){return {hour:zero,day:zero,week:zero,hourly:[],unpriced:0,error:message(error)};}
 }

 /** Reads the overview again once the last reading is a minute old; the first answer waits a little for it, later ones never do. */
 private async readQuota():Promise<NativeStatusbarQuota>{
  const now=this.now();
  if(!this.quota||now-this.quota.at>=(this.options.quotaCacheMs??60_000)){
   const overview=async()=>{
    try{const usages=await this.options.usages();this.quota={at:this.now(),usages:usages??null,readAt:iso(this.now()),error:null};}
    catch(error){this.quota={at:this.now(),usages:this.quota?.usages??null,readAt:this.quota?.readAt??null,error:message(error)};}
   };
   this.quotaReading??=(async()=>{
    try{await overview();}finally{this.quotaReading=undefined;}
   })();
   if(!this.quota){const {promise,resolve}=Promise.withResolvers<void>(),timer=setTimeout(resolve,this.options.quotaWaitMs??4_000);await Promise.race([this.quotaReading,promise]);clearTimeout(timer);}
  }
  const state=this.quota;
  // Windows reset as time passes, so what is left is worked out from the kept reading at every answer.
  return state?quotaSummary(state.usages,this.now(),{readAt:state.readAt,error:state.error}):{...quotaSummary(null,this.now()),tone:'unknown',pending:true};
 }
}
