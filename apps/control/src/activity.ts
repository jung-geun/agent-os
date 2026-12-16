import {isLeaderProcess} from './control-generation.ts';
import {AppError} from '@agent-os/contracts';
import {ActivityFocusInput,ActivityFocusSession,ActivitySettings,ActivitySettingsPatch,activityLimits,defaultActivitySettings,type ActivityAmount,type ActivityPermission,type ActivitySpanView,type ActivityStatus,type ActivitySummary} from '@agent-os/contracts/personal-activity';
import type {Sql} from '@agent-os/db';
import {chromiumBrowsers,lockApps,otherBrowsers,type ActivityProbe,type FrontApp} from './activity-probe.ts';

/*
 * Personal activity tracking (활동 app): local only and opt-in, item by item (contracts: packages/contracts/src/personal-activity.ts).
 *
 * Collector: every intervalSec (15–60 s, default 20) a tick reads only what the owner switched on — the front app (apps), the focused
 * window's title (windowTitles), the idle time (idle), the active tab's host name of a Chromium browser (browserDomains) — through an
 * ActivityProbe (activity-probe.ts: macOS commands, injectable for tests). With `enabled` off, or apps and idle both off, a tick reads
 * nothing at all. Excluded apps (password managers by default) record nothing; an excluded domain drops domain and title; a title
 * pattern drops the title; private browser windows keep neither title nor domain (and a browser window whose mode is unknown keeps no
 * title).
 *
 * Spans: a sample stands for the time since the previous one (at most one interval, so sleep is not counted) and extends the open span
 * when nothing changed (same app, title, domain, idle), otherwise starts a new one. When idle time passes the threshold, the active
 * span before it is cut back to the last input, and the idle span starts there. A locked screen (loginwindow in front) is idle.
 *
 * Storage: Control's database (activity_spans, migration 0038_activity.sql), settings and the focus timer in Control's private store
 * (activity-settings.json, activity-focus.json, activity-journal.json). Spans older than retentionDays are deleted hourly; the owner
 * deletes everything or exports it as JSON/CSV. Day and week boundaries are this Mac's local time.
 *
 * Agents: the `activity` tool (activity-tool.ts) returns agentSummary() — app times, focus, top domains, never titles or spans — when
 * the owner set agentAccess to summary. vaultJournal writes yesterday's summary (app times and focus only) to the Agent Vault journal.
 */

