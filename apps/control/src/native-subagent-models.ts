import {astraAccessReason,isGatedModel,isOpenAIApiKey,isOpenAIChatGPT} from '@agent-os/contracts/openai-model-access';
import {isOllamaProvider} from '@agent-os/contracts/ollama';
import {antigravityGemini,isOrchestratorModel} from '@agent-os/contracts/antigravity-gemini';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {NativeTier,type NativeEffort} from '@agent-os/contracts/native-agent';
import {compareModels,findCatalogModel,groupProviders,providerKey,type ProviderGroup} from '@agent-os/contracts/model-catalog';
import {accountTier,type AccountOptions,type AccountTier} from './native-account-balancer.ts';
import {latestGeneration,rankTierModels,tierEntry as modelTierEntry} from './model-tiers.ts';
import {autoTierOf} from './model-allowlist.ts';
import {findModel,isFable,modelRefused,needsPayment,confirmedSpentWindows,serving,tierOf,tierOrder,type Choice,type RouterConnection} from './native-model-router.ts';

/*
 * Which model a child agent (spawn_agent) runs on, across every signed-in provider (2026-12-18, owner request: "gpt·gemini 계열도
 * 적극적으로, 크기별로 다양하게, haiku·luna 같은 소형도").
 *
 * Tiers come from the tier table (model-tiers.ts, docs/model-tiers.md; the name rule of native-model-router `tierOf` only for
 * models the table does not list):
 *   light    Claude Haiku · OpenAI Luna/mini/nano · Gemini Flash-Lite · Muse Ember
 *   standard Claude Sonnet · OpenAI Sol/Terra · Gemini Hydrogen/Flash · Muse Spark
 *   heavy    Claude Opus · Gemini Carbon/Neon/Pro · Muse Wonder (OpenAI has none: Sol stands in at high effort)
 *   frontier Claude Fable/Mythos · OpenAI Astra (Gemini has none)
 * Each connected provider offers its best model of the tier (the table's pick order, the newest generation of a family unless an
 * older one is meaningfully cheaper: model-tiers `latestGeneration`). Frontier models require an enabled scope or per-child approval.
 *
 * Subscriptions first, API keys as the fallback (2026-12-18, owner request: "모델을 자동으로 선택할 때에는 구독 계정들만 먼저 LB로
 * 거치고 api들은 fallback으로만 동작하게 해"). The candidates come in two layers, across providers:
 *   1. subscription  every provider with a subscription sign-in (OAuth / imported login, anything with a plan or quota windows,
 *                    native-account-balancer `accountTier`) offers the best model of the tier its subscription accounts serve;
 *   2. api           the providers' API-key connections (and accounts the owner set to "last") — pay per token.
 * A child works through AgentOS tools, so an automatic pick leaves out a connection that only answers in text (the Antigravity
 * CLI, `agy`); a model the main agent or the owner's tier list names is used as named. A usable CLI left out this way never
 * opens the paid fallback: with no other subscription to serve, the child keeps the parent's model.
 * A spawn tries eligible sign-ins first. Automatic paid routing requires both API permission and confirmed exhaustion;
 * generic cooldowns, connection errors and weight zero do not count. Explicit API choices and exact pins are separate.
 * Within a layer:
 *   - `spread` (default): the provider with the fewest children working now, ties in turn (round robin per tier), so consecutive
 *     children go to different providers; a provider that cannot serve now is skipped while another can.
 *   - `ordered`: the first candidate that can serve (the parent's provider first, or the owner's list in its order).
 *   - `parent`: only the parent's provider, as before 0.1.28.
 * `api: never` disables paid routing. Both `fallback` and `mix` permit paid fallback with quota evidence.

 */

const entry=z.string().trim().min(1).max(160);
export const PinnedTierModel=z.object({connectionId:z.string().min(1).max(200),model:z.string().min(1).max(256),provider:z.string().min(1).max(200),billing:z.enum(['subscription','api'])}).strict();
export type PinnedTierModel=z.infer<typeof PinnedTierModel>;
export const frontierScopes=['anthropic','openai','fable','mythos','astra'] as const;
const FrontierScopes=z.array(z.enum(frontierScopes)).min(1).max(frontierScopes.length);
const tierEntry=z.union([entry,PinnedTierModel]);
export function tierPins(value:unknown){
 const setting=SubagentModels.safeParse(value);
 return setting.success?tierOrder.map(tier=>setting.data[tier]?.filter(item=>typeof item!=='string')??[]):[];
}
export const apiModes=['fallback','mix','never'] as const;
export const SubagentModels=z.object({
 mode:z.enum(['spread','ordered','parent']).default('spread'),
 /** API-key connections: only when no subscription can serve (fallback), as ordinary candidates (mix), or never. */
 api:z.enum(apiModes).default('fallback'),
 ordered:z.array(NativeTier).max(4).optional(),
 light:z.array(tierEntry).max(12).optional(),
 standard:z.array(tierEntry).max(12).optional(),
 heavy:z.array(tierEntry).max(12).optional(),
 frontier:z.array(tierEntry).max(12).optional(),
 exclude:z.array(entry).max(24).default([]),
 /** Automatic use: absent/blocked, all (legacy allow), or selected providers/families. */
 top:z.union([z.enum(['blocked','allow']),FrontierScopes]).optional(),
}).strict().superRefine((setting,ctx)=>{
 for(const tier of tierOrder){
  const list=setting[tier];
  if(list?.some(item=>typeof item!=='string')&&list.some(item=>typeof item==='string'))ctx.addIssue({code:'custom',path:[tier],message:'정확한 연결과 모델 별칭을 같은 등급에 섞을 수 없습니다.'});
 }
});
export type SubagentModels=z.infer<typeof SubagentModels>;
export const defaultSubagentModels:SubagentModels=SubagentModels.parse({});
export const subagentModelsFile='subagent-models.json';
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};

