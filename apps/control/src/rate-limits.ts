import {z} from 'zod';
import {RateLimitKind,type RateLimitFacts} from '@agent-os/contracts/rate-limit';
import {modelLabel} from '@agent-os/contracts/native-run-status';
import {billingFailureCode,isFable,quotaFamily} from './native-model-router.ts';
import {RequestPacer} from './request-pacer.ts';

/*
 * Provider rate limits (docs/rate-limits.md): what a 429 means, and how long what rests. request-pacer.ts spaces requests after a burst.
 *
 * A 429 is not one thing. The class comes from what the provider sent (RateLimitFacts: codes, headers, times), and only when there
 * are no facts (an older worker, the Antigravity CLI, a fake) from the fixed words of the failure text. Nothing here knows a number the
 * providers do not publish: every wait is the provider's own, or a short one of ours that grows while the limit goes on.
 *
 *   class     rests                                     how long
 *   burst     this model on this account                 the provider's wait exactly, else 2 s doubling to 60 s with jitter
 *   model     the model's family on this account         until the reported reset, else the caller's fallback
 *   window    the account                                until the reported reset, else the caller's fallback
 *   team      the account                                as window; the text says the team shares it
 *   spend     a key: the account; a sign-in: this model  the caller's fallback; the request is not retried there
 *   overload  nothing (a transient failure)              -
 *   unknown   this model on this account                 the provider's wait, else 30 s doubling to 15 min
 *
 * The rests are kept in `native-rate-limits.json`, so the two generations of a zero-downtime update (docs/live-upgrade.md) and a
 * restarted Control know them. A generation that does not know the file ignores it; a row this one cannot read is skipped.
 */

export interface LimitVerdict {
 kind:RateLimitKind;
 /** The model family a `model` limit is about. */family?:string|undefined;
 /** When the provider says it can serve again (epoch ms). */until?:number|undefined;
 /** The provider itself said that an allowance is used up: only then may a permitted pay-per-use key stand in. */confirmed:boolean;
}
export interface LimitContext {/** Provider id of the connection. */provider?:string|undefined;/** A sign-in, not a pay-per-use key. */login?:boolean|undefined;model?:string|undefined}

/** A wait up to this long can be a burst's; a longer one without any other sign is not called that. */
export const burstWaitLimitMs=5*60_000;
const spendCodes=new Set(['enforced_spend_limit_reached','billing_hard_limit_reached','usage_not_included']);
const burstCodes=new Set(['ramp_limit_exceeded','rate_limit_exceeded','RATE_LIMIT_EXCEEDED']);
/** A reset header: epoch seconds or an RFC 3339 time. */
function instant(value:string|undefined):number|undefined{
 if(!value)return undefined;
 const number=Number(value),at=Number.isFinite(number)?number*1000:Date.parse(value);
 return Number.isFinite(at)&&at>0?at:undefined;
}
const portion=(value:string|undefined)=>{const number=Number(value);return value&&Number.isFinite(number)?number:0;};
const known=<T,>(value:T|undefined):value is T=>value!==undefined;
const modelScope=(model:string)=>quotaFamily(model)??model.toLowerCase();

