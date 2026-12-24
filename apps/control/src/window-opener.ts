import {createHash} from 'node:crypto';
import {z} from 'zod';
import {AppError,type ModelSpec,type ModelStreamEvent,type ModelStreamRequest} from '@agent-os/contracts';
import {effortsOf} from '@agent-os/contracts/native-agent';
import {ActiveHours,OpenRecord,openOutcomeLabels,openStateText,quotaTime,type OpenOutcome,type OpenSupport,type OpenView} from '@agent-os/contracts/quota-control';
import type {Database} from '@agent-os/db';
import {HostAssistant} from '../../../packages/runner/src/harness/pi-model-stream.ts';
import {isLeaderProcess} from './control-generation.ts';
import {autoEligible} from './model-allowlist.ts';
import {exhaustedAt,liveWindow,modelRefused,payPerUse,quotaWindows,type RouterConnection} from './native-model-router.ts';
import {classifyFailure} from './native-failover.ts';
import {faultOf} from './provider-health.ts';
import {streamTimer} from './native-stats.ts';

/*
 * 5시간 창 미리 열기 (docs/quota-control.md): a 5-hour quota window that starts at the first use is started by AgentOS itself right after
 * the previous one reset, with one minimal request, so the next reset comes as early as it can. Per account, off by default, sign-ins
 * only (never a pay-per-use key).
 *
 * Which providers (checked 2026-12-24, sources in the document):
 *   Claude       documented: "The period starts when you send your first message, and your limit resets in full five hours later."
 *   ChatGPT      not documented; users report the same. Offered as unconfirmed: each opening is checked again a few minutes later, and
 *                two in a row that did not hold stop it. Plans without a 5-hour window report none and get no request.
 *   Antigravity  not documented, and `agy` cannot run without its own tools and file access: not offered.
 *
 * One window, in order: its reset passed (plus 5–50 s, fixed per window) → inside the active hours → the quota is read again, never with a
 * model request (`withoutRequest`): a window that already runs means someone's request started it, and nothing is sent; a spent weekly
 * window means waiting for its reset → the attempt is claimed in the database → one request (cheapest model, no tools, no conversation, a
 * word of output) → the quota is read again to see that the window runs. Tokens go to the usage statistics under a source of their own.
 *
 * Bounds: at most three tries per window (failed readings and failed requests together, 2 and 10 minutes apart), then the window is skipped
 * and the next try is five hours later. One request that worked is the only one of its window, confirmed or not. A refused sign-in or a refusal by the provider stops the account until the owner starts it again; the owner is told once.
 *
 * Two Control generations and restarts: only the leader acts, and an attempt is a row of `settings` that exactly one process can insert
 * (or move from one failed attempt to the next), written before the request leaves. An attempt whose process died is not repeated blindly:
 * the quota is read first, and it counts against the three.
 */

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
type Authority={signal:AbortSignal;assertCurrent:()=>Promise<void>};
type Spec=z.infer<typeof ModelSpec>;
export interface OpenerModels {
 connections():Promise<{items:readonly unknown[]}>;
 models(connectionId:string):Promise<{items:Spec[]}>;
 /** `withoutRequest`: never measured by sending a model request, which would itself start a window. */
 usage(connectionId:string,authority:{signal?:AbortSignal;assertCurrent:()=>Promise<void>},options?:{withoutRequest?:boolean}):Promise<unknown>;
 streamApproved(connectionId:string,modelId:string,request:ModelStreamRequest,authority:Authority,outputLimit?:number):AsyncIterable<ModelStreamEvent>;
}
const minute=60_000,hour=60*minute;
export const openerFile='native-window-open.json',openerStateFile='native-window-open-state.json';
export const openerLimits={windowMs:5*hour,/** Waits before the second and third attempt of one window. */backoffMs:[2*minute,10*minute],attempts:3,
 /** A claim older than this whose process did not finish it is a failed attempt. */staleClaimMs:4*minute,/** When an unconfirmed provider's window is read once more. */verifyMs:4*minute,
 /** Between the two readings that tell a running window at 0% from none (`unsureReset`). */probeMs:minute,
 /** Openings in a row that were not confirmed before it stops. */unconfirmed:2,requestMs:60_000,confirmMs:[3000,20_000],historyKeep:100,tickMs:20_000,visitMs:minute} as const;

