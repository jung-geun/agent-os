import {isPaidModelConnection} from '@agent-os/contracts/model-catalog';
import {storedQuotaMaxAgeMs} from '@agent-os/contracts/stored-quota';
import {isOpenAIChatGPT,sameAstraRoute} from '@agent-os/contracts/openai-model-access';
import {isOllamaProvider} from '@agent-os/contracts/ollama';
import {isOrchestratorModel} from '@agent-os/contracts/antigravity-gemini';
import type {NativeEffort,NativeTier} from '@agent-os/contracts/native-agent';
import {findCatalogModel,type CatalogModel,compareModels,versionOf} from '@agent-os/contracts/model-catalog';
import {quarantined,reauthenticationRequired,type ConnectionHealth} from './provider-health.ts';
import {latestGeneration,rankTierModels,tierEntry} from './model-tiers.ts';
import {autoManaged,autoTierOf} from './model-allowlist.ts';

/**
 * Picks models and accounts for the native agent.
 * - Accounts: when several connections of one provider (several Claude or several ChatGPT/Codex sign-ins) offer the model a run
 *   asks for, native-account-balancer.ts spreads runs over them by weight (quota left, reset time, plan size, the owner's weights,
 *   errors, runs in progress). `rankAccounts` below is the older priority order (the account whose quota period ends soonest takes
 *   every run), still used by the "priority" setting and for checks. Accounts out of quota, refused or cooling down are skipped.
 * - Models: a tier picks the family member by the tier table (model-tiers.ts, docs/model-tiers.md, 2026-12-18/19): light (Haiku,
 *   Luna, Gemini Flash-Lite), standard (Sonnet, Sol, Terra, Gemini Hydrogen / Flash), heavy (Opus, Gemini Carbon / Neon / Pro),
 *   frontier (Fable, Mythos, Astra), in the table's pick order (capability for the price), older generations of a family left out
 *   while a newer one is offered (model-tiers `latestGeneration`); a model the table does not list gets the tier of its
 *   family word. Meta Muse: light Ember, standard Spark, heavy Wonder; Contributor-mode variants (Meta may train on their
 *   traffic), deprecated models (Gemini 4 Argon) and speech/image/embedding models are never picked by tier, only when named.
 */

export interface RouterWindow {usedPercent:number;resetsAt?:number;windowSeconds?:number}
export interface RouterConnection {
 id:string;label?:string;providerId?:string;status:string;models:CatalogModel[];
 /** The login method (an API key or a subscription sign-in): API keys are used after the subscriptions (native-account-balancer.ts). */
 methodId?:string;
 account?:{state?:string;usage?:{checkedAt:string;fiveHour?:RouterWindow;sevenDay?:RouterWindow;status?:string;[key:string]:unknown}};
 /** The subscription plan the credential names ("Claude Max", detail "20x"): its size weighs the account (native-account-balancer.ts). */
 plan?:{name?:string;detail?:string;known?:boolean};
 /** Set aside after a request found it broken (provider-health.ts): used only when no healthy account can serve. */
 health?:ConnectionHealth|undefined;
 /** The last request that worked and the last that failed (model-connections.ts, in memory since Control started). */
 activity?:{lastOkAt?:string|undefined;lastFailure?:{at:string;code:string}|undefined}|undefined;
 /**
  * Models the catalog lists for this connection but its account answered it does not have (provider-health.ts `unavailable`: a
  * ChatGPT plan without the newest Astra): automatic choices pass them over until `until`; a model someone names is still tried.
  */
 unavailableModels?:readonly {id:string;until:string;code?:string|undefined;reason?:string|undefined;since?:string|undefined}[]|undefined;
}
export interface Choice {billingRoute?:'subscription'|'api';connectionId:string;model:string;pinned?:true;pinnedBilling?:'subscription'|'api';pinnedProvider?:string}
/** The entries of `unavailableModels` still in force: what the connection's account refused and has not served since. */
export function refusedModels(connection:Pick<RouterConnection,'unavailableModels'>,now=Date.now()){
 return (connection.unavailableModels??[]).filter(item=>Date.parse(item.until)>now);
}
/** The active refusal for a single catalog model, including a model requested by alias. */
export function modelRefusalOf(connection:RouterConnection,model:string,now=Date.now()){
 const id=findCatalogModel(connection.models,model)?.id;
 return refusedModels(connection,now).find(item=>item.id===id);
}
export const modelRefused=(connection:RouterConnection,model:string,now=Date.now())=>!!modelRefusalOf(connection,model,now);
/** A connection as an automatic choice sees it: without the models its account refused. */
export function serving<C extends RouterConnection>(connection:C,now=Date.now()):C{
 const gone=new Set(refusedModels(connection,now).map(item=>item.id));
 return gone.size?{...connection,models:connection.models.filter(model=>!gone.has(model.id))}:connection;
}

