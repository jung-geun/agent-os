import {sameAstraRoute} from '@agent-os/contracts/openai-model-access';
import {findCatalogModel} from '@agent-os/contracts/model-catalog';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {confirmedSpentWindows,family,liveWindow as live,modelRefusalOf,needsPayment,payPerUse,quotaWindows as windows,rankAccounts,spentWindows,type Choice,type RouterConnection} from './native-model-router.ts';
import {quarantined,reauthenticationRequired} from './provider-health.ts';
import {accountFirstOf,firstLive,readAccountFirsts,writeAccountFirst,type AccountFirst,type AccountFirsts} from './account-first.ts';
import {rankDrain,type DrainWindow} from './account-drain-rank.ts';
import type {FirstChange} from '@agent-os/contracts/quota-control';
import type {RateLimitFacts} from '@agent-os/contracts/rate-limit';
import {classifyLimitText,classifyRateLimit,RateLimitBook,restKeys,restText,type LimitVerdict} from './rate-limits.ts';

export {retryAfterSeconds} from './rate-limits.ts';
/** What is known about a refused request; `facts` (packages/contracts/src/rate-limit.ts) wins over the text. */
export interface LimitReport {
 facts?:RateLimitFacts|undefined;message?:string|null|undefined;code?:string|null|undefined;model?:string|undefined;provider?:string|undefined;
 /** A sign-in, not a pay-per-use key. */login?:boolean|undefined;fallbackMs:number;
}
export interface LimitOutcome extends LimitVerdict {/** Until when it rests (now, when nothing rests), and how long that is. */restUntil:number;waitMs:number;/** One Korean line on the rest. */text:string}

/*
 * Account selection for runs over the accounts (subscriptions) of one provider.
 *
 * Default `drain`: use the allowance that needs to be spent fastest before reset (account-drain-rank.ts), without load
 * or rotation. The following factors apply only to the legacy `weighted` mode.
 *
 * Before: every run went to the account whose quota period ended soonest (rankAccounts), so the main run and all its sub-agents
 * piled onto one subscription until it hit its rate limit (429), while the other subscription idled. Now each account that can
 * serve the model gets a weight, and runs are spread in proportion to it:
 *
 *   w = manual × plan × headroom × urgency × health × load            (0 when the account cannot be used now)
 *
 *   manual    the owner's weight for the account, 0–10 (default 1; 0 = do not use it while another account can serve).
 *   plan      the subscription's size: "Max 20x" 20, "Max 5x"/"Team 5x" 5, Max without a multiplier 5, Pro/Plus/Team 1 …;
 *             unknown plans take the mean of the known ones of the family (1 when none is known).
 *   headroom  what is left of the quota windows, mostly the tightest one: 0.8·min(left) + 0.2·mean(left) over the live windows
 *             (5h, 7d and any per-model window); unknown usage counts as 0.5. plan × headroom ≈ the absolute quota left.
 *   urgency   1 + elapsed share of the longest window × what is left of it (1 … 2): quota that resets soon is spent first,
 *             because whatever is left at the reset is lost.
 *   health    1 / (1 + 0.5 × non-quota errors in the last 10 minutes) (at least 0.2), times a latency factor
 *             clamp((fastest first-token time of the family + 2 s) / (this account's + 2 s), 0.5, 1): an EWMA of
 *             first-token times; the 2 s slack keeps small differences from moving runs.
 *   load      1 / (1 + runs working on the account right now): the main run and its sub-agents do not pile onto one account.
 *
 * Two tiers (2026-12-13): subscriptions first, API keys after. Inside a provider the accounts are split into the subscription tier
 * (OAuth / imported logins, anything with a plan or quota windows) and the pay-per-use tier (API keys, and accounts the owner set
 * to "last"). While any subscription can serve, the API keys get weight 0 (blocked 'reserve'); they take runs only when every
 * subscription is out of quota, cooling, quarantined or set to 0 — and give them back as soon as a subscription window resets.
 * Within a tier the weights below decide.
 *
 *   plan      the owner's `capacity` for the account when set (models.accountOptions), else the plan multiplier below.
 *   urgency   uses the effective reset min(window reset, subscription end): when a subscription ends (models.accountOptions
 *             `endsAt`) before its 7-day window resets, what is left of that window is lost at the end date, so the account is
 *             spent first as the end approaches; after the end date it is blocked ('expired').
 *
 * Out of quota (a live window ≥ 98% or the provider refused the account), cooling down after a rate-limit error and quarantined after
 * a request found the connection (or the model on it) broken (provider-health.ts: a refused key, unreadable settings) all mean 0.
 * When every account is at 0, the one that recovers soonest is used and the run is told so.
 *
 * Choice: smooth weighted round-robin (nginx). It is deterministic (tests can check the exact order), it reaches the weights'
 * proportions within one cycle, and picks made at the same moment (several spawn_agent calls of one response) never collide the
 * way independent random draws can. Weights are recomputed at every pick, so the round-robin follows the quota as it moves.
 *
 * Sticky runs: an account is chosen when a run (main or sub-agent) starts, and the run keeps it for every later turn and for retries
 * after transient errors, so the provider's prompt cache keeps working. Only a quota or rate-limit error moves a running run to
 * another account (native-failover.ts), and it continues there with its transcript.
 * Conversation affinity (soft): a conversation's next run (or a resumed sub-agent) carries a long transcript the provider may still
 * have cached on the account its last run used, so that account is kept while it can serve and its weight is at least
 * `affinityRatio` of the best account's. A new sub-agent starts with an empty transcript and is always balanced.
 *
 * 먼저 쓰기 (account-first.ts, docs/quota-control.md): a sign-in the owner chose to be consumed first takes every new run before the
 * weights and the affinity above, while it can serve; a run that is working keeps its account. While the chosen one is blocked the
 * rules above apply unchanged, so nothing reaches a pay-per-use key that would not reach it without the choice.
 */

export const balancerModes=['drain','weighted','priority'] as const;
export type BalancerMode=typeof balancerModes[number];
export const manualRange={min:0,max:10,default:1} as const;
export const AccountOptions=z.object({
 /** Relative size of the subscription (Max 20x = 20, Pro = 1 …), replacing what the plan name says. */
 capacity:z.number().min(0.1).max(100).optional(),
 /** When the subscription itself ends (ISO time): its quota is spent before then and it is not used after. */
 endsAt:z.string().datetime({offset:true}).optional(),
 /** auto: by billing kind; last: defer this account without changing what it costs. */
 tier:z.enum(['auto','last']).optional(),
});
export type AccountOptions=z.infer<typeof AccountOptions>;
export const BalancerSettings=z.object({
 mode:z.enum(balancerModes).default('drain'),
 weights:z.record(z.string().min(1).max(100),z.number().min(manualRange.min).max(manualRange.max)).default({}),
 accounts:z.record(z.string().min(1).max(100),AccountOptions).default({}),
});
export type BalancerSettings=z.infer<typeof BalancerSettings>;
/** The settings with the sign-ins used first now (a file of their own, account-first.ts); absent when there is none. */
export type LiveBalancerSettings=BalancerSettings&{first?:AccountFirsts};
export const balancerFile='native-account-balancer.json';
// Old Control parses that entire file with a closed enum; never set its mode to drain.
export const drainModeFile='native-account-drain-mode.json';
const legacyMode=z.enum(['weighted','priority']);
const drainMarker=JSON.stringify('drain');
/** A conversation stays on its last account while that account's weight is at least this share of the best one's. */
export const affinityRatio=0.5;
// Main uses cacheRetention:'long' (native-agent.ts); Pi's Anthropic getCacheControl requests ttl:'1h'.
// For a short request or a provider without a configured TTL, use a conservative five minutes.
export const promptCacheWarmMs=(provider:string|undefined,short=false)=>provider==='anthropic'&&!short?3_600_000:300_000;