// ---- which accounts ----
export function openSupport(connection:RouterConnection):{support:OpenSupport;note:string}{
 const provider=connection.providerId??'';
 if(provider==='antigravity-cli')return {support:'unsupported',note:'지원하지 않습니다: Antigravity의 5시간 창이 언제 시작하는지 공식 문서에 없고, agy는 자체 도구와 파일 접근을 끄고 실행할 수 없습니다.'};
 if(payPerUse(connection))return {support:'unsupported',note:'API 키는 쓴 만큼 과금되어 대상이 아닙니다.'};
 if(provider==='anthropic'&&/^(setup-token|import-token)$/.test(connection.methodId??''))return {support:'unsupported',note:'토큰(setup-token) 로그인은 한도를 읽는 데도 모델 요청이 필요해, 이미 열린 창인지 확인하고 보낼 수 없습니다. Claude 계정으로 다시 로그인하면 쓸 수 있습니다.'};
 if(provider==='anthropic')return {support:'documented',note:'Claude: 첫 메시지를 보낼 때 5시간 창이 시작됩니다(공식 도움말).'};
 if(provider==='openai'||provider==='openai-codex')return {support:'observed',note:'ChatGPT: 창이 언제 시작하는지 공식 문서에 없습니다(첫 사용 때라는 사용자 보고만 있음). 보낼 때마다 확인하고, 두 번 연속 확인되지 않으면 멈춥니다. 주간 한도도 첫 사용 때 시작한다는 보고가 있습니다.'};
 return {support:'unsupported',note:'이 프로바이더의 5시간 창은 확인된 것이 없습니다.'};
}
interface Window {usedPercent:number;resetsAt?:number;seconds:number}
/** The account's own 5-hour window (not one model family's), or null when its last reading has none. */
export const fiveHourWindow=(connection:RouterConnection):Window|null=>quotaWindows(connection,'account').find(item=>Math.abs(item.seconds-18000)<=900)??null;
const readAt=(connection:RouterConnection)=>{const at=Date.parse(connection.account?.usage?.checkedAt??'');return Number.isFinite(at)?at:0;};
/**
 * "0% used, resets in five hours" from a provider whose rule is not documented: a window that just started, or none (the time then moves
 * with every reading). One reading cannot tell; the reset time (ms) is returned, to be compared with a second reading. Else null.
 */
export function unsureReset(connection:RouterConnection,now:number):number|null{
 const window=fiveHourWindow(connection),resetsAt=window?.resetsAt;
 if(!window||typeof resetsAt!=='number'||!liveWindow(window,now)||openSupport(connection).support!=='observed')return null;
 return window.usedPercent<=0&&resetsAt*1000-readAt(connection)>=openerLimits.windowMs-2*minute?resetsAt*1000:null;
}
/** When the running 5-hour window resets (ms), or null when none runs or one reading cannot tell. */
export function runningReset(connection:RouterConnection,now:number):number|null{
 const window=fiveHourWindow(connection),resetsAt=window?.resetsAt;
 if(!window||typeof resetsAt!=='number'||!liveWindow(window,now)||unsureReset(connection,now)!==null)return null;
 return resetsAt*1000;
}
/** Until when a longer window (weekly) is spent, null when none is; Infinity when its reset is unknown. */
export function longWindowSpent(connection:RouterConnection,now:number):number|null{
 const spent=quotaWindows(connection,'account').filter(item=>item.seconds>18900&&item.usedPercent>=exhaustedAt&&liveWindow(item,now));
 return spent.length?Math.max(...spent.map(item=>item.resetsAt===undefined?Infinity:item.resetsAt*1000)):null;
}
/** The cheapest text model an automatic choice may use on the account, or null. */
export function openerModel(connection:RouterConnection,specs:readonly Spec[],now:number):Spec|null{
 const price=(spec:Spec)=>spec.cost.input+spec.cost.output,small=(spec:Spec)=>/haiku|luna|lite|mini|nano/i.test(spec.id)?0:1;
 return specs.filter(spec=>spec.input.includes('text')&&autoEligible(spec)&&!modelRefused(connection,spec.id,now)).sort((a,b)=>small(a)-small(b)||price(a)-price(b)||a.id.localeCompare(b.id))[0]??null;
}
/** The whole request: a fixed sentence, no tools, no history, a few tokens of output. */
export function openerRequest(spec:Spec,now:number):ModelStreamRequest{
 const efforts=effortsOf(spec),lowest=spec.reasoning===false||efforts.includes('off')?undefined:efforts.find(level=>level!=='off');
 return {context:{systemPrompt:'Reply with the single word OK.',messages:[{role:'user',content:'ping',timestamp:now}],tools:[]},options:{maxTokens:Math.max(1,Math.min(spec.maxTokens,lowest?256:16)),...lowest?{reasoning:lowest}:{}}} as ModelStreamRequest;
}