// Keep the legacy strict file readable on downgrade: it knows only an omitted top or "allow".
const frontierScopesFile='subagent-frontier-scopes.json';
export async function readSubagentModels(store:Pick<Store,'get'>|undefined):Promise<SubagentModels>{
 try{
  const text=await store?.get(subagentModelsFile),saved=text?SubagentModels.parse(JSON.parse(text)):defaultSubagentModels;
  if(saved.top!==undefined)return saved;
  const scopes=await store?.get(frontierScopesFile).then(value=>value?FrontierScopes.safeParse(JSON.parse(value)):undefined).catch(()=>undefined);
  return scopes?.success?{...saved,top:scopes.data}:saved;
 }catch{return defaultSubagentModels;}
}
export async function writeSubagentModels(store:Store,setting:SubagentModels){
 const {top,...legacy}=setting;
 await store.set(frontierScopesFile,JSON.stringify(Array.isArray(top)?top:null));
 const saved={...legacy,...top==='allow'?{top}:{}};
 await store.set(subagentModelsFile,JSON.stringify(isDefault(saved)?{}:saved));
}

export const isFrontier=(model:{id:string;name?:string|undefined})=>tierOf(model)==='frontier'||autoTierOf(model)==='frontier';
export function permitsModel(setting:Pick<SubagentModels,'top'>,model:{id:string;name?:string|undefined},provider?:string|null):boolean{
 if(!isFrontier(model)||setting.top==='allow')return true;
 if(!Array.isArray(setting.top))return false;
 const entry=modelTierEntry(model),key=entry?.provider??(provider==='openai-codex'?'openai':provider);
 return setting.top.some(scope=>scope==='anthropic'||scope==='openai'?key===scope:entry?.family===scope||familyOf(scope,model));
}
export function permitsBinding(setting:Pick<SubagentModels,'top'>,connections:readonly RouterConnection[],binding:Choice):boolean{
 const connection=connections.find(item=>item.id===binding.connectionId);
 return permitsModel(setting,findCatalogModel(connection?.models??[],binding.model)??{id:binding.model},connection?.providerId);
}
export function frontierFiltered(setting:Pick<SubagentModels,'top'>,connections:readonly RouterConnection[]):RouterConnection[]{
 return connections.map(connection=>({...connection,models:connection.models.filter(model=>permitsModel(setting,model,connection.providerId))}));
}

/** Words the owner and the agent use for a provider, to the provider ids of the connections. */
const providerWords:Record<string,readonly string[]>={
 claude:['anthropic'],anthropic:['anthropic'],
 openai:['openai','openai-codex'],gpt:['openai','openai-codex'],chatgpt:['openai-codex','openai'],codex:['openai-codex'],
 gemini:[antigravityGemini.providerId,'google','google-gemini-cli','google-vertex'],google:['google','google-gemini-cli','google-vertex'],
 meta:['meta'],muse:['meta'],grok:['xai'],xai:['xai'],
};
const tierWords:Record<string,NativeTier>={light:'light',small:'light',standard:'standard',medium:'standard',heavy:'heavy',large:'heavy',frontier:'frontier',top:'frontier'};
const escape=(text:string)=>text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
/** "flash" matches gemini-3.8-flash but not gemini-3.5-flash-lite; "mini" never matches inside "gemini". */
function familyPattern(family:string):RegExp{
 const words=family.toLowerCase().split(/[-_.\s]+/).filter(Boolean).map(escape).join('[-_.\\s]?');
 return new RegExp('(?:^|[^a-z0-9])'+words+'(?![-_.\\s]?(?:lite|mini|nano)(?:$|[^a-z]))(?=$|[^a-z])','i');
}
const familyOf=(family:string,model:{id:string;name?:string|undefined})=>{const pattern=familyPattern(family);return pattern.test(model.id)||!!model.name&&pattern.test(model.name);};

type Group=ProviderGroup<RouterConnection>;
/** Subscription or pay-per-use (an API key): the account balancer's rule, with the owner's per-account "last" option. */
export type Billing=AccountTier;
export type BillingOf=(connection:RouterConnection)=>Billing;
/** The billing kind of each connection, with the owner's account options (models.accountOptions `tier: last`). */
export const billingKind=(options:Readonly<Record<string,AccountOptions>>={}):BillingOf=>connection=>accountTier(connection,options[connection.id]);