/*
 * Tiers come from the explicit table in model-tiers.ts (docs/model-tiers.md, checked 2026-12-18). These name patterns are only
 * the fallback for a model the table does not list (a release after it), in step with the table: OpenAI Sol and Terra are
 * standard and Astra frontier; Gemini 4 Neon heavy and Hydrogen standard; Claude Fable and Mythos frontier.
 */
const tierPatterns:Record<NativeTier,RegExp>={
 // A Gemini Flash that is not Flash-Lite is Gemini's standard tier; Flash of other providers stays light.
 light:/haiku|luna|\bmini\b|-mini\b|nano|(?<!gemini[- ][\d.]{1,6}[- ])flash|lite|ember/i,
 frontier:/fable|mythos|astra/i,
 heavy:/opus|(^|[-_ ])pro($|[-_ ])|carbon|neon|wonder/i,
 standard:/sonnet|(^|[-_ ])sol($|[-_ ])|terra|hydrogen|helium|spark|gemini[- ][\d.]{1,6}[- ]flash/i,
};
/**
 * Never picked by tier: Meta's Contributor-mode variants, models the provider has deprecated, and models that are not general
 * chat models (speech, live audio, images, embeddings, restricted cyber models …) whose names share a family word.
 */
const untiered=/contributor|gemini-4-argon|(^|[-_ ])(tts|live|image|images|embedding|transcribe|realtime|audio|whisper|banana|imagen|veo|lyria|genie|omni|decision|robotics|cyber|deep-research|computer-use|orchestrator)($|[-_ ])/i;
/** The ladder, weakest first (owner's order 2026-12-19: haiku < sonnet < opus < fable). */
export const tierOrder:readonly NativeTier[]=['light','standard','heavy','frontier'];
/**
 * The tier of a model: the tier table's (model-tiers.ts; null there for deprecated or restricted models), else by its name, or
 * null for a family the router does not know (it is then never picked by tier).
 */
export function tierOf(model:{id:string;name?:string|undefined}):NativeTier|null{
 const listed=tierEntry(model);
 if(listed)return listed.tier;
 const text=model.id+' '+(model.name??'');
 if(untiered.test(model.id)||untiered.test(text))return null;
 for(const tier of ['light','frontier','heavy','standard'] as const)if(tierPatterns[tier].test(text))return tier;
 return null;
}
/**
 * The tier an AUTOMATIC choice sees a model in (model-allowlist.ts): the owner's slot for a provider the slots manage (so gpt-5.5-pro,
 * a preview or a suffixed variant has none), the table / name rule for a provider they do not.
 */
export const autoTierFor=(model:{id:string;name?:string|undefined}):NativeTier|null=>autoManaged(model)?autoTierOf(model):tierOf(model);
export const nextTier=(tier:NativeTier):NativeTier|null=>tierOrder[tierOrder.indexOf(tier)+1]??null;
/** The tier as the three-tier table before 2026-12-19 saw it: frontier was part of heavy (agent.modelEscalation "fixed", projects' mainTier). */
export const legacyTier=(tier:NativeTier|null):NativeTier|null=>tier==='frontier'?'heavy':tier;

export {versionOf};
/** Best first: the model-catalog order (newest version, then the more capable family). */
const byModel=(a:{model:string;name?:string},b:{model:string;name?:string})=>compareModels({id:a.model,...a.name?{name:a.name}:{}},{id:b.model,...b.name?{name:b.name}:{}});