// ---- active hours ----
const minuteOfDay=(at:number,timeZone:string)=>{const parts=new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(at),of=(type:string)=>Number(parts.find(part=>part.type===type)?.value??0);return of('hour')*60+of('minute');};
const minutesOf=(text:string)=>Number(text.slice(0,2))*60+Number(text.slice(3));
/** `at`, or the start of the next active period when `at` is outside the hours. */
export function nextActive(hours:ActiveHours|null,at:number,timeZone:string):number{
 if(!hours||!Number.isFinite(at))return at;
 const now=minuteOfDay(at,timeZone),from=minutesOf(hours.from),to=minutesOf(hours.to);
 if(from<to?now>=from&&now<to:now>=from||now<to)return at;
 return Math.floor(at/minute)*minute+((from-now+1440)%1440)*minute;
}
/** 5–50 s after the reset, the same for one window in every process. */
export const openerJitter=(connectionId:string,key:string)=>5000+createHash('sha256').update(connectionId+'|'+key).digest().readUInt16BE(0)%45_001;

// ---- what is kept ----
const Settings=z.object({accounts:z.record(z.string().max(100),z.object({enabledAt:z.string().max(40),by:z.string().max(120)})).catch({}),activeHours:ActiveHours.nullable().catch(null)});
export type OpenerSettings=z.infer<typeof Settings>;
export async function readOpenerSettings(store:Pick<Store,'get'>):Promise<OpenerSettings>{
 const none:OpenerSettings={accounts:{},activeHours:null};
 try{const text=await store.get(openerFile),parsed=text?Settings.safeParse(JSON.parse(text)):null;return parsed?.success?parsed.data:none;}catch{return none;}
}
const Paused=z.object({at:z.string(),code:z.string(),reason:z.string()});
const AccountState=z.object({
 /** The reset (ms) of the window that runs or ran last; after an attempt that could not be confirmed, five hours after it. */
 reset:z.number().optional(),
 /** A 5-hour window was reported at least once: a later reading without one means none runs. */
 seen:z.boolean().optional(),
 retry:z.object({key:z.string(),attempt:z.number(),at:z.number()}).optional(),
 hold:z.object({until:z.number(),reason:z.string(),weekly:z.boolean().optional()}).optional(),
 verify:z.object({reset:z.number(),at:z.number()}).optional(),
 /** The first of the two readings of `unsureReset`. */
 probe:z.object({reset:z.number(),at:z.number()}).optional(),
 unconfirmed:z.number().optional(),paused:Paused.optional(),last:OpenRecord.optional(),
});
type AccountState=z.infer<typeof AccountState>;
interface State {accounts:Record<string,AccountState>;history:OpenRecord[]}

export interface Claim {attempt:number;state:'sent'|'done'|'failed';at:string}
/** Which attempt of which window was made, shared by every process of the installation. */
export interface WindowClaims {
 read(connectionId:string,key:string):Promise<Claim|null>;
 /** True for the one process that may make this attempt. */
 take(connectionId:string,key:string,attempt:number,at:string):Promise<boolean>;
 /** Ends an attempt; false when it is not that attempt's turn any more. */
 end(connectionId:string,key:string,attempt:number,state:'done'|'failed',at:string):Promise<boolean>;
 prune(before:string):Promise<void>;
}
export function windowClaims({sql}:Database):WindowClaims{
 const prefix='quota.window-open.',name=(id:string,key:string)=>prefix+id+'.'+key,claim=z.object({attempt:z.number(),state:z.enum(['sent','done','failed']),at:z.string()});
 return {
  async read(id,key){
   const [row]=await sql`SELECT value FROM settings WHERE key=${name(id,key)}`;
   let raw:unknown=row?.value;
   if(typeof raw==='string'){try{raw=JSON.parse(raw);}catch{return null;}}
   const value=claim.safeParse(raw);
   return value.success?value.data:null;
  },
  async take(id,key,attempt,at){
   const value=JSON.stringify({attempt,state:'sent',at});
   if(attempt===1)return (await sql`INSERT INTO settings(key,value) VALUES(${name(id,key)},${value}) ON CONFLICT(key) DO NOTHING RETURNING key`).length>0;
   return (await sql`UPDATE settings SET value=${value} WHERE key=${name(id,key)} AND json_extract(value,'$.attempt')=${attempt-1} AND json_extract(value,'$.state')='failed' RETURNING key`).length>0;
  },
  async end(id,key,attempt,state,at){return (await sql`UPDATE settings SET value=${JSON.stringify({attempt,state,at})} WHERE key=${name(id,key)} AND json_extract(value,'$.attempt')=${attempt} AND json_extract(value,'$.state')='sent' RETURNING key`).length>0;},
  async prune(before){await sql`DELETE FROM settings WHERE key LIKE ${prefix+'%'} AND json_extract(value,'$.at')<${before}`;},
 };
}