export interface ActivityStore {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
export interface ActivitySpan {id:number;start:number;end:number;idle:boolean;app:string|null;bundleId:string|null;title:string|null;domain:string|null}
type NewSpan=Omit<ActivitySpan,'id'>;
const settingsFile='activity-settings.json',focusFile='activity-focus.json',journalFile='activity-journal.json';
const minute=60_000,hour=60*minute,day=24*hour;
const invalid=(message:string)=>new AppError('invalid_input',message,422);

// ---- Settings ----------------------------------------------------------------------------------------------------------------
/** The stored settings over the defaults (a damaged file reads as the defaults: everything off). */
export async function readActivitySettings(store:ActivityStore):Promise<ActivitySettings>{
 let raw:unknown;
 try{raw=JSON.parse(await store.get(settingsFile)??'null');}catch{return structuredClone(defaultActivitySettings);}
 if(!raw||typeof raw!=='object')return structuredClone(defaultActivitySettings);
 const value=raw as Partial<ActivitySettings>;
 const merged={...defaultActivitySettings,...value,collect:{...defaultActivitySettings.collect,...value.collect},exclude:{...defaultActivitySettings.exclude,...value.exclude}};
 const parsed=ActivitySettings.safeParse(merged);
 return parsed.success?parsed.data:structuredClone(defaultActivitySettings);
}
/** The settings after `patch` (validated); invalid input is refused with what is allowed. */
export function applyActivityPatch(current:ActivitySettings,input:unknown):ActivitySettings{
 const parsed=ActivitySettingsPatch.safeParse(input);
 if(!parsed.success)throw invalid('활동 설정 값을 확인하세요: '+parsed.error.issues.map(issue=>issue.path.join('.')+' '+issue.message).join('; '));
 const patch=parsed.data;
 const next:ActivitySettings={...current,...patch,collect:{...current.collect,...patch.collect},exclude:{...current.exclude,...patch.exclude}};
 next.exclude={apps:unique(next.exclude.apps),domains:unique(next.exclude.domains.map(item=>item.toLowerCase())),titles:unique(next.exclude.titles)};
 return ActivitySettings.parse(next);
}
const unique=(items:readonly string[])=>[...new Set(items.map(item=>item.trim()).filter(Boolean))];
async function writeActivitySettings(store:ActivityStore,settings:ActivitySettings){await store.set(settingsFile,JSON.stringify(settings));}

/**
 * Rows for agentos-settings.ts (like terminalSettingRows): the parent adds `...activitySettingRows(this.deps.store)`. Both are the
 * console owner's alone: they decide what leaves the owner's private records.
 */
export function activitySettingRows(store:ActivityStore){
 const choice=(input:unknown)=>{const text=typeof input==='string'?input.trim().toLowerCase():'';if(text==='off'||text==='summary')return text;throw invalid('off 또는 summary여야 합니다.');};
 const bool=(input:unknown)=>{if(typeof input==='boolean')return input;if(input==='true'||input==='false')return input==='true';throw invalid('true 또는 false여야 합니다.');};
 const write=async(patch:Partial<ActivitySettings>)=>{await writeActivitySettings(store,applyActivityPatch(await readActivitySettings(store),patch));};
 return [{
  key:'activity.agentAccess',group:'활동',
  description:'에이전트가 소유자의 활동 기록(활동 앱, 이 Mac 로컬)을 읽을 수 있는지: off(기본, 읽지 못함) | summary(`activity` 도구로 오늘·어제·이번 주 앱별 시간, 집중 시간, 상위 도메인 요약만; 창 제목과 원본 기록은 주지 않음). 바로 적용.',
  values:'off | summary',who:'owner' as const,
  read:async()=>(await readActivitySettings(store)).agentAccess,
  parse:choice,
  write:async(value:unknown)=>write({agentAccess:value as 'off'|'summary'}),
 },{
  key:'activity.vaultJournal',group:'활동',
  description:'켜면 하루 한 번 전날의 활동 요약(앱별 시간·집중 시간, 창 제목·도메인 제외)을 Agent Vault 일지에 남깁니다(기본 꺼짐). 일지는 에이전트의 기억 검색에 보입니다.',
  values:'true | false',who:'owner' as const,
  read:async()=>(await readActivitySettings(store)).vaultJournal,
  parse:bool,
  write:async(value:unknown)=>write({vaultJournal:value===true}),
 }];
}

// ---- Exclusions --------------------------------------------------------------------------------------------------------------
const escape=(text:string)=>text.replace(/[.+^${}()|[\]\\]/g,'\\$&');
const globCache=new Map<string,RegExp>();
/** `*` any text, `?` one character, case-insensitive, whole value. */
export function glob(pattern:string):RegExp{
 let re=globCache.get(pattern);
 if(!re){re=new RegExp('^'+[...pattern].map(c=>c==='*'?'.*':c==='?'?'.':escape(c)).join('')+'$','iu');if(globCache.size>2000)globCache.clear();globCache.set(pattern,re);}
 return re;
}
const wild=(pattern:string)=>/[*?]/.test(pattern);
/** An app pattern names the app (display name) or its bundle id, exactly or as a glob. */
export const excludedApp=(patterns:readonly string[],app:{name:string;bundleId:string|null})=>patterns.some(pattern=>glob(pattern).test(app.name)||(app.bundleId!==null&&glob(pattern).test(app.bundleId)));
/** A domain pattern without wildcards also covers its subdomains (kbstar.com → obank.kbstar.com). */
export const excludedDomain=(patterns:readonly string[],host:string)=>patterns.some(pattern=>wild(pattern)?glob(pattern).test(host):host===pattern.toLowerCase()||host.endsWith('.'+pattern.toLowerCase()));
/** A title pattern without wildcards matches anywhere in the title. */
export const excludedTitle=(patterns:readonly string[],title:string)=>patterns.some(pattern=>wild(pattern)?glob(pattern).test(title):title.toLowerCase().includes(pattern.toLowerCase()));
/** The host name of an http(s) URL, lower case, or null (file:, chrome:, data: … are not sites). */
export function hostOf(url:string|null):string|null{
 if(!url)return null;
 try{const parsed=new URL(url);return parsed.protocol==='http:'||parsed.protocol==='https:'?parsed.hostname.toLowerCase().replace(/^www\./,'').slice(0,253)||null:null;}catch{return null;}
}
const cleanTitle=(title:string|null)=>{const text=title?.replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim()??'';return text?text.slice(0,activityLimits.maxTitleLength):null;};
/** Firefox marks its private windows in the title; nothing else does reliably. */
const privateTitle=/Private Browsing|사생활 보호 모드|개인 정보 보호 브라우징|\(Incognito\)|InPrivate/i;

// ---- Database ----------------------------------------------------------------------------------------------------------------
type Row=Record<string,unknown>;
const spanOf=(row:Row):ActivitySpan=>({id:Number(row.id),start:Number(row.started_at),end:Number(row.ended_at),idle:row.idle===true||row.idle===1,app:(row.app as string|null)??null,bundleId:(row.bundle_id as string|null)??null,title:(row.title as string|null)??null,domain:(row.domain as string|null)??null});
/** activity_spans in Control's database. */
export class ActivitySpans {
 constructor(private readonly sql:Sql){}
 async insert(span:NewSpan):Promise<number>{
  const [row]=await this.sql`INSERT INTO activity_spans(started_at,ended_at,idle,app,bundle_id,title,domain) VALUES(${span.start},${span.end},${span.idle},${span.app},${span.bundleId},${span.title},${span.domain}) RETURNING id`;
  return Number(row!.id);
 }
 async setEnd(id:number,end:number){await this.sql`UPDATE activity_spans SET ended_at=${end} WHERE id=${id} AND started_at<=${end}`;}
 async remove(id:number){await this.sql`DELETE FROM activity_spans WHERE id=${id}`;}
 /** Spans overlapping [from, to), oldest first. */
 async range(from:number,to:number):Promise<ActivitySpan[]>{
  return (await this.sql`SELECT id,started_at,ended_at,idle,app,bundle_id,title,domain FROM activity_spans WHERE ended_at>${from} AND started_at<${to} ORDER BY started_at,id`).map(spanOf);
 }
 async all():Promise<ActivitySpan[]>{return (await this.sql`SELECT id,started_at,ended_at,idle,app,bundle_id,title,domain FROM activity_spans ORDER BY started_at,id`).map(spanOf);}
 /** Deletes spans that ended before `cutoff`; how many. */
 async prune(cutoff:number):Promise<number>{return (await this.sql`DELETE FROM activity_spans WHERE ended_at<${cutoff}`).count;}
 async clear():Promise<number>{return (await this.sql`DELETE FROM activity_spans`).count;}
 async stats():Promise<{spans:number;oldest:number|null}>{
  const [row]=await this.sql`SELECT count(*) AS spans,min(started_at) AS oldest FROM activity_spans`;
  return {spans:Number(row?.spans??0),oldest:row?.oldest===null||row?.oldest===undefined?null:Number(row.oldest)};
 }
}

// ---- Local days and summaries -----------------------------------------------------------------------------------------------
const pad=(value:number)=>String(value).padStart(2,'0');
export const localDate=(at:number)=>{const date=new Date(at);return date.getFullYear()+'-'+pad(date.getMonth()+1)+'-'+pad(date.getDate());};
/** The local date before the day containing `now`. */
export const previousDate=(now:number)=>{const date=new Date(now);return localDate(new Date(date.getFullYear(),date.getMonth(),date.getDate()-1).getTime());};
const parseDate=(text:string)=>{const [y,m,d]=text.split('-').map(Number);const date=new Date(y!,m!-1,d!);if(Number.isNaN(date.getTime())||localDate(date.getTime())!==text)throw invalid('날짜는 YYYY-MM-DD 형식이어야 합니다.');return date;};
/** [from, to) of the local day `date` (YYYY-MM-DD) or of the day containing `now`. */
export function dayRange(date:string|undefined,now:number):{date:string;from:number;to:number}{
 const start=date?parseDate(date):new Date(new Date(now).getFullYear(),new Date(now).getMonth(),new Date(now).getDate());
 const end=new Date(start.getFullYear(),start.getMonth(),start.getDate()+1);
 return {date:localDate(start.getTime()),from:start.getTime(),to:end.getTime()};
}
/** The local Monday-to-Sunday week containing `date` (or `now`). */
export function weekRange(date:string|undefined,now:number):{date:string;from:number;to:number;days:{date:string;from:number;to:number}[]}{
 const {from}=dayRange(date,now),first=new Date(from);
 const monday=new Date(first.getFullYear(),first.getMonth(),first.getDate()-((first.getDay()+6)%7));
 const days=Array.from({length:7},(_,index)=>{const start=new Date(monday.getFullYear(),monday.getMonth(),monday.getDate()+index);return dayRange(localDate(start.getTime()),now);});
 return {date:days[0]!.date,from:days[0]!.from,to:days[6]!.to,days};
}

const clip=(span:ActivitySpan,from:number,to:number)=>({...span,start:Math.max(span.start,from),end:Math.min(span.end,to)});
const appKey=(span:{app:string|null;bundleId:string|null})=>span.bundleId??span.app??'';
function amounts(spans:readonly ActivitySpan[],key:(span:ActivitySpan)=>string|null,label:(span:ActivitySpan)=>string,limit:number):ActivityAmount[]{
 const map=new Map<string,ActivityAmount>();
 for(const span of spans){
  const name=key(span);if(!name)continue;
  const entry=map.get(name)??{key:name,label:label(span),ms:0};entry.ms+=span.end-span.start;map.set(name,entry);
 }
 return [...map.values()].filter(item=>item.ms>0).sort((a,b)=>b.ms-a.ms||a.label.localeCompare(b.label)).slice(0,limit);
}
/**
 * Focus blocks: runs of active spans with no idle span between them and no gap longer than `gapMs`, at least `minMs` long. A switch of
 * app does not break focus; idle time, a locked screen and sleep do.
 */
export function focusBlocks(spans:readonly ActivitySpan[],minMs:number,gapMs:number):{start:number;end:number}[]{
 const blocks:{start:number;end:number}[]=[];let current:{start:number;end:number}|null=null;
 for(const span of [...spans].sort((a,b)=>a.start-b.start)){
  if(span.end<=span.start)continue;
  if(span.idle){if(current&&current.end-current.start>=minMs)blocks.push(current);current=null;continue;}
  if(current&&span.start-current.end<=gapMs)current.end=Math.max(current.end,span.end);
  else{if(current&&current.end-current.start>=minMs)blocks.push(current);current={start:span.start,end:span.end};}
 }
 if(current&&current.end-current.start>=minMs)blocks.push(current);
 return blocks;
}
export interface SummaryOptions {focusMinMs:number;gapMs:number;timeline:boolean}
/** Totals of [from, to): active and idle time, per app, per domain, per title, focus blocks, per local hour and the clipped spans. */
export function summarizeSpans(all:readonly ActivitySpan[],from:number,to:number,options:SummaryOptions){
 const spans=all.map(span=>clip(span,from,to)).filter(span=>span.end>span.start).sort((a,b)=>a.start-b.start||a.id-b.id);
 const active=spans.filter(span=>!span.idle),idle=spans.filter(span=>span.idle);
 const sum=(items:readonly {start:number;end:number}[])=>items.reduce((total,item)=>total+item.end-item.start,0);
 const blocks=focusBlocks(spans,options.focusMinMs,options.gapMs);
 const hours:number[]=[];
 if(to-from<=day+hour){
  const start=new Date(from);
  for(let h=0;h<24;h++){
   const a=new Date(start.getFullYear(),start.getMonth(),start.getDate(),h).getTime(),b=new Date(start.getFullYear(),start.getMonth(),start.getDate(),h+1).getTime();
   hours.push(active.reduce((total,span)=>total+Math.max(0,Math.min(span.end,b)-Math.max(span.start,a)),0));
  }
 }
 const timeline:ActivitySpanView[]=options.timeline?spans.slice(0,activityLimits.maxTimeline).map(({start,end,idle:isIdle,app,bundleId,title,domain})=>({start,end,idle:isIdle,app,bundleId,title,domain})):[];
 return {
  activeMs:sum(active),idleMs:sum(idle),
  apps:amounts(active,span=>span.app||span.bundleId?appKey(span):null,span=>span.app??span.bundleId??'',50),
  domains:amounts(active,span=>span.domain,span=>span.domain??'',30),
  titles:amounts(active,span=>span.title?appKey(span)+'\u0000'+span.title:null,span=>span.title??'',30).map(item=>({...item,app:active.find(span=>span.title&&appKey(span)+'\u0000'+span.title===item.key)?.app??''})),
  focus:{totalMs:sum(blocks),longestMs:blocks.reduce((max,block)=>Math.max(max,block.end-block.start),0),blocks},
  hours,timeline,timelineTruncated:options.timeline&&spans.length>activityLimits.maxTimeline,
 };
}
/** "3시간 12분", "45분", "30초". */
export function duration(ms:number):string{
 const minutes=Math.round(ms/minute);
 if(minutes<1)return Math.round(ms/1000)+'초';
 const h=Math.floor(minutes/60),m=minutes%60;
 return h?h+'시간'+(m?' '+m+'분':''):m+'분';
}

// ---- Service -----------------------------------------------------------------------------------------------------------------
export interface ActivityServiceOptions {
 spans:ActivitySpans;
 store:ActivityStore;
 probe:ActivityProbe;
 clock?:()=>number;
 /** Agent Vault journal (memory.record): used only when vaultJournal is on. */
 journal?:((entry:{slug:string;title:string;content:string})=>Promise<void>)|undefined;
 audit?:((type:string,payload:Record<string,unknown>)=>Promise<void>)|undefined;
 onError?:((error:unknown)=>void)|undefined;
 /** The program to allow in System Settings (Control's node), shown with the permission hints. */
 program?:string;
}
interface OpenSpan {id:number;start:number;end:number;key:string;idle:boolean}
interface FocusFile {current:ActivityFocusSession|null;history:ActivityFocusSession[]}
export interface TickResult {recorded:boolean;reason?:string;span?:NewSpan}

export class ActivityService {
 private open:OpenSpan|null=null;
 private lastSampleAt:number|null=null;
 private lastError:string|null=null;
 private accessibility:ActivityPermission='unknown';
 private readonly automation=new Map<string,ActivityPermission>();
 /** Browsers not asked again before this time (a refusal or a hung permission prompt). */
 private readonly browserBackoff=new Map<string,number>();
 private cached:ActivitySettings=structuredClone(defaultActivitySettings);
 private writes:Promise<unknown>=Promise.resolve();
 private ticking:Promise<TickResult>|null=null;
 private timer:NodeJS.Timeout|null=null;
 private maintenance:NodeJS.Timeout|null=null;
 private closed=false;
 private readonly clock:()=>number;
 constructor(private readonly options:ActivityServiceOptions){this.clock=options.clock??Date.now;}

