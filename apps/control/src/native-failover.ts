import {frontierFiltered,permitsBinding,type SubagentModels} from './native-subagent-models.ts';
import {astraAccessReason,isGatedModel,isOpenAIChatGPT,sameAstraRoute} from '@agent-os/contracts/openai-model-access';
import {isOllamaProvider} from '@agent-os/contracts/ollama';
import {antigravityGemini} from '@agent-os/contracts/antigravity-gemini';
import {setTimeout as delay} from 'node:timers/promises';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {canonicalCatalogModelId,findCatalogModel,compareModels,groupProviders,modelBillingFamily,providerKey} from '@agent-os/contracts/model-catalog';
import {failoverLine,maxFallbacks,type NativeChainModel,type NativeFailoverChain,type NativeFailureKind,type NativeFallbacks} from '@agent-os/contracts/native-failover';
import type {NativeEventType,NativeRole,NativeTier} from '@agent-os/contracts/native-agent';
import {autoEligible} from './model-allowlist.ts';
import {billingFailureCode,family,isFable,legacyTier,modelRefused,needsPayment,payPerUse,confirmedSpentWindows,pickLegacyTierModel,rankAccounts,serving,tierOf,type Choice,type RouterConnection} from './native-model-router.ts';
import type {RateLimitFacts} from '@agent-os/contracts/rate-limit';
import type {LimitOutcome,LimitReport} from './native-account-balancer.ts';
import {burstWaitLimitMs} from './rate-limits.ts';
import {faultOf,quarantined,reauthenticationCode,reauthenticationRequired,type FaultLevel} from './provider-health.ts';

/*
 * Model failover of the native agent (OpenClaw has fallbacks too). A run whose model request fails is not given up at once:
 *
 * - transient errors ("Provider returned an error", 5xx, overloaded, timeouts, a broken connection): the same model again after a
 *   backoff, up to `retries` times; then the next model of the fallback chain (also another provider).
 * - quota / rate limit: another account of the same provider when one can serve (no wait, within the same run, the transcript
 *   carried over), else the next model of the chain whose provider still has an account that can serve. What rests, and how long,
 *   follows from the kind of limit (rate-limits.ts, docs/rate-limits.md): the account, one model family, or one model. With nothing
 *   left the failure says so (no other account, or all spent, with the soonest recovery).
 * - a burst limit (too much in a short time, no allowance used up): the same request again on the same model and account after the
 *   provider's wait, up to `burst.retries` times and without using up a retry, a recovery or a step of a child's ladder; then
 *   another sign-in of the provider; then on waiting, up to `burst.total`; only then another model. Never a pay-per-use key.
 * - context too long: compaction first (main runs), then the same model once more.
 * - a broken connection (provider-health.ts: a refused key, 401/403, settings or a stored file that do not parse, a model the
 *   connection does not offer, a provider operation failed without a known cause): another healthy account of the provider that
 *   offers the model, else the next healthy model of the chain, in the same run with the transcript; the notice says so
 *   ("⚠️ Opus 5.5 연결에 문제가 있어 Gemini 4 Neon으로 대신 답합니다"). The broken connection itself is set aside by
 *   ModelConnectionService, so later runs skip it while another candidate is healthy.
 * - a binding that cannot be served before the run starts (its connection is gone, disconnected, unreadable or set aside, or no
 *   longer offers the model): the run starts on a stand-in — the default model, else the chain — with the same notice (`prepare`).
 *   An API fallback requires existing permission and confirmed exhaustion, not a generic error or cooldown.
 * - everything else (an invalid request, a content policy refusal, budget limits, the owner's cancel) is not retried.
 *
 * A switch only ever happens between turns: a failed model request ends the attempt after the last complete turn (its tool calls
 * all have results), and the next attempt continues from there with the transcript the failed attempt held (`keep` → `take`),
 * so nothing that was done is repeated. When the model or account changes, provider-specific parts of the transcript are made
 * portable (`carryOver`): reasoning blocks and their signatures are dropped, and the tool calls of the turn in progress are
 * written out as text, because another model may not accept a tool loop that it did not start (a Claude with thinking enabled
 * needs its own signed reasoning in front of its tool calls).
 *
 * A circuit breaker skips a model that failed `breaker.failures` times within `breaker.windowMs` for `breaker.openMs`: runs that
 * start meanwhile go straight to the next model of their chain. Every retry is a `run.retry` event and every switch a
 * `run.failover` event (from/to model, kind, reason and the one-line notice the web and Discord show).
 */

export type Binding=Choice;
/** Account balancing as failover uses it (native-account-balancer.ts AccountBalancer). */
export interface FailoverAccounts {
 /** Classifies a refused request and rests what it is about (rate-limits.ts). */
 limited?(connectionId:string,report:LimitReport):LimitOutcome;
 /** Rests an account after a quota error known only by its text; returns until when. */
 cool(connectionId:string,message:string|null|undefined,fallbackMs:number,model?:string,code?:string|null):number;
 quotaConfirmed?(connection:RouterConnection,model:string):boolean;
 clearCooling?(connectionId:string):void;
 billingBlocked?(connection:RouterConnection):boolean;
 /** Another account of the provider that can serve `requested` now (best first), or null. */
 other(list:readonly RouterConnection[],requested:Binding,except:string|undefined):Promise<RouterConnection|null>;
 /** Whether some account offering the model can serve it now. */
 servable(list:readonly RouterConnection[],requested:Binding):Promise<boolean>;
 /** Why no account is left, for the failure message. */
 exhaustedNote(list:readonly RouterConnection[],requested:Binding):Promise<string>;
}
export interface FailoverOptions {
 /** Retries on the same model before switching (transient errors). */retries:number;
 /** Wait before each retry on the same model, by retry number (the last value repeats). */backoffMs:readonly number[];
 breaker:{failures:number;windowMs:number;openMs:number};
 /** A burst limit: waits on the same account before another one is looked for, waits in all, and the longest one taken before moving. */
 burst:{retries:number;total:number;maxWaitMs:number};
 /** Recoveries (retries and switches) one run may make in all. */maxRecoveries:number;
 now?:()=>number;
}
export const failoverDefaults:FailoverOptions={retries:2,backoffMs:[2000,8000],breaker:{failures:3,windowMs:5*60_000,openMs:5*60_000},burst:{retries:3,total:8,maxWaitMs:2*60_000},maxRecoveries:10};
/** Moves to another account one run may make after quota errors (they do not count against `maxRecoveries`). */
export const maxAccountSwitches=10;