export interface WindowOpenerOptions {
 store:Store;models:OpenerModels;claims:WindowClaims;
 /** Keeps the request's tokens in the usage statistics (quota-control.ts windowOpenRecorder). */
 record(input:{connectionId:string;label:string|undefined;spec:Spec;timer:ReturnType<typeof streamTimer>;message:unknown}):Promise<{input:number;output:number}>;
 notifyOwner?:((text:string)=>Promise<void>)|undefined;onError?:((error:unknown)=>void)|undefined;
 now?:()=>number;leader?:()=>boolean;timeZone?:string;sleep?:(ms:number)=>Promise<void>;
}
type Sent={ok:true;input:number;output:number}|{ok:false;code:string|null;message:string;input:number;output:number};
const iso=(at:number)=>new Date(at).toISOString();
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
const ownerCodes=/^(provider_auth|auth_failed|provider_reauthentication_required|provider_credentials_required|provider_billing)$/;

export class WindowOpener {
 private timer:NodeJS.Timeout|undefined;private closed=false;private ticking=false;private wake=0;private pruned=0;
 private saving:Promise<unknown>=Promise.resolve();
 private readonly stop=new AbortController();
 constructor(private readonly options:WindowOpenerOptions){}
 private now(){return (this.options.now??Date.now)();}
 private leader(){try{return !this.closed&&(this.options.leader??isLeaderProcess)();}catch{return false;}}
 get timeZone(){return this.options.timeZone??Intl.DateTimeFormat().resolvedOptions().timeZone;}
 private authority(ms:number):Authority{return {signal:AbortSignal.any([this.stop.signal,AbortSignal.timeout(ms)]),assertCurrent:async()=>{if(!this.leader())throw new AppError('service_unavailable','This Control no longer opens quota windows',503);}};}
 start(){
  this.timer=setInterval(()=>{if(this.leader())void this.tick().catch(error=>this.options.onError?.(error));},openerLimits.tickMs);this.timer.unref?.();
  return this;
 }
 close(){this.closed=true;clearInterval(this.timer);this.stop.abort();}

 // ---- files ----
 private async state():Promise<State>{
  try{
   const raw=JSON.parse(await this.options.store.get(openerStateFile)??'{}') as {accounts?:unknown;history?:unknown},accounts:Record<string,AccountState>={};
   for(const [id,value] of raw.accounts&&typeof raw.accounts==='object'?Object.entries(raw.accounts):[]){const parsed=AccountState.safeParse(value);if(parsed.success)accounts[id]=parsed.data;}
   return {accounts,history:Array.isArray(raw.history)?raw.history.flatMap(item=>{const parsed=OpenRecord.safeParse(item);return parsed.success?[parsed.data]:[];}).slice(0,openerLimits.historyKeep):[]};
  }catch{return {accounts:{},history:[]};}
 }
 /** Reads, changes and writes one file at a time in this process. */
 private serial<T>(work:()=>Promise<T>):Promise<T>{const job=this.saving.then(work);this.saving=job.catch(()=>undefined);return job;}
 private change(id:string,apply:(account:AccountState,state:State)=>void):Promise<AccountState>{
  return this.serial(async()=>{const state=await this.state(),account=state.accounts[id]??={};apply(account,state);await this.options.store.set(openerStateFile,JSON.stringify(state));return account;});
 }
 settings(){return readOpenerSettings(this.options.store);}
 private saveSettings(apply:(settings:OpenerSettings)=>void){return this.serial(async()=>{const settings=await this.settings();apply(settings);await this.options.store.set(openerFile,JSON.stringify(settings));this.wake=0;return settings;});}

 // ---- the owner's switches ----
 /** On or off for one account; on also starts a stopped one again. Only for a signed-in account whose 5-hour window can be opened. */
 async setEnabled(connectionId:string,enabled:boolean,by='owner'):Promise<void>{
  if(!enabled){await this.saveSettings(settings=>{delete settings.accounts[connectionId];});await this.change(connectionId,account=>{for(const key of ['paused','retry','hold','verify','probe','unconfirmed'] as const)delete account[key];});return;}
  const connection=(await this.list()).find(item=>item.id===connectionId);
  if(!connection||connection.status!=='configured')throw new AppError('not_found','로그인된 구독 계정이 아닙니다.',404);
  const {support,note}=openSupport(connection);
  if(support==='unsupported')throw new AppError('invalid_input',note,422);
  await this.change(connectionId,account=>{for(const key of ['paused','retry','hold','probe','unconfirmed'] as const)delete account[key];});
  await this.saveSettings(settings=>{settings.accounts[connectionId]={enabledAt:iso(this.now()),by};});
 }
 async setActiveHours(hours:ActiveHours|null):Promise<void>{const value=hours===null?null:ActiveHours.parse(hours);await this.saveSettings(settings=>{settings.activeHours=value;});}

