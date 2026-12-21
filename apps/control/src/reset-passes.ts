import {createHash} from 'node:crypto';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ResetPassModeSchema,liveResetPasses,readResetPasses,resetPassAutoModes,resetPassCount,resetPassDefaultMode,resetPassExpiryHours,resetPassExpiryMinutes,resetPassLeadLabel,resetPassIn,resetPassKindLabels,resetPassModeLabels,resetPassModes,resetPassOutcomeLabels,resetPassState,type ResetPass,type ResetPassAuditEntry,type ResetPassMode,type ResetPassOverview,type ResetPassReading} from '@agent-os/contracts/reset-passes';
import {exhaustedAt,payPerUse} from './native-model-router.ts';
import {isLeaderProcess} from './control-generation.ts';

/*
 * Reset passes ("초기화권") of the connected subscriptions (owner, 2026-12-20; docs/reset-passes.md): what each Claude / ChatGPT
 * sign-in holds, and what AgentOS does with them. The provider package reads them with every quota reading and makes the one
 * call that spends one (packages/providers/src/reset-passes.ts); this file decides.
 *
 * Modes (agent.resetPassMode, per account in agent.resetPassAccounts):
 *   auto-on-exhausted  the account is out of quota (a live window at 98% or more, the provider refused it, or the provider says it
 *                      is at a limit) and no other subscription of the provider can take runs → use a pass that refills that limit.
 *                      Another subscription comes first (its quota costs nothing and resets by itself; a pass is scarce), a
 *                      pay-per-use API key comes after the pass (it costs money).
 *   before-expiry      a pass expires within agent.resetPassExpiryMinutes (30) → use it whatever quota is left, unless the provider
 *                      says it cannot be used now (Claude: only at a limit); then the owner is only told.
 *   notify-only        never used automatically; the owner is told once per set of passes, and once when one is about to expire.
 *   ignore             never used automatically, never told; shown only.
 *
 * Safety of a use (automatic or the owner's "지금 사용"):
 *   - automatic use only on an account the owner switched an automatic mode on for: its own setting, or the default when the
 *     account was already connected at the moment the owner chose that default (an account connected later only notifies).
 *   - the quota and the passes are read again just before (`models.usage`); the decision is taken again on that reading.
 *   - one use per pass: the attempt is written to the state file before the request leaves, under a key of the account, the pass,
 *     its remaining count and its expiry; the provider's idempotency id is derived from the same key. An attempt whose outcome
 *     is unknown is never repeated automatically; a refusal that spent nothing is not repeated for six hours.
 *   - a failure is never retried: the owner is told and the audit keeps it.
 *   - at most one automatic attempt per account in ten minutes and three automatic uses per account a day.
 * Every use and every mode change goes to the audit kept here (newest 200) and to the owner's existing notification path
 * (automations' notifyOwner: the Discord channel or DMs); no new event type.
 */

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
type Authority={signal?:AbortSignal;assertCurrent:()=>Promise<void>};
interface Window {usedPercent:number;resetsAt?:number}
export interface PassConnection {
 id:string;label?:string;providerId?:string;methodId?:string;status:string;createdAt?:string;plan?:{name?:string;email?:string};
 account?:{state?:string;usage?:{checkedAt:string;fiveHour?:Window;sevenDay?:Window;status?:string;resetPasses?:unknown}};
}
export interface PassUseResult {outcome:string;consumed:'yes'|'no'|'unknown';reason?:string|undefined;left?:number|undefined;cleared?:string[]|undefined;status?:number|undefined}
export interface ResetPassModels {
 connections():Promise<{items:readonly PassConnection[]}>;
 usage(id:string,authority:Authority):Promise<unknown>;
 useResetPass(id:string,input:{passId:string;requestId:string},authority:Authority):Promise<PassUseResult>;
}
export type PassTrigger='auto-on-exhausted'|'before-expiry'|'manual';

export const resetPassFile='native-reset-pass.json',resetPassStateFile='native-reset-pass-state.json';
export interface ResetPassSettings {mode:ResetPassMode;/** When the owner chose `mode` (ISO); an automatic default covers the accounts connected by then. */modeSetAt:string|null;/** Minutes before a pass expires that it counts as expiring (before-expiry uses it then). */expiryMinutes:number;/** The same in whole hours, rounded up: what generations that only know the hour setting read. */expiryHours:number;accounts:Record<string,ResetPassMode>}
const Settings=z.object({mode:ResetPassModeSchema.catch(resetPassDefaultMode),modeSetAt:z.string().nullable().catch(null),
 expiryHours:z.number().min(resetPassExpiryHours.min).max(resetPassExpiryHours.max).catch(resetPassExpiryHours.default),
 expiryMinutes:z.number().min(resetPassExpiryMinutes.min).max(resetPassExpiryMinutes.max).catch(resetPassExpiryMinutes.default),
 accounts:z.record(z.string(),z.unknown()).catch({})}).partial();