 /** Starts the collector and the hourly upkeep (retention, journal). Ticks read nothing while collection is off. */
 async start(){
  this.cached=await readActivitySettings(this.options.store);
  await this.maintain().catch(error=>this.options.onError?.(error));
  // Generation mode: one collector per installation, on the leader generation (control-generation.ts isLeaderProcess).
  const schedule=()=>{if(this.closed)return;this.timer=setTimeout(()=>{void (isLeaderProcess()?this.tick():Promise.resolve()).catch(error=>this.options.onError?.(error)).finally(schedule);},this.cached.intervalSec*1000);this.timer.unref();};
  schedule();
  this.maintenance=setInterval(()=>{if(isLeaderProcess())void this.maintain().catch(error=>this.options.onError?.(error));},hour);this.maintenance.unref();
 }
 close(){this.closed=true;if(this.timer)clearTimeout(this.timer);if(this.maintenance)clearInterval(this.maintenance);}

 async settings():Promise<ActivitySettings>{this.cached=await readActivitySettings(this.options.store);return this.cached;}
 /** The last settings read (for the tool list of a run, which cannot wait). */
 cachedSettings():ActivitySettings{return this.cached;}
 async updateSettings(input:unknown):Promise<ActivitySettings>{
  const write=this.writes.catch(()=>undefined).then(async()=>{
   const before=await readActivitySettings(this.options.store),next=applyActivityPatch(before,input);
   await writeActivitySettings(this.options.store,next);
   this.cached=next;this.open=null;
   if(!next.collect.windowTitles)this.accessibility='unknown';
   if(!next.collect.browserDomains){this.automation.clear();this.browserBackoff.clear();}
   const changed=Object.keys(next).filter(key=>JSON.stringify(before[key as keyof ActivitySettings])!==JSON.stringify(next[key as keyof ActivitySettings]));
   await this.options.audit?.('activity.settings_changed',{changed,enabled:next.enabled,collect:next.collect,agentAccess:next.agentAccess,retentionDays:next.retentionDays}).catch(error=>this.options.onError?.(error));
   if(before.retentionDays!==next.retentionDays)await this.prune();
   return next;
  });
  this.writes=write;
  return write;
 }