export type BlockReason='exhausted'|'cooling'|'manual'|'quarantined'|'expired'|'reserve'|'billing';
export type AccountTier='subscription'|'api';
export interface AccountWeight {
 connectionId:string;label?:string|undefined;
 /** 0 when blocked. */weight:number;
 /** Share of new runs it gets now, in % (0–100, the weights normalised). */share:number;
 blocked:BlockReason|null;
 /** When a blocked account can serve again (epoch ms), null when unknown. */recoverAt:number|null;
 factors:{manual:number;plan:number;headroom:number;urgency:number;health:number;load:number};
 /** Subscription tier (used first) or pay-per-use tier (API keys and accounts set to "last"). */
 tier:AccountTier;
 /** One line on why it weighs what it weighs (Korean, for /usages and the status bar). */
 why:string;
 /** What kind of rate limit holds it back, for which model and until when (rate-limits.ts restText). */limit?:string|undefined;
 /** Held back for seconds by a burst limit: a new sub-agent may still be given this model (its request waits for its turn). */brief?:true;
 /** The owner's 먼저 쓰기 account: it takes every new run while it is not blocked. */
 first?:true;
}
export interface AccountPick {
 connection:RouterConnection;accounts:AccountWeight[];mode:BalancerMode;
 reason:'sticky'|'first'|'affinity'|BalancerMode|'fallback'|'only';
 /** Set when every account was blocked: the soonest to recover was used. */
 allBlocked?:{recoverAt:number|null}|undefined;
}

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
type OverviewPlan={plan?:{name?:string;detail?:string;known?:boolean}};

// ---- the factors ----
const clamp=(value:number,min:number,max:number)=>Math.min(max,Math.max(min,value));
const latencySlackMs=2000;
/** The subscription's relative size from its plan or label, or null when it cannot tell. */
export function planMultiplier(connection:RouterConnection&OverviewPlan):number|null{
 const plan=connection.plan,usagePlan=(connection.account?.usage as {plan?:unknown}|undefined)?.plan;
 const text=[plan?.known===false?'':plan?.name,plan?.detail,typeof usagePlan==='string'?usagePlan:'',connection.label].filter(Boolean).join(' ');
 const times=/(\d{1,3})\s*x\b/i.exec(text)?.[1];
 if(times)return clamp(Number(times),1,100);
 if(/\bmax\b|ultra/i.test(text))return 5;
 if(/enterprise/i.test(text))return 5;
 if(/\bpro\b/i.test(text))return /chatgpt|codex|openai|gpt/i.test(text)?6:1;
 if(/\b(plus|team|business|free)\b/i.test(text))return 1;
 return null;
}
/**
 * Subscription or pay-per-use: an API-key login method (…api-key…, …apikey…, "key") or a label that says API is pay-per-use; a
 * plan, quota windows or an OAuth / imported login is a subscription. Unknown counts as pay-per-use (it is not known to be prepaid).
 */
export function accountTier(connection:RouterConnection&{methodId?:string},option?:AccountOptions):AccountTier{
 if(option?.tier==='last'&&!/^(anthropic|openai(?:-codex)?|google)$/.test(connection.providerId??''))return 'api';
 // An Ollama server is the owner's own machine or a flat plan, never pay-per-token: not a fallback behind the subscriptions.
 if(connection.providerId==='ollama'||connection.providerId==='ollama-cloud')return 'subscription';
 const method=(connection.methodId??'').toLowerCase();
 if(/api[-_]?key|apikey|(^|[-_])key($|[-_])|token-api/.test(method))return 'api';
 if(connection.plan?.known!==false&&(connection.plan?.name||connection.plan?.detail))return 'subscription';
 if(windows(connection).length)return 'subscription';
 if(/oauth|login|import|subscription|codex|claude-ai|setup-token|device/.test(method))return 'subscription';
 if(/\bapi\b/i.test(connection.label??''))return 'api';
 return 'api';
}
/** What is left of the windows (0–1), mostly the tightest one; null when the account reports none. */
export function headroom(connection:RouterConnection,now:number,model?:string):number|null{
 const list=windows(connection,model);
 if(!list.length)return null;
 const left=list.map(window=>live(window,now)?(100-window.usedPercent)/100:1);
 return clamp(0.8*Math.min(...left)+0.2*(left.reduce((sum,value)=>sum+value,0)/left.length),0,1);
}
/** 1 … 2: how close the longest window is to its reset, times what is left of it (quota left at a reset is lost). */
export function urgency(connection:RouterConnection,now:number,endsAt?:number,model?:string):number{
 const longest=windows(connection,model).filter(window=>window.resetsAt!==undefined&&window.resetsAt*1000>now).sort((a,b)=>b.seconds-a.seconds)[0];
 if(!longest)return 1;
 // Quota left when the window resets — or when the subscription ends, whichever comes first — is lost.
 const lostAt=endsAt!==undefined&&endsAt>now?Math.min(longest.resetsAt!*1000,endsAt):longest.resetsAt!*1000;
 const elapsed=clamp(1-(lostAt-now)/(longest.seconds*1000),0,1);
 return 1+elapsed*(100-longest.usedPercent)/100;
}
/** Why the account cannot serve now (and until when), or null. */
function block(connection:RouterConnection,now:number,cooling:ReadonlyMap<string,number>,model?:string):{reason:'exhausted'|'cooling'|'quarantined'|'billing';recoverAt:number|null}|null{
 // An API key without credit fails every request until the owner pays; resting 15 minutes and trying again only repeats it.
 if(needsPayment(connection))return {reason:'billing',recoverAt:null};
 const usage=connection.account?.usage;
 let reason:'exhausted'|'cooling'|'quarantined'|null=null,recoverAt:number|null=0;
 // A broken connection (or this model on it) is set aside until its quarantine ends or a request on it succeeds.
 if(quarantined(connection,model,now)){reason='quarantined';recoverAt=connection.health?.until?Date.parse(connection.health.until):null;}
 if(connection.account?.state==='rejected'||usage?.status==='rejected'){reason='quarantined';recoverAt=null;}
 const spent=spentWindows(connection,model,now);
 if(spent.length){
  reason='exhausted';
  if(recoverAt!==null)recoverAt=spent.some(window=>window.resetsAt===undefined)?null:Math.max(recoverAt,...spent.map(window=>window.resetsAt!*1000));
 }
 const cool=cooling.get(connection.id)??0;
 if(cool>now){reason??='cooling';if(recoverAt!==null)recoverAt=Math.max(recoverAt,cool);}
 return reason?{reason,recoverAt:recoverAt===0?null:recoverAt}:null;
}