/** The provider groups a word names: an alias (claude, openai, gemini, …), a provider id or its display name. */
export function groupsNamed(groups:readonly Group[],word:string):Group[]{
 const text=word.trim().toLowerCase(),ids=providerWords[text]??[text];
 return groups.filter(group=>ids.includes(group.providerId??'')||group.key.toLowerCase()===text||group.name.toLowerCase()===text);
}
export interface Candidate extends Choice {name?:string|undefined;provider:string;providerName:string;/** The kind of the connections it was found on. */billing:Billing;/** Set when the provider has no model of the tier asked and this is its model of the nearest tier above. */filled?:NativeTier|undefined}
const explicitGeminiApi=(name:string)=>/^google\s*[:/]/i.test(name.trim());
const candidate=(group:Group,model:Group['models'][number],prefer:string|undefined,billing:Billing):Candidate=>({
 connectionId:prefer&&model.connectionIds.includes(prefer)?prefer:model.connectionIds[0]!,model:model.id,...model.name?{name:model.name}:{},provider:group.key,providerName:group.name,billing,
});
/** A model's family without its version: gpt-6.3-astra and gpt-6.2-astra are both "gpt-#-astra", claude-opus-5-5 "claude-opus-#". */
export const familyKey=(id:string)=>id.toLowerCase().replace(/\d+(?:[.-]\d+)*/g,'#');
/**
 * The models of the same family as `asked` (other versions) that `groups` offer, newest first: what a subscription offers in place
 * of a model only an API key lists (ChatGPT Prolite has gpt-6.2-astra, not gpt-6.3-astra).
 */
export function sameFamily(groups:readonly Group[],asked:readonly Candidate[],prefer:string|undefined,billing:Billing):Candidate[]{
 const out:Candidate[]=[];
 for(const item of asked){
  const key=familyKey(item.model);
  for(const group of groups)if(group.key===item.provider)for(const model of group.models)
   if(familyKey(model.id)===key&&tierOf(model)&&!out.some(seen=>seen.provider===group.key&&seen.model===model.id))out.push(candidate(group,model,prefer,billing));
 }
 return out.sort((a,b)=>compareModels({id:a.model,name:a.name},{id:b.model,name:b.name}));
}
/**
 * The best model of `tier` a provider offers (the tier table's pick order, older generations of a family it offers newer left out),
 * else its best of the nearest tier above (OpenAI has no heavy model: Astra stands in), or null.
 */
const standIns:Record<NativeTier,readonly NativeTier[]>={light:['light','standard','heavy'],standard:['standard','heavy'],heavy:['heavy','standard'],frontier:['frontier']};
/** A stand-in from a tier above costs more than asked: only for lack of any other. One from below shares the work. */
const dearer=(item:Candidate,tier:NativeTier)=>!!item.filled&&tierOrder.indexOf(item.filled)>tierOrder.indexOf(tier);
function tierModel(group:Group,tier:NativeTier,prefer:string|undefined,billing:Billing,auto=true):Candidate|null{
 // An automatic pick only sees the models of the owner's slots (model-allowlist.ts); a tier named for one provider ("gemini:light") falls back to the name rule.
 const tierFor=auto?autoTierOf:tierOf;
 // Without a model of the tier the nearest one stands in, never the top price class: a heavy task goes to the provider's standard model
 // (at high effort), not to Fable or Astra (owner, 2026-12-26: those are for work the others failed at).
 for(const level of standIns[tier]){
  const model=rankTierModels(latestGeneration(group.models.filter(item=>tierFor(item)===level)))[0];
  if(model)return {...candidate(group,model,prefer,billing),...level!==tier?{filled:level}:{}};
 }
 return null;
}

/**
 * The models a name stands for, best first: `provider:family` / `provider:tier`, `provider/model`, an exact id or name anywhere
 * (the parent's provider first), a loose match in the parent's provider (the old rule), then a loose match anywhere.
 */
export function resolveModelName(groups:readonly Group[],wanted:string,own?:RouterConnection,billing:Billing='subscription'):Candidate[]{
 const text=wanted.trim(),lower=text.toLowerCase();
 if(!text)return [];
 const ownKey=own?providerKey(own):undefined,prefer=own?.id;
 const colon=/^([a-z][a-z0-9 .-]*):(.+)$/i.exec(text);
 const named=colon?groupsNamed(groups,colon[1]!):[];
 if(colon&&named.length){
  const family=colon[2]!.trim().toLowerCase(),tier=tierWords[family];
  if(tier)return named.map(group=>tierModel(group,tier,prefer,billing)??tierModel(group,tier,prefer,billing,false)).filter((item):item is Candidate=>!!item);
  const found=named.flatMap(group=>group.models.filter(model=>familyOf(family,model)&&(!isOrchestratorModel(model.id)||isOrchestratorModel(family))).map(model=>candidate(group,model,prefer,billing)));
  return found.sort((a,b)=>compareModels({id:a.model,name:a.name},{id:b.model,name:b.name}));
 }
 const slash=text.indexOf('/');
 if(slash>0){
  const named=groupsNamed(groups,text.slice(0,slash)),rest=text.slice(slash+1).toLowerCase();
  const found=named.flatMap(group=>{const model=findCatalogModel(group.models,rest);return model?[candidate(group,model,prefer,billing)]:[];});
  if(found.length)return found;
 }
 const all=groups.flatMap(group=>group.models.map(model=>({group,model})));
 const exact=all.flatMap(({group,model})=>{const saved=findCatalogModel([model],lower);return saved||model.name?.toLowerCase()===lower?[{group,model:saved??model}]:[];});
 if(exact.length)return exact.sort((a,b)=>Number(b.group.key===ownKey)-Number(a.group.key===ownKey)).map(({group,model})=>candidate(group,model,prefer,billing));
 if(own){
  const local=findModel(groups.flatMap(group=>group.connections),own,text);
  const group=local?groups.find(item=>item.key===ownKey):undefined,model=findCatalogModel(group?.models??[],local?.model);
  if(group&&model)return [candidate(group,model,prefer,billing)];
 }
 const loose=all.filter(({model})=>!isOrchestratorModel(model.id)||isOrchestratorModel(lower)).filter(({model})=>model.id.toLowerCase().includes(lower)||!!model.name?.toLowerCase().includes(lower));
 return loose.sort((a,b)=>compareModels(a.model,b.model)).map(({group,model})=>candidate(group,model,prefer,billing));
}