 /** One sample (the timer calls it; tests call it with their clock). Overlapping calls share the running one. */
 tick(now=this.clock()):Promise<TickResult>{
  if(this.ticking)return this.ticking;
  this.ticking=this.sample(now).finally(()=>{this.ticking=null;});
  return this.ticking;
 }
 private async sample(now:number):Promise<TickResult>{
  const settings=await this.settings(),collect=settings.collect;
  const previous=this.lastSampleAt;
  if(!settings.enabled||(!collect.apps&&!collect.idle)){this.open=null;this.lastSampleAt=null;return {recorded:false,reason:'off'};}
  if(!this.options.probe.supported){this.lastSampleAt=null;return {recorded:false,reason:'unsupported'};}
  this.lastSampleAt=now;
  const interval=settings.intervalSec*1000;
  const delta=previous===null||now<=previous?interval:Math.min(now-previous,interval);
  let app:FrontApp|null=null,idleSec:number|null=null;
  try{
   if(collect.idle)idleSec=await this.options.probe.idleSeconds();
   if(collect.apps)app=await this.options.probe.frontApp();
   this.lastError=null;
  }catch(error){this.lastError=message(error);this.open=null;return {recorded:false,reason:'probe_failed'};}
  const locked=app!==null&&(lockApps.has(app.bundleId??'')||lockApps.has(app.name));
  const isIdle=collect.idle&&(locked||(idleSec!==null&&idleSec>=settings.idleThresholdSec));
  if(locked&&!isIdle){this.open=null;return {recorded:false,reason:'locked'};}
  const span:NewSpan={start:now-delta,end:now,idle:isIdle,app:null,bundleId:null,title:null,domain:null};
  if(!isIdle&&app){
   if(excludedApp(settings.exclude.apps,app)){this.open=null;return {recorded:false,reason:'excluded_app'};}
   span.app=app.name.slice(0,300)||null;span.bundleId=app.bundleId?.slice(0,300)||null;
   await this.details(span,app,settings);
  }
  if(!isIdle&&collect.apps&&!app){this.open=null;return {recorded:false,reason:'no_front_app'};}
  await this.record(span,isIdle&&idleSec!==null?now-idleSec*1000:null,interval);
  return {recorded:true,span};
 }
 /** Title and domain of the front app, as far as they are switched on and allowed. */
 private async details(span:NewSpan,app:FrontApp,settings:ActivitySettings){
  const bundle=app.bundleId??'',chromium=chromiumBrowsers.has(bundle),browser=chromium||otherBrowsers.has(bundle);
  let isPrivate:boolean|null=browser?null:false,host:string|null=null;
  if(settings.collect.browserDomains&&chromium&&(this.browserBackoff.get(bundle)??0)<=this.clock()){
   try{
    const tab=await this.options.probe.browserTab(bundle);
    this.automation.set(bundle,tab.permission);
    if(tab.permission==='needed')this.browserBackoff.set(bundle,this.clock()+10*minute);
    isPrivate=tab.private;host=hostOf(tab.url);
   }catch(error){this.lastError=message(error);this.browserBackoff.set(bundle,this.clock()+10*minute);}
  }
  let title:string|null=null;
  if(settings.collect.windowTitles&&app.pid!==null){
   try{const result=await this.options.probe.windowTitle(app.pid);this.accessibility=result.permission;title=cleanTitle(result.title);}
   catch(error){this.lastError=message(error);}
  }
  if(title&&browser&&privateTitle.test(title))isPrivate=true;
  else if(title&&browser&&isPrivate===null&&!chromium&&bundle.startsWith('org.mozilla.'))isPrivate=false;
  // A private window, or a browser window whose mode is unknown, keeps the app only.
  if(settings.excludePrivateBrowsing&&browser&&isPrivate!==false){title=null;host=null;}
  if(host&&excludedDomain(settings.exclude.domains,host)){host=null;title=null;}
  if(title&&excludedTitle(settings.exclude.titles,title))title=null;
  span.title=title;span.domain=settings.collect.browserDomains?host:null;
 }
 /** Extends the open span or starts a new one; `idleSince` cuts the active span before an idle one back to the last input. */
 private async record(span:NewSpan,idleSince:number|null,interval:number){
  const key=JSON.stringify([span.idle,span.app,span.bundleId,span.title,span.domain]);
  const tolerance=Math.max(2000,interval/2);
  let open=this.open;
  if(open&&span.start-open.end>tolerance)open=null;
  if(open&&span.idle&&!open.idle&&idleSince!==null&&idleSince<open.end){
   const end=Math.max(open.start,idleSince);
   if(end<=open.start)await this.options.spans.remove(open.id);else await this.options.spans.setEnd(open.id,end);
   open.end=end;span.start=end;
  }
  if(open&&open.key===key){await this.options.spans.setEnd(open.id,span.end);open.end=span.end;return;}
  if(open)span.start=Math.max(span.start,open.end);
  const id=await this.options.spans.insert(span);
  this.open={id,start:span.start,end:span.end,key,idle:span.idle};
 }

