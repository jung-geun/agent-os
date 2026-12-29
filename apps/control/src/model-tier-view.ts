import {gatedModels,isOpenAIChatGPT,modelAccessState,type ModelAccess,type ModelAccessState} from '@agent-os/contracts/openai-model-access';
import {effortsOf,type EffortModel,type NativeEffort,type NativeTier} from '@agent-os/contracts/native-agent';
import {compareModels,compareVersions,modelVersion} from '@agent-os/contracts/model-catalog';
import {autoSlots,autoTierOf,defaultAutoSlots,modelFamily,providerOfModel,untiered,useAutoSlots,type AutoSlots} from './model-allowlist.ts';
import {latestGeneration,rankTierModels,tierEntry,tiersCheckedAt,type TierProvider} from './model-tiers.ts';
import {needsPayment,pickTierModel,raisedEffort,refusedModels,serving,tierEffort,tierOrder,type RouterConnection} from './native-model-router.ts';
import {attemptsOf,ladderEffort,raiseEffort,rungEffort,rungLabel,startEfforts,startTier,type ModelEscalation,type StartEfforts} from './native-model-escalation.ts';
import {billingKind,permitsModel,type Billing,type SubagentModels} from './native-subagent-models.ts';
import {difficulties,importances,startRung} from './native-task-class.ts';
import type {AccountOptions} from './native-account-balancer.ts';
import type {BackgroundModelMode} from './background-model.ts';

/*
 * What the 모델 등급 table of the settings app shows besides the values it edits (2026-12-20, owner request: "필요하다면 omp 의 모델
 * 등급별 설정처럼 ui 에서 조정할 수 있게 해"): per tier and provider the model an automatic pick takes now (per billing kind,
 * subscriptions first), the accounts that offer it, the table's price, context and default effort, the connected models no slot
 * picks with the reason, the ladder the settings run as and the difficulty × importance table. Read-only: it is the optional
 * `detail` of the `agent.modelTiers` row (agentos-settings.ts `entries`); every change goes through the existing setting rows.
 *
 * Nothing here decides anything: tiers come from model-allowlist `autoTierOf` with the slots in force, the pick order from model-tiers
 * `rankTierModels`/`latestGeneration`, the ladder from native-model-escalation, so the screen cannot drift from what a spawn does.
 * A column is a model provider of the slots (anthropic, openai, google) with every connected model whose id names it, whichever
 * connection offers it.
 *
 * Subscription or API key is a property of the ACCOUNT that offers a model, not of the model: gpt-6.3-astra on a ChatGPT sign-in and
 * on an API key is one row with both accounts, subscriptions first, and a cell resolves per billing kind from each kind's own model
 * lists (so "the subscription's frontier model" is whatever the subscriptions list now, not a fixed version). A model a connection
 * lists but its account refused (the connection's `unavailableModels`, provider-health.ts) is not offered by that account here
 * either: the cell resolves to the account's next model and the row names the refusal (`unavailable`).
 */

/** The families the table suggests for a provider the owner's list leaves out (docs/model-tiers.md "4단 사다리"): written when the owner adds its column. */
export const suggestedSlots:AutoSlots={google:{heavy:['carbon','neon'],standard:['helium','hydrogen'],light:['flash-lite']}};
const providerNames:Record<TierProvider,string>={anthropic:'Claude',openai:'OpenAI',google:'Gemini'};
const providerOrder:readonly TierProvider[]=['anthropic','openai','google'];