/** What the service lends failover (NativeAgentService.failoverHost). */
export interface FailoverHost {
 connections():Promise<RouterConnection[]>;
 /** The chain setting (NativeConfig.fallbacks): undefined = automatic. */
 fallbacks():NativeFallbacks|undefined;
 /** An explicit fallback does not override a child policy that forbids API routing. */
 frontierPolicy?():Promise<Pick<SubagentModels,'top'>>;
 childAllowsApi?():Promise<boolean>;
 refreshQuota?(list:readonly RouterConnection[],binding:Binding):Promise<boolean>;
 binding(sessionId:string):Promise<Binding|null>;
 defaultBinding():Binding|null;
 emit(run:{id:string;sessionId:string;parentId:string|null;role:NativeRole},type:NativeEventType,payload:Record<string,unknown>):Promise<unknown>;
 /** Accounts resting after a quota error (shared with the router), and how long one rests. */
 cooling:Map<string,number>;
 coolingMs:number;
 /** The account balancer; without it accounts are judged by `cooling` alone. */
 accounts?:FailoverAccounts|undefined;
 /** Asks for a compaction before the run's next model request; false when the run cannot compact (a sub-agent). */
 compact(run:FailoverRun):boolean;
 /**
  * Reset passes (reset-passes.ts): asked when `connectionId` ran out of quota and `otherId` is where the run would move (null: no
  * account left). True when a pass reset the limit, so the same account can go on. Absent: no reset passes.
  */
 resetPass?(connectionId:string,otherId:string|null):Promise<boolean>;
}
/** The slice of a run failover reads and changes (NativeAgentService's ActiveRun). */
export interface FailoverRun {
 id:string;sessionId:string;parentId:string|null;role:NativeRole;
 requested?:Binding|undefined;binding?:Binding|undefined;tier?:NativeTier|undefined;
 controller:AbortController;closing:boolean;cancelled:boolean;shuttingDown:boolean;agent?:unknown;
}
/** The end of one attempt, as the service reports it. */
export interface FailoverOutcome {state:string;errorCode:string|null;errorMessage:string|null;progressed?:boolean|undefined;/** What the provider sent with a 429 or 529. */rateLimit?:RateLimitFacts|undefined}
/** The transcript the next attempt starts from: `resume` continues it as it is (it ends with a user or tool message), else `note` is sent. */
export interface Carried {messages:AgentMessage[];resume:boolean;note:string}