/** Whether an exclusion (or a list entry) names this candidate: its provider, its model id, a `provider:family`, or a family word. */
export function entryMatches(groups:readonly Group[],entry:string,item:Candidate):boolean{
 const text=entry.trim().toLowerCase();
 if(!text)return false;
 if(item.model.toLowerCase()===text||item.name?.toLowerCase()===text)return true;
 if(groupsNamed(groups,text).some(group=>group.key===item.provider))return true;
 const colon=/^([a-z][a-z0-9 .-]*):(.+)$/i.exec(text);
 if(colon){
  if(!groupsNamed(groups,colon[1]!).some(group=>group.key===item.provider))return false;
  const family=colon[2]!.trim(),tier=tierWords[family];
  return tier?tierOf({id:item.model,...item.name?{name:item.name}:{}})===tier:familyOf(family,{id:item.model,name:item.name});
 }
 if(text.includes('/')){const slash=text.indexOf('/');return groupsNamed(groups,text.slice(0,slash)).some(group=>group.key===item.provider)&&item.model.toLowerCase()===text.slice(slash+1);}
 return familyOf(text,{id:item.model,name:item.name});
}

/** The provider groups of each billing kind: a provider with a subscription and an API key is in both, each with its own models. */
export function groupsBy(connections:readonly RouterConnection[],kind:BillingOf,first:string|null){
 const configured=connections.filter(item=>item.status==='configured');
 return {
  all:groupProviders(connections,{first}),
  subscription:groupProviders(configured.filter(item=>kind(item)==='subscription').map(item=>serving(item)),{first}),
  // An API key that needs payment (a billing failure and no success since) is no candidate until a request on it works again.
  api:groupProviders(configured.filter(item=>kind(item)==='api'&&!needsPayment(item)).map(item=>serving(item)),{first}),
 };
}
export const orderedTier=(setting:SubagentModels,tier:NativeTier)=>!!setting[tier]?.length&&(!!setting.ordered?.includes(tier)||setting[tier]!.some(item=>typeof item!=='string'));
export function pinnedCandidate(groups:readonly Group[],pin:PinnedTierModel):Candidate|null{
 const group=groups.find(item=>item.key===pin.provider&&item.connections.some(c=>c.id===pin.connectionId));
 if(!group)return null;
 const model=group.connections.find(c=>c.id===pin.connectionId)?.models.find(m=>m.id===pin.model);
 if(!model)return null;
 return {provider:group.key,providerName:group.name,connectionId:pin.connectionId,model:pin.model,name:model.name,billing:pin.billing,pinned:true};
}
export interface Layers {
 subscription:Candidate[];api:Candidate[];
 /** Both layers as one list for api "mix": the owner's list order when there is one (subscription before API for one entry), else subscriptions first. */
 mixed:Candidate[];
 /** Subscription candidates an automatic pick left out because their connection only answers in text. */
 textOnly:Candidate[];
}
/** The candidates of a tier in their two layers: the owner's list for the tier, else each provider's best model of it. */
export function tierLayers(connections:readonly RouterConnection[],tier:NativeTier,setting:SubagentModels,own?:RouterConnection,kind:BillingOf=billingKind()):Layers{
 const ownKey=own?providerKey(own):null,groups=groupsBy(connections,kind,ownKey);
 const list=setting[tier],entryOf=new Map<Candidate,number>();
 const textOnly:Candidate[]=[];
 const ordered=orderedTier(setting,tier);
 const allowed=(item:Candidate)=>permitsBinding(setting,connections,item)&&!setting.exclude.some(excluded=>entryMatches(groups.all,excluded,item))&&(ordered||setting.mode!=='parent'||item.provider===ownKey);
 const layer=(billing:Billing):Candidate[]=>{
  const scope=groups[billing];
  let out:Candidate[]=[];
  if(list?.length){list.forEach((item,index)=>{
   if(typeof item!=='string'){
    const found=item.billing===billing?pinnedCandidate(scope,item):null;
    if(found&&scope.find(group=>group.key===found.provider)?.providerId!==antigravityGemini.providerId){out.push(found);entryOf.set(found,index);}
    return;
   }
   let resolved=resolveModelName(scope,item,own,billing).slice(0,1);
   // A model the subscriptions do not offer stands for their newest model of the same family (gpt-6.3-astra → gpt-6.2-astra).
   if(!resolved.length&&billing==='subscription')resolved=sameFamily(scope,resolveModelName(groups.all,item,own,billing).slice(0,1),own?.id,billing).slice(0,1);
   for(const found of resolved)if(!out.some(seen=>seen.provider===found.provider&&seen.model===found.model)){out.push(found);entryOf.set(found,index);}
  });}
  else{
   const toolless=(group:Group)=>group.providerId===antigravityGemini.providerId;
   const offered=(from:readonly Group[])=>from.map(group=>tierModel({...group,models:group.models.filter(model=>permitsModel(setting,model,group.providerId))},tier,own?.id,billing)).filter((item):item is Candidate=>!!item);
   if(billing==='subscription')textOnly.push(...offered(scope.filter(toolless)).filter(allowed));
   out=offered(scope.filter(group=>!toolless(group)&&!isOllamaProvider(group.providerId)));
   if(out.some(item=>!dearer(item,tier)))out=out.filter(item=>!dearer(item,tier));
  }
  return out.filter(allowed);
 };
 const subscription=layer('subscription');
 const keepApi=(item:Candidate)=>item.pinned||setting.api==='mix'||item.provider!=='google'||
  (!!list&&explicitGeminiApi(String(list[entryOf.get(item)??-1]??'')))||
  (own?.providerId!==antigravityGemini.providerId&&![...subscription,...textOnly].some(item=>item.provider===antigravityGemini.providerId));
 const api=setting.api==='never'?[]:layer('api').filter(item=>keepApi(item)&&(item.pinned||!isGatedModel(item.model)||item.provider!=='openai'||!connections.some(isOpenAIChatGPT)));
 const mixed=[...subscription,...api];
 if(list?.length)mixed.sort((a,b)=>(entryOf.get(a)??0)-(entryOf.get(b)??0));
 return {subscription,api,mixed,textOnly};
}
/** Every candidate of a tier in order: subscriptions first, then API keys (none with api "never"; the owner's order with "mix"). */
export function tierCandidates(connections:readonly RouterConnection[],tier:NativeTier,setting:SubagentModels,own?:RouterConnection,kind?:BillingOf):Candidate[]{
 const layers=tierLayers(connections,tier,setting,own,kind);
 return setting[tier]?.some(item=>typeof item!=='string')||setting.api==='mix'?layers.mixed:[...layers.subscription,...layers.api];
}