export interface WeighOptions {
 now?:number;cooling?:ReadonlyMap<string,number>;
 /** Runs working on each account right now. */inflight?:ReadonlyMap<string,number>;
 /** The owner's weights (connection id → 0–10). */manual?:Readonly<Record<string,number>>;
 /** Non-quota errors in the last minutes and the first-token time (EWMA), per account. */
 health?:ReadonlyMap<string,{errors:number;ttftMs?:number|undefined}>;
 /** The model the accounts are weighed for: a quarantine of another model on an account does not block it. */
 model?:string|undefined;
 /** The owner's per-account options (capacity, subscription end, tier). */
 options?:Readonly<Record<string,AccountOptions>>;
 /** The account the owner uses first: a manual weight of 0 and the "last" tier do not hold it back (the newer, explicit choice wins). */
 first?:string|undefined;
}
/** The accounts of `requested`'s provider that offer its model, in connection order. */
export function candidatesOf(connections:readonly RouterConnection[],requested:Choice):RouterConnection[]{
 const own=connections.find(item=>item.id===requested.connectionId);
 if(!own)return [];
 return family(connections,own).filter(item=>sameAstraRoute(own,item,requested.model)&&(!requested.pinned||item.id===own.id)&&findCatalogModel(item.models,requested.model));
}
/** Each candidate's weight and share (see the formula at the top). */
export function accountWeights(candidates:readonly RouterConnection[],{now=Date.now(),cooling=new Map(),inflight=new Map(),manual={},health=new Map(),model,options={},first}:WeighOptions={}):AccountWeight[]{
 const plans=candidates.map(item=>options[item.id]?.capacity??planMultiplier(item as RouterConnection&OverviewPlan));
 const known=plans.filter((value):value is number=>value!==null);
 const meanPlan=known.length?known.reduce((sum,value)=>sum+value,0)/known.length:1;
 const latencies=candidates.map(item=>health.get(item.id)?.ttftMs).filter((value):value is number=>typeof value==='number'&&value>0).sort((a,b)=>a-b);
 const fastest=latencies[0];
 const rows=candidates.map((item,index):AccountWeight=>{
  const chosen=clamp(manual[item.id]??manualRange.default,manualRange.min,manualRange.max),manualWeight=item.id===first&&chosen<=0?manualRange.default:chosen;
  const seen=health.get(item.id),errors=seen?.errors??0,ttft=seen?.ttftMs;
  const option=options[item.id],endsAt=option?.endsAt?Date.parse(option.endsAt):undefined;
  const factors={
   manual:manualWeight,plan:plans[index]??meanPlan,headroom:headroom(item,now,model)??0.5,urgency:urgency(item,now,endsAt,model),
   health:Math.max(0.2,1/(1+0.5*errors))*(fastest&&ttft?clamp((fastest+latencySlackMs)/(ttft+latencySlackMs),0.5,1):1),
   load:1/(1+(inflight.get(item.id)??0)),
  };
  const expired=endsAt!==undefined&&endsAt<=now;
  const blocked=expired?{reason:'expired' as const,recoverAt:null}:block(item,now,cooling,model);
  const refusal=model?modelRefusalOf(item,model,now):undefined;
  const reason:BlockReason|null=blocked?.reason??(refusal?'quarantined':manualWeight<=0?'manual':null);
  const weight=reason?0:factors.manual*factors.plan*factors.headroom*factors.urgency*factors.health*factors.load;
  const tier=accountTier(item as RouterConnection&{methodId?:string},option);
  return {connectionId:item.id,...item.label?{label:item.label}:{},weight:Number.isFinite(weight)?Math.max(0,weight):0,share:0,blocked:reason,recoverAt:blocked?.recoverAt??(refusal?Date.parse(refusal.until):null),factors,tier,why:''};
 });
 if(rows.some(row=>row.tier==='subscription'&&row.weight>0&&options[row.connectionId]?.tier!=='last')){
  for(const row of rows)if(row.tier==='subscription'&&row.weight>0&&row.connectionId!==first&&options[row.connectionId]?.tier==='last'){row.weight=0;row.blocked='reserve';}
 }
 // Subscriptions first: while any subscription can serve, the pay-per-use tier waits.
 const prepaid=rows.filter(row=>row.tier==='subscription');
 const holdPaid=prepaid.some(row=>row.weight>0)||prepaid.some(row=>{
  const account=candidates.find(item=>item.id===row.connectionId)!;
  return /^(anthropic|openai(?:-codex)?|google)$/.test(account.providerId??'')&&!confirmedSpentWindows(account,model,now).length;
 });
 if(holdPaid)for(const row of rows)if(row.tier==='api'&&row.weight>0){row.weight=0;row.blocked='reserve';}
 const total=rows.reduce((sum,row)=>sum+row.weight,0);
 for(const row of rows){row.share=total>0?Math.round(row.weight/total*1000)/10:0;row.why=whyOf(row,now);}
 return rows;
}
/** One Korean line on the weight: the block, else the factor that stands out. */
export function whyOf(row:Omit<AccountWeight,'why'>,now:number):string{
 const until=row.recoverAt?' ('+kst(row.recoverAt)+'까지)':'';
 switch(row.blocked){
  case 'reserve':return row.tier==='api'?'API 키: 구독을 다 쓴 뒤에 사용':'다른 구독 계정 우선';
  case 'expired':return '구독 기간 끝남';
  case 'exhausted':return '한도 소진 → 쉼'+until;
  case 'cooling':return row.limit??'요청 한도 초과 → 잠시 쉼'+until;
  case 'quarantined':return '연결 문제 → 잠시 제외'+until;
  case 'manual':return '수동 가중치 0 → 사용 안 함';
  case 'billing':return '결제 필요 → 크레딧 충전 후 연결 시험 전까지 제외';
  default:break;
 }
 const f=row.factors,parts:string[]=[];
 if(row.tier==='api')parts.push('API 키 사용');
 if(f.headroom<0.15)parts.push('남은 한도 적음 → 아껴 씀');
 else if(f.urgency>=1.4)parts.push('곧 리셋·많이 남음 → 먼저 씀');
 if(f.plan>=5&&row.tier==='subscription')parts.push('큰 플랜('+Math.round(f.plan)+'x)');
 if(f.health<0.8)parts.push('최근 오류·느림');
 if(f.load<1)parts.push('진행 중 실행 있음');
 void now;
 return parts.join(' · ')||'남은 한도 비례';
}
/**
 * The blocked account to use when every one is blocked: the one that recovers soonest (unknown last); a quarantined one after the
 * accounts that are only out of quota or cooling (those work again by themselves), manual 0 only as a last resort.
 */