/** The class of a refusal, from its facts (docs/rate-limits.md has the source of each rule). */
export function classifyRateLimit(facts:RateLimitFacts,context:LimitContext={}):LimitVerdict{
 const {headers,errorCode='',errorType=''}=facts,wait=facts.retryAfterMs??Math.max(0,(facts.resetsAt??facts.at)-facts.at);
 const after=facts.retryAfterMs===undefined?undefined:facts.at+facts.retryAfterMs;
 const verdict=(kind:RateLimitKind,{confirmed=false,family,until=after??facts.resetsAt}:{confirmed?:boolean;family?:string|undefined;until?:number|undefined}={}):LimitVerdict=>({kind,confirmed,...family?{family}:{},...until!==undefined?{until}:{}});
 if(facts.status===529||errorType==='overloaded_error')return verdict('overload');
 if(spendCodes.has(errorCode)||billingFailureCode(errorCode)||billingFailureCode(errorType))return verdict('spend');
 if(errorCode==='ramp_limit_exceeded')return verdict('burst');
 // Google names the period of the quota that was hit.
 if(facts.period==='day')return verdict('model',context.model?{family:modelScope(context.model)}:{});
 if(facts.period==='minute'||burstCodes.has(errorCode))return verdict('burst');

 // Claude sign-ins: a plan's own limit carries the unified quota headers, a short throttle does not (code.claude.com/docs/en/errors).
 const unified=(name:string)=>headers['anthropic-ratelimit-unified-'+name];
 if(Object.keys(headers).some(name=>name.startsWith('anthropic-ratelimit-unified-'))){
  const claim=unified('representative-claim')??'',status=unified('status')??'';
  const full=['5h','7d'].filter(name=>portion(unified(name+'-utilization'))>=1);
  if(!status.startsWith('allowed')&&(status==='rejected'||claim||full.length)){
   const window=/five|5h/i.test(claim)?'5h':/seven|7d|week/i.test(claim)?'7d':full.at(-1);
   const until=instant(unified('reset'))??(window?instant(unified(window+'-reset')):undefined)??facts.resetsAt??after;
   const family=quotaFamily(claim);
   if(family)return verdict('model',{confirmed:true,family,until});
   if(/overage|credit|spend/i.test(claim))return verdict('spend',{until});
   if(facts.hint==='team'||/team|org|group|shared/i.test(claim))return verdict('team',{confirmed:true,until});
   return verdict('window',{confirmed:true,until});
  }
  return verdict('burst');
 }
 // ChatGPT sign-ins: the body names the reset; the headers name the window that is full.
 if(errorCode==='usage_limit_reached'||errorType==='usage_limit_reached'){
  const full=['primary','secondary'].filter(name=>portion(headers['x-codex-'+name+'-used-percent'])>=100).map(name=>instant(headers['x-codex-'+name+'-reset-at'])).filter(known);
  return verdict('window',{confirmed:true,until:facts.resetsAt??(full.length?Math.max(...full):after)});
 }
 if(facts.hint==='team')return verdict('team',{confirmed:true});
 if(facts.hint==='spend')return verdict('spend');
 if(context.provider==='anthropic'&&context.login&&facts.headersSeen&&wait<=burstWaitLimitMs)return verdict('burst');
 // A per-minute bucket that is empty; its own reset stands in for a missing retry-after.
 const empty=Object.entries(headers).filter(([name,value])=>/^(?:anthropic-(?:ratelimit|priority|fast)|x-ratelimit)-/.test(name)&&name.includes('remaining')&&value==='0').map(([name])=>instant(headers[name.replace('remaining','reset')])).filter(known);
 const until=after??(empty.length?Math.max(...empty):undefined);
 if(empty.length&&until!==undefined&&until-facts.at<=burstWaitLimitMs)return verdict('burst',{until});
 if(facts.hint==='throttle'&&wait<=burstWaitLimitMs||facts.retryAfterMs!==undefined&&wait<=burstWaitLimitMs)return verdict('burst');
 return verdict('unknown');
}