/** Whether a name an agent gave (id, provider/model, provider:family) stands for a frontier model. */
export function namesFrontier(connections:readonly RouterConnection[],model:string,own?:RouterConnection):boolean{
 const best=resolveModelName(groupProviders(connections,{first:own?providerKey(own):null}),model,own)[0];
 return !!best&&tierOf({id:best.model,...best.name?{name:best.name}:{}})==='frontier';
}

export interface ChildPickOptions {
 /** Only for resolving the exact billing route to show in a blocked frontier tier approval. */
 explicitFrontier?:boolean;
 own?:RouterConnection|undefined;
 tier:NativeTier;
 /** A model the main agent named (spawn_agent `model`). */
 model?:string|undefined;
 setting:SubagentModels;
 /** Whether an account of the candidate's billing kind offering its model can serve it now (`availability` builds it from the balancer). */
 open:(candidate:Candidate)=>boolean;
 /** Live provider quota evidence, including typed runtime limits. */
 quotaConfirmed?:((connection:RouterConnection,model:string)=>boolean)|undefined;
 /** Why a candidate cannot serve now ("한도 소진"), for the reply when the API fallback is used. */
 why?:((candidate:Candidate)=>string|null)|undefined;
 /** Subscription or API key per connection (default: the balancer's rule without the owner's options). */
 kind?:BillingOf|undefined;
 /** Children working now per provider key. */
 load:ReadonlyMap<string,number>;
 /** Round-robin position per tier, kept by the caller across spawns. */
 rotation:Map<string,number>;
}
export interface ChildPick {
 binding:Choice;tier:NativeTier|null;provider:string;providerName:string;name?:string|undefined;
 /** Every candidate of the layer it was picked from, for the reply ("또는 …"). */candidates:Candidate[];named:boolean;
 billing:Billing;
 /** The tier of the model when it stands in for one the provider lacks (Sol for a heavy task). */standIn?:NativeTier|undefined;
 /** Quota evidence for a paid fallback or a family-level substitution. */fallback?:string|undefined;
 /** The model asked for when a subscription's model of the same family was picked in its place (only an API key offered it). */replaced?:string|undefined;
}

const blockedWords:Record<string,string>={exhausted:'한도 소진',cooling:'요청 한도 대기',quarantined:'오류 격리',manual:'가중치 0',expired:'구독 만료',reserve:'구독 우선 대기',billing:'결제 필요'};
/**
 * `open` and `why` from the balancer's account rows of a choice: a subscription candidate can serve when one of its provider's
 * subscription accounts is unblocked; an API candidate when one of the API accounts is (or is only held back for the
 * subscriptions of its own provider — 'reserve').
 */