/** Whole hours, rounded up (30 minutes is still "1" for a generation that only reads hours: it then acts earlier, never later). */
const hoursOf=(minutes:number)=>Math.max(1,Math.ceil(minutes/60));
export async function readResetPassSettings(store:Pick<Store,'get'>|undefined):Promise<ResetPassSettings>{
 const fallback:ResetPassSettings={mode:resetPassDefaultMode,modeSetAt:null,expiryMinutes:resetPassExpiryMinutes.default,expiryHours:hoursOf(resetPassExpiryMinutes.default),accounts:{}};
 try{
  const text=await store?.get(resetPassFile);
  if(!text)return fallback;
  const parsed=Settings.safeParse(JSON.parse(text));
  if(!parsed.success)return fallback;
  const accounts:Record<string,ResetPassMode>={};
  for(const [id,value] of Object.entries(parsed.data.accounts??{})){const mode=ResetPassModeSchema.safeParse(value);if(mode.success&&id.length<=100)accounts[id]=mode.data;}
  // A file written before the minute setting has hours only: a lead the owner chose (not the old default 24) is kept as it was; the old
  // default becomes the new 30 minutes (owner, 2026-12-21).
  const minutes=parsed.data.expiryMinutes??(parsed.data.expiryHours!==undefined&&parsed.data.expiryHours!==resetPassExpiryHours.default?parsed.data.expiryHours*60:fallback.expiryMinutes);
  return {mode:parsed.data.mode??fallback.mode,modeSetAt:parsed.data.modeSetAt??null,expiryMinutes:minutes,expiryHours:hoursOf(minutes),accounts};
 }catch{return fallback;}
}
/** Applies a change: `mode` (stamped with `now`, so an automatic default covers today's accounts only), `expiryMinutes` (or `expiryHours`), per-account modes (null clears one). */
export async function writeResetPassSettings(store:Store,patch:{mode?:ResetPassMode;expiryMinutes?:number;expiryHours?:number;accounts?:Record<string,ResetPassMode|null>},now=Date.now()):Promise<ResetPassSettings>{
 const current=await readResetPassSettings(store),accounts={...current.accounts};
 const expiryMinutes=patch.expiryMinutes??(patch.expiryHours!==undefined?patch.expiryHours*60:current.expiryMinutes);
 for(const [id,mode] of Object.entries(patch.accounts??{})){if(mode===null)delete accounts[id];else accounts[id]=mode;}
 const next:ResetPassSettings={mode:patch.mode??current.mode,modeSetAt:patch.mode?new Date(now).toISOString():current.modeSetAt,expiryMinutes,expiryHours:hoursOf(expiryMinutes),accounts};
 await store.set(resetPassFile,JSON.stringify(next));
 return next;
}

const providers=new Set(['anthropic','openai','openai-codex']);
/** A signed-in Claude or ChatGPT subscription: the only connections that can hold reset passes. */
export const passAccount=(connection:PassConnection)=>connection.status==='configured'&&providers.has(connection.providerId??'')&&!payPerUse({...connection,models:[]});
const serviceName=(connection:PassConnection)=>connection.providerId==='anthropic'?'Claude':'ChatGPT';
export const passLabel=(connection:PassConnection)=>{const who=connection.plan?.email??connection.label??connection.id;return (who.startsWith(serviceName(connection))?who:serviceName(connection)+' '+who).slice(0,120);};

/** The mode an account follows. `held`: the default is automatic but the account was connected after the owner chose it, so it only notifies. */
export function effectiveMode(settings:ResetPassSettings,connection:Pick<PassConnection,'id'|'createdAt'>):{mode:ResetPassMode;own:ResetPassMode|null;held:boolean}{
 const own=settings.accounts[connection.id]??null;
 if(own)return {mode:own,own,held:false};
 if(!resetPassAutoModes.includes(settings.mode))return {mode:settings.mode,own:null,held:false};
 const chosen=settings.modeSetAt?Date.parse(settings.modeSetAt):NaN,created=connection.createdAt?Date.parse(connection.createdAt):NaN;
 return Number.isFinite(chosen)&&Number.isFinite(created)&&created<=chosen?{mode:settings.mode,own:null,held:false}:{mode:'notify-only',own:null,held:true};
}