function soonest(rows:readonly AccountWeight[]):AccountWeight|undefined{
 const order=(row:AccountWeight)=>row.blocked==='manual'||row.blocked==='billing'?3:row.blocked==='quarantined'?2:row.recoverAt===null?1:0;
 return [...rows].sort((a,b)=>order(a)-order(b)||(a.recoverAt??0)-(b.recoverAt??0))[0];
}

/**
 * Smooth weighted round-robin: every entry gains its weight, the largest current value wins and gives back the total. Entries at 0
 * are reset so they do not hoard credit while blocked. Returns the chosen id, or null when every weight is 0.
 */
export function smoothPick(current:Map<string,number>,entries:readonly {id:string;weight:number}[]):string|null{
 let total=0,best:string|null=null,bestValue=-Infinity;
 for(const entry of entries){
  if(!(entry.weight>0)){current.set(entry.id,0);continue;}
  const value=(current.get(entry.id)??0)+entry.weight;
  current.set(entry.id,value);total+=entry.weight;
  if(value>bestValue){bestValue=value;best=entry.id;}
 }
 if(best!==null)current.set(best,bestValue-total);
 return best;
}

const kst=(at:number)=>new Date(at).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const errorWindowMs=10*60_000;

/** Whether 먼저 쓰기 can name this connection: a sign-in runs are balanced over (not a key, a local server or the text-only CLI). */
export const firstEligible=(connection:RouterConnection)=>!!connection.providerId&&connection.status==='configured'&&!payPerUse(connection)&&!['ollama','antigravity-cli'].includes(connection.providerId)
 &&accountTier(connection)!=='api';

/** The balancer of one NativeAgentService: settings, round-robin state, which run uses which account, recent errors and latency. */
export class AccountBalancer {
 readonly cooling:Map<string,number>;
 private readonly store:Store|undefined;
 private readonly now:()=>number;
 private cached:BalancerSettings|undefined;
 private loading:Promise<BalancerSettings>|undefined;
 private legacyMode: 'weighted'|'priority'|undefined;
 private firstCache:AccountFirsts={};
 private readonly rotation=new Map<string,Map<string,number>>();
 /** Run id → the account it works on. */
 private readonly assigned=new Map<string,string>();
 /** Conversation (session id) → the account its last run used (soft affinity), newest last, bounded. */
 private readonly affinity=new Map<string,{id:string;at:number;ttl:number}>();
 private readonly errors=new Map<string,number[]>();
 private readonly confirmed=new Map<string,number>();
 private readonly billingFailed=new Map<string,number>();
 private readonly latency=new Map<string,number>();
 /** What rests after a refused request, and the spacing after a burst. */
 readonly limits:RateLimitBook;
 constructor({store,cooling=new Map(),now=Date.now,settings,random}:{store?:Store|undefined;cooling?:Map<string,number>;now?:()=>number;settings?:Partial<BalancerSettings>;random?:()=>number}={}){
  this.store=store;this.cooling=cooling;this.now=now;this.limits=new RateLimitBook({store,cooling,now,random});
  if(settings)this.cached=BalancerSettings.parse(settings);
 }

 // ---- settings (agentos_settings: models.balancer, models.accountWeights) ----
 async settings():Promise<LiveBalancerSettings>{
  const [base,first]=await Promise.all([this.base(),this.firsts(),this.limits.sync()]);
  return Object.keys(first).length?{...base,first}:base;
 }
 /** 먼저 쓰기 per provider, read at every use (a change by another generation counts); the last known choices when the file cannot be read. */
 async firsts():Promise<AccountFirsts>{
  const now=this.now();
  if(this.store)this.firstCache=await readAccountFirsts(this.store,now).catch(()=>this.firstCache);
  return Object.fromEntries(Object.entries(this.firstCache).filter(([,entry])=>firstLive(entry,now)));
 }
 /** Uses `connection` first for its provider; refused for anything but a sign-in. `clearFirst` ends it. */
 async setFirst(connection:RouterConnection,change:FirstChange,by='owner'):Promise<AccountFirst>{
  if(!firstEligible(connection))throw invalid('구독으로 로그인된 계정만 먼저 쓸 수 있습니다 (API 키는 고를 수 없습니다).');
  const entry=accountFirstOf(connection,change,{now:this.now(),by});
  await this.saveFirst(connection.providerId!,entry);
  return entry;
 }
 async clearFirst(providerId:string):Promise<void>{await this.saveFirst(providerId,null);}
 private async saveFirst(providerId:string,entry:AccountFirst|null){
  if(this.store)this.firstCache=await writeAccountFirst(this.store,providerId,entry,this.now());
  else{const next:Record<string,AccountFirst>={...this.firstCache};if(entry)next[providerId]=entry;else delete next[providerId];this.firstCache=next;}
 }
 private async base():Promise<BalancerSettings>{
  if(this.cached)return this.cached;
  this.loading??=(async()=>{
   const [text,marker]=await Promise.all([this.store?.get(balancerFile).catch(()=>undefined),this.store?.get(drainModeFile).catch(()=>undefined)]);
   let value:BalancerSettings;
   try{
    value=BalancerSettings.parse(text?JSON.parse(text):{});
    const previous=legacyMode.safeParse(value.mode);
    if(previous.success)this.legacyMode=previous.data;
   }catch{value=BalancerSettings.parse({});}
   if(marker===drainMarker)value={...value,mode:'drain'};
   this.cached??=value;
   return this.cached;
  })();
  return this.loading;
 }
 /** Changes the mode and/or weights (a weight of null goes back to the default) and saves them. */
 async update(change:{mode?:BalancerMode;weights?:Record<string,number|null>;accounts?:Record<string,AccountOptions|null>}):Promise<BalancerSettings>{
  const current=await this.base(),weights={...current.weights},accounts={...current.accounts};
  for(const [id,value] of Object.entries(change.weights??{})){if(value===null||value===manualRange.default)delete weights[id];else weights[id]=value;}
  for(const [id,value] of Object.entries(change.accounts??{})){if(value===null||!Object.keys(value).length)delete accounts[id];else accounts[id]=AccountOptions.parse(value);}
  const next=BalancerSettings.parse({mode:change.mode??current.mode,weights,accounts});
  if(this.store){
   const mode=next.mode==='drain'?this.legacyMode:next.mode;
   await this.store.set(balancerFile,JSON.stringify({mode,weights:next.weights,accounts:next.accounts}));
   if(change.mode!==undefined||next.mode==='drain')await this.store.set(drainModeFile,next.mode==='drain'?drainMarker:JSON.stringify(null));
   this.legacyMode=mode;
  }
  this.cached=next;
  return next;
 }

