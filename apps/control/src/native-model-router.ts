import type {NativeEffort,NativeTier} from '@agent-os/contracts/native-agent';
import {compareModels,versionOf} from '@agent-os/contracts/model-catalog';
import {quarantined,type ConnectionHealth} from './provider-health.ts';

/**
 * Picks models and accounts for the native agent.
 * - Accounts: when several connections of one provider (several Claude or several ChatGPT/Codex sign-ins) offer the model a run
 *   asks for, native-account-balancer.ts spreads runs over them by weight (quota left, reset time, plan size, the owner's weights,
 *   errors, runs in progress). `rankAccounts` below is the older priority order (the account whose quota period ends soonest takes
 *   every run), still used by the "priority" setting and for checks. Accounts out of quota, refused or cooling down are skipped.
 * - Models: a child agent's tier picks the family member: light (Haiku, Luna), standard (Sonnet, Terra), heavy (Opus, Sol),
 *   newest version first, within the provider of the conversation's own model. Gemini: light Hydrogen / Flash-Lite, standard
 *   Neon / Flash, heavy Carbon / Pro. Meta Muse: light Ember, standard Spark, heavy Wonder; Contributor-mode variants (Meta may
 *   train on their traffic) and deprecated Gemini 4 Argon are never picked by tier, only when named. Models are ranked by the same rule the model
 *   pickers list them in (`compareModels` in @agent-os/contracts/model-catalog: newest version, then the more capable family).
 */

export interface RouterWindow {usedPercent:number;resetsAt?:number;windowSeconds?:number}
export interface RouterConnection {
 id:string;label?:string;providerId?:string;status:string;models:{id:string;name?:string}[];
 /** The login method (an API key or a subscription sign-in): API keys are used after the subscriptions (native-account-balancer.ts). */
 methodId?:string;
 account?:{state?:string;usage?:{checkedAt:string;fiveHour?:RouterWindow;sevenDay?:RouterWindow;status?:string}};
 /** The subscription plan the credential names ("Claude Max", detail "20x"): its size weighs the account (native-account-balancer.ts). */
 plan?:{name?:string;detail?:string;known?:boolean};
 /** Set aside after a request found it broken (provider-health.ts): used only when no healthy account can serve. */
 health?:ConnectionHealth|undefined;
}
export interface Choice {connectionId:string;model:string}

const tierPatterns:Record<NativeTier,RegExp>={
 // A Gemini Flash that is not Flash-Lite is Gemini's standard tier; Flash of other providers stays light.
 light:/haiku|luna|\bmini\b|-mini\b|nano|(?<!gemini[- ][\d.]{1,6}[- ])flash|lite|hydrogen|ember/i,
 heavy:/opus|(^|[-_ ])sol($|[-_ ])|(^|[-_ ])pro($|[-_ ])|carbon|wonder/i,
 standard:/sonnet|terra|neon|spark|gemini[- ][\d.]{1,6}[- ]flash/i,
};
/** Never picked by tier: Meta's Contributor-mode variants and models the provider has deprecated. */
const untiered=/contributor|gemini-4-argon/i;
export const tierOrder:readonly NativeTier[]=['light','standard','heavy'];
/** The tier a model belongs to by its name, or null for a family the router does not know (it is then never picked by tier). */
export function tierOf(model:{id:string;name?:string}):NativeTier|null{
 const text=model.id+' '+(model.name??'');
 if(untiered.test(text))return null;
 for(const tier of ['light','heavy','standard'] as const)if(tierPatterns[tier].test(text))return tier;
 return null;
}
export const nextTier=(tier:NativeTier):NativeTier|null=>tierOrder[tierOrder.indexOf(tier)+1]??null;

export {versionOf};
/** Best first: the model-catalog order (newest version, then the more capable family). */
const byModel=(a:{model:string;name?:string},b:{model:string;name?:string})=>compareModels({id:a.model,...a.name?{name:a.name}:{}},{id:b.model,...b.name?{name:b.name}:{}});

const usable=(connection:RouterConnection)=>connection.status==='configured';
/** Connections of the same provider as `providerId`; a connection without a provider id is only its own family. */
export function family(connections:readonly RouterConnection[],of:RouterConnection):RouterConnection[]{
 return connections.filter(item=>usable(item)&&(of.providerId?item.providerId===of.providerId:item.id===of.id));
}