/** Which limits of an account are spent at `now`, by its last quota reading and what the provider's reset answer says. */
export function spent(connection:PassConnection,reading:ResetPassReading|null,now:number):{five:boolean;week:boolean;any:boolean}{
 const usage=connection.account?.usage;
 const full=(window:Window|undefined)=>!!window&&window.usedPercent>=exhaustedAt&&(window.resetsAt===undefined||window.resetsAt*1000>now);
 const five=full(usage?.fiveHour),week=full(usage?.sevenDay);
 return {five,week,any:five||week||usage?.status==='rejected'||reading?.atLimit===true};
}
/** Whether another subscription of the same provider can take runs now: then switching accounts comes before a pass. */
export function othersCanServe(connections:readonly PassConnection[],connection:PassConnection,now:number):boolean{
 return connections.some(other=>other.id!==connection.id&&passAccount(other)&&other.providerId===connection.providerId&&other.account?.state!=='rejected'&&other.account?.state!=='expired'&&!spent(other,null,now).any);
}
const expiry=(pass:ResetPass)=>pass.expiresAt?Date.parse(pass.expiresAt):Infinity;
/** The pass to use for a spent account: the provider's own next one, else the smallest that refills the spent limit, the soonest to expire first. */
export function pickForExhausted(reading:ResetPassReading,limits:{five:boolean;week:boolean},now:number):ResetPass|null{
 const order:Record<string,number>=limits.week?{weekly:0,full:1,unknown:2,five_hour:3}:{five_hour:0,unknown:1,full:2,weekly:3};
 const fits=(pass:ResetPass)=>pass.usableNow===true||(pass.usableNow!==false&&(limits.week?pass.kind!=='five_hour':pass.kind!=='weekly'));
 const options=liveResetPasses(reading,now).filter(fits);
 options.sort((a,b)=>Number(b.id===reading.next)-Number(a.id===reading.next)||order[a.kind]!-order[b.kind]!||expiry(a)-expiry(b));
 return options[0]??null;
}
const signature=(reading:ResetPassReading,now:number)=>{const live=liveResetPasses(reading,now);return createHash('sha256').update(live.length?live.map(pass=>pass.id+':'+pass.count+':'+(pass.expiresAt??'')).sort().join('|'):'total:'+(reading.total??0)).digest('hex').slice(0,16);};
const when=(iso:string)=>new Date(iso).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});

export interface PassPlan {notices:{key:string;text:string}[];use:{pass:ResetPass;trigger:Exclude<PassTrigger,'manual'>}|null}
/**
 * What to tell and what to use for one account now, from its last reading. Pure: the service sends each notice once (by key) and
 * takes the decision again on a fresh reading before it spends anything.
 */
export function planResetPasses({connection,connections,settings,now}:{connection:PassConnection;connections:readonly PassConnection[];settings:ResetPassSettings;now:number}):PassPlan{
 const plan:PassPlan={notices:[],use:null},{mode,held}=effectiveMode(settings,connection);
 const reading=readResetPasses(connection.account?.usage?.resetPasses);
 if(mode==='ignore'||!reading||reading.support!=='ok'||!resetPassCount(reading,now))return plan;
 const label=passLabel(connection),live=liveResetPasses(reading,now),where='설정 › AI 프로바이더의 "초기화권"';
 plan.notices.push({key:'have:'+connection.id+':'+signature(reading,now),text:'🎟 '+label+': 초기화권 '+resetPassState(reading,now)+' — 모드: '+resetPassModeLabels[mode]+'. '
  +(mode==='notify-only'?where+'에서 "지금 사용"을 누르거나 자동 사용 모드를 고를 수 있습니다.':mode==='auto-on-exhausted'?'한도가 다 닳으면 자동으로 씁니다.':'만료 '+resetPassLeadLabel(settings.expiryMinutes)+' 전이면 자동으로 씁니다.')});
 if(held)plan.notices.push({key:'held:'+connection.id+':'+(settings.modeSetAt??''),text:'ℹ️ '+label+': 초기화권 기본 모드는 "'+resetPassModeLabels[settings.mode]+'"이지만, 이 계정은 그 모드를 정한 뒤에 연결되어 알림만 합니다. 자동 사용을 원하면 '+where+'에서 이 계정의 모드를 직접 고르세요.'});
 const soon=live.filter(pass=>pass.expiresAt&&Date.parse(pass.expiresAt)-now<=settings.expiryMinutes*60_000).sort((a,b)=>expiry(a)-expiry(b));
 for(const pass of soon){
  const usable=pass.usableNow!==false;
  if(mode==='before-expiry'&&usable){plan.use??={pass,trigger:'before-expiry'};continue;}
  plan.notices.push({key:'expiring:'+connection.id+':'+pass.id+':'+pass.expiresAt,text:'⏰ '+label+': '+resetPassKindLabels[pass.kind]+'권'+(pass.count>1?' '+pass.count+'장':'')+'이 '+resetPassIn(Date.parse(pass.expiresAt!),now)+' 만료됩니다 ('+when(pass.expiresAt!)+'). '
   +(mode==='before-expiry'?'서비스가 지금은 쓸 수 없다고 해서('+(pass.blockedBy??(pass.requiresLimit?'needs_limit':'unavailable'))+') 자동으로 쓰지 못했습니다. 한도에 닿으면 '+where+'에서 "지금 사용"으로 쓸 수 있습니다.':where+'에서 "지금 사용"으로 쓸 수 있습니다.')});
 }
 if(mode==='auto-on-exhausted'){
  const limits=spent(connection,reading,now);
  if(limits.any&&!othersCanServe(connections,connection,now)){const pass=pickForExhausted(reading,limits,now);if(pass)plan.use={pass,trigger:'auto-on-exhausted'};}
 }
 return plan;
}