export interface TierAccountView {connectionId:string;label:string;billing:Billing}
/** An account that lists the model but answered it cannot serve it; automatic picks pass it over until `until`. */
export interface TierRefusalView extends TierAccountView {code:string;reason:string;until:string}
export interface TierModelView {
 id:string;name?:string;
 /** The tier the slots in force give it, and the one the default slots (with the suggestions for an added provider) give it; null: no slot. */
 tier:NativeTier|null;listedTier:NativeTier|null;
 /** From the tier table (docs/model-tiers.md), when it lists the model. */
 price?:{input:number;output:number};context?:number;effort?:NativeEffort;
 /** The connected accounts that offer it (subscriptions first), without those that refused it. */
 accounts:TierAccountView[];
 /** The accounts whose catalog lists it but that refused a request for it (absent: none). Optional: older screens ignore it. */
 unavailable?:TierRefusalView[];
 efforts:readonly string[];
}
export interface TierAccessCheckView {connectionId:string;label:string;modelId:string;modelLabel:string;state:Exclude<ModelAccessState,'confirmed'>}
export interface TierPinView {id:string;missing:boolean;otherTier?:NativeTier;usedTier?:NativeTier}
export interface TierCellView {
 /** The cell as stored (family names or model ids) and what the default is. */
 entries:string[];defaults:string[];
 /** The model an automatic pick takes now among the subscriptions and among the API keys (null: none offers one of this cell). */
 resolved:{subscription:string|null;api:string|null};
 /** What the default families pick now (the "자동" option names it). */
 auto:string|null;
 accessChecks?:TierAccessCheckView[];
 pin?:TierPinView;
}
export interface TierLadderView {
 /** "light haiku·low", "effort high", …, "frontier fable·medium": the steps a failing child of this provider climbs. */
 steps:string[];
 /** How many of them a child gets (agent.modelEscalation maxAttempts, the first included). */
 attempts:number;
}
export interface TierProviderView {
 id:TierProvider;name:string;
 /** Whether the slots in force have this provider; false with `optional`: off by default (Gemini), the column offers to add it. */
 managed:boolean;optional:boolean;
 models:TierModelView[];
 cells:Record<NativeTier,TierCellView>;
 ladder:TierLadderView;
}
export interface TierExcludedView {id:string;name?:string;provider:string;reason:string}
export interface ModelTierView {
 version:1;checkedAt:string;tiers:NativeTier[];
 /** Providers a connected account offers a model of, in column order. */
 providers:TierProviderView[];
 /** Providers of the slots that no connected account offers a model of (their slots are kept as they are). */
 unconnected:string[];
 /** The slots in force, the default and the suggestions for providers the default leaves out. */
 slots:AutoSlots;defaults:AutoSlots;suggested:AutoSlots;
 /** Connected models no automatic path picks, with why. */
 excluded:TierExcludedView[];
 startEffort:StartEfforts;defaultStartEffort:StartEfforts;
 escalation:{mode:ModelEscalation['mode'];attempts:number;learn:boolean;startTier:NativeTier};
 /** native-task-class `startTable`: difficulty × importance → start tier and stage (0 start effort, 1 high, 2 the model's highest). */
 difficulties:readonly string[];importances:readonly string[];
 startTable:Record<string,Record<string,{tier:NativeTier;stage:number}>>;
 roles:{
  /** The default model of conversations (agent.defaultModel). */
  main:{connectionId:string;model:string;provider:TierProvider|null}|null;
  /** Titles, side questions and AgentOS's own short jobs: the light model of the default model's provider family (null: none, the default model then). */
  small:string|null;
  background:{mode:BackgroundModelMode;model:string|null};
  /** Per-tier candidate lists of agent.subagentModels: a child spawn uses them before these slots. */
  subagentLists:Partial<Record<NativeTier,string[]>>;
  frontierStartAllowed:boolean;
 };
}
export interface ModelTierViewInput {
 connections:readonly (RouterConnection&{modelAccess?:Readonly<Record<string,ModelAccess>>|undefined})[];
 /** models.accountOptions (`tier: last` makes an account count as an API key). */
 accounts?:Readonly<Record<string,AccountOptions>>|undefined;
 escalation:ModelEscalation;subagents:SubagentModels;background:BackgroundModelMode;
 config:{connectionId?:string|null|undefined;model?:string|null|undefined};
}