 async status():Promise<ActivityStatus>{
  const settings=await this.settings(),probe=this.options.probe,stats=await this.options.spans.stats();
  const on=settings.enabled&&(settings.collect.apps||settings.collect.idle);
  return {
   settings,
   collector:{
    platform:probe.platform,supported:probe.supported,state:!probe.supported?'unsupported':on?'running':'off',
    lastSampleAt:on?this.lastSampleAt:null,lastError:on?this.lastError:null,
    ...probe.unsupportedReason?{reason:probe.unsupportedReason}:{},
    accessibility:settings.collect.windowTitles?this.accessibility:'not_required',
    automation:settings.collect.browserDomains?Object.fromEntries(this.automation):{},
    program:this.options.program??process.execPath,
   },
   storage:{...stats,location:'이 Mac의 AgentOS Control 데이터베이스 (activity_spans)'},
   focus:await this.focusState(),
  };
 }
 /** Today's or a week's summary (local time), with the timeline and titles: the owner's view. */
 async summary(query:{range:'day'|'week';date?:string|undefined},now=this.clock()):Promise<ActivitySummary>{
  const settings=await this.settings();
  const options={focusMinMs:settings.focusMinMinutes*minute,gapMs:Math.max(2*settings.intervalSec*1000,minute)};
  const range=query.range==='week'?weekRange(query.date,now):{...dayRange(query.date,now),days:[dayRange(query.date,now)]};
  const spans=await this.options.spans.range(range.from,range.to);
  const total=summarizeSpans(spans,range.from,range.to,{...options,timeline:query.range==='day'});
  const days=range.days.map(item=>{const one=summarizeSpans(spans,item.from,item.to,{...options,timeline:false});return {...item,activeMs:one.activeMs,idleMs:one.idleMs,focusMs:one.focus.totalMs,apps:one.apps.slice(0,8)};});
  const focus=await this.focusState(now);
  const sessions=[...focus.current?[focus.current]:[],...focus.recent].filter(item=>item.startedAt<range.to&&(item.endedAt??item.endsAt)>range.from);
  return {range:query.range,date:range.date,from:range.from,to:range.to,...total,days,focusSessions:sessions};
 }
 /** The agent's summary (activity tool): app times, focus and top domains of today, yesterday or this week; no titles, no spans. */
 async agentSummary(period:'today'|'yesterday'|'week',now=this.clock()):Promise<string>{
  const result=await this.summary({range:period==='week'?'week':'day',date:period==='yesterday'?previousDate(now):undefined},now);
  const label=period==='today'?'오늘':period==='yesterday'?'어제':'이번 주';
  return summaryText(result,label,{domains:true});
 }
 /** The owner's records of [from, to) (default: all) as JSON or CSV. */
 async export(format:'json'|'csv',from?:number,to?:number):Promise<{filename:string;contentType:string;body:string;count:number}>{
  const spans=from!==undefined||to!==undefined?await this.options.spans.range(from??0,to??Number.MAX_SAFE_INTEGER):await this.options.spans.all();
  const stamp=localDate(this.clock());
  await this.options.audit?.('activity.exported',{format,count:spans.length}).catch(error=>this.options.onError?.(error));
  if(format==='json'){
   const items=spans.map(span=>({start:new Date(span.start).toISOString(),end:new Date(span.end).toISOString(),durationSec:Math.round((span.end-span.start)/1000),idle:span.idle,app:span.app,bundleId:span.bundleId,title:span.title,domain:span.domain}));
   return {filename:'agentos-activity-'+stamp+'.json',contentType:'application/json; charset=utf-8',body:JSON.stringify({exportedAt:new Date(this.clock()).toISOString(),source:'AgentOS 활동 (이 Mac 로컬)',count:items.length,spans:items},null,1),count:items.length};
  }
  const rows=[['start','end','duration_sec','idle','app','bundle_id','title','domain'],...spans.map(span=>[new Date(span.start).toISOString(),new Date(span.end).toISOString(),String(Math.round((span.end-span.start)/1000)),span.idle?'1':'0',span.app??'',span.bundleId??'',span.title??'',span.domain??''])];
  return {filename:'agentos-activity-'+stamp+'.csv',contentType:'text/csv; charset=utf-8',body:'\ufeff'+rows.map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n',count:spans.length};
 }
 /** Deletes every record (the settings and the focus timer stay). */
 async clear():Promise<{deleted:number}>{
  const deleted=await this.options.spans.clear();this.open=null;
  await this.options.audit?.('activity.cleared',{deleted}).catch(error=>this.options.onError?.(error));
  return {deleted};
 }
 /** Deletes spans older than the retention period. */
 async prune(now=this.clock()):Promise<number>{const settings=await this.settings();return this.options.spans.prune(now-settings.retentionDays*day);}
 /** Hourly: retention, then yesterday's journal entry when vaultJournal is on. */
 async maintain(now=this.clock()){
  await this.prune(now);
  const settings=await this.settings();
  if(!settings.vaultJournal||!this.options.journal)return;
  const yesterday=previousDate(now);
  let last='';try{last=String((JSON.parse(await this.options.store.get(journalFile)??'{}') as {last?:unknown}).last??'');}catch{/* first time */}
  if(last>=yesterday)return;
  const result=await this.summary({range:'day',date:yesterday},now);
  if(result.activeMs>0)await this.options.journal({slug:'activity-'+yesterday,title:'활동 요약 '+yesterday,content:summaryText(result,yesterday,{domains:false})});
  await this.options.store.set(journalFile,JSON.stringify({last:yesterday}));
 }

 // ---- Focus timer ---------------------------------------------------------------------------------------------------------
 private async readFocus():Promise<FocusFile>{
  try{
   const raw=JSON.parse(await this.options.store.get(focusFile)??'{}') as {current?:unknown;history?:unknown};
   const current=ActivityFocusSession.safeParse(raw.current);
   const history=Array.isArray(raw.history)?raw.history.flatMap(item=>{const parsed=ActivityFocusSession.safeParse(item);return parsed.success?[parsed.data]:[];}):[];
   return {current:current.success?current.data:null,history};
  }catch{return {current:null,history:[]};}
 }
 private async writeFocus(value:FocusFile){await this.options.store.set(focusFile,JSON.stringify({current:value.current,history:value.history.slice(0,activityLimits.maxTimerHistory)}));}
 /** The running focus session (a finished one moves to the history) and the recent ones. */
 async focusState(now=this.clock()):Promise<{current:ActivityFocusSession|null;recent:ActivityFocusSession[]}>{
  const value=await this.readFocus();
  if(value.current&&now>=value.current.endsAt){
   value.history.unshift({...value.current,endedAt:value.current.endsAt,completed:true});value.current=null;
   await this.writeFocus(value);
  }
  return {current:value.current,recent:value.history.slice(0,10)};
 }
 async startFocus(input:unknown,now=this.clock()){
  const {minutes,label}=ActivityFocusInput.parse(input);
  const value=await this.readFocus();
  if(value.current)value.history.unshift({...value.current,endedAt:Math.min(now,value.current.endsAt),completed:now>=value.current.endsAt});
  value.current={startedAt:now,endsAt:now+minutes*minute,endedAt:null,plannedMinutes:minutes,label:label??'',completed:false};
  await this.writeFocus(value);
  return this.focusState(now);
 }
 async stopFocus(now=this.clock()){
  const value=await this.readFocus();
  if(value.current){value.history.unshift({...value.current,endedAt:Math.min(now,value.current.endsAt),completed:now>=value.current.endsAt});value.current=null;await this.writeFocus(value);}
  return this.focusState(now);
 }
}

const message=(error:unknown)=>error instanceof Error?error.message.slice(0,300):'알 수 없는 오류';
/** A CSV cell, quoted, with a leading formula character neutralised (spreadsheet injection). */
export function csvCell(value:string):string{
 const safe=/^[=+\-@\t\r]/.test(value)?"'"+value:value;
 return /[",\r\n]/.test(safe)||safe!==value||safe.startsWith("'")?'"'+safe.replace(/"/g,'""')+'"':safe;
}
/** The plain-text summary agents and the journal get (never window titles). */
export function summaryText(result:ActivitySummary,label:string,{domains}:{domains:boolean}):string{
 if(result.activeMs===0&&result.idleMs===0)return label+' ('+result.date+(result.range==='week'?' 주':'')+') 활동 기록이 없습니다. 활동 수집이 꺼져 있거나 이 기간에 기록된 사용이 없습니다.';
 const lines=[label+' 활동 요약 ('+(result.range==='week'?localDate(result.from)+' ~ '+localDate(result.to-1):result.date)+', 이 Mac 로컬 기록)',
  '사용 '+duration(result.activeMs)+(result.idleMs?' · 유휴 '+duration(result.idleMs):'')+' · 집중 '+duration(result.focus.totalMs)+(result.focus.blocks.length?' ('+result.focus.blocks.length+'회, 최장 '+duration(result.focus.longestMs)+')':'')];
 if(result.apps.length){
  lines.push('앱별 사용 시간:');
  for(const [index,item] of result.apps.slice(0,10).entries())lines.push((index+1)+'. '+item.label+' '+duration(item.ms)+(result.activeMs?' ('+Math.round(item.ms/result.activeMs*100)+'%)':''));
 }
 if(domains&&result.domains.length)lines.push('상위 도메인: '+result.domains.slice(0,5).map(item=>item.label+' '+duration(item.ms)).join(', '));
 if(result.range==='week')lines.push('일별 사용: '+result.days.map(item=>item.date.slice(5)+' '+duration(item.activeMs)).join(', '));
 return lines.join('\n');
}