interface UseRecord {at:string;requestId:string;trigger:PassTrigger;state:'pending'|'done';outcome?:string;consumed?:'yes'|'no'|'unknown'}
interface State {notified:Record<string,string>;uses:Record<string,UseRecord>;autoAt:Record<string,string>;audit:ResetPassAuditEntry[];/** What the owner was told, newest first: shown on the web screen, whether or not a chat channel delivered it. */notices:{at:string;key:string;text:string}[]}
const emptyState=():State=>({notified:{},uses:{},autoAt:{},audit:[],notices:[]});
export const resetPassLimits={/** A refusal that spent nothing is not repeated automatically for this long. */refusedHoldMs:6*3600_000,autoGapMs:10*60_000,autoPerDay:3,manualGapMs:60_000,freshMs:2*60_000,auditKeep:200,refreshMs:60*60_000,/** How often the service looks (a 30-minute lead is met by six rounds). */tickMs:5*60_000,/** An account with a pass this close to the lead time is read again every round, not once an hour. */nearMs:20*60_000,noticeKeep:30} as const;
export const passUseKey=(connectionId:string,pass:Pick<ResetPass,'id'|'count'|'expiresAt'>)=>connectionId+'|'+pass.id+'|'+pass.count+'|'+(pass.expiresAt??'');
/** The provider's idempotency id for one pass: the same pass always sends the same id, so a repeated request cannot spend twice. */
export const passRequestId=(key:string)=>'aos-'+createHash('sha256').update(key).digest('hex').slice(0,40);
/** Why an attempt on a pass that was tried before must not be sent, or null. */
export function useBlocked(prior:UseRecord|undefined,trigger:PassTrigger,now:number):string|null{
 if(!prior)return null;
 const age=now-Date.parse(prior.at);
 if(trigger==='manual')return age<resetPassLimits.manualGapMs?'just_requested':null;
 if(prior.state==='pending'||prior.consumed==='unknown'||prior.consumed===undefined)return 'result_unknown';
 if(prior.consumed==='yes')return 'already_used';
 return age<resetPassLimits.refusedHoldMs?'recently_refused':null;
}

export interface AttemptResult {outcome:string;consumed:'yes'|'no'|'unknown';skipped?:string;detail?:string;passId?:string}
const skippedText:Record<string,string>={quota_read_failed:'한도를 다시 읽지 못해 사용하지 않았습니다',not_a_subscription:'구독 연결이 아닙니다',stale_reading:'방금 읽은 한도 기록이 없어 사용하지 않았습니다',no_reading:'초기화권 정보를 읽지 못했습니다',
 pass_gone:'그 초기화권이 더 이상 없습니다 (이미 썼거나 만료됨)',mode_changed:'모드가 바뀌어 사용하지 않았습니다',not_needed_now:'다시 확인하니 지금은 쓸 조건이 아닙니다',blocked:'서비스가 지금은 이 초기화권을 쓸 수 없다고 합니다',
 just_requested:'방금 이 초기화권 사용을 요청했습니다. 잠시 뒤 한도를 새로고침해 확인하세요',result_unknown:'이전 사용 요청의 결과를 확인하지 못해 자동으로는 다시 쓰지 않습니다',already_used:'이미 사용한 초기화권입니다',recently_refused:'최근에 거절된 초기화권이라 잠시 다시 쓰지 않습니다',
 auto_cooldown:'방금 자동 사용을 시도해 잠시 쉽니다',auto_daily_limit:'오늘 자동 사용 횟수를 다 썼습니다'};

export interface ResetPassOptions {
 store:Store;models:ResetPassModels;
 /** The owner's notification path (automations' notifyOwner: a Discord channel, else the allowed users' DMs). */
 notifyOwner?:((text:string)=>Promise<void>)|undefined;
 onError?:((error:unknown)=>void)|undefined;now?:()=>number;leader?:()=>boolean;tickMs?:number;
}
export class ResetPassService {
 private timer:NodeJS.Timeout|undefined;private first:NodeJS.Timeout|undefined;private closed=false;
 private readonly locks=new Map<string,Promise<unknown>>();
 private saving:Promise<unknown>=Promise.resolve();
 constructor(private readonly options:ResetPassOptions){}
 private now(){return (this.options.now??Date.now)();}
 private leader(){try{return (this.options.leader??isLeaderProcess)();}catch{return false;}}
 private authority(ms=20_000):Authority{return {signal:AbortSignal.timeout(ms),assertCurrent:async()=>{if(this.closed)throw new AppError('service_unavailable','Control is closing',503);}};}
 /** Checks every 5 minutes on the leader generation (two generations during an update must not both act). */
 start(){
  const run=()=>{if(!this.closed&&this.leader())void this.tick().catch(error=>this.options.onError?.(error));};
  this.first=setTimeout(run,90_000);this.first.unref?.();
  this.timer=setInterval(run,this.options.tickMs??resetPassLimits.tickMs);this.timer.unref?.();
  return this;
 }
 close(){this.closed=true;clearInterval(this.timer);clearTimeout(this.first);}