/** Seconds a rate-limit error asks to wait ("retry after 4021s", "Retry-After: 30", "4021초 뒤"), or null. */
export function retryAfterSeconds(message:string|null|undefined):number|null{
 const text=message??'';
 const found=/retry[ _-]?after:?\s*(\d{1,7})\s*s?\b/i.exec(text)?.[1]??/(\d{1,7})\s*초\s*뒤/.exec(text)?.[1];
 return found===undefined?null:Number(found);
}
/** The class of a refusal that came without facts, from the fixed words of its text and its code. */
export function classifyLimitText(message:string|null|undefined,code:string|null|undefined,context:LimitContext,now:number):LimitVerdict{
 const text=message??'',seconds=retryAfterSeconds(text),until=seconds===null?{}:{until:now+seconds*1000};
 if(billingFailureCode(code)||/\[provider_billing ·|\b402\b|credit balance|insufficient[_ ](?:quota|credit)|spend(?:ing)? limit/i.test(text))return {kind:'spend',confirmed:false,...until};
 if(code==='provider_overloaded'||/\boverloaded\b|\b529\b/i.test(text))return {kind:'overload',confirmed:false,...until};
 const shared=/all models|shared (?:quota|limit)|(?:five.hour|5.hour) (?:quota|limit)/i.test(text);
 // A generic limit met with Fable is not evidence that the shared Claude quota is spent.
 const family=context.model&&isFable(context.model)&&!shared?'fable':/\b(opus|sonnet) (?:weekly )?(?:quota|usage limit|limit)\b/i.exec(text)?.[1]?.toLowerCase();
 const confirmed=code==='usage_limit_reached'||/\busage_limit_reached\b|\b(?:weekly|session|subscription|fable) (?:quota|usage limit) (?:exceeded|reached|exhausted)\b|you(?:'ve| have) (?:hit|reached) your (?:usage )?limit/i.test(text);
 // "quota or rate limit exhausted" (Gemini) says neither.
 const spent=confirmed||!/quota or rate limit/i.test(text)&&(/\busage limit\b/i.test(text)||/\bquota (?:is )?(?:exceeded|reached|exhausted)\b/i.test(text));
 if(spent)return {kind:family?'model':'window',...family?{family}:{},confirmed,...until};
 if(seconds!==null&&seconds*1000<=burstWaitLimitMs)return {kind:'burst',confirmed:false,...until};
 return {kind:'unknown',...family?{family}:{},confirmed:false,...until};
}

// ---- what rests, and until when ----
export const rateLimitFile='native-rate-limits.json';
const Rest=z.looseObject({
 key:z.string().min(1).max(500),connectionId:z.string().min(1).max(200),
 // A class a newer generation added is still a rest; its scope is in the key.
 kind:RateLimitKind.catch('unknown'),
 model:z.string().max(256).optional(),family:z.string().max(256).optional(),
 at:z.number().finite().nonnegative(),until:z.number().finite().nonnegative(),
 /** How many times in a row the limit was met. */strikes:z.number().int().min(1).max(1000).catch(1),confirmed:z.boolean().catch(false),
});
export type Rest=z.infer<typeof Rest>;
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
const maxRests=300,maxRestMs=32*86400_000;
/** The rests of the stored text that can be read and are not over; anything else (another format, damage) counts as none. */
export function readRests(text:string|undefined,now:number):Map<string,Rest>{
 const out=new Map<string,Rest>();
 let rows:unknown;
 try{rows=(JSON.parse(text??'null') as {rests?:unknown}|null)?.rests;}catch{return out;}
 for(const row of Array.isArray(rows)?rows.slice(0,maxRests):[]){
  const parsed=Rest.safeParse(row);
  if(parsed.success&&parsed.data.until>now&&parsed.data.until<=now+maxRestMs&&parsed.data.key.startsWith(parsed.data.connectionId))out.set(parsed.data.key,parsed.data);
 }
 return out;
}

/** The names a rest that covers `model` on this account can have: the account, `<account>/<family>`, `<account>#<model>`. */
export function restKeys(connectionId:string,model?:string):string[]{
 return [connectionId,...model?[connectionId+'/'+modelScope(model),connectionId+'#'+model.toLowerCase()]:[]];
}
const ofAccount=(key:string,connectionId:string)=>key===connectionId||key.startsWith(connectionId+'/')||key.startsWith(connectionId+'#');
const burstBaseMs=2000,burstMaxMs=60_000,unknownBaseMs=30_000,unknownMaxMs=15*60_000,forgetStrikesMs=10*60_000;

export class RateLimitBook {
 readonly rests=new Map<string,Rest>();
 readonly pacer:RequestPacer;
 private readonly strikes=new Map<string,{count:number;until:number}>();
 /** Rests this generation knows from the file: one that is gone there was lifted by the other generation. */
 private readonly stored=new Set<string>();
 private syncedAt:number|undefined;
 private writing:Promise<void>=Promise.resolve();
 /** `cooling` is the plain view of the rests (name → until) other readers use; entries put there by others are left alone. */
 constructor(private readonly options:{store?:Store|undefined;cooling:Map<string,number>;now:()=>number;random?:(()=>number)|undefined}){this.pacer=new RequestPacer(options.now);}

 /** Reads what the other generation or an earlier Control wrote, at most once a second. Never fails. */
 async sync():Promise<void>{
  const {store,cooling,now}=this.options,at=now();
  if(!store||this.syncedAt!==undefined&&Math.abs(at-this.syncedAt)<1000)return;
  this.syncedAt=at;
  await this.writing;
  let text:string|undefined;
  try{text=await store.get(rateLimitFile);}catch{return;}
  const found=readRests(text,at);
  for(const key of [...this.stored])if(!found.has(key)){this.stored.delete(key);this.rests.delete(key);cooling.delete(key);}
  for(const [key,rest] of found){
   this.stored.add(key);
   const own=this.rests.get(key);
   if(own&&own.until>=rest.until)continue;
   this.rests.set(key,rest);cooling.set(key,Math.max(cooling.get(key)??0,rest.until));
   if(rest.kind==='burst'&&rest.model)this.pacer.burst(rest.connectionId,rest.model,rest.until);
  }
 }
 /** Applies one change to the file as it is now, so the other generation's rows stay. */
 private save(change:(rows:Map<string,Rest>)=>void){
  const {store,now}=this.options;
  if(!store)return;
  this.writing=this.writing.then(async()=>{
   const rows=readRests(await store.get(rateLimitFile),now());
   change(rows);
   await store.set(rateLimitFile,JSON.stringify({v:1,rests:[...rows.values()].sort((a,b)=>b.until-a.until).slice(0,maxRests)}));
   // From now on a row of ours that is gone from the file was lifted by the other generation.
   for(const key of rows.keys())if(this.rests.has(key))this.stored.add(key);
  }).catch(()=>undefined);
 }
 /** Resolves when every change so far is in the file. */
 settled(){return this.writing;}

 /** Rests what the refusal is about (the table at the top) and returns that rest; null for an overload, which rests nothing. */
 note(connectionId:string,verdict:LimitVerdict,{model,login=true,fallbackMs,ramp=false}:{model?:string|undefined;login?:boolean|undefined;fallbackMs:number;ramp?:boolean|undefined}):Rest|null{
  const {cooling,now}=this.options,at=now(),kind=verdict.kind;
  if(kind==='overload')return null;
  const wide=kind==='window'||kind==='team'||kind==='spend'&&!login;
  const key=wide?connectionId:verdict.family?connectionId+'/'+verdict.family:model?connectionId+'#'+model.toLowerCase():connectionId;
  const before=this.strikes.get(key),current=this.rests.get(key),live=current&&current.until>at?current:undefined;
  // Requests already on their way meet the same limit together: that is one strike, not ten.
  const count=live&&before?before.count:before&&at-before.until<forgetStrikesMs?before.count+1:1;
  const growing=(base:number,max:number)=>Math.min(max,base*2**Math.min(20,count-1));
  const own=()=>live?live.until:at+(kind==='burst'?Math.round(growing(burstBaseMs,burstMaxMs)*(0.75+(this.options.random??Math.random)()*0.5)):kind==='unknown'?growing(unknownBaseMs,unknownMaxMs):fallbackMs);
  const asked=Math.min(at+maxRestMs,verdict.until===undefined?own():Math.max(at,verdict.until)),until=Math.max(live?.until??0,asked);
  this.strikes.set(key,{count,until});
  if(this.strikes.size>1000)this.strikes.delete(this.strikes.keys().next().value!);
  const rest:Rest={key,connectionId,kind:live&&live.until>asked?live.kind:kind,at,until,strikes:count,confirmed:verdict.confirmed||!!live?.confirmed,...model?{model}:{},...verdict.family?{family:verdict.family}:{}};
  this.rests.set(key,rest);cooling.set(key,Math.max(cooling.get(key)??0,until));
  this.stored.delete(key);
  this.save(rows=>{const other=rows.get(key);if(!other||other.until<=rest.until)rows.set(key,rest);});
  if(kind==='burst'&&model)this.pacer.burst(connectionId,model,until,ramp);
  return rest;
 }
 private drop(keys:readonly string[]){
  const gone=keys.filter(key=>this.rests.has(key)||this.options.cooling.has(key));
  for(const key of keys){this.strikes.delete(key);this.rests.delete(key);this.stored.delete(key);this.options.cooling.delete(key);}
  if(gone.length)this.save(rows=>{for(const key of gone)rows.delete(key);});
 }
 /** Lifts every rest of an account (a reset pass worked). */
 clear(connectionId:string){this.drop([...new Set([...this.rests.keys(),...this.options.cooling.keys(),connectionId])].filter(key=>ofAccount(key,connectionId)));}
 /** A request that began after a rest was answered: that limit is over. One that was already on its way proves nothing. */
 served(connectionId:string,model:string|undefined,startedAt:number){
  if(model)this.pacer.success(connectionId,model);
  const over=restKeys(connectionId,model).filter(key=>{const rest=this.rests.get(key);return !!rest&&startedAt>rest.at;});
  if(over.length)this.drop(over);
 }
 /** The rests in force for a model on an account (without a model: every one of the account), the longest first. */
 live(connectionId:string,model?:string):Rest[]{
  const now=this.options.now(),keys=model?restKeys(connectionId,model):null;
  return [...this.rests.values()].filter(rest=>rest.connectionId===connectionId&&rest.until>now&&(!keys||keys.includes(rest.key))).sort((a,b)=>b.until-a.until);
 }
}

// ---- in words ----
const clock=(at:number,now:number)=>new Date(at).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',...at-now>=20*3600_000?{month:'numeric' as const,day:'numeric' as const}:{},hour:'2-digit',minute:'2-digit',...at-now<10*60_000?{second:'2-digit' as const}:{}});
const scopeName=(family:string)=>quotaFamily(family)===family?family[0]!.toUpperCase()+family.slice(1):modelLabel(family);
/** One Korean line on a rest for the account's state: what kind of limit, for which model, until when. */
export function restText(rest:Pick<Rest,'kind'|'model'|'family'|'until'>,now:number):string{
 const until=clock(rest.until,now)+'까지',model=rest.family?scopeName(rest.family):rest.model?modelLabel(rest.model):'';
 const subject=model?model+' ':'';
 switch(rest.kind){
  case 'burst':return subject+'순간 요청 제한 → '+until+' 잠시 쉼 (사용량 소진 아님)';
  case 'model':return subject+'모델 한도 소진 → '+until+' 이 모델만 쉼';
  case 'window':return '계정 사용량 한도 소진 → '+until+' 쉼';
  case 'team':return '팀 공용 한도 소진 → '+until+' 쉼';
  case 'spend':return subject+'지출 한도·크레딧 부족 → '+until+' 쉼, 결제 확인 필요';
  default:return subject+'요청 제한(원인 미상) → '+until+' 잠시 쉼';
 }
}
/** What a run says about a refused request. A burst is never called a used-up allowance. */
export function limitSentence(verdict:LimitVerdict,{provider,model,now}:{provider:string;model?:string|undefined;now:number}):string{
 const name=model?modelLabel(model):'이 모델',seconds=verdict.until!==undefined&&verdict.until>now?Math.ceil((verdict.until-now)/1000):null;
 const reset=seconds===null?'한도가 초기화된 뒤':clock(verdict.until!,now)+' 이후',soon=seconds===null?'잠시 후':seconds+'초 뒤';
 switch(verdict.kind){
  case 'burst':return provider+' '+name+' 순간 요청 제한 — 짧은 시간에 요청이 몰렸습니다. 사용량을 다 쓴 것은 아니며 '+soon+' 다시 시도하면 됩니다.';
  case 'model':return provider+' '+(verdict.family?scopeName(verdict.family):name)+' 모델 한도에 도달했습니다 — '+reset+' 다시 쓰거나 다른 모델을 고르세요.';
  case 'window':return provider+' 계정 사용량 한도에 도달했습니다 — '+reset+' 다시 쓰거나 다른 계정을 쓰세요.';
  case 'team':return provider+' 팀 공용 한도에 도달했습니다 — 내 한도가 남아 있어도 '+reset+'에 쓸 수 있습니다.';
  case 'spend':return provider+' 지출 한도에 도달했거나 크레딧이 부족합니다 — 다시 시도해도 풀리지 않습니다. 공급자 콘솔에서 결제·지출 한도를 확인하세요.';
  case 'overload':return provider+' 과부하 — 사용량 한도가 아니며 잠시 후 다시 시도하면 됩니다.';
  default:return provider+' '+name+' 요청 제한 — 공급자가 이유를 밝히지 않았습니다. '+soon+' 다시 시도하세요.';
 }
}