 // ---- what the screens show ----
 async views(connections:readonly RouterConnection[]):Promise<{views:Map<string,OpenView>;history:OpenRecord[];activeHours:ActiveHours|null}>{
  const [settings,state]=await Promise.all([this.settings(),this.state()]),now=this.now(),views=new Map<string,OpenView>();
  for(const connection of connections){
   const {support,note}=openSupport(connection),account=state.accounts[connection.id]??{},entry=settings.accounts[connection.id],enabled=support!=='unsupported'&&!!entry;
   const view:OpenView={support,note,enabled,paused:enabled?account.paused??null:null,nextAt:null,waiting:null,last:account.last??null};
   if(enabled&&!account.paused){
    if(connection.status!=='configured')view.waiting='로그인하면 다시 시작합니다';
    else{
     const plan=this.due(connection,account,entry!.enabledAt,settings.activeHours,now);
     if(Number.isFinite(plan.at))view.nextAt=iso(Math.max(plan.at,now));
     view.waiting=plan.reason;
    }
   }
   views.set(connection.id,view);
  }
  return {views,history:state.history,activeHours:settings.activeHours};
 }

 // ---- the decision ----
 /** The window to open next: its key, when, and why it waits longer than its reset. */
 private due(connection:RouterConnection,account:AccountState,enabledAt:string,hours:ActiveHours|null,now:number):{key:string;at:number;reason:string|null}{
  const running=runningReset(connection,now),reset=running!==null&&(account.reset===undefined||Math.abs(running-account.reset)>5*minute)?running:account.reset;
  const key=reset===undefined?'e'+Math.floor(Date.parse(enabledAt)/minute):'r'+Math.round(reset/minute);
  let at=reset===undefined?Date.parse(enabledAt):reset+openerJitter(connection.id,key),reason:string|null=null;
  if(account.retry?.key===key&&account.retry.at>at){at=account.retry.at;reason=null;}
  if(account.hold&&account.hold.until>Math.max(at,now)){at=account.hold.until;reason=account.hold.reason+(Number.isFinite(at)?' · '+quotaTime(at,this.timeZone)+' 이후':'');}
  const active=nextActive(hours,Math.max(at,now),this.timeZone);
  if(active>Math.max(at,now)){at=active;reason='사용 시간대 밖 · '+quotaTime(active,this.timeZone)+' 이후';}
  return {key,at,reason};
 }
 private async list(){return (await this.options.models.connections()).items as RouterConnection[];}