 private async state():Promise<State>{
  try{
   const raw=JSON.parse(await this.options.store.get(resetPassStateFile)??'{}') as Partial<State>,fill=emptyState();
   const map=<T>(value:unknown,fallback:Record<string,T>)=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,T>:fallback;
   return {notified:map(raw.notified,fill.notified),uses:map(raw.uses,fill.uses),autoAt:map(raw.autoAt,fill.autoAt),audit:Array.isArray(raw.audit)?raw.audit.slice(0,resetPassLimits.auditKeep):[],notices:Array.isArray(raw.notices)?raw.notices.filter(item=>item&&typeof item.text==='string'&&typeof item.at==='string').slice(0,resetPassLimits.noticeKeep):[]};
  }catch{return emptyState();}
 }
 /** Reads, changes and writes the state file, one change at a time in this process. */
 private change<T>(apply:(state:State)=>T):Promise<T>{
  const job=this.saving.then(async()=>{const state=await this.state(),result=apply(state);await this.options.store.set(resetPassStateFile,JSON.stringify(state));return result;});
  this.saving=job.catch(()=>undefined);
  return job;
 }
 private locked<T>(id:string,job:()=>Promise<T>):Promise<T>{
  const next=(this.locks.get(id)??Promise.resolve()).then(job,job);
  const settled=next.catch(()=>undefined).finally(()=>{if(this.locks.get(id)===settled)this.locks.delete(id);});
  this.locks.set(id,settled);
  return next;
 }
 /**
  * Tells the owner once per key: the notice is kept for the web screen (설정 › AI 프로바이더 › 초기화권 › 최근 알림) and sent on the
  * owner's notification path (Discord). A send that failed is tried again at the next check; the kept notice is not repeated.
  */
 private async tell(key:string,text:string){
  if((await this.state()).notified[key])return;
  const at=new Date(this.now()).toISOString();
  await this.change(state=>{if(!state.notices.some(item=>item.key===key)){state.notices.unshift({at,key,text:text.slice(0,600)});state.notices.length=Math.min(state.notices.length,resetPassLimits.noticeKeep);}});
  try{await this.options.notifyOwner?.(text);}catch(error){this.options.onError?.(error);return;}
  await this.change(state=>{state.notified[key]=at;});
 }
 private audit(entry:ResetPassAuditEntry){return this.change(state=>{state.audit.unshift(entry);state.audit.length=Math.min(state.audit.length,resetPassLimits.auditKeep);});}

 settings(){return readResetPassSettings(this.options.store);}
 /** The settings, each subscription account's passes and mode, and the latest audit entries (설정 › AI 프로바이더, GET /api/reset-passes). */
 async overview():Promise<ResetPassOverview>{
  const [settings,list,state]=await Promise.all([this.settings(),this.options.models.connections(),this.state()]),now=this.now();
  return {settings:{mode:settings.mode,expiryMinutes:settings.expiryMinutes,expiryHours:settings.expiryHours,accounts:settings.accounts},
   accounts:list.items.filter(passAccount).map(connection=>{const reading=readResetPasses(connection.account?.usage?.resetPasses),mode=effectiveMode(settings,connection);
    return {connectionId:connection.id,label:passLabel(connection),providerId:connection.providerId??'',mode:mode.mode,own:mode.own,held:mode.held,reading,summary:resetPassState(reading,now)};}),
   audit:state.audit.slice(0,30),notices:state.notices.slice(0,10).map(({at,text})=>({at,text}))};
 }
 /** The owner's change of the default (connectionId null) or of one account's mode (mode null: follow the default again). */
 async setMode(connectionId:string|null,mode:ResetPassMode|null,by='owner'){
  if(connectionId===null){
   if(!mode)throw new AppError('invalid_input','기본 모드를 고르세요.',422);
   await writeResetPassSettings(this.options.store,{mode},this.now());
  }else{
   const connection=(await this.options.models.connections()).items.find(item=>item.id===connectionId);
   if(mode&&(!connection||!passAccount(connection)))throw new AppError('not_found','초기화권을 쓸 수 있는 구독 연결이 아닙니다.',404);
   await writeResetPassSettings(this.options.store,{accounts:{[connectionId]:mode}},this.now());
  }
  await this.audit({at:new Date(this.now()).toISOString(),connectionId:connectionId??'',label:connectionId?'계정 모드':'기본 모드',passId:'',kind:'',trigger:'mode',by,outcome:mode??'default'});
  return this.overview();
 }
 async setExpiryHours(hours:number){await writeResetPassSettings(this.options.store,{expiryHours:hours},this.now());return this.overview();}
 async setExpiryMinutes(minutes:number){await writeResetPassSettings(this.options.store,{expiryMinutes:minutes},this.now());return this.overview();}