 // ---- what runs report ----
 /** A finished model request (the `model.usage` record): its first-token time, and an error that was not about quota. */
 observe(usage:{connectionId:string;model?:string|undefined;ttftMs?:number|undefined;durationMs?:number|undefined;stopReason?:string|undefined;errorCode?:string|undefined}){
  if(typeof usage.ttftMs==='number'&&usage.ttftMs>0){const before=this.latency.get(usage.connectionId);this.latency.set(usage.connectionId,before===undefined?usage.ttftMs:before*0.7+usage.ttftMs*0.3);}
  if(usage.stopReason==='error'&&!/rate_limit|quota|billing/.test(usage.errorCode??''))this.failed(usage.connectionId);
  if(usage.stopReason&&!['error','aborted','unknown'].includes(usage.stopReason))this.limits.served(usage.connectionId,usage.model,this.now()-(usage.durationMs??0));
 }
 failed(connectionId:string){const at=this.now();this.errors.set(connectionId,[...(this.errors.get(connectionId)??[]).filter(time=>at-time<errorWindowMs),at].slice(-20));}
 /**
  * A refused request (429 and the like): classifies it and rests what it is about (rate-limits.ts): this model on this account after a
  * burst, one model family, or the whole account. `facts` is what the provider sent; without it the failure's text decides.
  * `fallbackMs` is how long a used-up allowance rests when nobody said when it resets.
  */
 limited(connectionId:string,{facts,message,code,model,provider,login,fallbackMs}:LimitReport):LimitOutcome{
  const now=this.now(),context={model,provider,login},verdict=facts?classifyRateLimit(facts,context):classifyLimitText(message,code,context,now);
  if(verdict.kind==='spend'&&login!==true)this.billingFailed.set(connectionId,now);
  const rest=this.limits.note(connectionId,verdict,{model,login:login===true,fallbackMs,ramp:facts?.errorCode==='ramp_limit_exceeded'});
  if(verdict.confirmed&&rest)this.confirmed.set(rest.key,Math.max(this.confirmed.get(rest.key)??0,verdict.until??now+fallbackMs));
  const until=rest?.until??now;
  return {...verdict,restUntil:until,waitMs:Math.max(0,until-now),text:rest?restText(rest,now):''};
 }
 /** `limited` for a failure without facts; returns until when it rests. */
 cool(connectionId:string,message:string|null|undefined,fallbackMs:number,model?:string,code?:string|null):number{
  return this.limited(connectionId,{message,code,model,fallbackMs}).restUntil;
 }
 clearCooling(connectionId:string){
  this.limits.clear(connectionId);
  for(const key of [...this.confirmed.keys()])if(key===connectionId||key.startsWith(connectionId+'/')||key.startsWith(connectionId+'#'))this.confirmed.delete(key);
 }
 /** Waits for this request's turn when requests to the model are being spaced after a burst (request-pacer.ts); call the result when it ended. */
 enter(connectionId:string,model:string,signal?:AbortSignal):Promise<()=>void>{return this.limits.pacer.enter(connectionId,model,signal);}
 /** Until when `model` on this account rests (0: it does not). Without a model: the longest rest of any of its models. */
 restingUntil(connectionId:string,model?:string):number{
  const now=this.now(),keys=model?restKeys(connectionId,model):[...this.cooling.keys()].filter(key=>key===connectionId||key.startsWith(connectionId+'/')||key.startsWith(connectionId+'#'));
  return Math.max(0,...keys.map(key=>this.cooling.get(key)??0).filter(until=>until>now));
 }
 /** Only a burst holds this model back here: a request may still be sent, it waits for its turn (`enter`). */
 burstOnly(connectionId:string,model:string):boolean{
  const rests=this.limits.live(connectionId,model);
  return rests.length>0&&rests.every(rest=>rest.kind==='burst')&&restKeys(connectionId,model).every(key=>(this.cooling.get(key)??0)<=this.now()||rests.some(rest=>rest.key===key));
 }
 /** `cooling` as one model sees it: per account, the longest of its account, family and model rests. */
 coolingFor(connections:readonly RouterConnection[],model:string|undefined):Map<string,number>{
  const out=new Map<string,number>();
  for(const item of connections){
   // A reading taken after the refusal that shows room (a bigger plan, a reset by the provider) is newer than what the refusal said.
   const own=this.limits.rests.get(item.id),usage=item.account?.usage,checked=Date.parse(usage?.checkedAt??'');
   const lifted=own?.kind==='window'&&checked>own.at+60_000&&windows(item,model).length>0&&usage?.status!=='rejected'&&!confirmedSpentWindows(item,model,this.now()).length;
   const until=lifted?Math.max(0,...(model?restKeys(item.id,model).slice(1):[]).map(key=>this.cooling.get(key)??0)):this.restingUntil(item.id,model);
   if(until>0)out.set(item.id,until);
  }
  return out;
 }
 billingBlocked(connection:RouterConnection):boolean{
  const lastOk=connection.activity?.lastOkAt;
  return needsPayment(connection)||payPerUse(connection)&&(this.billingFailed.get(connection.id)??-Infinity)>=(lastOk?Date.parse(lastOk):0);
 }
 quotaConfirmed(connection:RouterConnection,model:string):boolean{
  const now=this.now();
  return confirmedSpentWindows(connection,model,now).length>0||restKeys(connection.id,model).some(key=>(this.confirmed.get(key)??0)>now);
 }
 private health():Map<string,{errors:number;ttftMs?:number}>{
  const at=this.now(),out=new Map<string,{errors:number;ttftMs?:number}>();
  for(const id of new Set([...this.errors.keys(),...this.latency.keys()])){
   const errors=(this.errors.get(id)??[]).filter(time=>at-time<errorWindowMs).length,ttft=this.latency.get(id);
   out.set(id,{errors,...ttft!==undefined?{ttftMs:ttft}:{}});
  }
  return out;
 }
 private inflight(alive?:(runId:string)=>boolean,except?:string):Map<string,number>{
  const out=new Map<string,number>();
  for(const [runId,connectionId] of this.assigned){
   if(alive&&!alive(runId)){this.assigned.delete(runId);continue;}
   if(runId===except)continue;
   out.set(connectionId,(out.get(connectionId)??0)+1);
  }
  return out;
 }
 /** Forgets which account a run used (its end); runs that are gone are also dropped on their own when `alive` is given. */
 release(runId:string){this.assigned.delete(runId);}