 /** One look at every switched-on account; at most once a minute unless a window is due sooner. */
 async tick():Promise<void>{
  const now=this.now();
  if(this.ticking||!this.leader()||now<this.wake)return;
  this.ticking=true;
  try{
   const settings=await this.settings();
   let next=now+openerLimits.visitMs;
   if(Object.keys(settings.accounts).length){
    const list=await this.list();
    for(const [id,entry] of Object.entries(settings.accounts)){
     if(!this.leader())return;
     const connection=list.find(item=>item.id===id);
     if(!connection||connection.status!=='configured'||openSupport(connection).support==='unsupported')continue;
     try{next=Math.min(next,await this.visit(connection,entry.enabledAt,settings.activeHours));}catch(error){this.options.onError?.(error);}
    }
    if(now-this.pruned>=6*hour){this.pruned=now;await this.options.claims.prune(iso(now-14*24*hour)).catch(error=>this.options.onError?.(error));}
   }
   this.wake=Math.max(next,now+1);
  }finally{this.ticking=false;}
 }
 /** Looks at one account and, when its window is due, opens it. Returns when to look again. */
 private async visit(connection:RouterConnection,enabledAt:string,hours:ActiveHours|null):Promise<number>{
  const id=connection.id,later=this.now()+openerLimits.visitMs;
  let account=(await this.state()).accounts[id]??{};
  if(account.paused)return later;
  account=await this.observe(connection,account);
  if(account.verify&&this.now()-account.verify.at>=openerLimits.verifyMs){await this.verify(connection,account.verify);return later;}
  const plan=this.due(connection,account,enabledAt,hours,this.now());
  if(plan.at>this.now())return Math.min(later,plan.at);
  // A weekly limit known to be spent needs no new reading.
  if(await this.weekly(connection))return later;
  const fresh=await this.read(connection);
  if(!fresh.connection){await this.readFailed(connection,plan.key,fresh);return later;}
  const current=fresh.connection;
  if(current.account?.state==='rejected'||current.account?.state==='expired'){await this.pause(current,'auth','로그인이 거절됐습니다. 다시 로그인한 뒤 켜세요.');return later;}
  account=await this.observe(current,(await this.state()).accounts[id]??{});
  let running=runningReset(current,this.now());
  const unsure=unsureReset(current,this.now());
  if(unsure!==null){
   // Read twice, a minute apart: a reset time that stays is a running window, one that moved along is none.
   const now=this.now(),probe=account.probe&&now-account.probe.at<=10*openerLimits.probeMs?account.probe:null;
   if(!probe){await this.change(id,state=>{state.probe={reset:unsure,at:now};});return now+openerLimits.probeMs;}
   if(now-probe.at<openerLimits.probeMs*0.75)return probe.at+openerLimits.probeMs;
   if(Math.abs(unsure-probe.reset)<=20_000)running=unsure;
  }
  if(account.probe)await this.change(id,state=>{delete state.probe;});
  if(running!==null){
   const reset=running;
   await this.finish(current,{outcome:'already',resetsAt:reset,detail:'새 창이 이미 시작돼 있어 보내지 않았습니다.'},state=>{state.reset=reset;delete state.retry;delete state.hold;state.unconfirmed=0;});
   return later;
  }
  if(!account.seen){await this.change(id,state=>{state.hold={until:this.now()+openerLimits.windowMs,reason:'이 계정은 5시간 창을 알려 주지 않아 보내지 않습니다(5시간 한도가 없는 요금제일 수 있음)'};});return later;}
  if(await this.weekly(current))return later;
  await this.open(current,plan.key);
  return later;
 }
 /** Remembers the running window of the newest reading, and lets go of a weekly wait that ended early. */
 private async observe(connection:RouterConnection,account:AccountState):Promise<AccountState>{
  const now=this.now(),running=runningReset(connection,now),seen=!!fiveHourWindow(connection);
  const moved=running!==null&&(account.reset===undefined||Math.abs(running-account.reset)>5*minute),freed=account.hold?.weekly&&longWindowSpent(connection,now)===null;
  if(!moved&&!freed&&(!seen||account.seen))return account;
  return this.change(connection.id,state=>{if(moved){state.reset=running;delete state.retry;}if(seen)state.seen=true;if(freed)delete state.hold;});
 }
 /** Waits for the reset of a spent weekly window; said once per wait. */
 private async weekly(connection:RouterConnection):Promise<boolean>{
  const until=longWindowSpent(connection,this.now());
  if(until===null)return false;
  const known=(await this.state()).accounts[connection.id]?.hold?.weekly;
  const hold={until:Number.isFinite(until)?until:this.now()+openerLimits.windowMs,reason:'주간 한도를 다 써서 기다립니다',weekly:true};
  if(known)await this.change(connection.id,state=>{state.hold=hold;});
  else await this.finish(connection,{outcome:'weekly',resetsAt:null,detail:'주간 한도가 풀리면 다시 시작합니다.'},state=>{state.hold=hold;});
  return true;
 }
 /** The account after a new quota reading, or why there is none. */
 private async read(connection:RouterConnection):Promise<{connection:RouterConnection;code?:undefined;message?:undefined}|{connection:null;code:string;message:string}>{
  try{
   const answer=await this.options.models.usage(connection.id,this.authority(25_000),{withoutRequest:true}) as {quotaDelay?:{reason?:string}}|undefined;
   if(answer?.quotaDelay)return {connection:null,code:'quota_delay',message:answer.quotaDelay.reason??'한도를 읽지 못했습니다'};
  }catch(error){return {connection:null,code:error instanceof AppError?error.code:'quota_read_failed',message:error instanceof Error?error.message:'한도를 읽지 못했습니다'};}
  const current=(await this.list()).find(item=>item.id===connection.id);
  return current&&current.status==='configured'?{connection:current}:{connection:null,code:'provider_not_configured',message:'연결이 끊겼습니다'};
 }
 private async readFailed(connection:RouterConnection,key:string,failure:{code:string;message:string}){
  if(!this.leader())return;
  if(ownerCodes.test(failure.code)){await this.pause(connection,'auth','한도를 읽을 수 없습니다: '+failure.message);return;}
  await this.again(connection,key,'한도를 읽지 못했습니다: '+failure.message,{input:0,output:0,model:null});
 }
 /** Failed tries of this window so far, readings and requests together. */
 private async tries(id:string,key:string):Promise<number>{const retry=(await this.state()).accounts[id]?.retry;return retry?.key===key?retry.attempt:0;}
 /** After a failed try: a bounded retry of this window, or skipping it (the next try is five hours later). */
 private async again(connection:RouterConnection,key:string,detail:string,used:{input:number;output:number;model:string|null},claimed=0){
  const attempt=Math.max(await this.tries(connection.id,key)+1,claimed),wait=openerLimits.backoffMs[attempt-1],now=this.now();
  if(attempt<openerLimits.attempts&&typeof wait==='number'){await this.finish(connection,{outcome:'retrying',resetsAt:null,detail,...used},state=>{state.retry={key,attempt,at:now+wait};});return;}
  await this.finish(connection,{outcome:'failed',resetsAt:null,detail:detail+' · '+openerLimits.attempts+'번 시도한 뒤 건너뜀',...used},state=>{delete state.retry;state.reset=now+openerLimits.windowMs;});
 }