export function availability(rows:(choice:Choice)=>readonly {tier:Billing;blocked:string|null;/** Only a burst limit of seconds holds it back (native-account-balancer.ts): no reason for another model. */brief?:true}[]){
 const mine=(item:Candidate)=>rows(item).filter(row=>row.tier===item.billing);
 return {
  open:(item:Candidate)=>mine(item).some(row=>row.blocked===null||row.brief||item.billing==='api'&&row.blocked==='reserve'),
  why:(item:Candidate)=>{const reasons=[...new Set(mine(item).map(row=>row.blocked).filter((value):value is string=>!!value).map(value=>blockedWords[value]??value))];return reasons.length?reasons.join('·'):null;},
 };
}
/** "구독", "API" (api mix) or "API 대체 — 구독 후보 쿼터 소진 (Claude 한도 소진, Codex 한도 소진) → API" for the reply and list_agents. */
export function billingNote(pick:Pick<ChildPick,'billing'|'fallback'|'replaced'>):string{
 if(pick.billing==='subscription')return pick.fallback?'구독 — '+pick.fallback:pick.replaced?'구독 — 구독에 없는 '+pick.replaced+' 대신 같은 계열':'구독';
 return pick.fallback?'API 대체 — '+pick.fallback+' → API':'API';
}

/** The child's model, or null when no connected provider has a model of the tier (the caller then keeps the parent's model). */
export function pickChildModel(connections:readonly RouterConnection[],options:ChildPickOptions):ChildPick|null{
 const {own,setting,open,load,rotation}=options,kind=options.kind??billingKind();
 const ownKey=own?providerKey(own):null,groups=groupsBy(connections,kind,ownKey);
 const confirmed=options.quotaConfirmed??((connection,model)=>confirmedSpentWindows(connection,model,Date.now()).length>0);
 const exhausted=(items:readonly Candidate[])=>items.length>0&&items.every(item=>{
  const matches=connections.filter(connection=>connection.status==='configured'&&providerKey(connection)===item.provider&&kind(connection)==='subscription'&&findCatalogModel(connection.models,item.model));
  return matches.length>0&&matches.every(connection=>confirmed(connection,item.model));
 });
 const quotaReason='구독 후보의 사용량 한도 소진 확인';
 const fableReason='Fable 사용량 한도 소진 확인 → Opus';
 const subscribedOpus=(items:readonly Candidate[])=>{
  const fable=items.filter(item=>isFable(item.model));
  return exhausted(fable)?tierLayers(connections,'heavy',{...setting,heavy:[]},own,kind).subscription.find(item=>fable.some(from=>from.provider===item.provider)&&/opus/i.test(item.model)&&open(item)):undefined;
 };
 const pickOf=(chosen:Candidate,candidates:Candidate[],named:boolean,tier:NativeTier|null,fallback?:string,replaced?:string):ChildPick=>({
  binding:{connectionId:chosen.connectionId,model:chosen.model,...chosen.pinned?{pinned:true as const,pinnedBilling:chosen.billing,pinnedProvider:chosen.provider}:{}},tier,provider:chosen.provider,providerName:chosen.providerName,...chosen.name?{name:chosen.name}:{},
  candidates,named,billing:chosen.billing,...chosen.filled?{standIn:chosen.filled}:{},...fallback?{fallback}:{},...replaced&&chosen.billing==='subscription'&&chosen.model!==replaced?{replaced}:{},
 });
 if(options.model){
  const slash=options.model.indexOf('/'),scope=slash>0?options.model.slice(0,slash).trim().toLowerCase():'',asked=slash>0?options.model.slice(slash+1):options.model;
  const apiAstra=scope==='openai-api'&&isGatedModel(asked);
  const astraSignIn=connections.find(item=>item.id===scope&&isOpenAIChatGPT(item))??(own&&isOpenAIChatGPT(own)?own:connections.find(isOpenAIChatGPT));
  const astraReason=astraAccessReason(astraSignIn,asked);
  if(astraReason&&!apiAstra)throw new AppError('invalid_input',astraReason,422);
  const all=resolveModelName(groups.all,apiAstra?'openai/'+asked:options.model,own),found=all.filter(item=>!setting.exclude.some(excluded=>entryMatches(groups.all,excluded,item)));
  if(all.length&&!found.length)throw new AppError('invalid_input','"'+options.model+'" is excluded by the owner\'s setting agent.subagentModels. Use tier or another model.',422);
  if(!found.length){
   const hints=groups.all.flatMap(group=>group.models.filter(model=>tierOf(model)).slice(0,6).map(model=>model.id)).slice(0,30);
   throw new AppError('invalid_input','No connected model matches "'+options.model+'". Use tier, provider:family (claude:haiku, openai:luna, gemini:flash) or one of: '+hints.join(', '),422);
  }
  // The same models, on the subscription connections that offer them first, then on the API keys.
  const on=(billing:Billing)=>found.flatMap(item=>{
   const group=groups[billing].find(other=>other.key===item.provider),model=findCatalogModel(group?.models??[],item.model);
   return group&&model?[candidate(group,model,own?.id,billing)]:[];
  });
  let subscriptions=on('subscription'),replaced:string|undefined;
  const acceptsGeminiApi=setting.api==='mix'||explicitGeminiApi(options.model)||
   (own?.providerId!==antigravityGemini.providerId&&!subscriptions.some(item=>item.provider===antigravityGemini.providerId));
  if(apiAstra) subscriptions=[];
  const offeredApis=on('api').filter(item=>!isGatedModel(item.model)||item.provider!=='openai'||apiAstra&&isOpenAIApiKey(connections.find(c=>c.id===item.connectionId)?.methodId));
  const apis=setting.api==='never'?[]:offeredApis.filter(item=>item.provider!=='google'||acceptsGeminiApi);
  if(!acceptsGeminiApi&&!subscriptions.length&&!apis.length&&offeredApis.some(item=>item.provider==='google'))
   throw new AppError('invalid_input','Gemini API is billed separately; explicitly choose google/<model> or select an Antigravity CLI model.',422);
  // Only an API key lists it (ChatGPT Prolite has no gpt-6.3-astra): the subscription's newest model of the same family goes first.
  if(!subscriptions.length&&setting.api!=='mix'){
   const same=sameFamily(groups.subscription,found,own?.id,'subscription').filter(item=>!setting.exclude.some(excluded=>entryMatches(groups.all,excluded,item)));
   if(same.length&&!apiAstra){subscriptions=same;replaced=found[0]!.model;}
  }
  if(!subscriptions.length&&!apis.length){
   // A named model can be retried explicitly if every account offering it refused it.
   const retry=found.flatMap(item=>{
    const group=groups.all.find(other=>other.key===item.provider);
    const connectionIds=group?.connections.filter(connection=>kind(connection)==='subscription'&&modelRefused(connection,item.model)).map(connection=>connection.id)??[];
    const model=findCatalogModel(group?.models??[],item.model);
    return group&&model&&connectionIds.length?[candidate(group,{...model,connectionIds},own?.id,'subscription')]:[];
   });
   if(retry.length)return pickOf(retry[0]!,retry,true,tierOf({id:retry[0]!.model}));
   const unpaid=connections.some(item=>item.status==='configured'&&kind(item)==='api'&&needsPayment(item)&&item.models.some(model=>found.some(other=>other.model===model.id)));
   if(unpaid)throw new AppError('invalid_input','"'+options.model+'" is offered only by an API key that needs payment (its last request failed for lack of credit: 결제 필요). Use tier or a model a subscription offers, or top up the key and run its connection test.',422);
   throw new AppError('invalid_input','"'+options.model+'" is offered only by an API key, and agent.subagentModels says api "never". Use tier or a model a subscription offers.',422);
  }
  const explicitApi=apiAstra||explicitGeminiApi(options.model)||connections.some(item=>item.id===scope&&kind(item)==='api'&&!connections.some(other=>providerKey(other)===scope&&kind(other)==='subscription'));
  const opus=!explicitApi&&!subscriptions.some(open)?subscribedOpus(subscriptions):undefined;
  if(opus)return pickOf(opus,[opus],true,'heavy',fableReason);
  const paid=explicitApi||exhausted(subscriptions)?apis:[];
  const ordered=explicitApi?[...paid,...subscriptions]:[...subscriptions,...paid];
  const best=ordered.find(open)??subscriptions[0]??(explicitApi?paid[0]:undefined);
  if(!best)throw new AppError('invalid_input','No eligible sign-in can serve this model; choose the API connection explicitly to use paid routing.',422);
  return pickOf(best,ordered,true,tierOf({id:best.model,...best.name?{name:best.name}:{}}),!explicitApi&&best.billing==='api'?quotaReason:undefined,replaced);
 }
 const layers=tierLayers(connections,options.tier,setting,own,kind);
 if(orderedTier(setting,options.tier)&&setting[options.tier]?.some(item=>typeof item!=='string')){
  const chosen=layers.mixed.find(item=>item.pinned&&open(item));
  return chosen?pickOf(chosen,layers.mixed,false,options.tier):null;
 }
 let candidates:Candidate[],pool:Candidate[],fallback:string|undefined;
 const prepaid=layers.subscription, ready=prepaid.filter(open);
 if(!ready.length&&layers.textOnly.some(open))return null;
 const opus=subscribedOpus(prepaid);
 if(opus)return pickOf(opus,[opus],false,'heavy',fableReason);
 const apis=layers.api.filter(item=>open(item)&&(item.pinned||options.explicitFrontier||exhausted(prepaid)));
 // A refusal can remove a provider from the visible tier but cannot create paid permission.
 const refused=connections.some(item=>item.status==='configured'&&kind(item)==='subscription'&&item.models.some(model=>autoTierOf(model)===options.tier&&modelRefused(item,model.id)&&!confirmed(item,model.id)));
 if(ready.length){candidates=prepaid;pool=ready;}
 else if(apis.length&&!refused){candidates=layers.api;pool=apis;fallback=quotaReason;}
 else {candidates=prepaid;pool=prepaid;}
 if(!candidates.length)return null;
 let chosen=pool[0]!;
 if(setting.mode==='spread'&&!orderedTier(setting,options.tier)&&pool.length>1){
  const least=Math.min(...pool.map(item=>load.get(item.provider)??0));
  const key=options.tier+(candidates===layers.api?':api':''),start=rotation.get(key)??0,size=candidates.length;
  const turn=(item:Candidate)=>((candidates.indexOf(item)-start)%size+size)%size;
  chosen=pool.filter(item=>(load.get(item.provider)??0)===least).sort((a,b)=>turn(a)-turn(b))[0]!;
  rotation.set(key,candidates.indexOf(chosen)+1);
 }
 return pickOf(chosen,candidates,false,options.tier,fallback);
}

