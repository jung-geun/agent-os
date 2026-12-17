import {ProjectCost,ProjectUsage,type ProjectUsageLine} from '@agent-os/contracts/projects';
import type {Database} from '@agent-os/db';
import type {SessionUsageEntry} from './native-stats.ts';

/*
 * Project cost (docs/orchestrators.md §5.3 "집계", §8.3, step O3; owner decision D5: shown, never capped). A project's cost is the
 * model usage of its orchestrator conversation and every worker under it (sub-sessions), summed today / this month (the server's
 * local calendar) / in total, by model and by conversation. The figures come from what the 사용량 통계 already keeps:
 *  - the `model.usage` records NativeUsageStats holds in memory (read incrementally from the journal, native-stats.ts sessionUsage),
 *  - plus project_usage_archive: the same records summed per session, day, connection and model when the 30-day journal drops them
 *    (archiveProjectUsage, in the pruning transaction at the agent's start), so the total outlives the journal.
 * The only queries of its own: the project sessions (two indexed lookups) and the small archive table, once per 15 s for all projects.
 * Subscription use is API-equivalent (list price), API-key use is what is billed (the reply's reported cost, else the list price);
 * `apiKey` is the API-key part of each total.
 */

export interface ProjectUsageSource {
 sessionUsage(sessions:ReadonlySet<string>,bounds:{today:number;month:number;after?:number}):Promise<{entries:SessionUsageEntry[];subscriptions?:ReadonlyMap<string,boolean>}>;
}
type Sum={cost:number;tokens:number;requests:number};
interface Line {label:string;detail:string|null;today:number;month:number;total:number;apiKey:number;tokens:number;requests:number}
interface ProjectAcc {
 today:Sum;month:Sum;total:Sum;apiKey:{today:number;month:number;total:number};since:number|null;
 models:Map<string,Line>;sessions:Map<string,Line>;
}
const zero=():Sum=>({cost:0,tokens:0,requests:0});
const newAcc=():ProjectAcc=>({today:zero(),month:zero(),total:zero(),apiKey:{today:0,month:0,total:0},since:null,models:new Map(),sessions:new Map()});
const newLine=(label:string,detail:string|null):Line=>({label,detail,today:0,month:0,total:0,apiKey:0,tokens:0,requests:0});
/** Cost windows by the server's local calendar (as the 프로젝트 app has shown them since O1). */
export const dayStartMs=(now:Date)=>new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
export const monthStartMs=(now:Date)=>new Date(now.getFullYear(),now.getMonth(),1).getTime();
const providerLabels:Record<string,string>={anthropic:'Anthropic','openai-codex':'OpenAI (ChatGPT)',openai:'OpenAI',google:'Google','google-gemini-cli':'Google (Gemini CLI)',xai:'xAI',openrouter:'OpenRouter'};
const breakdownMax=50;
const msOf=(value:unknown)=>value instanceof Date?value.getTime():Date.parse(String(value));
const usd=(value:number)=>'$'+(value===0?'0':value<0.01?'<0.01':value<100?value.toFixed(2):Math.round(value).toLocaleString('en-US'));
const count=(value:number)=>value>=1e6?(value/1e6).toFixed(1)+'M':value>=1e3?Math.round(value/1e3)+'K':String(value);

/**
 * Moves the model usage of project conversations and their workers older than `cutoff` into project_usage_archive (summed per
 * project, session, UTC day, connection and model). Called in the same transaction that deletes those journal rows.
 */
export async function archiveProjectUsage(sql:Database['sql'],cutoff:string):Promise<void>{
 await sql`INSERT INTO project_usage_archive(project_id,session_id,day,connection_id,provider,model,requests,tokens,cost,archived_before)
  SELECT u.project_id,u.session_id,u.day,u.connection_id,u.provider,u.model,count(*),sum(u.tokens),sum(u.cost),${cutoff} FROM (
   SELECT coalesce(s.project_id,m.project_id) AS project_id,e.session_id AS session_id,substr(e.created_at,1,10) AS day,
    coalesce(json_extract(e.payload,'$.connectionId'),'unknown') AS connection_id,coalesce(json_extract(e.payload,'$.provider'),'unknown') AS provider,coalesce(json_extract(e.payload,'$.model'),'unknown') AS model,
    coalesce(json_extract(e.payload,'$.input'),0)+coalesce(json_extract(e.payload,'$.output'),0)+coalesce(json_extract(e.payload,'$.cacheWrite'),0) AS tokens,coalesce(json_extract(e.payload,'$.cost'),0) AS cost
   FROM native_events e JOIN native_sessions s ON s.id=e.session_id LEFT JOIN native_sessions m ON m.id=s.parent_session_id
   WHERE e.type='model.usage' AND e.created_at<${cutoff}
  ) u WHERE u.project_id IS NOT NULL GROUP BY u.project_id,u.session_id,u.day,u.connection_id,u.provider,u.model
  ON CONFLICT(project_id,session_id,day,connection_id,provider,model) DO UPDATE SET requests=project_usage_archive.requests+excluded.requests,tokens=project_usage_archive.tokens+excluded.tokens,cost=project_usage_archive.cost+excluded.cost,archived_before=excluded.archived_before`;
}