// ---- failures ----
const budgetCodes=new Set(['budget_exceeded']);
const contextCodes=new Set(['context_overflow','context_length_exceeded']);
const quotaCodes=new Set(['rate_limited','quota_exceeded']);
const fatalCodes=new Set(['provider_not_configured','native_agent_blocked','resume_state_missing','idempotency_conflict','subsession_read_only','model_unavailable','runtime_identity_mismatch','invalid_input','forbidden','not_found','capacity_exceeded','internal_error','auth_failed','invalid_request','content_policy','malformed_tool_call_arguments']);
const transientCodes=new Set(['overloaded','provider_unavailable','timeout','network_error','operation_uncertain','PROVIDER_POST_DISPATCH_AMBIGUITY','PROVIDER_FAILURE_WITH_OUTPUT']);
const providerCodes:Record<string,NativeFailureKind>={
 provider_overloaded:'transient',provider_server_error:'transient',provider_timeout:'transient',provider_network:'transient',provider_error:'transient',
 provider_rate_limited:'quota',provider_billing:'quota',usage_limit_reached:'quota',
 provider_invalid_request:'fatal',provider_request_too_large:'fatal',provider_auth:'fatal',provider_not_found:'fatal',provider_aborted:'fatal',
};
const contextText=/context[ _-]?(window|length)|maximum context|prompt is too long|too many (input )?tokens|input is too long|exceeds? the (model'?s? )?context/i;
const quotaText=/rate[ _-]?limit|\b429\b|quota|usage limit|too many requests|insufficient[ _-]?credit|exceeded your/i;
const fatalText=/unauthori[sz]ed|\b40[0134]\b|\b422\b|forbidden|invalid[ _-]?(x-)?(api[ _-]?key|token|credential)|authenticat|revoked|permission denied|invalid[ _-]?request|content[ _-]?(policy|filter)|moderation|\brefusal\b|refused to/i;
const transientText=/provider returned an error|overloaded|\b5\d\d\b|internal server error|bad gateway|service unavailable|gateway time-?out|timed? ?out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|socket hang up|network|fetch failed|connection (reset|closed|error|refused)|terminated|stream (ended|closed)|temporar/i;
/**
 * What kind of failure ended an attempt, from its code (a provider error's category, see packages/providers/src/error-category.ts,
 * or the service's own code) and then its message. Unknown failures are not retried by failover.
 */
export function classifyFailure(code:string|null|undefined,message:string|null|undefined):NativeFailureKind{
 const key=code??'',text=message??'';
 if(budgetCodes.has(key))return 'budget';
 if(contextCodes.has(key))return 'context';
 if(quotaCodes.has(key)||billingFailureCode(key))return 'quota';
 if(fatalCodes.has(key))return 'fatal';
 if(transientCodes.has(key))return 'transient';
 // The host's classified provider code (packages/providers/src/provider-errors.ts), as a code or in the run's error text "[provider_… · reason]".
 const providerKind=(name:string)=>Object.hasOwn(providerCodes,name)?providerCodes[name]:undefined;
 const coded=providerKind(key);
 if(coded)return contextText.test(text)?'context':coded;
 // Any other explicit code is a failure failover does not know, and it is left alone. Without one (or with the generic code of a
 // failed model reply), the text decides: in production the worker's category is the only code a provider failure carries.
 // An HTTP status alone (some SDKs give it as the code) says no more than the text does.
 if(key&&!/^\d{3}$/.test(key)&&key!=='service_unavailable')return 'unknown';
 const named=providerKind(/\[(provider_[a-z_]+) ·/.exec(text)?.[1]??'');
 if(named)return contextText.test(text)?'context':named;
 if(contextText.test(text))return 'context';
 if(quotaText.test(text))return 'quota';
 if(fatalText.test(text))return 'fatal';
 if(transientText.test(text))return 'transient';
 return 'unknown';
}

/** `classifyFailure` for the end of an attempt: the provider's own facts of a refusal decide before its code and text do. */
export function failureKind(outcome:Pick<FailoverOutcome,'errorCode'|'errorMessage'|'rateLimit'>):NativeFailureKind{
 if(!outcome.rateLimit)return classifyFailure(outcome.errorCode,outcome.errorMessage);
 return outcome.rateLimit.status===529||outcome.rateLimit.errorType==='overloaded_error'?'transient':'quota';
}

// ---- the chain ----
/*
 * Failover keeps the three tiers it had before the fourth (2026-12-19): heavy here is heavy or frontier (`legacyTier`), picked with
 * the provider's heavy model first (`pickLegacyTierModel`), so a stand-in for Opus or Astra is what it was. The ladder of
 * agent.modelEscalation is native-model-escalation.ts; this is only what serves when a model's requests fail.
 */
const legacyOrder:readonly NativeTier[]=['light','standard','heavy'];
/** Tiers to look for in another provider, nearest first: the tier itself, then weaker ones, then stronger ones. */
const nearTiers=(tier:NativeTier)=>{const level=legacyTier(tier)!,index=legacyOrder.indexOf(level);return [level,...legacyOrder.slice(0,index).reverse(),...legacyOrder.slice(index+1)];};
const usable=(connection:RouterConnection)=>connection.status==='configured';
/** Identifies a model across the accounts of its provider: breaker and "already tried" go by it. */
export function modelKey(list:readonly RouterConnection[],binding:Binding):string{
 const connection=list.find(item=>item.id===binding.connectionId);
 return (connection?providerKey(connection):'connection:'+binding.connectionId)+'/'+canonicalCatalogModelId(connection?.models??[],binding.model);
}
/**
 * Whether the automatic chain may move from `from` to the connection `to` as far as billing goes. A pay-per-use account is
 * a stand-in only when there is no sign-in to protect (an API-key install) or the run is already paying that provider.
 */
function billingAllows(list:readonly RouterConnection[],from:Binding,to:RouterConnection):boolean{
 if(!payPerUse(to))return true;
 const origin=list.find(item=>item.id===from.connectionId);
 if(origin&&isGatedModel(from.model)&&isOpenAIChatGPT(origin))return false;
 if(origin&&payPerUse(origin)&&providerKey(origin)===providerKey(to))return true;
 // Sign-ins that agent runs can use (the text-only CLI and local models are not prepaid quota for this).
 return !list.some(item=>usable(item)&&!payPerUse(item)&&item.providerId!==antigravityGemini.providerId&&!isOllamaProvider(item.providerId));
}
/** A CLI selection never opts in to paid API routing. An explicit custom fallback is a separate choice. */
function implicitFallbackAllowed(list:readonly RouterConnection[],from:Binding,to:RouterConnection):boolean{
 // The CLI only answers in text: a run that works through AgentOS tools must not continue on it unless the owner's list names it.
 if(to.providerId===antigravityGemini.providerId)return false;
 if(isOllamaProvider(to.providerId)||!billingAllows(list,from,to))return false;
 const origin=list.find(item=>item.id===from.connectionId);
 if(origin&&providerKey(origin)===providerKey(to)&&!sameAstraRoute(origin,to,from.model))return false;
 const fromCli=origin?.providerId===antigravityGemini.providerId||(!origin&&/^gemini-/i.test(from.model));
 return !fromCli||(to.providerId!=='google'&&!payPerUse(to));
}
/** A connection of `of`'s provider that offers `model` (the given one first), or null. */
function offering(list:readonly RouterConnection[],of:RouterConnection,model:string):RouterConnection|null{
 const options=family(list,of).filter(item=>!reauthenticationRequired(item)&&sameAstraRoute(of,item,model)&&findCatalogModel(item.models,model));
 return options.find(item=>item.id===of.id)??options[0]??null;
}
/**
 * The models a run tries after `start`, in order (at most `maxFallbacks`). `setting` undefined is automatic: the same provider's
 * next best model of the tier (else of the tier below), then each other signed-in provider's model of the tier. A list names them:
 * for a main run (`tier` undefined) as they are, for a sub-agent each named model stands for its provider, whose model of the
 * sub-agent's tier is used. [] means no fallback.
 */
export function fallbackChain(list:readonly RouterConnection[],start:Binding,{setting,tier,policy={}}:{setting?:NativeFallbacks|undefined;tier?:NativeTier|undefined;policy?:Pick<SubagentModels,'top'>}={}):Binding[]{
 const catalog=list;
 list=frontierFiltered(policy,list);
 const own=list.find(item=>item.id===start.connectionId);
 const out:Binding[]=[],seen=new Set([modelKey(list,start)]);
 const push=(binding:Binding|null|undefined)=>{if(!binding||!permitsBinding(policy,catalog,binding))return;const key=modelKey(list,binding);if(seen.has(key))return;seen.add(key);out.push(binding);};
 if(setting){
  for(const entry of setting){
   const named=list.find(item=>item.id===entry.connectionId);
   if(!named)continue;
   if(tier&&!isOllamaProvider(named.providerId)){
    for(const level of nearTiers(tier)){const picked=pickLegacyTierModel(list.filter(item=>payPerUse(item)===payPerUse(named)),named,level);if(picked){push({connectionId:picked.connectionId,model:picked.model});break;}}
   }else{
    const account=offering(list.filter(item=>payPerUse(item)===payPerUse(named)),named,entry.model);
    if(account&&usable(account))push({connectionId:account.id,model:entry.model});
   }
  }
  return out.slice(0,maxFallbacks);
 }
 if(!own)return [];
 const canonical=canonicalCatalogModelId(own.models,start.model);
 const level=tier??tierOf(findCatalogModel(own.models,start.model)??{id:start.model})??'heavy';
 // The same provider's next best: another model of the tier (an older version), else the best of the tier below.
 const eligible=list.filter(connection=>billingAllows(list,start,connection));
 const same=family(eligible,own).filter(connection=>!reauthenticationRequired(connection)&&!isOllamaProvider(connection.providerId)).flatMap(connection=>serving(connection).models.filter(model=>model.id!==canonical&&autoEligible(model)&&legacyTier(tierOf(model))===legacyTier(level)).map(model=>({...model,connectionId:connection.id})));
 same.sort((a,b)=>compareModels(a,b)||Number(b.connectionId===own.id)-Number(a.connectionId===own.id));
 if(same[0])push({connectionId:same[0].connectionId,model:same[0].id});
 if(!same.length){const below=legacyOrder[legacyOrder.indexOf(legacyTier(level)!)-1];const picked=below&&!isOllamaProvider(own.providerId)?pickLegacyTierModel(eligible,own,below):null;if(picked)push({connectionId:picked.connectionId,model:picked.model});}
 // Then every other signed-in provider, with its model of the same tier (or the nearest it has).
 for(const group of groupProviders(list.filter(item=>usable(item)&&implicitFallbackAllowed(list,start,item))).filter(group=>group.key!==providerKey(own))){
  const representative=group.connections[0];
  if(!representative)continue;
  for(const near of nearTiers(level)){const picked=pickLegacyTierModel(list.filter(item=>implicitFallbackAllowed(list,start,item)),representative,near);if(picked){push({connectionId:picked.connectionId,model:picked.model});break;}}
 }
 return out.slice(0,maxFallbacks);
}

// ---- the circuit breaker ----
/** A model that failed `failures` times within `windowMs` is skipped for `openMs`. */
export class CircuitBreaker {
 private readonly failures=new Map<string,number[]>();
 private readonly openUntil=new Map<string,number>();
 constructor(private readonly options:FailoverOptions['breaker'],private readonly now:()=>number=Date.now){}
 fail(key:string){
  const at=this.now(),recent=(this.failures.get(key)??[]).filter(time=>at-time<this.options.windowMs);
  recent.push(at);
  if(recent.length>=this.options.failures){this.openUntil.set(key,at+this.options.openMs);this.failures.delete(key);}
  else this.failures.set(key,recent);
 }
 isOpen(key:string){
  const until=this.openUntil.get(key);
  if(until===undefined)return false;
  if(until<=this.now()){this.openUntil.delete(key);return false;}
  return true;
 }
}

// ---- the transcript ----
export type Loose=Record<string,unknown>&{role:string;content?:unknown};
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
const blocks=(message:Loose)=>Array.isArray(message.content)?message.content as Loose[]:[];
const failedReply=(message:Loose)=>message.role==='assistant'&&(message.stopReason==='error'||message.stopReason==='aborted');
/** An assistant message without what only its own model (and account) can read back: reasoning, signatures, provider replay state. */
export function portable(message:Loose):Loose{
 const {providerReplay:_replay,responseId:_response,...rest}=message;
 return {...rest,content:blocks(message).filter(block=>block.type!=='thinking').map(block=>{
  if(block.type==='text'&&'textSignature' in block){const {textSignature:_signature,...text}=block;return text;}
  if(block.type!=='toolCall'||!('thoughtSignature' in block))return block;const {thoughtSignature:_signature,...call}=block;return call;
 })};
}
const resumeNote='[AgentOS] The previous model request failed, so this run continues here (possibly on another model). Check the last state above and carry on with the task; do not repeat finished steps.';
/**
 * The transcript a failed attempt held, made ready for the next one. Failed or aborted replies at its end are dropped (the next
 * model answers in their place), and messages still queued for the old agent come last. `target` null keeps everything (same model
 * and account); otherwise every reply is made portable and the tool loop of the turn in progress (after the last user message) is
 * written out as text: each call as a line of the reply, each result as a user message. Null when nothing is left.
 */
export function carryOver(messages:readonly AgentMessage[],queued:readonly AgentMessage[],target:{provider:string;api:string;id:string}|null):Carried|null{
 let list=(messages as unknown as Loose[]).filter(message=>message.role!=='system');
 while(list.length&&failedReply(list.at(-1)!))list=list.slice(0,-1);
 if(target)list=writeOutLoop(list,()=>true);
 list=[...list,...(queued as unknown as Loose[])];
 if(!list.length)return null;
 const last=list.at(-1)!;
 return {messages:list as unknown as AgentMessage[],resume:last.role==='user'||last.role==='toolResult',note:resumeNote};
}
/**
 * Makes the replies `foreign` picks portable (portable()) and writes out their tool calls in the tool loop in progress (after the last
 * user message) as text: each call as a line of the reply, each of its results as a user message (consecutive results share one).
 * Failed or aborted replies are dropped. Shared by failover (`carryOver`: every reply, another model continues the transcript) and a
 * model chosen while the run works (native-model-switch.ts `switchedView`: only the replies another model or setting wrote).
 */
export function writeOutLoop(list:readonly Loose[],foreign:(message:Loose)=>boolean):Loose[]{
 const loopStart=list.findLastIndex(message=>message.role==='user')+1,out:Loose[]=[];
 const names=new Map<string,string>();
 for(const [index,message] of list.entries()){
  if(failedReply(message))continue;
  const mine=message.role==='assistant'&&foreign(message);
  if(index<loopStart||message.role!=='assistant'&&message.role!=='toolResult'){out.push(mine?portable(message):message);continue;}
  if(message.role==='assistant'){
   if(!mine){out.push(message);continue;}
   const kept=portable(message),content=blocks(kept),calls=content.filter(block=>block.type==='toolCall');
   if(!calls.length){out.push(kept);continue;}
   for(const call of calls)names.set(String(call.id),String(call.name));
   const lines=calls.map(call=>'[AgentOS: tool call '+String(call.name)+' '+clip(JSON.stringify(call.arguments??{}),2000)+']');
   out.push({...kept,content:[...content.filter(block=>block.type==='text'),{type:'text',text:lines.join('\n')}],stopReason:'stop'});
   continue;
  }
  // A result of a call the model never made itself stays as it is; one of a written-out call becomes text of one user message per run of results.
  if(!names.has(String(message.toolCallId))){out.push(message);continue;}
  const text=blocks(message).filter(block=>block.type==='text').map(block=>String(block.text??'')).join('\n');
  const images=blocks(message).filter(block=>block.type==='image');
  const entry={type:'text',text:'[AgentOS: result of '+(names.get(String(message.toolCallId))??String(message.toolName??'tool'))+(message.isError===true?' (error)':'')+']\n'+clip(text,20_000)};
  const last=out.at(-1);
  if(last?.role==='user'&&last.carriedResults===true){last.content=[...blocks(last),entry,...images];continue;}
  out.push({role:'user',content:[entry,...images],timestamp:typeof message.timestamp==='number'?message.timestamp:Date.now(),carriedResults:true});
 }
 return out.map(message=>{if(message.carriedResults!==true)return message;const {carriedResults:_mark,...rest}=message;return rest as Loose;});
}

/** Every message still queued in a pi Agent (steering, then follow-ups); its public `peekQueuedMessages` shows only the next one. */
export function queuedOf(agent:{peekQueuedMessages():AgentMessage[]}):AgentMessage[]{
 const queues=agent as unknown as {steeringQueue?:{messages?:unknown};followUpQueue?:{messages?:unknown}};
 const steering=queues.steeringQueue?.messages,followUp=queues.followUpQueue?.messages;
 if(Array.isArray(steering)&&Array.isArray(followUp))return [...steering,...followUp] as AgentMessage[];
 return agent.peekQueuedMessages();
}

// ---- the policy ----
interface RunState {
 /** The model the run started on (before any switch): the conversation's own choice is compared with it. */origin?:Binding;
 /** Retries on the current model so far. */retries:number;recoveries:number;compacted:boolean;
 /** Moves to another account after quota errors. */accountSwitches:number;
 /** Waits for a burst limit: on this account, and since the run last got somewhere. */bursts?:number;burstTotal?:number;
 /** Waits for a refusal without a known reason when nothing else was left. */unknownWaits?:number;
 /** Times the reset-pass service was asked for this run (at most three; a reset that worked is not asked for again). */passAsks?:number;
 /** Models already left behind. */tried:Set<string>;
 /** The transcript the last attempt ended with, and the one promoted for the next attempt. */
 last?:{messages:AgentMessage[];queued:AgentMessage[];binding?:Binding|undefined}|undefined;
 carry?:{messages:AgentMessage[];queued:AgentMessage[];binding?:Binding|undefined}|undefined;
}
/**
 * Whether a failed attempt was the connection's fault (provider-health.ts `faultOf`). `provider_not_configured` is also what the
 * agent raises itself (switched off, the conversation moved to another model), so it counts only when the connection is really
 * gone, not configured or set aside.
 */
export function connectionFault(list:readonly RouterConnection[],binding:Binding|undefined,outcome:Pick<FailoverOutcome,'errorCode'|'errorMessage'>):FaultLevel|null{
 const level=faultOf(outcome.errorCode,outcome.errorMessage);
 if(!level||outcome.errorCode!=='provider_not_configured')return level;
 const connection=binding?list.find(item=>item.id===binding.connectionId):undefined;
 return !connection||connection.status!=='configured'||quarantined(connection,binding?.model)?level:null;
}
/** Why `binding` cannot be served now, or null when an account can (one that is set aside counts only when every one is). */
export function unservable(list:readonly RouterConnection[],binding:Binding,now=Date.now()):string|null{
 const own=list.find(item=>item.id===binding.connectionId),label=own?.label??binding.connectionId.slice(0,8);
 if(!own)return '설정이 가리키는 모델 연결('+binding.connectionId.slice(0,8)+')이 없습니다.';
 const accounts=rankAccounts(list,binding,{now});
 if(!accounts.length&&reauthenticationRequired(own))return own.health!.reason;
 if(!accounts.length)return own.status!=='configured'?label+' 연결이 연결되어 있지 않습니다.':label+' 연결에 '+binding.model+' 모델이 없습니다.';
 if(accounts.every(item=>quarantined(item,binding.model,now))){const health=accounts[0]!.health;return health?health.reason:label+' 연결에 문제가 있습니다.';}
 return null;
}
const reasonOf=(outcome:FailoverOutcome)=>clip((outcome.errorMessage??outcome.errorCode??'실패')+(outcome.errorCode&&outcome.errorMessage&&!outcome.errorMessage.includes(outcome.errorCode)?' ('+outcome.errorCode+')':''),300);

export class NativeFailover {
 readonly options:FailoverOptions;
 readonly breaker:CircuitBreaker;
 private readonly runs=new WeakMap<object,RunState>();
 constructor(private readonly host:FailoverHost,options:Partial<FailoverOptions>={}){
  this.options={...failoverDefaults,...options,breaker:{...failoverDefaults.breaker,...options.breaker},burst:{...failoverDefaults.burst,...options.burst}};
  this.breaker=new CircuitBreaker(this.options.breaker,this.options.now);
 }
 private state(run:object):RunState{let state=this.runs.get(run);if(!state){state={retries:0,recoveries:0,compacted:false,accountSwitches:0,tried:new Set()};this.runs.set(run,state);}return state;}
 /** The model the run started on, once it has switched (else undefined). */
 origin(run:object):Binding|undefined{return this.runs.get(run)?.origin;}
 /**
  * The conversation's model was changed while the run works (native-model-switch.ts): its chain starts again from the new model,
  * with fresh retries and nothing left behind. Recoveries and account switches made so far still count against their bounds.
  */
 rebase(run:object){const state=this.runs.get(run);if(!state)return;state.origin=undefined;state.tried.clear();state.retries=0;}
 /** The chain of a run from where it started: the main agent's setting, mapped to its tier for a sub-agent. */
 async chain(list:readonly RouterConnection[],run:FailoverRun,start:Binding):Promise<Binding[]>{
  return fallbackChain(list,start,{setting:this.host.fallbacks(),tier:run.role==='main'?undefined:run.tier,policy:await this.host.frontierPolicy?.()??{}});
 }
 private names(list:readonly RouterConnection[],binding:Binding){
  const connection=list.find(item=>item.id===binding.connectionId);
  return findCatalogModel(connection?.models??[],binding.model)?.name??binding.model;
 }
 private exhausted(list:readonly RouterConnection[],binding:Binding):boolean{
  const own=list.find(item=>item.id===binding.connectionId);
  if(!own||payPerUse(own))return false;
  const accounts=list.filter(item=>usable(item)&&modelBillingFamily(own)===modelBillingFamily(item)&&!payPerUse(item)&&!astraAccessReason(item,binding.model)&&findCatalogModel(item.models,binding.model));
  return accounts.length>0&&accounts.every(item=>this.host.accounts?.quotaConfirmed?.(item,binding.model)??confirmedSpentWindows(item,binding.model,Date.now()).length>0);
 }
 private paidAllowed(list:readonly RouterConnection[],from:Binding,to:Binding):boolean{
  const target=list.find(item=>item.id===to.connectionId);
  if(!target||(this.host.accounts?.billingBlocked?.(target)??needsPayment(target)))return false;
  if(!payPerUse(target))return true;
  if(from.pinnedBilling==='subscription'||!this.host.fallbacks()?.length)return false;
  const origin=list.find(item=>item.id===from.connectionId);
  if(!origin)return false;
  if(!payPerUse(origin))return modelBillingFamily(origin)===modelBillingFamily(target)&&canonicalCatalogModelId(origin.models,from.model)===canonicalCatalogModelId(target.models,to.model)&&this.exhausted(list,from)&&this.host.fallbacks()?.some(entry=>entry.connectionId===to.connectionId&&modelKey(list,entry)===modelKey(list,to))===true;
  // A configured API fallback grants permission, not evidence. An explicitly API-only start keeps its billing route.
  const covered=list.filter(item=>usable(item)&&modelBillingFamily(item)===modelBillingFamily(target)&&!payPerUse(item)&&findCatalogModel(item.models,to.model));
  return covered.every(item=>this.host.accounts?.quotaConfirmed?.(item,to.model)??confirmedSpentWindows(item,to.model,Date.now()).length>0);
 }
 private async paidAlternate(list:readonly RouterConnection[],run:FailoverRun,from:Binding,state:RunState):Promise<Binding|null>{
  if(state.origin||!this.host.accounts||!this.exhausted(list,from)||run.role!=='main'&&this.host.childAllowsApi&&!await this.host.childAllowsApi())return null;
  const origin=list.find(item=>item.id===from.connectionId);
  for(const entry of this.host.fallbacks()??[]){
   const target=list.find(item=>item.id===entry.connectionId);
   if(!origin||!target||!payPerUse(target)||modelBillingFamily(origin)!==modelBillingFamily(target)||canonicalCatalogModelId(target.models,entry.model)!==canonicalCatalogModelId(origin.models,from.model))continue;
   if((run.role==='main'||permitsBinding(await this.host.frontierPolicy?.()??{},list,entry))&&this.paidAllowed(list,from,entry)&&await this.host.accounts.servable(list,entry))return entry;
  }
  return null;
 }
 private async fableStandIn(list:readonly RouterConnection[],from:Binding):Promise<Binding|null>{
  const own=list.find(item=>item.id===from.connectionId);
  if(!own||own.providerId!=='anthropic'||!isFable(from.model)||!this.exhausted(list,from))return null;
  const signIns=family(list,own).filter(item=>!payPerUse(item));
  const models=signIns.flatMap(item=>item.models).filter(item=>autoEligible(item)&&(isFable(item.id)&&item.id!==from.model||/opus/i.test(item.id)));
  const ranked=[...models.filter(item=>isFable(item.id)).sort(compareModels),...models.filter(item=>!isFable(item.id)).sort(compareModels)];
  for(const model of ranked){
   const account=offering(signIns,own,model.id);
   if(!account)continue;
   const binding:Binding={connectionId:account.id,model:model.id,billingRoute:'subscription'};
   if(this.host.accounts?await this.host.accounts.servable(list,binding):!unservable(list,binding))return binding;
  }
  return null;
 }
 /** The next model of the run's chain that was not tried yet and is not skipped by the breaker, or null. `servable` also skips models no account can serve now. */
 private async next(list:readonly RouterConnection[],run:FailoverRun,state:RunState,current:Binding,servable?:(binding:Binding)=>Promise<boolean>,exhaustion=false):Promise<Binding|null>{
  const currentKey=modelKey(list,current),chain=await this.chain(list,run,state.origin??current);
  const source=list.find(item=>item.id===(state.origin??current).connectionId);
  const allowsApi=run.role==='main'||!this.host.childAllowsApi||!list.some(account=>payPerUse(account)&&chain.some(item=>item.connectionId===account.id))||await this.host.childAllowsApi();
  // Healthy models first; one whose every account is set aside (provider-health.ts) only when nothing healthy is left.
  // Out of quota without an owner's list: a model of the same tier first, else the nearest tier the chain found. A provider may have
  // none of the tier (OpenAI has no heavy model while Astra is off), and stopping there would leave its sign-in unused.
  const sameTier=(item:Binding)=>{
   const from=run.tier??tierOf({id:(state.origin??current).model}),to=tierOf({id:item.model});
   return !from||!to||legacyTier(from)===legacyTier(to);
  };
  const order=exhaustion&&!this.host.fallbacks()?[...chain.filter(sameTier),...chain.filter(item=>!sameTier(item))]:chain;
  for(const healthyOnly of [true,false])for(const item of order){
   const key=modelKey(list,item);
   const account=list.find(connection=>connection.id===item.connectionId);
   if(!account||reauthenticationRequired(account)&&unservable(list,item)||payPerUse(account)&&(!allowsApi||!source||!payPerUse(source))||!this.paidAllowed(list,state.origin??current,item))continue;
   if(key===currentKey||state.tried.has(key)||this.breaker.isOpen(key))continue;
   if(healthyOnly&&unservable(list,item))continue;
   if(servable&&!await servable(item))continue;
   if(!servable&&this.host.accounts&&!await this.host.accounts.servable(list,item))continue;
   return item;
  }
  return null;
 }
 /**
  * A model to stand in for `binding`, which cannot be served: the default model when it can, else the chain from `binding` (the
  * owner's list, or automatic), else — when `binding` names no usable connection at all — each healthy provider's model of the
  * tier. Never one that cannot be served. Null when nothing can.
  */
 private async standInFor(list:readonly RouterConnection[],run:FailoverRun,state:RunState,binding:Binding):Promise<Binding|null>{
  if(binding.pinned||astraAccessReason(list.find(item=>item.id===binding.connectionId),binding.model))return null;
  const policy=await this.host.frontierPolicy?.()??{};
  const fallback=this.host.defaultBinding();
  const fallbackAccount=list.find(item=>item.id===fallback?.connectionId);
  if(fallback&&fallbackAccount&&permitsBinding(policy,list,fallback)&&(fallback.connectionId!==binding.connectionId||fallback.model!==binding.model)&&implicitFallbackAllowed(list,state.origin??binding,fallbackAccount)&&!unservable(list,fallback))return fallback;
  const setting=this.host.fallbacks();
  const chained=await this.next(list,run,state,binding);
  if(chained&&!unservable(list,chained))return chained;
  if(setting!==undefined||list.some(item=>item.id===binding.connectionId&&item.status==='configured'))return null;
  // The automatic chain starts from the binding's provider; with no such connection, every healthy provider is a candidate.
  const level=run.tier??tierOf({id:binding.model})??'heavy';
  const candidates=frontierFiltered(policy,list.filter(item=>usable(item)&&implicitFallbackAllowed(list,state.origin??binding,item)));
  for(const group of groupProviders(candidates)){
   for(const near of [legacyTier(level)!,...legacyOrder.filter(tier=>tier!==legacyTier(level))]){
    const picked=pickLegacyTierModel(candidates,group.connections[0]!,near);
    if(picked&&!unservable(list,{connectionId:picked.connectionId,model:picked.model}))return {connectionId:picked.connectionId,model:picked.model};
   }
  }
  return null;
 }
 /** Background requests have no transcript to carry. Reuse the run chain and its paid-routing policy. */
 async backgroundRecovery(from:Binding,attempted:readonly Binding[]):Promise<Binding|null>{
  if(from.pinned)return null;
  const list=await this.host.connections(),own=list.find(item=>item.id===from.connectionId);
  if(!own)return null;
  const triedHere=new Set(attempted.filter(item=>item.model===from.model).map(item=>item.connectionId));
  const route={...from,billingRoute:payPerUse(own)?'api' as const:'subscription' as const};
  const candidates=list.filter(item=>item.id===from.connectionId||!triedHere.has(item.id)&&payPerUse(item)===payPerUse(own));
  const other=await this.host.accounts?.other(candidates,route,from.connectionId);
  if(other&&permitsBinding(await this.host.frontierPolicy?.()??{},list,{connectionId:other.id,model:from.model}))return {connectionId:other.id,model:from.model};
  const state:RunState={origin:from,retries:0,recoveries:0,compacted:false,accountSwitches:0,tried:new Set(attempted.map(item=>modelKey(list,item)))};
  return this.next(list,{role:'main'} as FailoverRun,state,from);
 }
 /** For the blocker: the model that would stand in for `binding` now, or null (agent.defaultModel or a conversation's model points at a broken connection). */
 async standIn(binding:Binding,role:FailoverRun['role']='main'):Promise<Binding|null>{
  const list=await this.host.connections();
  if(!unservable(list,binding))return null;
  return this.standInFor(list,{role} as FailoverRun,{retries:0,recoveries:0,compacted:false,accountSwitches:0,tried:new Set()},binding);
 }
 private async switchTo(run:FailoverRun,state:RunState,list:readonly RouterConnection[],from:Binding,to:Binding,kind:'transient'|'quota'|'burst'|'circuit'|'connection',reason:string){
  state.origin??=from;state.tried.add(modelKey(list,from));state.retries=0;
  run.requested=to;
  const fromName=this.names(list,from),toName=this.names(list,to);
  await this.host.emit(run,'run.failover',{from:{...from,name:fromName},to:{...to,name:toName},model:to.model,kind,reason,text:failoverLine(fromName,toName,kind)+(list.some(item=>item.id===to.connectionId&&payPerUse(item))?' · API 사용 (별도 과금)':''),...run.tier?{tier:run.tier}:{}});
 }
 /** Before the first attempt: a run whose model the breaker skips starts on the next model of its chain. */
 async prepare(run:FailoverRun):Promise<void>{
  run.requested??=await this.host.binding(run.sessionId)??undefined;
  if(!run.requested)return;
  if(run.requested.pinned)return;
  let list=await this.host.connections();
  const saved=run.requested;
  const account=list.find(item=>item.id===saved.connectionId);
  // Older selections may point directly at a key. A new run always starts from a matching sign-in if one is configured.
  const signIn=account&&payPerUse(account)&&list.find(item=>usable(item)&&!payPerUse(item)&&modelBillingFamily(item)===modelBillingFamily(account)&&!astraAccessReason(item,saved.model)&&findCatalogModel(item.models,saved.model));
  if(signIn)run.requested={connectionId:signIn.id,model:saved.model};
  if(await this.host.refreshQuota?.(list,run.requested))list=await this.host.connections();
  const origin=list.find(item=>item.id===run.requested?.connectionId);
  if(astraAccessReason(origin,run.requested.model))return;
  const key=modelKey(list,run.requested),billing=origin&&(this.host.accounts?.billingBlocked?.(origin)??needsPayment(origin));
  if(this.host.accounts&&(this.exhausted(list,run.requested)||billing)&&!await this.host.accounts.servable(origin&&!payPerUse(origin)?list.filter(item=>!payPerUse(item)):list,run.requested)){
   const state=this.state(run), to=await this.paidAlternate(list,run,run.requested,state)??await this.fableStandIn(list,run.requested)??await this.next(list,run,state,run.requested,undefined,true);
   if(to){await this.switchTo(run,state,list,run.requested,to,'quota',billing?'API 크레딧 부족':'구독 사용량 한도 소진 확인');return;}
  }
  // A setting that points at a missing, disconnected, unreadable or set-aside connection (or a model it no longer offers) does
  // not fail the run while another model can stand in.
  const broken=unservable(list,run.requested);
  if(broken){
   const state=this.state(run),to=await this.standInFor(list,run,state,run.requested);
   if(to)await this.switchTo(run,state,list,run.requested,to,'connection',broken);
   return;
  }
  if(!this.breaker.isOpen(key))return;
  const state=this.state(run),to=await this.next(list,run,state,run.requested);
  if(to)await this.switchTo(run,state,list,run.requested,to,'circuit','최근 '+Math.round(this.options.breaker.windowMs/60_000)+'분 동안 '+this.options.breaker.failures+'번 넘게 실패해 '+Math.round(this.options.breaker.openMs/60_000)+'분 동안 건너뜁니다.');
 }
 /** Called as an attempt ends (its agent existed): the transcript it holds and the messages still queued for it. Never throws. */
 keep(run:FailoverRun,read:()=>{messages:AgentMessage[];queued:AgentMessage[]}){
  try{const {messages,queued}=read();this.state(run).last={messages:[...messages],queued:[...queued],binding:run.binding?{...run.binding}:undefined};}
  catch{this.state(run).last=undefined;}
 }
 /** Continue on a binding selected by an owner-ordered tier, not the default chain. */
 carryLast(run:FailoverRun){const state=this.state(run);state.carry=state.last;}
 /** The transcript the next attempt starts from, when failover continued the run (else undefined: the attempt starts as usual). */
 take(run:FailoverRun,target:{provider:string;api:string;id:string}):Carried|undefined{
  const state=this.runs.get(run),carry=state?.carry;
  if(!state||!carry)return undefined;
  state.carry=undefined;
  const same=carry.binding!==undefined&&run.binding!==undefined&&carry.binding.connectionId===run.binding.connectionId&&carry.binding.model===run.binding.model;
  return carryOver(carry.messages,carry.queued,same?null:target)??undefined;
 }
 /** Starts the agent of a continued attempt: from the carried transcript as it is, or with a short note when it ends with a reply. */
 resume(agent:{continue():Promise<void>;prompt(text:string):Promise<void>},carried:Carried){return carried.resume?agent.continue():agent.prompt(carried.note);}
 /** What the refused request of `outcome` ran into; it rests once, however often it is asked. */
 private readonly limits=new WeakMap<FailoverOutcome,LimitOutcome>();
 private limitOf(list:readonly RouterConnection[],run:FailoverRun,outcome:FailoverOutcome):LimitOutcome|undefined{
  const known=this.limits.get(outcome);
  if(known||!this.host.accounts?.limited||!run.requested)return known;
  const connectionId=(run.binding??run.requested).connectionId,own=list.find(item=>item.id===connectionId);
  const limit=this.host.accounts.limited(connectionId,{...outcome.rateLimit?{facts:outcome.rateLimit}:{},message:outcome.errorMessage,code:outcome.errorCode,model:run.requested.model,provider:own?.providerId,...own?{login:!payPerUse(own)}:{},fallbackMs:this.host.coolingMs});
  this.limits.set(outcome,limit);
  return limit;
 }
 /** Waits and lets the run send the same request again on the same model and account. False when the run ended meanwhile. */
 private async hold(run:FailoverRun,limit:LimitOutcome,kind:'burst'|'quota',attempt:{attempt:number;of:number},last:RunState['last']):Promise<boolean>{
  const seconds=Math.ceil(limit.waitMs/1000);
  await this.host.emit(run,'run.retry',{...attempt,reason:(kind==='burst'?'순간 요청 제한 (사용량 소진 아님)':'요청 제한 (원인 미상)')+' · '+seconds+'초 뒤 같은 요청을 다시 보냅니다',model:run.requested!.model,change:'retry',kind,delayMs:limit.waitMs,...run.tier?{tier:run.tier}:{}});
  try{if(limit.waitMs>0)await delay(limit.waitMs,undefined,{signal:run.controller.signal});}catch{return false;}
  if(run.cancelled||run.shuttingDown)return false;
  this.state(run).carry=last;
  run.closing=false;delete run.agent;
  return true;
 }
 /**
  * A run whose model and account are fixed (an owner-ordered tier) after a refused request: true when it was a burst and the same
  * request goes out again; false leaves the choice of the next model to the caller. The limit is rested either way.
  */
 async waitOutBurst(run:FailoverRun,outcome:FailoverOutcome):Promise<boolean>{
  const state=this.state(run),limit=this.limitOf(await this.host.connections(),run,outcome);
  return limit?.kind==='burst'&&await this.holdBurst(run,state,outcome,limit,state.last)===true;
 }
 /** The wait on the same account, within its bounds; null when they are used up. `patient`: nothing else is left, so all of `total` counts. */
 private async holdBurst(run:FailoverRun,state:RunState,outcome:FailoverOutcome,limit:LimitOutcome,last:RunState['last'],patient=false):Promise<boolean|null>{
  const {retries,total,maxWaitMs}=this.options.burst;
  if(outcome.progressed&&!patient){state.bursts=0;state.burstTotal=0;}
  const done=patient?state.burstTotal??0:state.bursts??0,of=patient?total:retries;
  if(done>=of||(state.burstTotal??0)>=total||limit.waitMs>(patient?burstWaitLimitMs:maxWaitMs))return null;
  state.bursts=(state.bursts??0)+1;state.burstTotal=(state.burstTotal??0)+1;
  return this.hold(run,limit,'burst',{attempt:done+2,of:of+1},last);
 }
 /**
  * After a failed attempt: true when the run goes on (the same model after a backoff, another account, or the next model of its
  * chain, continuing from the transcript); false leaves the failure to the caller (the existing child retries, or the end of the run).
  */
 async recover(run:FailoverRun,outcome:FailoverOutcome):Promise<boolean>{
  const state=this.state(run),last=state.last;
  state.last=undefined;
  if(outcome.state!=='failed'||run.cancelled||run.shuttingDown||!run.requested)return false;
  // A broken connection (a refused key, settings that do not parse, a model it does not offer): another healthy candidate.
  const requested=run.requested, connectionId=(run.binding??requested).connectionId;
  const connections=await this.host.connections();
  const origin=connections.find(item=>item.id===connectionId);
  // A burst limit is waited out where it happened, also by a run pinned to its account.
  const limit=failureKind(outcome)==='quota'?this.limitOf(connections,run,outcome):undefined,burst=limit?.kind==='burst'?limit:undefined;
  if(burst){const held=await this.holdBurst(run,state,outcome,burst,last);if(held!==null)return held;}
  if(run.requested.pinned||astraAccessReason(origin,run.requested.model))return false;
  const fault=connectionFault(connections,run.binding??run.requested,outcome);
  if(fault)return this.recoverConnection(run,state,outcome,last);
  const kind=limit?.kind==='overload'?'transient':failureKind(outcome);
  if(kind!=='transient'&&kind!=='quota'&&kind!=='context')return false;
  // A move to another account after a quota error has its own bound; every other recovery counts against maxRecoveries.
  if(kind!=='quota'&&state.recoveries>=this.options.maxRecoveries)return false;
  // A run that got somewhere since its last failure has a fresh set of retries.
  if(outcome.progressed)state.retries=0;
  const list=await this.host.connections(),from=run.requested,key=modelKey(list,from),reason=reasonOf(outcome);
  if(kind==='context'){
   if(state.compacted||!this.host.compact(run))return false;
   state.compacted=true;
   await this.host.emit(run,'run.retry',{attempt:state.recoveries+2,reason,model:from.model,change:'compact',kind,...run.tier?{tier:run.tier}:{}});
  }else{
   if(kind==='quota'){
    // A limit is no fault of the model: the breaker is left alone. What the limit is about rests already (limitOf).
    const spent=(run.binding??from).connectionId,accounts=this.host.accounts;
    if(spent&&!limit){if(accounts)accounts.cool(spent,outcome.errorMessage,this.host.coolingMs,from.model,outcome.errorCode);else this.host.cooling.set(spent,Date.now()+this.host.coolingMs);}
    // Account retries cannot change billing. Only the confirmed-quota path below can enter paid routing.
    const eligible=list.filter(item=>!payPerUse(item)||!!origin&&payPerUse(origin));
    const other=state.accountSwitches>=maxAccountSwitches?null:accounts?await accounts.other(eligible,from,spent):rankAccounts(eligible,from,{cooling:this.host.cooling}).find(item=>item.id!==spent&&!((this.host.cooling.get(item.id)??0)>Date.now()))??null;
    // A reset pass (mode auto-on-exhausted) comes after another subscription and before a pay-per-use key, another model or
    // giving up: the service refuses while `other` is a subscription. Reset: this account continues the run's transcript.
    // Only a used-up allowance can be reset: a pass is not spent on a burst or an unexplained refusal.
    if(spent&&(!limit||limit.kind==='window'||limit.kind==='model')&&(state.passAsks??0)<3&&this.host.resetPass){
     state.passAsks=(state.passAsks??0)+1;
     if(await this.host.resetPass(spent,other?.id??null).catch(()=>false)){
      state.passAsks=3;
      this.host.cooling.delete(spent);accounts?.clearCooling?.(spent);
      await this.host.emit(run,'run.retry',{attempt:state.recoveries+state.accountSwitches+2,reason:reason+' · 초기화권 사용',model:from.model,change:'account',kind,connectionLabel:list.find(item=>item.id===spent)?.label??spent.slice(0,8),...run.tier?{tier:run.tier}:{}});
      run.closing=false;delete run.agent;state.carry=last;
      return true;
     }
    }
    if(other){
     state.accountSwitches++;state.bursts=0;
     // The next attempt keeps this account (the router's sticky choice) and continues the transcript in the same run.
     run.binding={connectionId:other.id,model:from.model};
     const fromLabel=spent?list.find(item=>item.id===spent)?.label??spent.slice(0,8):undefined;
     await this.host.emit(run,'run.retry',{attempt:state.recoveries+state.accountSwitches+1,reason,model:from.model,change:'account',kind:burst?'burst':kind,connectionLabel:other.label??other.id.slice(0,8),...fromLabel?{fromConnectionLabel:fromLabel}:{},...run.tier?{tier:run.tier}:{}});
     run.closing=false;delete run.agent;state.carry=last;
     return true;
    }
    // Every sign-in is short of breath: waiting on is better than a weaker model or giving up, and nothing is paid for.
    if(burst){const held=await this.holdBurst(run,state,outcome,burst,last,true);if(held!==null)return held;}
    if(state.recoveries>=this.options.maxRecoveries)return false;
    // Only a model some account can serve now is tried: a used-up account blocks all of its models, a model's own limit only that one.
    const to=(!burst?await this.paidAlternate(list,run,from,state):null)??await this.fableStandIn(list,from)??await this.next(list,run,state,from,accounts?binding=>accounts.servable(list,binding):undefined,true);
    if(!to){
     // A refusal nobody explained, and nowhere else to go: its short rest is waited out before giving up.
     if(limit?.kind==='unknown'&&(state.unknownWaits??0)<2&&limit.waitMs<=60_000){state.unknownWaits=(state.unknownWaits??0)+1;return this.hold(run,limit,'quota',{attempt:state.unknownWaits+1,of:3},last);}
     if(accounts&&burst)outcome.errorMessage=(outcome.errorMessage??'순간 요청 제한에 걸렸습니다.')+' — 여러 번 기다려도 풀리지 않았습니다. 사용량을 다 쓴 것은 아니니 잠시 뒤 다시 시도하세요.';
     else if(accounts)outcome.errorMessage=(outcome.errorMessage??'모델 사용량 한도에 걸렸습니다.')+' — '+await accounts.exhaustedNote(list,from).catch(()=>'다른 계정으로 넘어가지 못했습니다.');
     return false;
    }
    await this.switchTo(run,state,list,from,to,burst?'burst':'quota',reason);
   }else{
    this.breaker.fail(key);
    if(state.retries<this.options.retries&&!this.breaker.isOpen(key)){
     // An overloaded provider may name its own wait.
     const wait=Math.max(this.options.backoffMs[Math.min(state.retries,this.options.backoffMs.length-1)]??0,Math.min(60_000,outcome.rateLimit?.retryAfterMs??0));
     state.retries++;
     await this.host.emit(run,'run.retry',{attempt:state.retries+1,of:this.options.retries+1,reason,model:from.model,change:'retry',kind,delayMs:wait,...run.tier?{tier:run.tier}:{}});
     try{if(wait>0)await delay(wait,undefined,{signal:run.controller.signal});}catch{return false;}
     if(run.cancelled||run.shuttingDown)return false;
    }else{
     const to=await this.next(list,run,state,from);
     if(!to)return false;
     await this.switchTo(run,state,list,from,to,'transient',reason);
    }
   }
  }
  state.recoveries++;
  state.carry=last;
  // The run takes messages again (into the next attempt's agent) and is no longer closing.
  run.closing=false;delete run.agent;
  return true;
 }
 /** After an attempt failed because its connection is broken: another healthy account of the provider, else the next healthy model. */
 private async recoverConnection(run:FailoverRun,state:RunState,outcome:FailoverOutcome,last:RunState['last']):Promise<boolean>{
  if(state.recoveries>=this.options.maxRecoveries)return false;
  const list=await this.host.connections(),from=run.requested!,spent=run.binding?.connectionId??from.connectionId,reason=reasonOf(outcome),accounts=this.host.accounts;
  const now=Date.now(),resting=(item:RouterConnection)=>(this.host.cooling.get(item.id)??0)>now;
  const failed=list.find(item=>item.id===spent),refusal=failed&&modelRefused(failed,from.model,now);
  let other:RouterConnection|null=null;
  if(state.accountSwitches<maxAccountSwitches){
   const protect=!failed||!payPerUse(failed);
   const eligible=list.filter(item=>item.id===from.connectionId||(!modelRefused(item,from.model,now)&&(!protect||!payPerUse(item))));
   other=accounts?await accounts.other(eligible,from,spent):rankAccounts(eligible,from,{cooling:this.host.cooling}).find(item=>item.id!==spent&&!resting(item))??null;
   if(other&&quarantined(other,from.model,now))other=null;
  }
  state.recoveries++;
  if(other){
   state.accountSwitches++;
   // The same model on another account of the provider: the transcript stays as it is.
   run.binding={connectionId:other.id,model:from.model};
   let fromLabel=list.find(item=>item.id===spent)?.label??spent.slice(0,8),toLabel=other.label??other.id.slice(0,8);
   // Two accounts with the same label (the same key added twice, the default name kept): the id tells them apart in the notice.
   if(fromLabel===toLabel){fromLabel+=' ('+spent.slice(0,8)+')';toLabel+=' ('+other.id.slice(0,8)+')';}
   await this.host.emit(run,'run.failover',{from:{connectionId:spent,model:from.model,name:fromLabel},to:{connectionId:other.id,model:from.model,name:toLabel},model:from.model,kind:'connection',change:'account',reason,text:'⚠️ '+fromLabel+' 연결에 문제가 있어 '+toLabel+' 계정으로 대신 답합니다',...run.tier?{tier:run.tier}:{}});
  }else{
   const actual=refusal?{...from,connectionId:spent}:from;
   const to=await this.next(list,run,state,actual);
   if(!to){state.recoveries--;return false;}
   await this.switchTo(run,state,list,from,to,'connection',reason);
  }
  state.carry=last;
  run.closing=false;delete run.agent;
  return true;
 }
 /** The default model's chain as runs would use it now (web settings preview). */
 async view():Promise<NativeFailoverChain>{
  const setting=this.host.fallbacks(),start=this.host.defaultBinding(),list=await this.host.connections();
  const groups=groupProviders(list.filter(usable)),providerName=(binding:Binding)=>{const connection=list.find(item=>item.id===binding.connectionId);return groups.find(group=>connection&&group.key===providerKey(connection))?.name??'';};
  const describe=(binding:Binding):NativeChainModel=>({connectionId:binding.connectionId,model:binding.model,name:this.names(list,binding),provider:providerName(binding),open:this.breaker.isOpen(modelKey(list,binding))});
  return {mode:setting===undefined?'auto':setting.length?'custom':'off',model:start?describe(start):null,chain:start?fallbackChain(list,start,{setting,policy:await this.host.frontierPolicy?.()??{}}).map(describe):[]};
 }
}