 /** One round: reads stale quota again, then tells and uses per account. Failures of one account never stop the others. */
 async tick():Promise<void>{
  const settings=await this.settings();
  let list=(await this.options.models.connections()).items.filter(passAccount);
  const active=list.filter(connection=>effectiveMode(settings,connection).mode!=='ignore');
  if(!active.length)return;
  // A pass about to enter its lead time is read again every round (the provider's "usable now" may have changed); otherwise once an hour.
  const nearLead=(connection:PassConnection)=>{const reading=readResetPasses(connection.account?.usage?.resetPasses);return !!reading&&liveResetPasses(reading,this.now()).some(pass=>pass.expiresAt&&Date.parse(pass.expiresAt)-this.now()<=settings.expiryMinutes*60_000+resetPassLimits.nearMs);};
  const stale=active.filter(connection=>{const at=Date.parse(connection.account?.usage?.checkedAt??'');return !(this.now()-at<(nearLead(connection)?resetPassLimits.freshMs:resetPassLimits.refreshMs));});
  for(const connection of stale){if(this.closed)return;await this.options.models.usage(connection.id,this.authority()).catch(()=>undefined);}
  const all=(await this.options.models.connections()).items;
  list=all.filter(passAccount);
  for(const connection of list){
   if(this.closed)return;
   try{
    const plan=planResetPasses({connection,connections:all,settings,now:this.now()});
    for(const notice of plan.notices)await this.tell(notice.key,notice.text);
    if(plan.use)await this.attempt({connectionId:connection.id,trigger:plan.use.trigger,by:'schedule'});
   }catch(error){this.options.onError?.(error);}
  }
  await this.prune();
 }
 private prune(){
  const cutoff=this.now()-90*86400_000,old=(iso:string)=>!(Date.parse(iso)>cutoff);
  return this.change(state=>{
   for(const [key,at] of Object.entries(state.notified))if(old(at))delete state.notified[key];
   for(const [key,use] of Object.entries(state.uses))if(old(use.at))delete state.uses[key];
  });
 }

 /**
  * A run on `connectionId` failed for quota and `otherId` is the account the balancer would move it to (none when no account is
  * left). Uses a pass when the account's mode is auto-on-exhausted and no other subscription can take the run; true when the
  * limit was reset, so the run may go on with the same account. Never throws.
  */
 async exhausted(connectionId:string,otherId?:string|null):Promise<boolean>{
  try{
   const [settings,list]=await Promise.all([this.settings(),this.options.models.connections()]);
   const connection=list.items.find(item=>item.id===connectionId),other=otherId?list.items.find(item=>item.id===otherId):undefined;
   if(!connection||!passAccount(connection)||effectiveMode(settings,connection).mode!=='auto-on-exhausted')return false;
   if(other&&passAccount(other))return false;
   const reading=readResetPasses(connection.account?.usage?.resetPasses);
   // Nothing known to hold: no extra quota reading for every rate-limit error.
   if(reading&&(reading.support!=='ok'||!resetPassCount(reading,this.now())))return false;
   return (await this.attempt({connectionId,trigger:'auto-on-exhausted',by:'run'})).outcome==='reset';
  }catch(error){this.options.onError?.(error);return false;}
 }
 /** The owner's "지금 사용" for one pass. Throws an AppError the screen shows when nothing was sent. */
 async useNow(connectionId:string,passId:string,by='owner'):Promise<AttemptResult&{overview:ResetPassOverview}>{
  const result=await this.attempt({connectionId,passId,trigger:'manual',by});
  if(result.skipped)throw new AppError('reset_pass_not_used',skippedText[result.skipped]??'초기화권을 사용하지 않았습니다.',409);
  return {...result,overview:await this.overview()};
 }