 // ---- the request ----
 private async open(connection:RouterConnection,key:string):Promise<void>{
  const id=connection.id,claims=this.options.claims,now=this.now();
  const spec=openerModel(connection,(await this.options.models.models(id)).items,now);
  if(!spec){await this.finish(connection,{outcome:'failed',resetsAt:null,detail:'쓸 수 있는 모델이 없습니다.'},state=>{state.reset=now+openerLimits.windowMs;});return;}
  // The owner may have switched it off, or the lease moved, while the quota was read.
  if(!this.leader()||!(await this.settings()).accounts[id])return;
  let claim=await claims.read(id,key);
  if(claim?.state==='sent'){
   // Another process holds this attempt, or died in it: after a while it counts as failed, and the reading above says no window runs.
   if(now-Date.parse(claim.at)<openerLimits.staleClaimMs||!await claims.end(id,key,claim.attempt,'failed',iso(now)))return;
   claim={...claim,state:'failed'};
  }
  const attempt=(claim?.attempt??0)+1;
  if(claim?.state==='done'||attempt>openerLimits.attempts){await this.change(id,state=>{delete state.retry;state.reset=now+openerLimits.windowMs;});return;}
  if(!await claims.take(id,key,attempt,iso(now)))return;
  const sent=await this.send(connection,spec),used={input:sent.input,output:sent.output,model:spec.id};
  await claims.end(id,key,attempt,sent.ok?'done':'failed',iso(this.now()));
  // The lease moved (or this process ends) while the request was out: the next leader reads the quota first and decides.
  if(!this.leader())return;
  if(sent.ok){await this.confirm(connection,used,now);return;}
  const kind=classifyFailure(sent.code,sent.message),fault=faultOf(sent.code,sent.message);
  if(fault==='connection'||ownerCodes.test(sent.code??''))await this.pause(connection,'auth','로그인이나 권한 문제로 거절됐습니다: '+sent.message,used);
  else if(fault!=='model'&&kind==='fatal')await this.pause(connection,'refused','프로바이더가 요청을 거절했습니다: '+sent.message,used);
  else if(kind==='quota')await this.finish(connection,{outcome:'failed',resetsAt:null,detail:'한도 오류라 이번 창은 건너뜁니다: '+sent.message,...used},state=>{delete state.retry;state.reset=this.now()+openerLimits.windowMs;});
  else await this.again(connection,key,sent.message,used,attempt);
 }
 private async send(connection:RouterConnection,spec:Spec):Promise<Sent>{
  const timer=streamTimer();
  let end:{ok:boolean;message:unknown}|undefined;
  try{
   for await(const event of this.options.models.streamApproved(connection.id,spec.id,openerRequest(spec,this.now()),this.authority(openerLimits.requestMs))){
    timer.see(event.type);
    if(event.type==='done')end={ok:true,message:event.message};
    if(event.type==='error')end={ok:false,message:event.error};
   }
  }catch(error){
   const message=clip(error instanceof Error?error.message:String(error),300),code=error instanceof AppError?error.code:null;
   end={ok:false,message:{stopReason:'error',errorMessage:message,...code?{errorCode:code}:{}}};
  }
  const used=await this.options.record({connectionId:connection.id,label:connection.label,spec,timer,message:end?.message??{stopReason:'error',errorMessage:'답이 없습니다'}}).catch(error=>{this.options.onError?.(error);return {input:0,output:0};});
  if(end?.ok)return {ok:true,input:used.input,output:used.output};
  const failed=HostAssistant.safeParse(end?.message),loose=end?.message as {errorCode?:string;errorMessage?:string}|undefined;
  return {ok:false,code:(failed.success?failed.data.errorCode:loose?.errorCode)??null,message:clip((failed.success?failed.data.errorMessage:loose?.errorMessage)??'답이 없습니다',300),input:used.input,output:used.output};
 }
 /** Reads the quota after a request that worked, to see that a window runs now. */
 private async confirm(connection:RouterConnection,used:{input:number;output:number;model:string},sentAt:number){
  const observed=openSupport(connection).support==='observed';
  let problem='보낸 뒤에도 새 창이 보이지 않습니다.';
  for(const wait of openerLimits.confirmMs){
   await (this.options.sleep??(ms=>new Promise<void>(resolve=>{setTimeout(resolve,ms).unref?.();})))(wait);
   const read=await this.read(connection);
   if(!this.leader())return;
   if(!read.connection){problem='보냈지만 한도를 다시 읽지 못했습니다: '+read.message;continue;}
   const resetsAt=fiveHourWindow(read.connection)?.resetsAt,reset=typeof resetsAt==='number'?resetsAt*1000:null;
   if(reset===null||reset<=this.now()||reset>this.now()+openerLimits.windowMs+15*minute)continue;
   // A provider whose rule is not documented is read once more later: a time that moved along was no running window.
   await this.finish(connection,{outcome:'opened',resetsAt:reset,detail:observed?'몇 분 뒤 창이 그대로인지 한 번 더 확인합니다.':null,...used},state=>{
    state.reset=reset;delete state.retry;delete state.hold;if(observed)state.verify={reset,at:this.now()};else state.unconfirmed=0;
   });
   return;
  }
  await this.unconfirmed(connection,problem,sentAt+openerLimits.windowMs,used);
 }
 private async verify(connection:RouterConnection,expected:{reset:number;at:number}){
  const read=await this.read(connection);
  if(!this.leader())return;
  // A reading that failed says nothing about the window: not counted either way.
  if(!read.connection){await this.change(connection.id,state=>{delete state.verify;});return;}
  const reset=fiveHourWindow(read.connection)?.resetsAt;
  if(typeof reset==='number'&&Math.abs(reset*1000-expected.reset)<=90_000){await this.change(connection.id,state=>{delete state.verify;state.unconfirmed=0;});return;}
  await this.unconfirmed(connection,'초기화 시각이 요청에 고정되지 않고 계속 밀립니다.',expected.at+openerLimits.windowMs,{input:0,output:0,model:null});
 }
 private async unconfirmed(connection:RouterConnection,detail:string,next:number,used:{input:number;output:number;model:string|null}){
  const account=await this.finish(connection,{outcome:'unconfirmed',resetsAt:null,detail,...used},state=>{delete state.verify;delete state.retry;state.reset=next;state.unconfirmed=(state.unconfirmed??0)+1;});
  if((account.unconfirmed??0)>=openerLimits.unconfirmed)await this.pause(connection,'not_confirmed','보내도 새 창이 시작되는 것을 '+openerLimits.unconfirmed+'번 연속 확인하지 못했습니다.');
 }
 private finish(connection:RouterConnection,entry:{outcome:OpenOutcome;resetsAt:number|null;detail:string|null;input?:number;output?:number;model?:string|null},apply:(account:AccountState)=>void):Promise<AccountState>{
  const record:OpenRecord={at:iso(this.now()),connectionId:connection.id,label:clip(connection.label??connection.id,200),outcome:entry.outcome,model:entry.model??null,input:entry.input??0,output:entry.output??0,resetsAt:entry.resetsAt===null?null:iso(entry.resetsAt),detail:entry.detail===null?null:clip(entry.detail.replace(/\s+/g,' '),400)};
  return this.change(connection.id,(account,state)=>{apply(account);account.last=record;state.history.unshift(record);state.history.length=Math.min(state.history.length,openerLimits.historyKeep);});
 }
 private async pause(connection:RouterConnection,code:string,reason:string,used:{input:number;output:number;model:string|null}={input:0,output:0,model:null}){
  const paused={at:iso(this.now()),code,reason:clip(reason.replace(/\s+/g,' '),400)};
  await this.finish(connection,{outcome:'paused',resetsAt:null,detail:paused.reason,...used},account=>{account.paused=paused;for(const key of ['retry','hold','verify','probe','unconfirmed'] as const)delete account[key];});
  await this.options.notifyOwner?.('⏸ 5시간 창 미리 열기를 멈췄습니다 — '+(connection.label??connection.id.slice(0,8))+': '+paused.reason+' 원인을 고친 뒤 다시 켜세요(agentos quota open <계정> on).').catch(error=>this.options.onError?.(error));
 }
}
/** One line for the terminal and chat: the state, then the last result. */
export const openLine=(open:OpenView)=>openStateText(open)+(open.last&&open.enabled?' · 최근 '+(openOutcomeLabels[open.last.outcome]??open.last.outcome)+' '+quotaTime(open.last.at):'');