 // ---- weights and the choice ----
 /** Every candidate account of `requested` with its weight and share right now, without choosing (/usages, settings). */
 async weigh(connections:readonly RouterConnection[],requested:Choice,options:{alive?:(runId:string)=>boolean;except?:string}={}):Promise<{mode:BalancerMode;accounts:AccountWeight[]}>{
  return this.weighWith(await this.settings(),connections,requested,options);
 }
 /** `weigh` with settings already read (synchronous, for /usages after `settings()` resolved). */
 weighWith(settings:LiveBalancerSettings,connections:readonly RouterConnection[],requested:Choice,{alive,except}:{alive?:(runId:string)=>boolean;except?:string}={}):{mode:BalancerMode;accounts:AccountWeight[]}{
  const own=connections.find(item=>item.id===requested.connectionId);
  let candidates=candidatesOf(connections,requested);
  const kind=(item:RouterConnection)=>accountTier(item,settings.accounts[item.id]);
  const route=requested.billingRoute??(own&&(own.methodId||kind(own)==='subscription')&&/^(anthropic|openai(?:-codex)?|google)$/.test(own.providerId??'')?(payPerUse(own)?'api':'subscription'):undefined);
  if(route)candidates=candidates.filter(item=>(settings.mode==='drain'?accountTier(item):kind(item))===route);
  const cooling=this.coolingFor(candidates,requested.model);
  const now=this.now(),chosen=own?.providerId?settings.first?.[own.providerId]:undefined;
  const first=chosen&&firstLive(chosen,now)&&candidates.some(item=>item.id===chosen.connectionId&&!payPerUse(item))?chosen.connectionId:undefined;
  // Its "last" option would hold the chosen account back behind the others.
  let options:Readonly<Record<string,AccountOptions>>=settings.accounts;
  if(first&&options[first]?.tier){const {tier:_tier,...rest}=options[first];options={...options,[first]:rest};}
  const inflight=this.inflight(alive,except); // also prunes assignments for runs that ended
  const accounts=settings.mode==='drain'?this.drainRows(candidates,settings,requested.model,cooling,now,first):
   accountWeights(candidates,{now,cooling,inflight,manual:settings.weights,health:this.health(),model:requested.model,options,first});
  for(const row of accounts){
   const item=candidates.find(item=>item.id===row.connectionId)!;
   const [resting]=this.limits.live(item.id,requested.model);
   if(row.blocked==='cooling'&&resting){row.limit=restText(resting,now);row.why=whyOf(row,now);if(resting.until-now<=60_000&&this.burstOnly(item.id,requested.model))row.brief=true;}
   // Another model of this account rests: said, but it holds nothing back here.
   else{const [aside]=this.limits.live(item.id).filter(rest=>rest.key!==item.id&&!restKeys(item.id,requested.model).includes(rest.key));if(aside)row.why+=' · '+restText(aside,now);}
   // Real connection activity supersedes the local fallback marker once a test/request succeeds.
   if(settings.mode!=='drain'&&row.tier==='api'&&this.billingBlocked(item)){row.blocked='billing';row.weight=0;row.share=0;row.why=whyOf(row,now);}
  }
  if(settings.mode==='priority'){
   // The order of the old router: the first usable account takes every new run.
   const soonestReset=rankAccounts(connections,requested,{now:this.now(),cooling:this.coolingFor(connections,requested.model)}).find(item=>accounts.find(row=>row.connectionId===item.id)?.blocked===null);
   for(const row of accounts)row.share=row.connectionId===soonestReset?.id?100:0;
  }
  const lead=accounts.find(row=>row.connectionId===first);
  if(lead){
   lead.first=true;
   const until=chosen!.until?kst(Date.parse(chosen!.until))+'까지':'끌 때까지';
   if(lead.blocked)lead.why='먼저 쓰기 대기 ('+until+') · '+lead.why;
   else for(const row of accounts){
    row.share=row===lead?100:0;
    if(row===lead)row.why='먼저 쓰기 ('+until+')';
    else if(!row.blocked)row.why='먼저 쓰기 계정을 다 쓴 뒤 사용';
   }
  }
  return {mode:settings.mode,accounts};
 }
 /** Adapt only quota and the existing availability rules, never load, plan size or latency. */
 private drainRows(candidates:readonly RouterConnection[],settings:LiveBalancerSettings,model:string,cooling:ReadonlyMap<string,number>,now:number,first:string|undefined):AccountWeight[]{
  const rows=candidates.map(item=>{
   const option=settings.accounts[item.id],endsAt=option?.endsAt?Date.parse(option.endsAt):undefined;
   const tier=accountTier(item),paid=tier==='api';
   const priority=settings.weights[item.id]??manualRange.default;
   const refusal=modelRefusalOf(item,model,now);
   const unavailable=endsAt!==undefined&&endsAt<=now?{reason:'expired' as const,recoverAt:null}:
    this.billingBlocked(item)?{reason:'billing' as const,recoverAt:null}:
    reauthenticationRequired(item)?{reason:'quarantined' as const,recoverAt:null}:
    block(item,now,cooling,model)??(refusal?{reason:'quarantined' as const,recoverAt:Date.parse(refusal.until)}:null);
   const blocked=unavailable?.reason??(reauthenticationRequired(item)?'quarantined':null);
   const recoverAt=unavailable?.recoverAt??null;
   const row:AccountWeight={connectionId:item.id,...item.label?{label:item.label}:{},weight:blocked?0:1,share:0,blocked,recoverAt,
    factors:{manual:priority,plan:1,headroom:1,urgency:1,health:1,load:1},tier,why:''};
   const usage=item.account?.usage;
   const reported=!usage?.status||usage.status==='ok'?windows(item,model).filter(window=>live(window,now)):[];
   const asWindow=(seconds:number):DrainWindow|undefined=>{
    const matching=reported.filter(window=>Math.abs(window.seconds-seconds)<=seconds*0.05);
    // Where both a shared and a model-family limit apply, rank on the tighter allowance.
    const window=matching.sort((a,b)=>b.usedPercent-a.usedPercent)[0];
    if(!window)return undefined;
    return {usedPercent:window.usedPercent,durationMs:window.seconds*1000,...window.resetsAt!==undefined?{resetAt:window.resetsAt*1000}:{}};
   };
   const primary=asWindow(18000),weekly=asWindow(604800);
   return {row,item,blocked:blocked!==null,recoverAt:endsAt!==undefined&&recoverAt!==null&&endsAt<=recoverAt?null:recoverAt,paid,
    priority:item.id===first&&priority===0?manualRange.default:priority,reserve:option?.tier==='last'&&item.id!==first,
    ...primary?{primary}:{},...weekly?{weekly}:{},...endsAt!==undefined?{endsAt}:{}};
  });
  // Retain the existing paid-fallback guard wherever the provider mixes billing kinds.
  const holdPaid=rows.some(({paid,blocked,item})=>!paid&&(!blocked||
   /^(anthropic|openai(?:-codex)?|google)$/.test(item.providerId??'')&&!confirmedSpentWindows(item,model,now).length));
  if(holdPaid)for(const candidate of rows)if(candidate.paid&&!candidate.blocked){
   candidate.blocked=true;candidate.row.blocked='reserve';candidate.row.weight=0;
  }
  return rankDrain(rows,now).map(({account:{row,recoverAt},why},index)=>{
   row.recoverAt=recoverAt;
   row.why=row.blocked?whyOf(row,now):why;
   // Internal preferred-account signal for existing callers; drain shares are not exposed in /usages.
   row.share=index===0&&!row.blocked?100:0;
   return row;
  });
 }
 /**
  * The account for a run of `requested` (null when no account offers the model). `sticky` (the account the run already uses) is
  * kept while it can serve; `runId` records the choice (`alive` tells which runs still work).
  */
 async pick(connections:readonly RouterConnection[],requested:Choice,{sticky,runId,alive,session,shortCache}:{sticky?:string|undefined;runId?:string|undefined;alive?:(runId:string)=>boolean;/** The conversation, for soft affinity. */session?:string|undefined;shortCache?:boolean}={}):Promise<AccountPick|null>{
  const {mode,accounts}=await this.weigh(connections,requested,{...alive?{alive}:{},...runId?{except:runId}:{}});
  const byId=(id:string|undefined)=>id===undefined?undefined:connections.find(item=>item.id===id);
  const done=(id:string,reason:AccountPick['reason'],allBlocked?:AccountPick['allBlocked']):AccountPick|null=>{
   const connection=byId(id);
   if(!connection)return null;
   if(runId)this.assigned.set(runId,id);
   if(session&&!allBlocked){this.affinity.delete(session);this.affinity.set(session,{id,at:this.now(),ttl:promptCacheWarmMs(connection.providerId,shortCache)});if(this.affinity.size>1000)this.affinity.delete(this.affinity.keys().next().value!);}
   return {connection,accounts,mode,reason,...allBlocked?{allBlocked}:{}};
  };
  if(!accounts.length)return null;
  const pool=accounts.filter(row=>row.blocked!=='billing'&&row.blocked!=='reserve'&&(mode!=='drain'||row.blocked!=='expired')&&!reauthenticationRequired(byId(row.connectionId)));
  if(!pool.length)return null;
  const open=pool.filter(row=>row.blocked===null&&row.weight>0);
  sticky??=mode==='drain'&&runId?this.assigned.get(runId):undefined;
  if(sticky&&open.some(row=>row.connectionId===sticky))return done(sticky,'sticky');
  const lead=open.find(row=>row.first);
  if(lead)return done(lead.connectionId,'first');
  const last=session?this.affinity.get(session):undefined,kept=open.find(row=>row.connectionId===last?.id);
  if(kept&&last&&mode==='drain'&&this.now()-last.at<last.ttl&&
   (kept.factors.manual>0||!open.some(row=>row.tier===kept.tier&&row.factors.manual>0)))return done(kept.connectionId,'affinity');
  if(kept&&mode==='weighted'&&kept.weight>=affinityRatio*Math.max(...open.map(row=>row.weight)))return done(kept.connectionId,'affinity');
  if(!open.length){
   const fallback=mode==='drain'?pool[0]!:soonest(pool)!;
   return done(fallback.connectionId,pool.length===1?'only':'fallback',{recoverAt:fallback.recoverAt});
  }
  if(pool.length===1)return done(open[0]!.connectionId,'only');
  if(mode==='drain')return done(open[0]!.connectionId,'drain');
  if(mode==='priority'){
   const first=rankAccounts(connections,requested,{now:this.now(),cooling:this.coolingFor(connections,requested.model)}).find(item=>open.some(row=>row.connectionId===item.id));
   return done((first?.id??open[0]!.connectionId),'priority');
  }
  const key=pool.map(row=>row.connectionId).sort().join(',');
  let state=this.rotation.get(key);
  if(!state){state=new Map();this.rotation.set(key,state);}
  const chosen=smoothPick(state,pool.map(row=>({id:row.connectionId,weight:row.weight})))??open[0]!.connectionId;
  return done(chosen,'weighted');
 }
 /** Refresh the warm timestamp at a real model response, including a long run's later tool turns. */
 used(runId:string,session:string,connectionId:string){
  const last=this.affinity.get(session);
  if(last?.id===connectionId&&this.assigned.get(runId)===connectionId){
   this.affinity.delete(session);this.affinity.set(session,{...last,at:this.now()});
  }
 }
 /** Another account of `requested`'s provider that can serve it now (best weight first), other than `except`; null when none. */
 async other(connections:readonly RouterConnection[],requested:Choice,except:string|undefined):Promise<RouterConnection|null>{
  const {mode,accounts}=await this.weigh(connections,requested);
  const open=accounts.filter(row=>row.blocked===null&&row.weight>0&&row.connectionId!==except),lead=open.find(row=>row.first);
  if(lead)return connections.find(item=>item.id===lead.connectionId)??null;
  if(mode==='priority')return rankAccounts(connections,requested,{now:this.now(),cooling:this.coolingFor(connections,requested.model)}).find(item=>open.some(row=>row.connectionId===item.id))??null;
  const best=mode==='drain'?open[0]:open.sort((a,b)=>b.weight-a.weight)[0];
  return best?connections.find(item=>item.id===best.connectionId)??null:null;
 }
 /**
  * The account for a request that names its connection itself instead of asking `pick` (titles, summaries, the goal evaluator): the
  * 먼저 쓰기 account while it can serve the model, else the one it names. It is not counted as a run.
  */
 async firstFor(connections:readonly RouterConnection[],requested:Choice):Promise<string>{
  const settings=await this.settings();
  if(!settings.first)return requested.connectionId;
  return this.weighWith(settings,connections,requested).accounts.find(row=>row.first&&row.blocked===null&&row.weight>0)?.connectionId??requested.connectionId;
 }
 /** Whether some account offering `requested`'s model can serve it now. */
 async servable(connections:readonly RouterConnection[],requested:Choice):Promise<boolean>{
  return (await this.weigh(connections,requested)).accounts.some(row=>row.blocked===null&&row.weight>0);
 }
 /** Why no account is left, for the failure message: "다른 계정 없음" or "계정 N개 모두 소진·대기 (가장 빠른 복구 …)". */
 async exhaustedNote(connections:readonly RouterConnection[],requested:Choice):Promise<string>{
  const {accounts}=await this.weigh(connections,requested);
  const soon=accounts.map(row=>row.recoverAt).filter((value):value is number=>value!==null).sort((a,b)=>a-b)[0];
  const when=soon?' (가장 빠른 복구 '+kst(soon)+' KST)':'';
  return accounts.length<=1?'이 프로바이더에 전환할 다른 계정이 없습니다'+when+'.':'이 프로바이더의 계정 '+accounts.length+'개 중 지금 전환할 수 있는 계정이 없습니다'+when+'.';
 }
}