export class ProjectUsageService {
 private cached:{at:number;value:Promise<Map<string,ProjectAcc>>}|undefined;
 constructor(private readonly db:Database,private readonly source:()=>ProjectUsageSource|undefined,private readonly options:{cacheMs?:number;now?:()=>number}={}){}
 private now(){return this.options.now?.()??Date.now();}
 /** Every project's sums (one pass over the records), cached 15 s. */
 private all():Promise<Map<string,ProjectAcc>>{
  const now=this.now();
  if(this.cached&&now-this.cached.at<(this.options.cacheMs??15_000))return this.cached.value;
  const value=this.compute(now);
  this.cached={at:now,value};
  value.catch(()=>{if(this.cached?.value===value)this.cached=undefined;});
  return value;
 }
 /** Forgets the cached sums (tests, and right after a project was created). */
 invalidate(){this.cached=undefined;}
 private async compute(nowMs:number):Promise<Map<string,ProjectAcc>>{
  const now=new Date(nowMs),today=dayStartMs(now),month=monthStartMs(now);
  const rows=await this.db.sql`SELECT id,project_id AS project FROM native_sessions WHERE project_id IS NOT NULL
   UNION ALL SELECT c.id AS id,p.project_id AS project FROM native_sessions p JOIN native_sessions c ON c.parent_session_id=p.id WHERE p.project_id IS NOT NULL`;
  const projectOf=new Map(rows.map(row=>[String(row.id),String(row.project)]));
  const [mark]=await this.db.sql`SELECT max(archived_before) AS before FROM project_usage_archive`;
  const after=mark?.before?msOf(mark.before):undefined;
  const source=this.source();
  const live:{entries:SessionUsageEntry[];subscriptions?:ReadonlyMap<string,boolean>}=source&&projectOf.size?await source.sessionUsage(new Set(projectOf.keys()),{today,month,...after!==undefined&&Number.isFinite(after)?{after}:{}}):{entries:[] as SessionUsageEntry[]};
  const accs=new Map<string,ProjectAcc>();
  const accOf=(projectId:string)=>{let acc=accs.get(projectId);if(!acc){acc=newAcc();accs.set(projectId,acc);}return acc;};
  const subscriptionOf=new Map<string,boolean|null>(live.subscriptions?[...live.subscriptions]:[]);
  for(const entry of live.entries)if(!subscriptionOf.has(entry.connectionId))subscriptionOf.set(entry.connectionId,entry.subscription);
  const addTo=(acc:ProjectAcc,input:{sessionId:string;provider:string;model:string;apiKey:boolean;today:Sum;month:Sum;total:Sum;at:number|null})=>{
   const add=(into:Sum,from:Sum)=>{into.cost+=from.cost;into.tokens+=from.tokens;into.requests+=from.requests;};
   add(acc.today,input.today);add(acc.month,input.month);add(acc.total,input.total);
   if(input.apiKey){acc.apiKey.today+=input.today.cost;acc.apiKey.month+=input.month.cost;acc.apiKey.total+=input.total.cost;}
   if(input.at!==null&&(acc.since===null||input.at<acc.since))acc.since=input.at;
   const lines:[Map<string,Line>,string,()=>Line][]=[[acc.models,input.provider+'/'+input.model,()=>newLine(input.model,providerLabels[input.provider]??input.provider)],[acc.sessions,input.sessionId,()=>newLine('',null)]];
   for(const [map,key,make] of lines){
    let line=map.get(key);if(!line){line=make();map.set(key,line);}
    line.today+=input.today.cost;line.month+=input.month.cost;line.total+=input.total.cost;line.tokens+=input.total.tokens;line.requests+=input.total.requests;
    if(input.apiKey)line.apiKey+=input.total.cost;
   }
  };
  for(const entry of live.entries){
   const projectId=projectOf.get(entry.sessionId);if(!projectId)continue;
   addTo(accOf(projectId),{sessionId:entry.sessionId,provider:entry.provider,model:entry.model,apiKey:entry.subscription===false,today:entry.today,month:entry.month,total:entry.total,at:entry.first});
  }
  // The archive: older than the journal, so never today; this month only on the month's last day or two (by UTC day).
  const monthDay=new Date(month).toISOString().slice(0,10);
  for(const row of await this.db.sql`SELECT project_id,session_id,day,connection_id,provider,model,requests,tokens,cost FROM project_usage_archive`){
   const total={cost:Number(row.cost)||0,tokens:Number(row.tokens)||0,requests:Number(row.requests)||0},day=String(row.day);
   addTo(accOf(String(row.project_id)),{sessionId:String(row.session_id),provider:String(row.provider),model:String(row.model),apiKey:subscriptionOf.get(String(row.connection_id))===false,
    today:zero(),month:day>=monthDay?total:zero(),total,at:Date.parse(day+'T00:00:00.000Z')});
  }
  return accs;
 }
 /** A project's cost summary (zero when it has none). */
 async cost(projectId:string):Promise<ProjectCost>{
  const acc=(await this.all()).get(projectId)??newAcc();
  return ProjectCost.parse({todayUsd:acc.today.cost,monthUsd:acc.month.cost,totalUsd:acc.total.cost,tokens:Math.round(acc.total.tokens),
   apiKey:{todayUsd:acc.apiKey.today,monthUsd:acc.apiKey.month,totalUsd:acc.apiKey.total},todayTokens:Math.round(acc.today.tokens),monthTokens:Math.round(acc.month.tokens),
   requests:acc.total.requests,since:acc.since===null?null:new Date(acc.since).toISOString()});
 }
 /** A project's cost by model and by conversation: the orchestrator's (`orchestratorSessionId`) first, then its workers by cost. */
 async usage(projectId:string,orchestratorSessionId:string):Promise<ProjectUsage>{
  const acc=(await this.all()).get(projectId)??newAcc();
  const cost=await this.cost(projectId);
  const sessions=await this.db.sql`SELECT s.id,s.title,(SELECT r.role FROM native_runs r WHERE r.session_id=s.id ORDER BY r.created_at LIMIT 1) AS role FROM native_sessions s WHERE s.id=${orchestratorSessionId} OR s.parent_session_id=${orchestratorSessionId}`;
  const known=new Map(sessions.map(row=>[String(row.id),{title:String(row.title??''),role:row.role===null||row.role===undefined?null:String(row.role)}]));
  const roleWords:Record<string,string>={coding:'코딩 작업자',task:'작업 작업자',orchestrator:'서브 오케스트레이터'};
  const out=(key:string,line:Line):ProjectUsageLine=>({key,label:line.label,detail:line.detail,todayUsd:line.today,monthUsd:line.month,totalUsd:line.total,apiKeyUsd:line.apiKey,tokens:Math.round(line.tokens),requests:line.requests});
  const top=(lines:ProjectUsageLine[],first?:string)=>{
   const sorted=lines.sort((a,b)=>(a.key===first?-1:b.key===first?1:0)||b.totalUsd-a.totalUsd||b.tokens-a.tokens||a.label.localeCompare(b.label));
   if(sorted.length<=breakdownMax)return sorted;
   const rest=sorted.slice(breakdownMax-1),other:ProjectUsageLine={key:'other',label:'그 외 '+rest.length+'개',detail:null,todayUsd:0,monthUsd:0,totalUsd:0,apiKeyUsd:0,tokens:0,requests:0};
   for(const line of rest){other.todayUsd+=line.todayUsd;other.monthUsd+=line.monthUsd;other.totalUsd+=line.totalUsd;other.apiKeyUsd+=line.apiKeyUsd;other.tokens+=line.tokens;other.requests+=line.requests;}
   return [...sorted.slice(0,breakdownMax-1),other];
  };
  const workers=[...acc.sessions].map(([sessionId,line])=>{
   const info=known.get(sessionId),orchestrator=sessionId===orchestratorSessionId;
   return out(sessionId,{...line,label:orchestrator?'오케스트레이터':info?.title.replace(/\s+/g,' ').trim().slice(0,120)||'작업자 '+sessionId.slice(0,8),detail:orchestrator?'프로젝트 대화':info?.role?roleWords[info.role]??info.role:'삭제된 작업자'});
  });
  return ProjectUsage.parse({cost,models:top([...acc.models].map(([key,line])=>out(key,line))),workers:top(workers,orchestratorSessionId)});
 }
 /** One line of the cost for the agent and chat answers (`project status`, `/usage` in a project's conversation). */
 static line(cost:ProjectCost):string{
  const key=cost.apiKey.totalUsd>0?' · 그중 API 키 실청구 오늘 '+usd(cost.apiKey.todayUsd)+' · 이번 달 '+usd(cost.apiKey.monthUsd):'';
  return '프로젝트 비용(API 환산, 표시만): 오늘 '+usd(cost.todayUsd)+' · 이번 달 '+usd(cost.monthUsd)+' · 누계 '+usd(cost.totalUsd)+key+' · 토큰 오늘 '+count(cost.todayTokens)+' · 누계 '+count(cost.tokens);
 }
}