 /**
  * The only path to the provider's spending call. Reads the quota again, decides again, records the attempt, sends one request,
  * records and reports the outcome. `skipped` means nothing was sent.
  */
 private attempt(input:{connectionId:string;passId?:string;trigger:PassTrigger;by:string}):Promise<AttemptResult>{
  const skip=(reason:string):AttemptResult=>({outcome:'skipped',consumed:'no',skipped:reason});
  return this.locked(input.connectionId,async()=>{
   // 1. The last check: a reading taken now, and the decision taken again on it.
   let delayed=false;
   try{delayed=!!(await this.options.models.usage(input.connectionId,this.authority()) as {quotaDelay?:unknown}|undefined)?.quotaDelay;}catch{return skip('quota_read_failed');}
   if(delayed)return skip('quota_read_failed');
   const now=this.now(),settings=await this.settings(),all=(await this.options.models.connections()).items,connection=all.find(item=>item.id===input.connectionId);
   if(!connection||!passAccount(connection))return skip('not_a_subscription');
   if(!(now-Date.parse(connection.account?.usage?.checkedAt??'')<resetPassLimits.freshMs))return skip('stale_reading');
   const reading=readResetPasses(connection.account?.usage?.resetPasses);
   if(!reading||reading.support!=='ok')return skip('no_reading');
   let pass:ResetPass|undefined;
   if(input.trigger==='manual'){
    pass=liveResetPasses(reading,now).find(item=>item.id===input.passId);
    if(!pass)return skip('pass_gone');
    if(pass.usableNow===false)return skip('blocked');
   }else{
    if(effectiveMode(settings,connection).mode!==input.trigger)return skip('mode_changed');
    const plan=planResetPasses({connection,connections:all,settings,now});
    if(!plan.use||plan.use.trigger!==input.trigger)return skip('not_needed_now');
    pass=plan.use.pass;
   }
   // 2. One use per pass, recorded before the request leaves.
   const key=passUseKey(connection.id,pass),requestId=passRequestId(key),at=new Date(now).toISOString(),chosen=pass;
   const refused=await this.change(state=>{
    const blocked=useBlocked(state.uses[key],input.trigger,now);
    if(blocked)return blocked;
    if(input.trigger!=='manual'){
     if(now-Date.parse(state.autoAt[connection.id]??'')<resetPassLimits.autoGapMs)return 'auto_cooldown';
     const today=state.audit.filter(entry=>entry.connectionId===connection.id&&entry.trigger!=='manual'&&entry.trigger!=='mode'&&entry.consumed!=='no'&&now-Date.parse(entry.at)<86400_000).length;
     if(today>=resetPassLimits.autoPerDay)return 'auto_daily_limit';
     state.autoAt[connection.id]=at;
    }
    state.uses[key]={at,requestId,trigger:input.trigger,state:'pending'};
    return null;
   });
   if(refused)return skip(refused);
   // 3. One request, never retried. The provider call only throws before anything is sent (a closed or changed connection).
   let result:PassUseResult;
   try{result=await this.options.models.useResetPass(connection.id,{passId:chosen.id,requestId},this.authority(40_000));}
   catch(error){result={outcome:'unavailable',consumed:'no',reason:error instanceof AppError?error.code:'not_sent'};}
   const detail=[result.reason,result.status?'HTTP '+result.status:'',result.cleared?.length?'초기화: '+result.cleared.join(', '):'',result.left!==undefined?'남은 횟수 '+result.left:''].filter(Boolean).join(' · ').slice(0,300);
   const label=passLabel(connection);
   await this.change(state=>{
    state.uses[key]={at,requestId,trigger:input.trigger,state:'done',outcome:result.outcome,consumed:result.consumed};
    state.audit.unshift({at,connectionId:connection.id,label,passId:chosen.id,kind:chosen.kind,trigger:input.trigger,by:input.by,outcome:result.outcome,consumed:result.consumed,requestId,...detail?{detail}:{}});
    state.audit.length=Math.min(state.audit.length,resetPassLimits.auditKeep);
   });
   // 4. The quota is read again so the balancer sees the refilled window; the smaller set of passes is not announced again.
   if(result.consumed!=='no'){
    await this.options.models.usage(connection.id,this.authority()).catch(()=>undefined);
    const after=(await this.options.models.connections().catch(()=>({items:[] as PassConnection[]}))).items.find(item=>item.id===connection.id);
    const left=readResetPasses(after?.account?.usage?.resetPasses);
    if(left?.support==='ok')await this.change(state=>{state.notified['have:'+connection.id+':'+signature(left,this.now())]=at;});
   }
   if(input.trigger!=='manual'){
    const why=input.trigger==='auto-on-exhausted'?'한도 소진':'만료 임박',kind=resetPassKindLabels[chosen.kind]+'권';
    const text=result.outcome==='reset'?'✅ '+label+': 초기화권을 자동으로 사용했습니다 ('+why+') — '+kind+(detail?' · '+detail:'')+'.'
     :'⚠️ '+label+': 초기화권 자동 사용('+why+')이 되지 않았습니다 — '+(resetPassOutcomeLabels[result.outcome]??result.outcome)+(detail?' ('+detail+')':'')+'. '
      +(result.consumed==='unknown'?'실제로 쓰였는지 확인하지 못했습니다. ':'초기화권은 쓰이지 않았습니다. ')+'자동으로 다시 시도하지 않습니다. 설정 › AI 프로바이더에서 한도를 새로고침해 확인하세요.';
    await this.tell('used:'+requestId+':'+at,text);
   }
   return {outcome:result.outcome,consumed:result.consumed,passId:chosen.id,...detail?{detail}:{}};
  });
 }
}

