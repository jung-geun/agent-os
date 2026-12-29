import {isGatedModel,isOpenAIApiKey,isOpenAIChatGPT} from './openai-model-access.ts';
import {antigravityGemini,antigravityEffortVariant,type AntigravityEffortAliases} from './antigravity-gemini.ts';

/**
 * How AgentOS orders and groups the models of its central model connections. Pure functions shared by Control (the native
 * agent's model router, `/model`, Discord's model menu) and the web console (the composer's model picker, the settings), so
 * every place lists the same models in the same order.
 *
 * Order within a provider (`compareModels`):
 *  1. Newest version first: the version numbers in the model id (claude-opus-5-5 → 5.5, gpt-6.1-sol → 6.1), dates and sizes left
 *     out. A model without a version (an alias such as `…-latest`) comes after every numbered one.
 *  2. Within the same version, the more capable family first:
 *     Claude: Mythos > Opus > Fable > Sonnet > Haiku; OpenAI: Sol > Astra > Terra > Luna, and without a family word Pro > base >
 *     Mini > Nano; Gemini: Carbon > Neon > Argon > Hydrogen (Gemini 4), and Pro > Flash > Flash-Lite (Gemini 3.x); Meta Muse:
 *     Wonder > Spark > Ember, a Contributor-mode variant just below its Standard model; Llama: Behemoth > Maverick > Scout.
 *     The router's tiers line up with it: heavy (Opus, Sol, Carbon, Wonder) > standard (Sonnet, Terra, Neon, Spark) > light
 *     (Haiku, Luna, Hydrogen, Ember). A family the list does not know comes after the known ones of its version.
 *     Muse version numbers count within each line (Wonder 1.0 is newer and stronger than Spark 1.3), so Muse models compare
 *     family first, then version.
 *  3. Then by name, so the order never depends on the order a provider reported.
 *
 * Grouping (`groupProviders`): several connections (accounts) of one provider are one group with the union of their models,
 * deduplicated by model id. A model chosen in a group is stored with one representative connection of the group; the router
 * spreads runs over every account of the provider that offers the model (see native-model-router `rankAccounts`).
 * Provider order: the provider of the default model first, then by name.
 */

export interface CatalogModel {id:string;name?:string|undefined;antigravityEffortAliases?:AntigravityEffortAliases|undefined}

/** Saved agy aliases retain their identity and use their original effort on Auto, but only while actually advertised. */
export function findCatalogModel<M extends CatalogModel>(models:readonly M[],id:string|null|undefined):M|undefined{
 const exact=models.find(model=>model.id===id);
 if(exact||!id)return exact;
 const variant=antigravityEffortVariant(id);
 if(!variant)return undefined;
 const model=models.find(model=>model.id===variant.id&&model.antigravityEffortAliases?.[variant.effort]===id);
 return model?{...model,id,defaultEffort:variant.effort}:undefined;
}
export function canonicalCatalogModelId(models:readonly CatalogModel[],id:string|null|undefined){
 return id&&!models.some(model=>model.id===id)&&findCatalogModel(models,id)?antigravityEffortVariant(id)!.id:id;
}
export interface CatalogConnection {id:string;label?:string|undefined;providerId?:string|undefined;status:string;methodId?:string|undefined;models:readonly CatalogModel[]}

/** Version numbers in a model id (claude-opus-5-5 → [5,5], gpt-6.1-sol → [6,1]); dates, build numbers and sizes are left out. */
export function versionOf(id:string):number[]{
 const text=id.toLowerCase().replace(/(?:19|20)\d{2}-?\d{2}-?\d{2}/g,' ').replace(/(^|[^a-z0-9.])\d+(?:\.\d+)?[bkm](?=$|[^a-z0-9])/g,' ');
 return (text.match(/\d+/g)??[]).map(Number).filter(value=>value<1000);
}
export function compareVersions(a:readonly number[],b:readonly number[]):number{
 for(let index=0;index<Math.max(a.length,b.length);index++){const d=(a[index]??0)-(b[index]??0);if(d)return d;}
 return 0;
}
/** The version of a model: from its id, else from its name ("Claude Opus 5.5"). */
export const modelVersion=(model:CatalogModel)=>{const fromId=versionOf(model.id);return fromId.length?fromId:versionOf(model.name??'');};