/** The run's notice when every account was blocked and the soonest to recover was used. */
export function allBlockedNotice(pick:AccountPick):string|null{
 if(!pick.allBlocked)return null;
 const label=pick.connection.label??pick.connection.id.slice(0,8),at=pick.allBlocked.recoverAt;
 const reason=pick.accounts.find(row=>row.connectionId===pick.connection.id)?.why;
 return '⚠️ 현재 바로 사용할 계정이 없어 '+label+'(으)로 시도합니다'+(reason?' · '+reason:'')+(at?' · 복구 예정 '+kst(at)+' KST':'');
}

// ---- agentos_settings rows (agentos-settings.ts) ----
type ConnectionsDep={connections():Promise<{items:{id:string;label?:string;status:string}[]}>};
const invalid=(message:string)=>new AppError('invalid_input',message,422);
/** `models.balancer` (drain | weighted | priority) and `models.accountWeights` (0–10 per account; null = default 1). */
export function balancerSettingRows(balancer:BalancerSettingsHost,models:ConnectionsDep){
 const configured=async()=>(await models.connections()).items.filter(item=>item.status==='configured');
 return [
  {key:'models.balancer',group:'모델 계정 분산',description:'같은 프로바이더의 계정을 고르는 방식. drain(기본)은 초기화 전에 더 빨리 써야 하는 구독 계정부터 씁니다. weighted는 플랜·남은 한도·오류·진행 중 실행 수를 반영해 나눕니다. priority는 한도가 먼저 초기화되는 계정부터 씁니다.',
   values:balancerModes.join(' | '),who:'manager' as const,
   defaultValue:()=>BalancerSettings.shape.mode.parse(undefined),
   read:async()=>(await balancer.settings()).mode,
   parse:(input:unknown)=>{const result=BalancerSettings.shape.mode.safeParse(typeof input==='string'?input.trim().toLowerCase():null);if(!result.success)throw invalid('drain, weighted 또는 priority여야 합니다.');return result.data;},
   write:async(value:unknown)=>{await balancer.update({mode:value as BalancerMode});}},
  {key:'models.accountWeights',group:'모델 계정 분산',description:'계정별 수동 가중치(0~10, 기본 1). 0이면 다른 계정이 있는 한 쓰지 않습니다. 키는 연결 id나 계정 라벨·이메일 일부, null은 기본값으로 되돌립니다. 지정하지 않은 계정은 그대로 둡니다.',
   values:'{"<연결 id 또는 라벨·이메일>": 0~10 | null, …}',who:'manager' as const,
   read:async()=>{const weights=(await balancer.settings()).weights;return (await configured()).map(item=>({connectionId:item.id,label:item.label??null,weight:weights[item.id]??manualRange.default}));},
   parse:async(input:unknown)=>{
    let raw=input;
    if(typeof raw==='string'){try{raw=JSON.parse(raw) as unknown;}catch{throw invalid('{"<연결 id>": 0~10} 형태의 JSON이어야 합니다.');}}
    const entries:[string,unknown][]=Array.isArray(raw)?raw.map(item=>{const row=item as {connectionId?:unknown;label?:unknown;weight?:unknown};return [String(row.connectionId??row.label??''),row.weight];}):raw&&typeof raw==='object'?Object.entries(raw):[];
    if(!entries.length)throw invalid('바꿀 계정과 가중치를 주세요: {"<연결 id 또는 라벨>": 0~10}.');
    const items=await configured(),out:Record<string,number|null>={};
    for(const [key,value] of entries){
     const text=key.trim().toLowerCase(),matches=items.filter(item=>item.id===key||item.id.toLowerCase()===text||(!!text&&(item.label??'').toLowerCase().includes(text)));
     if(matches.length!==1)throw invalid(matches.length?'"'+key.slice(0,80)+'"에 맞는 계정이 여러 개입니다. 연결 id로 지정하세요.':'"'+key.slice(0,80)+'"에 맞는 로그인된 계정이 없습니다.');
     if(value===null){out[matches[0]!.id]=null;continue;}
     const number=typeof value==='string'?Number(value):value;
     if(typeof number!=='number'||!Number.isFinite(number)||number<manualRange.min||number>manualRange.max)throw invalid('가중치는 '+manualRange.min+'~'+manualRange.max+' 사이 숫자(또는 null)여야 합니다.');
     out[matches[0]!.id]=number;
    }
    return out;
   },
   write:async(value:unknown)=>{await balancer.update({weights:value as Record<string,number|null>});}},
  {key:'models.accountOptions',group:'모델 계정 분산',description:'계정별 분산 옵션. capacity: 구독의 상대 크기(Max 20x=20, Pro=1 — 플랜 이름 대신 씀), endsAt: 구독이 끝나는 시각(ISO, 그 전에 남은 한도를 먼저 쓰고 지나면 쓰지 않음), tier: auto(구독 먼저·API 키 나중) | last(다른 구독 계정 우선). null이면 그 계정의 옵션을 지웁니다.',
   values:'{"<연결 id 또는 라벨·이메일>": {"capacity"?: 0.1~100, "endsAt"?: ISO 시각, "tier"?: "auto"|"last"} | null, …}',who:'manager' as const,
   read:async()=>{const accounts=(await balancer.settings()).accounts;return (await configured()).map(item=>({connectionId:item.id,label:item.label??null,...accounts[item.id]??{}}));},
   parse:async(input:unknown)=>{
    let raw=input;
    if(typeof raw==='string'){try{raw=JSON.parse(raw) as unknown;}catch{throw invalid('{"<연결 id>": {"capacity": 20}} 형태의 JSON이어야 합니다.');}}
    const entries:[string,unknown][]=raw&&typeof raw==='object'&&!Array.isArray(raw)?Object.entries(raw):[];
    if(!entries.length)throw invalid('바꿀 계정과 옵션을 주세요: {"<연결 id 또는 라벨>": {"capacity": 20, "endsAt": "2026-12-20T00:00:00+09:00"}}.');
    const items=await configured(),out:Record<string,AccountOptions|null>={};
    for(const [key,value] of entries){
     const text=key.trim().toLowerCase(),matches=items.filter(item=>item.id===key||item.id.toLowerCase()===text||(!!text&&(item.label??'').toLowerCase().includes(text)));
     if(matches.length!==1)throw invalid(matches.length?'"'+key.slice(0,80)+'"에 맞는 계정이 여러 개입니다. 연결 id로 지정하세요.':'"'+key.slice(0,80)+'"에 맞는 로그인된 계정이 없습니다.');
     if(value===null){out[matches[0]!.id]=null;continue;}
     const parsed=AccountOptions.strict().safeParse(value);
     if(!parsed.success)throw invalid('옵션은 capacity(0.1~100), endsAt(오프셋 있는 ISO 시각), tier(auto|last)만 쓸 수 있습니다.');
     out[matches[0]!.id]=parsed.data;
    }
    return out;
   },
   write:async(value:unknown)=>{await balancer.update({accounts:value as Record<string,AccountOptions|null>});}},
 ];
}
export type BalancerSettingsHost=Pick<AccountBalancer,'settings'|'update'>;