const usable=(connection:RouterConnection)=>connection.status==='configured';
/** Pay per use by its login method (an API key): the account balancer's first rule (native-account-balancer `accountTier`). */
export const payPerUse=(connection:RouterConnection)=>isPaidModelConnection(connection);
const billingCodes=new Set(['provider_billing','insufficient_quota','billing_error','credit_balance']);
export const billingFailureCode=(code:string|null|undefined)=>billingCodes.has(code??'');
/**
 * An API-key connection whose last failure was a billing one (no credit: OpenAI `insufficient_quota`, 402) and that has not
 * worked since: it needs payment. Automatic choices (sub-agent models, stronger-model retries, failover) skip it until a request
 * on it works again, e.g. the card's "연결 시험" after topping up. A subscription out of quota is not this (it resets by itself).
 */
export function needsPayment(connection:RouterConnection):boolean{
 const failure=connection.activity?.lastFailure,ok=connection.activity?.lastOkAt;
 return payPerUse(connection)&&!!failure&&billingFailureCode(failure.code)&&(!ok||Date.parse(failure.at)>Date.parse(ok));
}
/** Connections of the same provider as `providerId`; a connection without a provider id is only its own family. */
export function family(connections:readonly RouterConnection[],of:RouterConnection):RouterConnection[]{
 return connections.filter(item=>usable(item)&&(of.providerId?item.providerId===of.providerId:item.id===of.id));
}

/**
 * The best model of `tier` the provider family offers, or null: the tier table's pick order (capability for the price,
 * model-tiers.ts), a newer model the table does not list first. Models on connections billed like `of` come first (a run on a
 * subscription moves to the subscription's frontier model, gpt-6.2-astra, not to gpt-6.3-astra that only an API key lists), and a
 * connection that needs payment is never picked. Within each billing kind an older generation of a family the kind also offers a
 * newer one of is left out (model-tiers `latestGeneration`).
 */
export function pickTierModel(connections:readonly RouterConnection[],of:RouterConnection,tier:NativeTier):{model:string;name?:string;connectionId:string}|null{
 const kind=payPerUse(of);
 const eligible=family(connections,of).filter(connection=>!reauthenticationRequired(connection)&&!needsPayment(connection)&&!isOllamaProvider(connection.providerId)&&(!/^(anthropic|openai(?:-codex)?|google)$/.test(of.providerId??'')||payPerUse(connection)===kind));
 const now=Date.now();
 // A refusal must not introduce paid escalation where this tier previously had a sign-in model.
 const refusedSignIn=!kind&&eligible.some(connection=>!payPerUse(connection)&&refusedModels(connection,now).some(item=>connection.models.some(model=>model.id===item.id&&autoTierFor(model)===tier)));
 const all=eligible.filter(connection=>!refusedSignIn||!payPerUse(connection)).flatMap(connection=>serving(connection,now).models.filter(model=>autoTierFor(model)===tier&&(!isOpenAIChatGPT(of)||sameAstraRoute(of,connection,model.id))).map(model=>({id:model.id,model:model.id,...model.name?{name:model.name}:{},connectionId:connection.id,same:payPerUse(connection)===kind})));
 const options=[...latestGeneration(all.filter(item=>item.same)),...latestGeneration(all.filter(item=>!item.same))];
 // Ties (the same model on several accounts) keep the conversation's own connection.
 const ranked=rankTierModels(options),at=(item:{id:string})=>ranked.findIndex(other=>other.id===item.id);
 options.sort((a,b)=>Number(b.same)-Number(a.same)||at(a)-at(b)||Number(b.connectionId===of.id)-Number(a.connectionId===of.id));
 const best=options[0];
 return best?{model:best.model,...best.name?{name:best.name}:{},connectionId:best.connectionId}:null;
}