/** "effort high" or "effort high (xhigh → high: the model's nearest level)". */
export function effortNote(asked:NativeEffort|undefined,used:NativeEffort|undefined):string{
 if(!used)return '';
 return 'effort '+used+(asked&&asked!==used?' ('+asked+' is not supported by this model; nearest level)':'');
}

// ---- the setting row (agentos_settings: agent.subagentModels) ----
const invalid=(message:string)=>new AppError('invalid_input',message,422);
function parseSetting(input:unknown):SubagentModels{
 let raw=input;
 if(typeof raw==='string'){
  const text=raw.trim(),word=text.toLowerCase();
  if(['auto','자동','default','기본','spread','null',''].includes(word))return defaultSubagentModels;
  if(['parent','부모','same','같은 프로바이더'].includes(word))return SubagentModels.parse({mode:'parent'});
  if(['ordered','순서'].includes(word))return SubagentModels.parse({mode:'ordered'});
  try{raw=JSON.parse(text);}catch{throw invalid('auto, parent, ordered 또는 JSON 객체여야 합니다.');}
 }
 if(raw===null)return defaultSubagentModels;
 const parsed=SubagentModels.safeParse(raw);
 if(!parsed.success)throw invalid('형식: {"mode":"spread|ordered|parent","api":"fallback|mix|never","light":["claude:haiku","openai:luna","gemini:flash-lite"],"standard":[…],"heavy":[…],"frontier":[…],"exclude":["google","gpt-5.4-nano"]} — '+parsed.error.issues.map(issue=>issue.path.join('.')+': '+issue.message).join('; '));
 return parsed.data;
}
const isDefault=(value:SubagentModels)=>value.mode==='spread'&&value.api==='fallback'&&!value.light&&!value.standard&&!value.heavy&&!value.frontier&&!value.exclude.length&&!value.ordered?.length&&(!value.top||value.top==='blocked');
export function subagentModelSettingRows(store:Store){
 return [{
  key:'agent.subagentModels',group:'에이전트',
  description:'하위 에이전트(spawn_agent)의 모델 선택. auto(기본): 구독(OAuth) 계정이 있는 프로바이더(Claude·OpenAI/Codex·Gemini 등)에서 등급별 모델(등급표 docs/model-tiers.md — light: Haiku·Luna·Flash-Lite, standard: Sonnet·Sol·Terra·Hydrogen, heavy: Opus·Carbon·Neon, frontier: Fable·Astra; 같은 계열은 최신 세대만)을 후보로 두고, 지금 일하는 하위 에이전트가 적은 프로바이더부터 번갈아 고릅니다(구독끼리 분산). API 키 연결은 대체로만: 구독 후보가 없거나 모두 한도 소진·대기·오류 격리일 때만 쓰고, 응답에 "API 대체"와 이유를 적습니다. api: "fallback"(기본) | "mix"(API도 일반 후보, 구독 다음 순서) | "never"(하위 에이전트에 API 키를 쓰지 않음). ordered: 후보 순서대로 첫 번째(쓸 수 있는 것). parent: 메인 에이전트와 같은 프로바이더만(이전 동작). 등급별 후보·순서(light/standard/heavy/frontier 배열, "provider:family" 또는 모델 id)와 제외(exclude: 프로바이더·모델·계열)를 JSON으로 정할 수 있습니다. 메인 에이전트가 model을 직접 지정하면 그 모델을 내는 구독 연결을 먼저, 없으면 API 키를 씁니다(제외한 것은 빼고). 고비용 모델(top)은 기본 꺼짐입니다. "allow"는 모두 켜고, ["anthropic","openai","fable","mythos","astra"]에서 골라 켤 수도 있습니다. 다음 spawn부터 적용.',
  values:'"auto" | "ordered" | "parent" | {"mode":"spread|ordered|parent","api":"fallback|mix|never","light":["claude:haiku","openai:luna","gemini:flash-lite"],"standard":[…],"heavy":[…],"frontier":[…],"exclude":["google","gpt-5.4-nano"]}',
  who:'manager' as const,
  read:async()=>{const value=await readSubagentModels(store);return isDefault(value)?'auto':value;},
  parse:(input:unknown)=>parseSetting(input),
  write:async(value:unknown)=>{const item=value as SubagentModels;await writeSubagentModels(store,item);},
 }];
}