/** "12/21 14:05 KST": until when a refusal is remembered. */
const refusalUntil=(until:string)=>new Date(until).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})+' KST';
/** Runs `run` with other slots in force (model-allowlist keeps them in the module), then puts the earlier ones back. */
function withSlots<T>(slots:AutoSlots,run:()=>T):T{
 const before=autoSlots();
 useAutoSlots(slots);
 try{return run();}finally{useAutoSlots(before);}
}
type Offered={id:string;name?:string|undefined}&EffortModel;

export function modelTierView(input:ModelTierViewInput):ModelTierView{
 const kind=billingKind(input.accounts??{}),configured=input.connections.filter(item=>item.status==='configured');
 const slots=autoSlots(),listed:AutoSlots={...suggestedSlots,...defaultAutoSlots};
 const chat=(model:Offered)=>!untiered.test(model.id)&&!untiered.test(model.id+' '+(model.name??''));
 /** Every chat model of a provider the connections of one billing kind offer (an API key that needs payment offers none), one per id. */
 const pool=(provider:TierProvider,billing?:Billing):Offered[]=>{
  const out=new Map<string,Offered>();
  for(const connection of configured){
   if(billing&&(kind(connection)!==billing||billing==='api'&&needsPayment(connection)))continue;
   // What a billing kind can be picked from is what its accounts serve; the column itself lists every model, refused ones too.
   for(const model of (billing?serving(connection):connection).models as Offered[])if(providerOfModel(model.id)===provider&&chat(model)&&!out.has(model.id))out.set(model.id,model);
  }
  return [...out.values()];
 };
 const best=(models:readonly Offered[],tier:NativeTier)=>rankTierModels(latestGeneration(models.filter(model=>autoTierOf(model)===tier)))[0]?.id??null;
 const accountOf=(connection:RouterConnection):TierAccountView=>({connectionId:connection.id,label:connection.label||connection.providerId||connection.id,billing:kind(connection)});
 const subscriptionsFirst=<A extends TierAccountView>(accounts:A[])=>[...accounts.filter(account=>account.billing==='subscription'),...accounts.filter(account=>account.billing!=='subscription')];
 const offeredBy=(id:string):TierAccountView[]=>subscriptionsFirst(configured.filter(connection=>serving(connection).models.some(model=>model.id===id)).map(accountOf));
 const refusedBy=(id:string):TierRefusalView[]=>subscriptionsFirst(configured.flatMap(connection=>{
  const refusal=connection.models.some(model=>model.id===id)?refusedModels(connection).find(item=>item.id===id):undefined;
  return refusal?[{...accountOf(connection),code:refusal.code??'provider_not_found',reason:refusal.reason??'계정이 이 모델을 내주지 않음',until:refusal.until}]:[];
 }));
 const specOf=(provider:TierProvider,id:string)=>pool(provider).find(model=>model.id===id);

 // An explicit model id can remain in the settings after its last account was removed.
 const exactId=(entry:string)=>providerOfModel(entry)!==null&&modelFamily(entry)!==entry.trim().toLowerCase();
 const logins=configured.filter(isOpenAIChatGPT);
 const connected=providerOrder.filter(provider=>pool(provider).length>0||provider==='openai'&&logins.length>0);
 const visible=providerOrder.filter(provider=>connected.includes(provider)||Object.values(slots[provider]??{}).some(list=>list?.length===1&&exactId(list[0]!)));
 const picked=new Set<string>();
 const providers:TierProviderView[]=visible.map(provider=>{
  const all=pool(provider),subscription=pool(provider,'subscription'),api=pool(provider,'api');
  const managed=!!slots[provider],optional=!defaultAutoSlots[provider];
  const autoPick=withSlots(listed,()=>Object.fromEntries(tierOrder.map(tier=>[tier,best(subscription,tier)??best(api,tier)]))) as Record<NativeTier,string|null>;
  const listedTier=withSlots(listed,()=>new Map(all.map(model=>[model.id,autoTierOf(model)])));
  const cells=Object.fromEntries(tierOrder.map(tier=>{
   const resolved={subscription:best(subscription,tier),api:best(api,tier)};
   for(const id of [resolved.subscription,resolved.api])if(id)picked.add(id);
   const entries=[...slots[provider]?.[tier]??[]],entry=entries.length===1?entries[0]!.trim().toLowerCase():undefined;
   const pinned=entry?all.find(model=>model.id.toLowerCase()===entry):undefined;
   const id=pinned?.id??(entry&&exactId(entry)?entry:undefined);
   const usedTier=id?autoTierOf(pinned??{id}):null;
   const otherTier=id?tierOrder.find(other=>other!==tier&&withSlots({[provider]:{[other]:slots[provider]?.[other]??[]}},()=>autoTierOf(pinned??{id}))===other):undefined;
   const pin=id?{id,missing:!pinned,...otherTier?{otherTier}:{},...usedTier?{usedTier}:{}}:undefined;
   const accessChecks=provider==='openai'?gatedModels.filter(model=>autoTierOf(model)===tier).flatMap(model=>logins.flatMap(connection=>{
    const {state}=modelAccessState(connection,model.id);
    return state==='confirmed'?[]:[{connectionId:connection.id,label:accountOf(connection).label,modelId:model.id,modelLabel:model.label,state}];
   })):[];
   return [tier,{entries,defaults:[...listed[provider]?.[tier]??[]],resolved,auto:autoPick[tier],...pin?{pin}:{},...accessChecks.length?{accessChecks}:{}} satisfies TierCellView];
  })) as Record<NativeTier,TierCellView>;
  const models=[...all].sort(compareModels).map((model):TierModelView=>{
   const entry=tierEntry(model),unavailable=refusedBy(model.id);
   return {efforts:effortsOf(model),id:model.id,...model.name?{name:model.name}:{},tier:autoTierOf(model),listedTier:listedTier.get(model.id)??null,
    ...entry?.price?{price:entry.price}:{},...entry?.context?{context:entry.context}:{},...entry?.effort?{effort:entry.effort}:{},accounts:offeredBy(model.id),...unavailable.length?{unavailable}:{}};
  });
  // The ladder of a failing child (native-agent `climb`): the tier's start effort, high, the model's highest, then the next tier that has another model.
  const steps:string[]=[];
  const now=(tier:NativeTier)=>best(subscription.filter(model=>permitsModel(input.subagents,model,provider)),tier)??best(api.filter(model=>permitsModel(input.subagents,model,provider)),tier);
  if(input.escalation.mode==='progressive'){
   let previous:string|null=null;
   for(const tier of tierOrder){
    const id=now(tier);
    if(!id||id===previous)continue;
    const spec=specOf(provider,id),allowed=spec?.reasoning===false?['off' as const]:effortsOf(spec);
    let effort=rungEffort({tier,stage:0},allowed);
    steps.push(tier+' '+rungLabel(id,effort));
    for(let next=spec?.reasoning===false?null:raiseEffort(effort,allowed);next;next=raiseEffort(effort,allowed)){effort=next;steps.push('effort '+next);}
    previous=id;
   }
  }else{
   // fixed: standard at the router's tier effort, the effort once, then one tier up (heavy and frontier are one rung), three attempts.
   const start=now('standard'),up=now('heavy')??now('frontier');
   if(start){
    const raised=raisedEffort(tierEffort.standard);
    steps.push('standard '+rungLabel(start,tierEffort.standard));
    if(raised)steps.push('effort '+raised);
    if(up&&up!==start)steps.push((now('heavy')?'heavy ':'frontier ')+rungLabel(up,(raised?raisedEffort(raised):null)??raised??tierEffort.standard));
   }
  }
  return {id:provider,name:providerNames[provider],managed,optional,models,cells,ladder:{steps,attempts:attemptsOf(input.escalation)}};
 });

 // Connected models no slot picks, and why.
 const excluded:TierExcludedView[]=[];
 for(const view of providers){
  const newest=view.models.filter(model=>picked.has(model.id)).map(model=>modelVersion(model)).sort((a,b)=>compareVersions(b,a))[0];
  for(const model of view.models){
   if(picked.has(model.id))continue;
   const entry=tierEntry(model),family=entry?.family??modelFamily(model.id);
   let reason:string;
   if(!view.managed)reason=view.optional?view.name+'는 기본 제외 — 추가하면 쓰입니다':view.name+'를 자동 선택에서 뺌 — 추가하면 쓰입니다';
   else if(entry&&entry.tier===null)reason='폐지·다른 모델로 전환됨';
   // Every account that lists it refused it: nothing else explains better why a slot's own model is not picked.
   else if(model.tier!==null&&model.unavailable?.length&&!model.accounts.length)reason='계정이 이 모델을 내주지 않음 ('+[...new Set(model.unavailable.map(account=>account.label))].join(', ')+': '+model.unavailable[0]!.reason+') — 호출이 다시 성공하거나 '+refusalUntil(model.unavailable[0]!.until)+'가 지나면 다시 고릅니다';
   else if(model.tier===null){
    // An older generation: a major version below the newest model the provider's slots pick (gpt-5.5-pro beside GPT-6.x; Mythos 5.2 beside Opus 5.5 is not).
    const major=modelVersion(model)[0],older=!!newest&&major!==undefined&&major<(newest[0]??0);
    reason=(older?'이전 세대·':'')+'표 밖'+(family?' ('+family+' 계열)':'');
   }else{
    const cell=view.cells[model.tier],winner=cell.resolved.subscription??cell.resolved.api,same=winner?(tierEntry({id:winner})?.family??modelFamily(winner))===family:false;
    reason=winner?(same?'이전 세대 — 같은 계열의 '+winner+'가 대신함':model.tier+' 칸에서 '+winner+' 다음 순서(그 모델이 없을 때만)'):'지금 이 모델을 낼 수 있는 계정 없음(결제 필요)';
   }
   excluded.push({id:model.id,...model.name?{name:model.name}:{},provider:view.name,reason});
  }
 }

 const {config}=input,own=config.connectionId?configured.find(item=>item.id===config.connectionId):undefined;
 const main=config.connectionId&&config.model?{connectionId:config.connectionId,model:config.model,provider:providerOfModel(config.model)}:null;
 const small=own?pickTierModel(configured,own,'light')?.model??null:null;
 const subagentLists=Object.fromEntries(tierOrder.filter(tier=>input.subagents[tier]?.length).map(tier=>[tier,input.subagents[tier]!.map(item=>typeof item==='string'?item:item.provider+'/'+item.model)]));
 return {
  version:1,checkedAt:tiersCheckedAt,tiers:[...tierOrder],providers,
  unconnected:providerOrder.filter(provider=>slots[provider]&&!connected.includes(provider)).map(provider=>providerNames[provider]),
  slots,defaults:defaultAutoSlots,suggested:suggestedSlots,excluded,
  startEffort:{...startEfforts()},defaultStartEffort:{...ladderEffort},
  escalation:{mode:input.escalation.mode,attempts:attemptsOf(input.escalation),learn:input.escalation.learn,startTier:startTier(input.escalation)},
  difficulties,importances,startTable:Object.fromEntries(difficulties.map(difficulty=>[difficulty,Object.fromEntries(importances.map(importance=>[importance,startRung({difficulty,importance})]))])),
  roles:{main,small,background:{mode:input.background,model:input.background==='light'?small??main?.model??null:main?.model??null},subagentLists,frontierStartAllowed:input.subagents.top==='allow'},
 };
}