/** The newest model of `tier` the provider family offers, or null. */
export function pickTierModel(connections:readonly RouterConnection[],of:RouterConnection,tier:NativeTier):{model:string;name?:string;connectionId:string}|null{
 const options=family(connections,of).flatMap(connection=>connection.models.filter(model=>tierOf(model)===tier).map(model=>({model:model.id,...model.name?{name:model.name}:{},connectionId:connection.id})));
 // Aliases without a version ("claude-sonnet-latest") rank below numbered ones; ties keep the conversation's own connection.
 options.sort((a,b)=>byModel(a,b)||Number(b.connectionId===of.id)-Number(a.connectionId===of.id));
 return options[0]??null;
}

/** A model named by the orchestrator ("sonnet", "claude-opus-5-5", "Claude Haiku 5.5") within the family, newest first. */
export function findModel(connections:readonly RouterConnection[],of:RouterConnection,wanted:string):{model:string;name?:string;connectionId:string}|null{
 const text=wanted.trim().toLowerCase();
 if(!text)return null;
 const options=family(connections,of).flatMap(connection=>connection.models.map(model=>({model:model.id,...model.name?{name:model.name}:{},connectionId:connection.id})));
 const exact=options.filter(item=>item.model.toLowerCase()===text||item.name?.toLowerCase()===text);
 const loose=exact.length?exact:options.filter(item=>item.model.toLowerCase().includes(text)||item.name?.toLowerCase().includes(text));
 loose.sort((a,b)=>byModel(a,b)||Number(b.connectionId===of.id)-Number(a.connectionId===of.id));
 return loose[0]??null;
}

/** Above this share of a window an account counts as out of quota until the window resets. */
export const exhaustedAt=98;
/** The window whose end is "the quota expiring": the longest one the provider reports (the 7-day one for Claude). */
function period(connection:RouterConnection):RouterWindow|undefined{
 const usage=connection.account?.usage;
 if(!usage)return undefined;
 const windows=[usage.sevenDay,usage.fiveHour].filter((window):window is RouterWindow=>!!window);
 return windows.sort((a,b)=>(b.windowSeconds??(b===usage.sevenDay?604800:18000))-(a.windowSeconds??(a===usage.sevenDay?604800:18000)))[0];
}
function exhausted(connection:RouterConnection,now:number){
 const usage=connection.account?.usage;
 if(connection.account?.state==='rejected'||usage?.status==='rejected')return true;
 return [usage?.fiveHour,usage?.sevenDay].some(window=>!!window&&window.usedPercent>=exhaustedAt&&(window.resetsAt===undefined||window.resetsAt*1000>now));
}

/**
 * The accounts that can serve `model`, best first: usable ones by how soon their quota period ends (unknown last), then by
 * lower short-window use, then the conversation's own connection; accounts out of quota or cooling down come after all of them,
 * so a run still gets an account when every one is spent.
 */
export function rankAccounts(connections:readonly RouterConnection[],requested:Choice,{now=Date.now(),cooling=new Map<string,number>()}:{now?:number;cooling?:ReadonlyMap<string,number>}={}):RouterConnection[]{
 const own=connections.find(item=>item.id===requested.connectionId);
 if(!own)return [];
 const candidates=family(connections,own).filter(item=>item.models.some(model=>model.id===requested.model));
 const blocked=(item:RouterConnection)=>exhausted(item,now)||(cooling.get(item.id)??0)>now||quarantined(item,requested.model,now);
 const ends=(item:RouterConnection)=>{const window=period(item);return window?.resetsAt!==undefined&&window.resetsAt*1000>now?window.resetsAt:Infinity;};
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
/** The reasoning effort a child starts with for its tier. */
export const tierEffort:Record<NativeTier,NativeEffort>={light:'low',standard:'medium',heavy:'high'};
export const effortRank=(effort:NativeEffort)=>efforts.indexOf(effort);
/** One retry's worth of more thinking: at least `high`, or one step above it. */
export function raisedEffort(effort:NativeEffort):NativeEffort|null{
 const index=efforts.indexOf(effort);
 if(index>=efforts.length-1)return null;
 return efforts[Math.max(index+1,efforts.indexOf('high'))]!;
}