const invalid=(message:string)=>new AppError('invalid_input',message,422);
const modeWords:Record<string,ResetPassMode>={'auto-on-exhausted':'auto-on-exhausted',auto:'auto-on-exhausted','소진':'auto-on-exhausted','자동':'auto-on-exhausted','before-expiry':'before-expiry',expiry:'before-expiry','만료':'before-expiry','notify-only':'notify-only',notify:'notify-only','알림':'notify-only','알림만':'notify-only',ignore:'ignore','무시':'ignore'};
const parseMode=(input:unknown):ResetPassMode=>{const mode=modeWords[String(input).trim().toLowerCase()];if(!mode)throw invalid(resetPassModes.join(' | ')+' 가운데 하나여야 합니다.');return mode;};
/** Rows for agentos-settings.ts: `...resetPassSettingRows(this.deps.store)`. Owner only: an automatic mode spends the owner's passes. */
export function resetPassSettingRows(store:Store){
 return [{
  key:'agent.resetPassMode',group:'에이전트',
  description:'구독(Claude·ChatGPT)의 한도 초기화권을 어떻게 다룰지의 기본값. auto-on-exhausted: 계정 한도가 다 닳고 같은 프로바이더의 다른 구독으로 넘길 수 없으면 자동 사용. before-expiry: 만료가 가까우면(agent.resetPassExpiryMinutes, 기본 30분 전) 남은 한도와 관계없이 자동 사용. notify-only(기본): 쓰지 않고 한 번씩 알림. ignore: 알리지도 않음. 자동 모드 기본값은 그때 이미 연결돼 있던 계정에만 적용되고, 나중에 연결한 계정은 계정별 설정(agent.resetPassAccounts)에서 직접 켜야 합니다.',
  values:resetPassModes.join(' | '),who:'owner' as const,
  read:async()=>(await readResetPassSettings(store)).mode,parse:parseMode,
  write:async(value:unknown)=>{await writeResetPassSettings(store,{mode:parseMode(value)});},
 },{
  key:'agent.resetPassExpiryHours',group:'에이전트',
  description:'시간 단위 설정(옛 호환). agent.resetPassExpiryMinutes(분 단위)와 같은 값을 시간으로 보고 바꿉니다. 30분처럼 1시간 미만은 분 단위 설정으로 정하세요.',
  values:resetPassExpiryHours.min+' ~ '+resetPassExpiryHours.max+' (시간, 기본 '+resetPassExpiryHours.default+')',who:'owner' as const,
  read:async()=>(await readResetPassSettings(store)).expiryHours,
  parse:(input:unknown)=>{const hours=typeof input==='number'?input:Number(String(input).trim());if(!Number.isFinite(hours)||hours<resetPassExpiryHours.min||hours>resetPassExpiryHours.max)throw invalid(resetPassExpiryHours.min+'~'+resetPassExpiryHours.max+' 사이 숫자(시간)여야 합니다.');return Math.round(hours);},
  write:async(value:unknown)=>{await writeResetPassSettings(store,{expiryHours:Number(value)});},
 },{
  key:'agent.resetPassExpiryMinutes',group:'에이전트',
  description:'초기화권 만료가 이 시간(분) 안으로 다가오면 "만료 임박"으로 봅니다(알림, before-expiry 모드의 자동 사용). 기본 30분: 만료 30분 전에 자동으로 씁니다.',
  values:resetPassExpiryMinutes.min+' ~ '+resetPassExpiryMinutes.max+' (분, 기본 '+resetPassExpiryMinutes.default+')',who:'owner' as const,
  read:async()=>(await readResetPassSettings(store)).expiryMinutes,
  parse:(input:unknown)=>{const minutes=typeof input==='number'?input:Number(String(input).trim());if(!Number.isFinite(minutes)||minutes<resetPassExpiryMinutes.min||minutes>resetPassExpiryMinutes.max)throw invalid(resetPassExpiryMinutes.min+'~'+resetPassExpiryMinutes.max+' 사이 숫자(분)여야 합니다.');return Math.round(minutes);},
  write:async(value:unknown)=>{await writeResetPassSettings(store,{expiryMinutes:Number(value)});},
 },{
  key:'agent.resetPassAccounts',group:'에이전트',
  description:'계정(구독 연결)별 초기화권 모드. 기본값(agent.resetPassMode)을 덮어씁니다. null이면 그 계정은 다시 기본값을 따릅니다.',
  values:'{"<연결 id>": "'+resetPassModes.join('" | "')+'" | null, …}',who:'owner' as const,
  read:async()=>(await readResetPassSettings(store)).accounts,
  parse:(input:unknown)=>{
   let raw=input;
   if(typeof raw==='string'){try{raw=JSON.parse(raw) as unknown;}catch{throw invalid('{"<연결 id>": "notify-only"} 형태의 JSON이어야 합니다.');}}
   const entries=raw&&typeof raw==='object'&&!Array.isArray(raw)?Object.entries(raw):[];
   if(!entries.length)throw invalid('바꿀 계정과 모드를 주세요: {"<연결 id>": "auto-on-exhausted"}.');
   const out:Record<string,ResetPassMode|null>={};
   for(const [id,value] of entries){if(!z.uuid().safeParse(id).success)throw invalid('"'+id.slice(0,80)+'"은(는) 연결 id가 아닙니다.');out[id]=value===null?null:parseMode(value);}
   return out;
  },
  write:async(value:unknown)=>{await writeResetPassSettings(store,{accounts:value as Record<string,ResetPassMode|null>});},
 }];
}

/** The native agent's hook (native-failover.ts recover, native-agent.ts nextAttempt): a pass before a pay-per-use key, another model or giving up. */
export function installResetPasses(agent:{resetPasses:Pick<ResetPassService,'exhausted'>|undefined},service:ResetPassService){agent.resetPasses=service;}