/** Families from most to least capable. Values only order models of one version of one provider. */
const families:readonly [RegExp,number][]=[
 [/mythos/,70],[/opus/,60],[/(?:^|[^a-z])sol(?:[^a-z]|$)/,60],[/fable/,55],[/astra/,55],[/sonnet/,30],[/terra/,30],[/haiku/,10],[/luna/,10],
 [/carbon/,70],[/neon/,60],[/argon/,55],[/helium/,35],[/hydrogen/,30],
 [/wonder/,70],[/spark/,50],[/ember/,20],
 [/behemoth/,60],[/maverick/,40],[/scout/,20],
];
const variants:readonly [RegExp,number][]=[[/(?:^|[^a-z])pro(?:[^a-z]|$)/,50],[/(?:^|[^a-z])mini(?:[^a-z]|$)/,20],[/flash-?lite|(?:^|[^a-z])lite(?:[^a-z]|$)/,12],[/flash/,15],[/(?:^|[^a-z])nano(?:[^a-z]|$)/,10]];
/** Words of a model id that name no family: vendor names, aliases and variants. Any other word is a family this list does not know. */
const plainWords=new Set(['claude','gpt','chatgpt','openai','anthropic','gemini','google','muse','meta','llama','o','latest','preview','exp','experimental','chat','instruct','turbo','codex','max','pro','mini','nano','flash','lite','v','thinking','high','low','medium','contributor','customtools']);
/** Meta's discounted Contributor-mode variant (Meta may train on its traffic): listed just below the Standard model. */
const contributor=/(?:^|[^a-z])contributor(?:[^a-z]|$)/;
/** Lines whose version numbers count within each family, not across the provider. */
const lineVersioned=(model:CatalogModel)=>/(?:^|[/_-])muse-/.test(model.id.toLowerCase());
/** How capable a model is relative to the others of its version (higher is more capable); unknown families score below known ones. */
export function capabilityOf(model:CatalogModel):number{
 const id=model.id.toLowerCase().split('/').at(-1)??'';
 const family=families.find(([pattern])=>pattern.test(id));
 const variant=variants.find(([pattern])=>pattern.test(id));
 if(family)return family[1]+(variant?variant[1]===50?5:variant[1]===20?-5:-8:0)-(contributor.test(id)?3:0);
 const unknown=id.split(/[^a-z0-9]+/).map(word=>word.replace(/\d+/g,'')).some(word=>word&&!plainWords.has(word));
 if(unknown)return -10;
 return variant?variant[1]:40;
}
/** Newest version first, then the more capable family, then by name (Muse: family first, then version). */
export function compareModels(a:CatalogModel,b:CatalogModel):number{
 const versions=compareVersions(modelVersion(b),modelVersion(a)),capability=capabilityOf(b)-capabilityOf(a);
 // Muse: the line (Contributor variants count as their line), then its version, then Standard before Contributor.
 const line=(model:CatalogModel)=>capabilityOf(model)+(contributor.test(model.id.toLowerCase())?3:0);
 return (lineVersioned(a)&&lineVersioned(b)?line(b)-line(a)||versions||capability:versions||capability)||(a.name??a.id).localeCompare(b.name??b.id,'en')||a.id.localeCompare(b.id,'en');
}
export function sortModels<M extends CatalogModel>(models:readonly M[]):M[]{return [...models].sort(compareModels);}

const providerNames:Record<string,string>={
 anthropic:'Claude','openai-codex':'Codex',openai:'OpenAI',google:'Gemini','google-gemini-cli':'Gemini',meta:'Meta Muse',xai:'Grok',mistral:'Mistral',
 deepseek:'DeepSeek',openrouter:'OpenRouter',ollama:'Ollama','ollama-cloud':'Ollama Cloud',groq:'Groq','github-copilot':'GitHub Copilot',
};
/** What groups connections: their provider, or the connection itself when it names none. */
export const providerKey=(connection:Pick<CatalogConnection,'id'|'providerId'>)=>connection.providerId||'connection:'+connection.id;
/** OpenAI API and Codex sign-in can offer the same model under different billing. Not an account-routing key. */
export const modelBillingFamily=(connection:Pick<CatalogConnection,'id'|'providerId'>)=>connection.providerId==='openai-codex'?'openai':providerKey(connection);
/** The provider of a connection by its id (also for a disconnected one), or null when the connection is unknown. */
export function providerOf(connections:readonly Pick<CatalogConnection,'id'|'providerId'>[],connectionId:string|null|undefined):string|null{
 const found=connectionId?connections.find(item=>item.id===connectionId):undefined;
 return found?providerKey(found):null;
}

/**
 * The one display grouping rule: the Gemini API and the Antigravity CLI are one provider, "Gemini", on the AI 프로바이더 screen, in the
 * model pickers, `/usages` and the menu bar. Display only: never use it to pick a substitute account or route a request (providerKey).
 */
export const connectionFamilyId=(providerId:string)=>geminiTransportName(providerId)?'google':providerId;
export const selectorProviderKey=(connection:Pick<CatalogConnection,'id'|'providerId'>)=>connectionFamilyId(modelBillingFamily(connection));
export function selectorProviderOf(connections:readonly Pick<CatalogConnection,'id'|'providerId'>[],connectionId:string|null|undefined){
 const found=connections.find(item=>item.id===connectionId);
 return found?selectorProviderKey(found):null;
}
export const geminiTransportName=(providerId:string|undefined)=>providerId===antigravityGemini.providerId?'Antigravity CLI':providerId==='google'?'Gemini API':undefined;