/**
 * `pickTierModel` with heavy read as before 2026-12-19 (heavy or frontier: the provider's heavy model, else its frontier one, as
 * OpenAI uses Sol if Astra is blocked or absent; frontier the other way round), for choices that must not change with the fourth tier (a project's
 * orchestrator tier, failover stand-ins, /goal evaluator tiers).
 */
export function pickLegacyTierModel(connections:readonly RouterConnection[],of:RouterConnection,tier:NativeTier):ReturnType<typeof pickTierModel>{
 if(tier==='heavy')return pickTierModel(connections,of,'heavy')??pickTierModel(connections,of,'frontier')??(isOpenAIChatGPT(of)||of.providerId==='openai'?pickTierModel(connections,of,'standard'):null);
 if(tier==='frontier')return pickTierModel(connections,of,'frontier')??pickLegacyTierModel(connections,of,'heavy');
 return pickTierModel(connections,of,tier);
}

/** A model named by the orchestrator ("sonnet", "claude-opus-5-5", "Claude Haiku 5.5") within the family, newest first. */
export function findModel(connections:readonly RouterConnection[],of:RouterConnection,wanted:string):{model:string;name?:string;connectionId:string}|null{
 const text=wanted.trim().toLowerCase();
 if(!text)return null;
 const options=family(connections,of).flatMap(connection=>{
  const saved=findCatalogModel(connection.models,text);
  return (saved&&saved.id===text?[saved]:connection.models).map(model=>({model:model.id,...model.name?{name:model.name}:{},connectionId:connection.id}));
 });
 const exact=options.filter(item=>item.model.toLowerCase()===text||item.name?.toLowerCase()===text);
 const loose=exact.length?exact:options.filter(item=>!isOrchestratorModel(item.model)||isOrchestratorModel(text)).filter(item=>item.model.toLowerCase().includes(text)||item.name?.toLowerCase().includes(text));
 loose.sort((a,b)=>byModel(a,b)||Number(b.connectionId===of.id)-Number(a.connectionId===of.id));
 return loose[0]??null;
}

/** Above this share of a live window an account counts as out of quota. */
export const exhaustedAt=98;
export const quotaFamily=(text:string)=>/(opus|sonnet|haiku|fable|mythos|sol|terra|luna|astra)/i.exec(text)?.[1]?.toLowerCase();
export const isFable=(model:string)=>quotaFamily(model)==='fable';
export function quotaWindows(connection:RouterConnection,model?:string):(RouterWindow&{key:string;seconds:number})[]{
 const usage=connection.account?.usage;
 return Object.entries(usage??{}).flatMap(([key,value])=>{
  if(!value||typeof value!=='object')return [];
  const window=value as Partial<RouterWindow>,scope=quotaFamily(key);
  if((model&&scope&&scope!==quotaFamily(model))||typeof window.usedPercent!=='number'||!Number.isFinite(window.usedPercent))return [];
  const seconds=window.windowSeconds??(/seven|7d|week/i.test(key)?604800:/thirty|30d|month/i.test(key)?2592000:/day|1d/i.test(key)?86400:18000);
  return [{...window,key,seconds,usedPercent:Math.max(0,Math.min(100,window.usedPercent))}];
 });
}
export const liveWindow=(window:RouterWindow,now:number)=>window.resetsAt===undefined||window.resetsAt*1000>now;
/** Claude marks the whole reading rejected when an account window is full. A rejected login is a separate state. */
const fullAccountWindows=(connection:RouterConnection)=>quotaWindows(connection,'account').filter(window=>window.usedPercent>=100);
export function usageRejected(connection:RouterConnection,now:number):boolean{
 if(connection.account?.usage?.status!=='rejected')return false;
 const full=fullAccountWindows(connection);
 // Without windows that explain the rejection (or a reset time), keep treating it as a refusal.
 return !full.length||full.some(window=>liveWindow(window,now));
}
/** Failed checks are not readings. A quota-shaped rejection can still name the exhausted windows and their reset times. */
export function spentWindows(connection:RouterConnection,model:string|undefined,now:number,threshold=exhaustedAt){
 const usage=connection.account?.usage,checked=Date.parse(usage?.checkedAt??'');
 if(!usage||!Number.isFinite(checked)||checked>now||now-checked>storedQuotaMaxAgeMs)return [];
 if(usage.status&&!['ok','allowed','allowed_warning'].includes(usage.status)&&!(usage.status==='rejected'&&fullAccountWindows(connection).length))return [];
 return quotaWindows(connection,model).filter(window=>window.usedPercent>=threshold&&liveWindow(window,now)&&now-checked<window.seconds*1000);
}
/** Near-limit accounts can rest, but keep the existing, stricter evidence required to spend money. */
export const confirmedSpentWindows=(connection:RouterConnection,model:string|undefined,now:number)=>
 !connection.account?.usage?.status||connection.account.usage.status==='ok'?spentWindows(connection,model,now,100):[];