export interface ProviderGroup<C extends CatalogConnection> {
 /** Provider key (or family key in a selector). */
 key:string;providerId:string|null;
 /** "Claude", "Codex"; a provider AgentOS has no name for shows its id (or the connection's own label when it is alone). */
 name:string;
 /** `name`, with the number of accounts when there are several: "Claude · 계정 2개". */
 label:string;
 connections:C[];
 /** Union of the connections' models, one entry per model id, in `compareModels` order, each with the connections that offer it. */
 models:(C['models'][number]&{connectionIds:string[]})[];
}
/**
 * Configured connections grouped by provider. `first` (a provider key, normally the default model's) goes first; the other
 * providers follow by name.
 */
export function groupProviders<C extends CatalogConnection>(connections:readonly C[],{first,geminiFamily=false,billingFamily=false}:{first?:string|null;geminiFamily?:boolean;billingFamily?:boolean}={}):ProviderGroup<C>[]{
 const groups=new Map<string,ProviderGroup<C>>();
 for(const connection of connections){
  if(connection.status!=='configured')continue;
  const provider=billingFamily?modelBillingFamily(connection):providerKey(connection);
  const key=geminiFamily?connectionFamilyId(provider):provider;
  let group=groups.get(key);
  if(!group){group={key,providerId:geminiFamily&&key==='google'||billingFamily&&key==='openai'?key:connection.providerId||null,name:'',label:'',connections:[],models:[]};groups.set(key,group);}
  group.connections.push(connection);
  for(const model of connection.models){
   const known=group.models.find(item=>item.id===model.id);
   if(known){if(!known.connectionIds.includes(connection.id))known.connectionIds.push(connection.id);}
   else group.models.push({...model,connectionIds:[connection.id]});
  }
 }
 for(const group of groups.values()){
  group.models.sort(compareModels);
  const alone=group.connections.length===1?group.connections[0]:undefined;
  group.name=(group.providerId&&providerNames[group.providerId])||(alone?.label??'')||group.providerId||group.key;
  group.label=group.connections.length>1?group.name+' · 계정 '+group.connections.length+'개':group.name;
 }
 return [...groups.values()].sort((a,b)=>Number(b.key===first)-Number(a.key===first)||a.name.localeCompare(b.name,'en')||a.key.localeCompare(b.key,'en'));
}
/**
 * The connection a choice of `modelId` in `group` is stored with: `current` when it is in the group and offers the model (so a
 * switch within the provider keeps the stored connection), else the first connection that offers it. Which account actually
 * serves a run is decided per run by the router among all accounts of the provider.
 */
export function representativeConnection(group:Pick<ProviderGroup<CatalogConnection>,'models'>,modelId:string,current?:string|null):string|null{
 const ids=group.models.find(item=>item.id===modelId)?.connectionIds??[];
 return current&&ids.includes(current)?current:ids[0]??null;
}

/** API-key connections are billed separately from sign-ins. */
export const isPaidModelConnection=(connection:{methodId?:string|undefined})=>/api[-_]?key|apikey|(^|[-_])key($|[-_])|token-api/.test((connection.methodId??'').toLowerCase());

/** Model choices prefer sign-ins; the owner can still name a paid connection in the explicit failover settings. */
export function selectorModelOptions<C extends CatalogConnection>(group:ProviderGroup<C>,current?:string|null,{explicitBilling=false}:{explicitBilling?:boolean}={}){
 return group.models.flatMap(entry=>{
  const all=group.connections.filter(item=>entry.connectionIds.includes(item.id));
  const signIns=all.filter(item=>!isPaidModelConnection(item));
  const accounts=!explicitBilling&&signIns.length&&group.key!=='google'?signIns:all;
  const scopeOf=(item:C)=>explicitBilling&&isPaidModelConnection(item)&&group.key!=='google'&&!isGatedModel(entry.id)?item.id:isGatedModel(entry.id)&&isOpenAIChatGPT(item)?'openai-chatgpt':isGatedModel(entry.id)&&item.providerId==='openai'&&isOpenAIApiKey(item.methodId)?'openai-api':item.providerId??item.id;
  const scopes=[...new Set(accounts.map(scopeOf))];
  return scopes.map(scope=>{
   const transportAccounts=accounts.filter(item=>scopeOf(item)===scope);
   const account=transportAccounts.find(item=>item.id===current)??transportAccounts[0]!;
   const model=account.models.find(item=>item.id===entry.id)! as C['models'][number];
   const transport=scope==='openai-api'?'OpenAI API (별도 과금)':scope==='openai-chatgpt'?(explicitBilling?'ChatGPT 구독':undefined):explicitBilling&&isPaidModelConnection(account)&&group.key!=='google'?'API (별도 과금)':geminiTransportName(account.providerId);
   return {model,connectionId:account.id,scope,value:transport?scope+'/'+model.id:model.id,transport,accounts:transportAccounts};
  });
 });
}