const period=(connection:RouterConnection,model:string)=>quotaWindows(connection,model).sort((a,b)=>b.seconds-a.seconds)[0];

/** Whether this account's plan is used up now for `model` (or it was refused), for a request that must not go anywhere else (auto-mode.ts). */
export const accountSpent=(connection:RouterConnection,model:string|undefined,now=Date.now())=>spentWindows(connection,model,now).length>0||connection.account?.state==='rejected'||usageRejected(connection,now)||needsPayment(connection);

/**
 * The accounts that can serve `model`, best first: usable ones by how soon their quota period ends (unknown last), then by
 * lower short-window use, then the conversation's own connection; accounts out of quota or cooling down come after all of them,
 * so a run still gets an account when every one is spent.
 */
export function rankAccounts(connections:readonly RouterConnection[],requested:Choice,{now=Date.now(),cooling=new Map<string,number>()}:{now?:number;cooling?:ReadonlyMap<string,number>}={}):RouterConnection[]{
 const own=connections.find(item=>item.id===requested.connectionId);
 if(!own)return [];
 const candidates=family(connections,own).filter(item=>!reauthenticationRequired(item)&&sameAstraRoute(own,item,requested.model)&&findCatalogModel(item.models,requested.model));
 const blocked=(item:RouterConnection)=>spentWindows(item,requested.model,now).length>0||item.account?.state==='rejected'||usageRejected(item,now)||(cooling.get(item.id)??0)>now||quarantined(item,requested.model,now)||modelRefused(item,requested.model,now);
 const ends=(item:RouterConnection)=>{const window=period(item,requested.model);return window?.resetsAt!==undefined&&window.resetsAt*1000>now?window.resetsAt:Infinity;};
 const short=(item:RouterConnection)=>item.account?.usage?.fiveHour?.usedPercent??0;
 return [...candidates].sort((a,b)=>Number(blocked(a))-Number(blocked(b))||ends(a)-ends(b)||short(a)-short(b)||Number(b.id===own.id)-Number(a.id===own.id));
}

/** Error codes of a quota or rate-limit failure: the worker's category and the host's classified provider code. */
export const quotaCodes:ReadonlySet<string>=new Set(['rate_limited','quota_exceeded','provider_rate_limited','provider_billing']);
/** True when a failure looks like the account ran out of quota or was rate limited, so another account may succeed. */
export function quotaFailure(message:string|null|undefined,code?:string|null){
 return quotaCodes.has(code??'')||/\[provider_(rate_limited|billing) ·/.test(message??'')||/rate.?limit|\b429\b|quota|usage limit|too many requests|overloaded|\b529\b|credit|exceeded your/i.test(message??'');
}

const efforts:readonly NativeEffort[]=['off','minimal','low','medium','high','xhigh'];
/** The reasoning effort a child starts with for its tier (agent.modelEscalation "fixed"; "progressive" uses native-model-escalation `ladderEffort`). */
export const tierEffort:Record<NativeTier,NativeEffort>={light:'low',standard:'medium',heavy:'high',frontier:'high'};
/** One retry's worth of more thinking: at least `high`, or one step above it. */
export function raisedEffort(effort:NativeEffort):NativeEffort|null{
 const index=efforts.indexOf(effort);
 if(index>=efforts.length-1)return null;
 return efforts[Math.max(index+1,efforts.indexOf('high'))]!;
}
