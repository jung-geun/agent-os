import {modelAccessAction,modelAccessQuotaNotice} from '@agent-os/contracts/openai-model-access';
import {useRef,useState,type ReactNode} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Link} from 'react-router';
import {api} from './api.ts';
import {errorText} from './format.ts';
import {agentosSettingsQuery,type SettingItem,type SettingsView} from './agentos-settings-page.tsx';
import './agentos-settings-page.css';
import {ModelSettingsLadder} from './model-settings-ladder.tsx';
import './model-tier-settings.css';

/*
 * 설정 › 모델 등급 (/agent-settings/model-tiers; owner, 2026-12-20: "필요하다면 omp 의 모델 등급별 설정처럼 ui 에서 조정할 수 있게 해").
 * One table: rows are the tiers (light · standard · heavy · frontier) and the roles (main conversation, sub-agents, background
 * automation, the small model of titles and side requests), columns the connected model providers. A tier cell is a select: "자동"
 * (the default families, a newer version takes the place by itself), one model pinned, or off. Below it the ladder these settings
 * run as, the difficulty × importance start table, and what is picked and what is left out now.
 *
 * Nothing is decided here. Every cell saves through the existing setting rows (PUT /api/agentos-settings/<key>) in the shape they
 * already take — agent.modelTiers, agent.modelTierEfforts, agent.modelEscalation, agent.backgroundModel, agent.defaultModel,
 * agent.effort, agent.subagentModels — and what a cell resolves to comes from the server (the optional `detail` of the
 * agent.modelTiers row, apps/control/src/model-tier-view.ts), so the screen shows what a spawn would really pick. A change is
 * shown at once and put back when the server refuses it, with the error in the cell.
 *
 * 구독 / API is the account that offers a model, not the model: one model on a ChatGPT sign-in and on an API key carries both badges,
 * 구독 first (that is the order it is used in), and its cost reads per kind — a subscription spends its usage limit, an API key
 * dollars per token. A model an account lists but refused (`unavailable`) is named under the cell it would have filled.
 */
export type Tier='light'|'standard'|'heavy'|'frontier';
export type Slots=Partial<Record<string,Partial<Record<Tier,string[]>>>>;
type Billing='subscription'|'api';
export interface TierAccount {connectionId:string;label:string;billing:Billing}
export interface TierModel {id:string;name?:string;tier:Tier|null;listedTier:Tier|null;price?:{input:number;output:number};context?:number;effort?:string;efforts?:readonly string[];accounts:TierAccount[];
 /** Accounts that list the model but refused it (an older server sends none). */
 unavailable?:(TierAccount&{code:string;reason:string;until:string})[]}
interface TierAccessCheck {connectionId:string;label:string;modelId:string;modelLabel:string;state:'unknown'|'refused'}
interface TierPin {id:string;missing:boolean;otherTier?:Tier;usedTier?:Tier}
export interface TierCell {entries:string[];defaults:string[];resolved:{subscription:string|null;api:string|null};auto:string|null;accessChecks?:TierAccessCheck[];pin?:TierPin}
export interface TierProvider {id:string;name:string;managed:boolean;optional:boolean;models:TierModel[];cells:Record<Tier,TierCell>;ladder:{steps:string[];attempts:number}}
/** apps/control/src/model-tier-view.ts `ModelTierView`. */
export interface TierDetail {
 version:number;checkedAt:string;tiers:Tier[];providers:TierProvider[];unconnected:string[];slots:Slots;defaults:Slots;suggested:Slots;
 excluded:{id:string;name?:string;provider:string;reason:string}[];
 startEffort:Record<Tier,string>;defaultStartEffort:Record<Tier,string>;
 escalation:{mode:'progressive'|'fixed';attempts:number;learn:boolean;startTier:Tier};
 difficulties:string[];importances:string[];startTable:Record<string,Record<string,{tier:Tier;stage:number}>>;
 roles:{main:{connectionId:string;model:string;provider:string|null}|null;small:string|null;background:{mode:'light'|'default';model:string|null};subagentLists:Partial<Record<Tier,string[]>>;frontierStartAllowed?:boolean};
}
export const tierSettingKeys={tiers:'agent.modelTiers',efforts:'agent.modelTierEfforts',escalation:'agent.modelEscalation',background:'agent.backgroundModel',main:'agent.defaultModel',effort:'agent.effort',subagents:'agent.subagentModels'} as const;
export const appliesNote='새로 시작하는 실행부터 적용됩니다.';

// ---- the stored shape of agent.modelTiers ----
const providerOrder=['anthropic','openai','google'],slotTiers:readonly Tier[]=['frontier','heavy','standard','light'];
const sameList=(a:readonly string[]=[],b:readonly string[]=[])=>a.length===b.length&&a.every((value,index)=>value.trim().toLowerCase()===b[index]!.trim().toLowerCase());
/** Whether two slot sets mean the same: the same providers, and per tier the same list (a missing tier is an empty one). */
export function sameSlots(a:Slots,b:Slots):boolean{
 const keys=new Set([...Object.keys(a),...Object.keys(b)]);
 for(const key of keys){
  const left=a[key],right=b[key];
  if(!left||!right)return false;
  if(slotTiers.some(tier=>!sameList(left[tier],right[tier])))return false;
 }
 return true;
}
/** The slots as the setting stores them: providers and tiers in a fixed order, empty tiers left out. */
export function tidySlots(slots:Slots):Slots{
 const out:Slots={},keys=[...providerOrder.filter(key=>slots[key]),...Object.keys(slots).filter(key=>!providerOrder.includes(key)&&slots[key])];
 for(const key of keys){const own:Partial<Record<Tier,string[]>>={};for(const tier of slotTiers){const list=slots[key]![tier];if(list?.length)own[tier]=[...list];}out[key]=own;}
 return out;
}
/** What PUT agent.modelTiers takes: "auto" when the slots are the default, else the whole object. */
export const slotsValue=(slots:Slots,defaults:Slots):'auto'|Slots=>sameSlots(slots,defaults)?'auto':tidySlots(slots);

/** A tier cell's choice: the default families, nothing, one pinned model (`model:<id>`), or a list edited elsewhere. */
export type CellChoice='auto'|'off'|'custom'|`model:${string}`;
export function cellChoice(cell:TierCell,models:readonly TierModel[]):CellChoice{
 if(sameList(cell.entries,cell.defaults))return 'auto';
 if(!cell.entries.length)return 'off';
 const pinned=cell.entries.length===1?models.find(model=>model.id.toLowerCase()===cell.entries[0]!.trim().toLowerCase()):undefined;
 const missing=cell.pin?.missing&&sameList(cell.entries,[cell.pin.id])?cell.pin.id:undefined;
 return pinned?`model:${pinned.id}`:missing?`model:${missing}`:'custom';
}
/** `slots` with one cell changed. */
export function withCell(slots:Slots,provider:string,tier:Tier,choice:CellChoice,defaults:readonly string[]):Slots{
 const own={...slots[provider]};
 const list=choice==='auto'?[...defaults]:choice.startsWith('model:')?[choice.slice(6)]:[];
 if(list.length)own[tier]=list;else delete own[tier];
 return {...slots,[provider]:own};
}
/** The detail as it reads right after a change of the slots, before the server answers (what each cell resolves to comes with its answer). */
export function applySlots(detail:TierDetail,slots:Slots):TierDetail{
 return {...detail,slots,providers:detail.providers.map(provider=>({...provider,managed:!!slots[provider.id],
  cells:Object.fromEntries(detail.tiers.map(tier=>[tier,{...provider.cells[tier],entries:[...slots[provider.id]?.[tier]??[]]}])) as Record<Tier,TierCell>}))};
}

// ---- words ----
const tierWords:Record<Tier,{title:string;what:string}>={
 light:{title:'light',what:'가벼운 작업 · 기본 시작'},standard:{title:'standard',what:'일상 작업'},heavy:{title:'heavy',what:'어려운 작업'},frontier:{title:'frontier',what:'가장 어려운 작업'},
};
const difficultyWords:Record<string,string>={trivial:'사소',simple:'단순',moderate:'보통',hard:'어려움',expert:'전문'};
const importanceWords:Record<string,string>={low:'낮음',normal:'보통',high:'높음',critical:'치명'};
const startLevels=['low','medium','high'] as const;
const short=(id:string)=>id.replace(/^(?:claude|anthropic)[-.]/i,'');
const money=(value:number)=>'$'+Number(value.toFixed(2));
export const contextText=(tokens:number)=>tokens>=1_000_000?Number((tokens/1_000_000).toFixed(2))+'M':Math.round(tokens/1000)+'K';
const billingWord:Record<Billing,string>={subscription:'구독',api:'API'};
const isRecord=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);

// ---- saving ----
type Patch=(view:SettingsView)=>SettingsView;
const patchItem=(key:string,change:(item:SettingItem)=>SettingItem):Patch=>view=>({...view,groups:view.groups.map(group=>({...group,items:group.items.map(item=>item.key===key?change(item):item)}))});
const patchDetail=(change:(detail:TierDetail)=>TierDetail):Patch=>patchItem(tierSettingKeys.tiers,item=>isRecord(item.detail)?{...item,detail:change(item.detail as unknown as TierDetail)}:item);
const both=(...patches:Patch[]):Patch=>view=>patches.reduce((current,patch)=>patch(current),view);
/** The settings as the screen reads them: the rows by key and the detail of agent.modelTiers (null: a server that sends none). */
interface Now {items:Map<string,SettingItem>;detail:TierDetail}
function readNow(view:SettingsView|undefined):{items:Map<string,SettingItem>;detail:TierDetail|null}{
 const items=new Map((view?.groups??[]).flatMap(group=>group.items).map(item=>[item.key,item])),raw=items.get(tierSettingKeys.tiers)?.detail;
 return {items,detail:isRecord(raw)&&raw.version===1&&Array.isArray(raw.providers)?raw as unknown as TierDetail:null};
}
/** What a change saves, worked out from the settings as they are when it is sent (not as they were drawn): null when there is nothing to save. */
type Change=(now:Now)=>{value:unknown;patch?:Patch}|null;
type Save=(slot:string,key:string,change:Change)=>Promise<boolean>;
/**
 * One PUT per change: shown at once (the row's value and `patch`), undone with the error under `slot` when it is refused. The value
 * is computed from the cache at that moment, so two quick changes build on each other instead of the second dropping the first.
 */
function useTierSave(){
 const cache=useQueryClient(),queryKey=agentosSettingsQuery.queryKey;
 const [errors,setErrors]=useState<Record<string,string>>({}),[busy,setBusy]=useState<Record<string,boolean>>({}),[notice,setNotice]=useState('');
 const save:Save=async(slot,key,change)=>{
  setErrors(current=>({...current,[slot]:''}));setBusy(current=>({...current,[slot]:true}));setNotice('');
  await cache.cancelQueries({queryKey});
  const before=cache.getQueryData<SettingsView>(queryKey),now=readNow(before),made=before&&now.detail?change({items:now.items,detail:now.detail}):null;
  if(!before||!made){setBusy(current=>({...current,[slot]:false}));return false;}
  const {value,patch}=made;
  cache.setQueryData<SettingsView>(queryKey,both(patchItem(key,item=>({...item,value})),patch??(view=>view))(before));
  try{
   await api('/api/agentos-settings/'+encodeURIComponent(key),{value},'PUT');
   setNotice('저장했습니다. '+appliesNote);
   return true;
  }catch(caught){
   cache.setQueryData<SettingsView>(queryKey,before);
   setErrors(current=>({...current,[slot]:errorText(caught,'저장하지 못했습니다.')}));
   return false;
  }finally{
   // What the cells resolve to now comes with the fresh read; the cell stays marked busy until it is in.
   await cache.invalidateQueries({queryKey});
   setBusy(current=>({...current,[slot]:false}));
  }
 };
 return {save,errors,busy,notice,clearNotice:()=>setNotice('')};
}

function CellError({text}:{text:string|undefined}){return text?<p className="error tier-error" role="alert">{text}</p>:null;}
/** The billing kinds of the accounts, subscriptions first (the order they are used in). */
const kindsOf=(accounts:readonly TierAccount[]):Billing[]=>(['subscription','api'] as const).filter(kind=>accounts.some(account=>account.billing===kind));
function Billings({accounts}:{accounts:TierModel['accounts']}){
 return <>{kindsOf(accounts).map(kind=><span key={kind} className="badge tier-billing" data-billing={kind}>{billingWord[kind]}</span>)}</>;
}
/**
 * What a model costs on the accounts that offer it: a subscription spends its usage limit (the table's API price only says how fast,
 * relative to other models), an API key dollars per token. `kinds` narrows it to the account in use (the main conversation's).
 */
export function costText(model:Pick<TierModel,'price'|'accounts'>,kinds:readonly Billing[]=kindsOf(model.accounts)):string{
 const price=model.price,rate=price?'입력 '+money(price.input)+' · 출력 '+money(price.output)+' /MTok':null;
 const parts=kinds.map(kind=>kind==='subscription'?'구독: 사용량 한도에서 차감'+(price&&!kinds.includes('api')?' (API 단가 '+money(price.input)+'/'+money(price.output)+' 비율)':''):'API: '+(rate??'가격 미확인'));
 return parts.length?parts.join(' · '):rate??'가격 미확인';
}
/** The table's facts about a model: cost per billing kind, context window and the provider's default effort (docs/model-tiers.md). */
function ModelFacts({model,kinds}:{model:TierModel|undefined;kinds?:readonly Billing[]|undefined}){
 if(!model)return null;
 const parts=[costText(model,kinds),...model.context?['컨텍스트 '+contextText(model.context)]:[],...model.effort?['기본 effort '+model.effort]:[]];
 return <small className="tier-facts">{parts.join(' · ')}</small>;
}
const clock=(iso:string)=>{const at=new Date(iso);return Number.isNaN(at.getTime())?'':at.toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})+' KST';};
/** The models of a cell's tier that an account lists but refused: why the cell shows an older version than the catalog has. */
function Refusals({models}:{models:readonly TierModel[]}){
 const rows=models.flatMap(model=>(model.unavailable??[]).map(account=>({model,account})));
 if(!rows.length)return null;
 return <>{rows.map(({model,account})=><small key={model.id+account.connectionId} className="tier-refused" data-refused={model.id}>
  <span className="badge tier-warn">{billingWord[account.billing]} 계정 거부</span> {account.label} 계정에서 <code>{model.id}</code> 호출이 거부되어 자동 선택에서 건너뜁니다{clock(account.until)?' ('+clock(account.until)+'까지, 호출이 성공하면 바로 해제)':''}
 </small>)}</>;
}

interface Shared {detail:TierDetail;items:Map<string,SettingItem>;save:Save;errors:Record<string,string>;busy:Record<string,boolean>}
/** The change of agent.modelTiers that `edit` makes to the slots in force. */
const slotsChange=(edit:(now:Now)=>Slots):Change=>now=>{const slots=edit(now);return {value:slotsValue(slots,now.detail.defaults),patch:patchDetail(current=>applySlots(current,slots))};};
/** The change of agent.modelTierEfforts that sets some tiers' start effort. */
const effortChange=(levels:(now:Now)=>Partial<Record<Tier,string>>):Change=>now=>{
 const start={...now.detail.startEffort,...levels(now)};
 return {value:now.detail.tiers.every(tier=>start[tier]===now.detail.defaultStartEffort[tier])?'auto':start,patch:patchDetail(current=>({...current,startEffort:start}))};
};
const cellOf=(now:Now,provider:string,tier:Tier)=>now.detail.providers.find(entry=>entry.id===provider)?.cells[tier];

function TierAccessChecks({checks}:{checks:readonly TierAccessCheck[]}){
 const cache=useQueryClient(),pending=useRef(new Set<string>());
 const [results,setResults]=useState<Record<string,{busy:boolean;message:string;error?:boolean}>>({});
 const check=async(row:TierAccessCheck,key:string)=>{
  if(pending.current.has(key))return;
  pending.current.add(key);setResults(current=>({...current,[key]:{busy:true,message:'확인 중…'}}));
  try{
   const result=await api<{state:string;message:string}>('/api/model-connections/'+encodeURIComponent(row.connectionId)+'/model-access',{modelId:row.modelId},'POST');
   await Promise.all([agentosSettingsQuery.queryKey,['native-agent','connections'],['model-connections']].map(queryKey=>cache.invalidateQueries({queryKey})));
   setResults(current=>({...current,[key]:{busy:false,message:result.message}}));
  }catch(caught){setResults(current=>({...current,[key]:{busy:false,message:errorText(caught,'사용 여부를 확인하지 못했습니다.'),error:true}}));}
  finally{pending.current.delete(key);}
 };
 if(!checks.length&&!Object.keys(results).length)return null;
 return <div className="tier-access">
  {checks.map(row=>{
   const key=row.connectionId+':'+row.modelId,quotaId='tier-quota-'+key;
   return <div key={key} className="tier-access-row" data-access={row.state}>
    <span className="badge tier-warn">구독: 확인 필요</span> <strong>{row.modelLabel}</strong>
    <small>{row.label}{row.state==='refused'?' · 이전 요청이 거부됐어요.':''}</small>
    <small id={quotaId}>{modelAccessQuotaNotice}</small>
    <button type="button" className="secondary" aria-describedby={quotaId} disabled={results[key]?.busy} onClick={()=>void check(row,key)}>{modelAccessAction}</button>
   </div>;
  })}
  <div aria-live="polite">{Object.entries(results).map(([key,result])=><small key={key} className={result.error?'error':undefined}>{result.message}</small>)}</div>
 </div>;
}

function BillingBadge({kind}:{kind:Billing}){
 return <span className="badge tier-billing" data-billing={kind}>{billingWord[kind]}</span>;
}
/** Combine badges only when both billing routes actually resolve to the same model. */
function picksOf(cell:TierCell):{id:string;kinds:Billing[]}[]{
 const {subscription,api}=cell.resolved;
 if(subscription&&subscription===api)return [{id:api,kinds:['subscription','api']}];
 return [...subscription?[{id:subscription,kinds:['subscription' as const]}]:[],...api?[{id:api,kinds:['api' as const]}]:[]];
}
function PickSummary({cell,models,compact=false}:{cell:TierCell;models:readonly TierModel[];compact?:boolean}){
 return <>{picksOf(cell).map(({id,kinds})=>{
  const model=models.find(entry=>entry.id===id),rate=model?.price;
  const facts=[model?.context?'컨텍스트 '+contextText(model.context):null,model?.effort?'기본 추론 '+model.effort:null].filter(Boolean);
  return <div className={compact?'tier-map-pick':'tier-pick'} key={id}>
   <div className="tier-pick-line"><code>{compact?short(id):id}</code>{kinds.map(kind=><BillingBadge key={kind} kind={kind}/>)}
    {!compact&&kinds.includes('api')&&<small className="tier-rate">{rate?`입력 ${money(rate.input)} · 출력 ${money(rate.output)} /백만 토큰`:'가격 미확인'}</small>}
   </div>
   {!compact&&facts.length>0&&<details className="tier-pick-details"><summary>모델 정보<span className="mac-sr-only"> · {id}</span></summary><small className="tier-facts">{facts.join(' · ')}</small></details>}
  </div>;
 })}</>;
}
const mapProviders=[['anthropic','Claude'],['openai','OpenAI'],['google','Gemini']] as const;
function TierOverview({detail}:{detail:TierDetail}){
 return <div className="tier-overview">
  <ModelSettingsLadder mode={detail.escalation.mode} allowFrontier={detail.roles.frontierStartAllowed??false}>{tier=><dl className="tier-map-providers">
   {mapProviders.map(([id,name])=>{
    const provider=detail.providers.find(row=>row.id===id),cell=provider?.cells[tier];
    return <div key={id} data-provider={id}><dt>{name}</dt><dd>
     {provider&&cell&&picksOf(cell).length?<PickSummary cell={cell} models={provider.models} compact/>:<span className="muted">{!provider?'연결 없음':!provider.managed?'자동 선택 안 함':'—'}</span>}
    </dd></div>;
   })}
  </dl>}</ModelSettingsLadder>
  <details className="tier-overview-notes"><summary>자동 선택과 비용</summary>
   <p>자동은 같은 계열의 새 모델로 바뀌고, 고정하면 그 모델만 써요. 대화에서 직접 고른 모델은 바뀌지 않아요.</p>
   <p>구독을 먼저 써요. 구독은 사용 한도에서 차감되고, API 키는 사용량만큼 결제돼요. API 단가는 {detail.checkedAt} 기준이에요.</p>
  </details>
 </div>;
}
function pinWarning(pin:TierPin|undefined,tier:Tier,canCheck:boolean){
 if(!pin)return null;
 if(pin.missing)return canCheck?'계정 목록에 없는 모델이니 구독에서 확인하거나 다른 모델을 고르세요.':'연결된 계정에 이 모델이 없으니 자동이나 목록에 있는 모델을 고르세요.';
 if(pin.otherTier)return pin.usedTier===tier
  ?`${pin.otherTier}에도 같은 모델이 있지만 이 등급에 배정되니 ${pin.otherTier}에서는 다른 모델을 고르세요.`
  :`${pin.usedTier??pin.otherTier}에서 이미 쓰는 모델이니 여기서는 자동이나 다른 모델을 고르세요.`;
 return null;
}

/** One tier × provider cell: the select and the model picked for each billing route. */
function TierCellEditor({provider,tier,shared}:{provider:TierProvider;tier:Tier;shared:Shared}){
 const {items,save,errors,busy}=shared,cell=provider.cells[tier],slot=provider.id+':'+tier,item=items.get(tierSettingKeys.tiers);
 const choice=cellChoice(cell,provider.models),checks=cell.accessChecks??[];
 const warning=!busy[slot]?pinWarning(cell.pin,tier,checks.length>0):null;
 const change=(next:CellChoice)=>void save(slot,tierSettingKeys.tiers,slotsChange(now=>withCell(now.detail.slots,provider.id,tier,next,cellOf(now,provider.id,tier)?.defaults??cell.defaults)));
 if(!provider.managed)return <td colSpan={provider===shared.detail.providers.at(-1)?2:1} data-label={provider.name} data-cell={slot}><div className="tier-cell"><span className="muted">{provider.optional?'기본 제외':'제외됨'}{cell.auto?<> · 추가하면 <code>{short(cell.auto)}</code></>:null}</span></div></td>;
 const autoLabel=cell.defaults.length?'자동 · '+(cell.auto?short(cell.auto):'모델 없음'):'자동 · 비움';
 const refusals=provider.models.filter(model=>model.tier===tier);
 return <td colSpan={provider===shared.detail.providers.at(-1)?2:1} data-label={provider.name} data-cell={slot}>
  <div className="tier-cell" aria-busy={busy[slot]||undefined}>
   <select aria-label={provider.name+' '+tier+' 모델'} value={choice} disabled={!item?.canChange} onChange={event=>change(event.target.value as CellChoice)}>
    <option value="auto">{autoLabel}</option>
    {cell.defaults.length>0&&<option value="off">사용 안 함</option>}
    {choice==='custom'&&<option value="custom">직접 설정: {cell.entries.join(', ')}</option>}
    {cell.pin?.missing&&choice===`model:${cell.pin.id}`&&<option value={choice}>{cell.pin.id}</option>}
    <optgroup label="모델 고정">{provider.models.map(model=><option key={model.id} value={'model:'+model.id}>{model.id}</option>)}</optgroup>
   </select>
   {warning&&<p className="tier-pin-warning">{warning}</p>}
   {picksOf(cell).length>0
    ?<div className="tier-resolved"><PickSummary cell={cell} models={provider.models}/></div>
    :!warning&&<span className="muted tier-resolved">{cell.entries.length?'지금 쓸 수 있는 모델 없음':cell.defaults.length?'사용 안 함':'비어 있음'}</span>}
   <TierAccessChecks checks={checks}/>
   <Refusals models={refusals}/>
   <CellError text={errors[slot]}/>
  </div>
 </td>;
}

const frontierChoices=[['anthropic','Claude 전체'],['openai','OpenAI 전체'],['fable','Fable'],['mythos','Mythos'],['astra','Astra']] as const;
function FrontierSwitch({shared}:{shared:Shared}){
 const item=shared.items.get(tierSettingKeys.subagents),stored=isRecord(item?.value)?item.value.top:undefined;
 const scopes=Array.isArray(stored)?stored:[],all=stored==='allow',enabled=all||scopes.length>0;
 const disabled=!item?.canChange||shared.busy.frontier;
 const update=(key:string,on:boolean)=>shared.save('frontier',tierSettingKeys.subagents,now=>{
  const value=now.items.get(tierSettingKeys.subagents)?.value,next=isRecord(value)?{...value}:{};
  const list=Array.isArray(next.top)?next.top.filter(scope=>scope!==key):[];
  const top=key==='all'?(on?'allow':'blocked'):(on?[...list,key]:list.length?list:'blocked');
  return {value:{...next,top}};
 });
 const status=all?'켜짐':enabled?'일부 켜짐':'꺼짐 · 승인하면 사용';
 return <div className="tier-frontier-control">
  <label className="aos-switch"><input type="checkbox" role="switch" className="mac-switch" aria-label="고비용 모델 전체 허용" checked={all} disabled={disabled} onChange={event=>void update('all',event.target.checked)}/><span>{status}</span></label>
  <details><summary>제공사·계열별 허용</summary>{frontierChoices.map(([key,name])=><label className="aos-switch" key={key}><input type="checkbox" role="switch" checked={all||scopes.includes(key)} disabled={disabled||all||key==='astra'&&scopes.includes('openai')||(key==='fable'||key==='mythos')&&scopes.includes('anthropic')} onChange={event=>void update(key,event.target.checked)}/><span>{name}</span></label>)}</details>
  <CellError text={shared.errors.frontier}/>
 </div>;
}

function TierRow({tier,shared}:{tier:Tier;shared:Shared}){
 const {detail,items,save,errors,busy}=shared,word=tierWords[tier],efforts=items.get(tierSettingKeys.efforts),tiers=items.get(tierSettingKeys.tiers);
 const managed=detail.providers.filter(provider=>provider.managed);
 const defaultCells=managed.every(provider=>cellChoice(provider.cells[tier],provider.models)==='auto'),defaultEffort=detail.startEffort[tier]===detail.defaultStartEffort[tier];
 const setEffort=(level:string)=>save('effort:'+tier,tierSettingKeys.efforts,effortChange(()=>({[tier]:level})));
 const reset=async()=>{
  if(!defaultCells)await save('row:'+tier,tierSettingKeys.tiers,slotsChange(now=>now.detail.providers.filter(provider=>provider.managed).reduce((slots,provider)=>withCell(slots,provider.id,tier,'auto',provider.cells[tier].defaults),now.detail.slots)));
  if(!defaultEffort&&efforts?.canChange)await setEffort(detail.defaultStartEffort[tier]);
 };
 return <tr data-tier={tier}>
  <th scope="row" className="tier-name">
   <strong>{word.title}</strong><small>{word.what}</small>
   {tier==='frontier'&&<FrontierSwitch shared={shared}/>}
   <label className="tier-start-effort"><span>시작 강도</span>{efforts
    ?<select aria-label={tier+' 시작 강도'} value={detail.startEffort[tier]} disabled={!efforts.canChange} onChange={event=>void setEffort(event.target.value)}>
      {[...new Set([...startLevels,detail.startEffort[tier]])].map(level=><option key={level} value={level}>{level}{level===detail.defaultStartEffort[tier]?' (기본)':''}</option>)}
     </select>
    :<span>{detail.startEffort[tier]}</span>}</label>
   <button type="button" className="secondary tier-reset" aria-label={tier+' 기본값으로 되돌리기'} disabled={defaultCells&&defaultEffort||!tiers?.canChange||busy['row:'+tier]} onClick={()=>void reset()}>기본값으로 되돌리기</button>
   <CellError text={errors['row:'+tier]||errors['effort:'+tier]}/>
  </th>
  {detail.providers.map(provider=><TierCellEditor key={provider.id} provider={provider} tier={tier} shared={shared}/>)}
 </tr>;
}

/** The role rows: what the main conversation, sub-agents, background automation and the small requests run on. */
function RoleRows({shared}:{shared:Shared}){
 const {detail,items,save,errors}=shared,{roles,escalation}=detail,main=roles.main;
 const mainItem=items.get(tierSettingKeys.main),effortItem=items.get(tierSettingKeys.effort),subItem=items.get(tierSettingKeys.subagents),backgroundItem=items.get(tierSettingKeys.background);
 const mainModel=detail.providers.find(provider=>provider.id===main?.provider)?.models.find(model=>model.id===main?.model);
 const mainEfforts=['auto',...mainModel?.efforts??[]],savedEffort=String(effortItem?.value??'auto');
 const inColumns=!!main&&detail.providers.some(provider=>provider.id===main.provider);
 const setMain=(provider:TierProvider,id:string)=>{
  const model=provider.models.find(entry=>entry.id===id);
  if(!model)return;
  const account=model.accounts.find(entry=>entry.connectionId===main?.connectionId)??model.accounts.find(entry=>entry.billing==='subscription')??model.accounts[0];
  if(!account)return;
  const value={connectionId:account.connectionId,model:id};
  void save('role:main',tierSettingKeys.main,()=>({value,patch:patchDetail(current=>({...current,roles:{...current.roles,main:{...value,provider:provider.id}}}))}));
 };
 /** agent.subagentModels as an object: "auto" is the default one. */
 const subagentsOf=(item:SettingItem|undefined)=>{const value=isRecord(item?.value)?item.value:{};return {...value,mode:typeof value.mode==='string'?value.mode:'spread',api:typeof value.api==='string'?value.api:'fallback'} as Record<string,unknown>&{mode:string;api:string};};
 const {mode,api:apiMode}=subagentsOf(subItem);
 const setSubagents=(change:Record<string,unknown>)=>save('role:subagents',tierSettingKeys.subagents,now=>{
  const next:Record<string,unknown>={...subagentsOf(now.items.get(tierSettingKeys.subagents)),...change};
  for(const key of Object.keys(next))if(next[key]===null)delete next[key];
  const plain=!next.top&&next.mode==='spread'&&next.api==='fallback'&&!now.detail.tiers.some(tier=>Array.isArray(next[tier])&&(next[tier] as unknown[]).length)&&!(Array.isArray(next.exclude)&&next.exclude.length);
  return {value:plain?'auto':next,...'light' in change?{patch:patchDetail(current=>({...current,roles:{...current.roles,subagentLists:{}}}))}:{}};
 });
 const lists=Object.entries(roles.subagentLists).filter((entry):entry is [Tier,string[]]=>Array.isArray(entry[1])&&entry[1].length>0);
 const startCell=(provider:TierProvider)=>{const cell=provider.cells[escalation.startTier],id=cell.resolved.subscription??cell.resolved.api;return id?<span><code>{short(id)}</code> <small>{escalation.startTier}부터</small></span>:<span className="muted">—</span>;};
 const own=(provider:TierProvider,value:ReactNode)=>main?.provider===provider.id?value:<span className="muted">—</span>;
 return <tbody className="tier-roles">
  <tr data-role="main">
   <th scope="row" className="tier-name"><strong>메인 대화 기본</strong><small>대화가 모델을 따로 고르지 않았을 때{main&&!inColumns?<> · 지금 <code>{main.model}</code></>:null}</small><CellError text={errors['role:main']}/></th>
   {detail.providers.map(provider=><td key={provider.id} data-label={provider.name} data-cell={'main:'+provider.id}><div className="tier-cell">
    {mainItem
     ?<select aria-label={'메인 대화 기본 모델 ('+provider.name+')'} value={main?.provider===provider.id?main.model:''} disabled={!mainItem.canChange} onChange={event=>setMain(provider,event.target.value)}>
       {main?.provider!==provider.id&&<option value="">— 이 프로바이더 아님</option>}
       {main?.provider===provider.id&&!provider.models.some(model=>model.id===main.model)&&<option value={main.model}>{main.model}</option>}
       {provider.models.map(model=><option key={model.id} value={model.id}>{model.id}</option>)}
      </select>
     :own(provider,<code>{main?.model}</code>)}
    {main?.provider===provider.id&&(()=>{const model=provider.models.find(entry=>entry.id===main.model),account=model?.accounts.find(entry=>entry.connectionId===main.connectionId);return <ModelFacts model={model} kinds={account?[account.billing]:undefined}/>;})()}
   </div></td>)}
   <td data-label="effort" data-cell="role:effort"><div className="tier-cell">
    {effortItem
     ?<select aria-label="메인 대화 effort" value={mainEfforts.includes(savedEffort)?savedEffort:'auto'} disabled={!effortItem.canChange} onChange={event=>{const value=event.target.value;void save('role:effort',tierSettingKeys.effort,()=>({value}));}}>
       {mainEfforts.map(level=><option key={level} value={level}>{level==='auto'?'auto (모델 기본)':level}</option>)}
      </select>
     :<span className="muted">—</span>}
    <CellError text={errors['role:effort']}/>
   </div></td>
  </tr>
  <tr data-role="subagents">
   <th scope="row" className="tier-name"><strong>하위 에이전트 기본</strong><small>{escalation.mode==='progressive'?'model·tier 없이 만들면 작업의 난이도·중요도로 시작 등급을 고릅니다(아래 표)':'model·tier 없이 만들면 standard에서 시작합니다(fixed)'}</small></th>
   {detail.providers.map(provider=><td key={provider.id} data-label={provider.name} data-cell={'subagents:'+provider.id}><div className="tier-cell">{startCell(provider)}</div></td>)}
   <td data-label="분산 · API 키" data-cell="role:subagents"><div className="tier-cell">
    {subItem
     ?<>
       <select aria-label="하위 에이전트 프로바이더 분산" value={mode} disabled={!subItem.canChange} onChange={event=>void setSubagents({mode:event.target.value})}>
        <option value="spread">번갈아 분산 (기본)</option><option value="ordered">순서대로</option><option value="parent">부모와 같은 프로바이더</option>
       </select>
       <select aria-label="하위 에이전트 API 키 사용" value={apiMode} disabled={!subItem.canChange} onChange={event=>void setSubagents({api:event.target.value})}>
        <option value="fallback">API 키는 대체로만 (기본)</option><option value="mix">API 키도 후보</option><option value="never">API 키 안 씀</option>
       </select>
      </>
     :<span className="muted">—</span>}
    <CellError text={errors['role:subagents']}/>
   </div></td>
  </tr>
  {lists.length>0&&<tr data-role="subagent-lists"><td className="tier-wide" colSpan={detail.providers.length+2}>
   <p className="tier-note"><span className="badge tier-warn">직접 지정</span> <code>agent.subagentModels</code>에 등급별 후보 목록이 있어, 하위 에이전트는 위 칸보다 그 목록을 먼저 씁니다: {lists.map(([tier,list])=>tier+' — '+list.join(', ')).join(' · ')}
    {subItem?.canChange&&<> <button type="button" className="secondary" onClick={()=>void setSubagents({light:null,standard:null,heavy:null,frontier:null})}>목록 지우고 표 사용</button></>}</p>
  </td></tr>}
  <tr data-role="background">
   <th scope="row" className="tier-name"><strong>백그라운드 자동화</strong><small>크론·훅·웹훅·메일 자동화와 피드 요약의 새 대화</small></th>
   {detail.providers.map(provider=><td key={provider.id} data-label={provider.name} data-cell={'background:'+provider.id}><div className="tier-cell">{own(provider,roles.background.model?<code>{short(roles.background.model)}</code>:<span className="muted">기본 모델</span>)}</div></td>)}
   <td data-label="쓰는 모델" data-cell="role:background"><div className="tier-cell">
    {backgroundItem
     ?<select aria-label="백그라운드 자동화 모델" value={String(backgroundItem.value)} disabled={!backgroundItem.canChange}
       onChange={event=>{const value=event.target.value==='default'?'default' as const:'light' as const;void save('role:background',tierSettingKeys.background,()=>({value,patch:patchDetail(current=>({...current,roles:{...current.roles,background:{mode:value,model:value==='default'?current.roles.main?.model??null:current.roles.small??current.roles.main?.model??null}}}))}));}}>
       <option value="light">가장 작은 모델 (light, 기본)</option><option value="default">기본 모델</option>
      </select>
     :<span>{roles.background.mode}</span>}
    <CellError text={errors['role:background']}/>
   </div></td>
  </tr>
  <tr data-role="small">
   <th scope="row" className="tier-name"><strong>제목·곁가지 소형 모델</strong><small>대화 제목, 곁가지 질문, 난이도 판정, 기억 정리 같은 짧은 요청</small></th>
   {detail.providers.map(provider=><td key={provider.id} data-label={provider.name} data-cell={'small:'+provider.id}><div className="tier-cell">{own(provider,roles.small?<code>{short(roles.small)}</code>:<span className="muted">light 모델 없음 → 기본 모델</span>)}</div></td>)}
   <td data-label="규칙" data-cell="role:small"><div className="tier-cell"><small>기본 모델 프로바이더의 light 칸을 따릅니다</small></div></td>
  </tr>
 </tbody>;
}

/** The ladder these settings run as, per provider, the escalation mode, and the difficulty × importance start table. */
function LadderSection({shared}:{shared:Shared}){
 const {detail,items,save,errors}=shared,{escalation}=detail,item=items.get(tierSettingKeys.escalation);
 /** agent.modelEscalation as an object: the row reads as its mode word while nothing else is set. */
 const escalationOf=(row:SettingItem|undefined,mode:string):Record<string,unknown>=>isRecord(row?.value)?row.value:{mode:typeof row?.value==='string'?row.value:mode};
 const current=escalationOf(item,escalation.mode);
 const explicit=typeof current.maxAttempts==='number'?current.maxAttempts:null,defaultAttempts=escalation.mode==='fixed'?3:6;
 const set=(change:Record<string,unknown>)=>save('escalation',tierSettingKeys.escalation,now=>{
  const next:Record<string,unknown>={...escalationOf(now.items.get(tierSettingKeys.escalation),now.detail.escalation.mode),...change};
  for(const key of Object.keys(next))if(next[key]===null)delete next[key];
  const mode=next.mode==='fixed'?'fixed' as const:'progressive' as const,attempts=typeof next.maxAttempts==='number'?next.maxAttempts:mode==='fixed'?3:6;
  const only=Object.keys(next).every(key=>key==='mode');
  return {value:only?mode:next,patch:patchDetail(view=>({...view,escalation:{...view.escalation,mode,attempts,learn:next.learn!==false}}))};
 });
 const rung=(cell:{tier:Tier;stage:number})=>[cell.tier,cell.stage<=0?detail.startEffort[cell.tier]:cell.stage===1?'high':'최대'] as const;
 return <section className="tier-ladder" aria-labelledby="tier-ladder-heading">
  <h3 id="tier-ladder-heading">점진 상향 사다리</h3>
  <p className="muted">하위 에이전트가 실패하면(실행 오류·시간 한도·도구 한도·<code>FAILED:</code> 보고) 같은 모델에서 effort를 먼저 올리고, 그다음 같은 프로바이더의 다음 등급 모델로 올라갑니다. 쿼터·요청 한도는 상향하지 않고 다른 계정으로 옮깁니다. 직접 지정한 모델은 effort만 올립니다.</p>
  <ul className="tier-ladders" aria-label="사다리 미리보기">
   {detail.providers.filter(provider=>provider.managed).map(provider=><li key={provider.id} data-ladder={provider.id}>
    <strong>{provider.name}</strong>
    {provider.ladder.steps.length
     ?<span className="tier-steps">{provider.ladder.steps.map((step,index)=><span key={index} className="tier-step" data-beyond={index>=provider.ladder.attempts||undefined}>{index>0&&<span aria-hidden="true"> → </span>}{step}</span>)}</span>
     :<span className="muted">이 프로바이더에서 고를 모델이 없습니다</span>}
    {provider.ladder.steps.length>provider.ladder.attempts&&<small>최대 시도 {provider.ladder.attempts}회: 흐린 단계는 시작 등급이 더 높을 때만 닿습니다</small>}
   </li>)}
  </ul>
  <div className="tier-controls">
   <label>상향 방식
    <select aria-label="상향 방식" value={escalation.mode} disabled={!item?.canChange} onChange={event=>void set({mode:event.target.value})}>
     <option value="progressive">progressive — 낮은 등급부터, effort → 등급 (기본)</option><option value="fixed">fixed — standard에서 시작, effort 한 번 → 한 등급 위</option>
    </select></label>
   <label>최대 시도 수
    <select aria-label="최대 시도 수" value={explicit===null?'':String(explicit)} disabled={!item?.canChange} onChange={event=>void set({maxAttempts:event.target.value?Number(event.target.value):null})}>
     <option value="">기본 ({defaultAttempts}회)</option>
     {Array.from({length:12},(_unused,index)=>index+1).map(count=><option key={count} value={count}>{count}회</option>)}
    </select></label>
   <label className="aos-switch tier-learn"><input type="checkbox" role="switch" aria-label="성공한 단계 학습" checked={escalation.learn} disabled={!item?.canChange||escalation.mode==='fixed'} onChange={event=>void set({learn:event.target.checked?null:false})}/><span>성공한 단계 학습 {escalation.learn&&escalation.mode!=='fixed'?'켜짐':'꺼짐'}</span></label>
  </div>
  <CellError text={errors.escalation}/>
  <h3 id="tier-start-heading">난이도·중요도 → 시작 등급</h3>
  <p className="muted">model·tier 없이 만든 하위 에이전트는 작업 글의 키워드·길이·범위로 난이도와 중요도를 판정해(애매하면 가장 작은 모델에 한 번 묻습니다) 아래 칸에서 시작합니다. 학습이 켜져 있으면 같은 종류의 작업이 지난번에 성공한 단계와 비교해 더 높은 쪽에서 시작합니다. 이 표는 읽기 전용입니다.</p>
  <div className="tier-scroll">
   <table className="tier-start" aria-labelledby="tier-start-heading">
    <thead><tr><th scope="col" className="tier-start-corner">난이도 ↓<small>중요도 →</small></th>{detail.importances.map(importance=><th key={importance} scope="col">{importance}<small>{importanceWords[importance]??''}</small></th>)}</tr></thead>
    <tbody>{detail.difficulties.map(difficulty=><tr key={difficulty}>
     <th scope="row">{difficulty}<small>{difficultyWords[difficulty]??''}</small></th>
     {detail.importances.map(importance=>{const cell=detail.startTable[difficulty]?.[importance];if(!cell)return <td key={importance}>—</td>;const [tier,effort]=rung(cell);return <td key={importance} data-tier={tier}><strong>{tier}</strong><small>{effort}</small></td>;})}
    </tr>)}</tbody>
   </table>
  </div>
 </section>;
}

/** What is picked now, by which accounts, and the connected models nothing picks. */
function StatusSection({detail}:{detail:TierDetail}){
 const rows=detail.providers.filter(provider=>provider.managed).flatMap(provider=>detail.tiers.flatMap(tier=>{
  const cell=provider.cells[tier],ids=[...new Set([cell.resolved.subscription,cell.resolved.api].filter((id):id is string=>!!id))];
  return ids.map(id=>({provider,tier,model:provider.models.find(model=>model.id===id)})).filter((row):row is {provider:TierProvider;tier:Tier;model:TierModel}=>!!row.model);
 }));
 return <section className="tier-status" aria-labelledby="tier-status-heading">
  <h3 id="tier-status-heading">지금 상태</h3>
  <details className="tier-fold" data-fold="picked">
   <summary>지금 선택되는 모델과 계정 · {rows.length}개</summary>
   {rows.length?<ul className="tier-picked">{rows.map(({provider,tier,model})=><li key={provider.id+tier+model.id}>
    <span className="tier-picked-name"><strong>{tier}</strong> · {provider.name} <code>{model.id}</code></span>
    <span className="tier-accounts">{model.accounts.map(account=><span key={account.connectionId} className="tier-account"><span className="badge tier-billing" data-billing={account.billing}>{billingWord[account.billing]}</span> {account.label}</span>)}
     {(model.unavailable??[]).map(account=><span key={'refused:'+account.connectionId} className="tier-account" data-refused={model.id}><span className="badge tier-warn">{billingWord[account.billing]} 계정 거부</span> {account.label}</span>)}</span>
   </li>)}</ul>:<p className="muted">선택되는 모델이 없습니다. AI 프로바이더에서 계정을 연결하세요.</p>}
  </details>
  <details className="tier-fold" data-fold="excluded">
   <summary>자동 선택에서 제외된 모델 · {detail.excluded.length}개</summary>
   <p className="muted">연결된 계정이 내주지만 어떤 자동 경로(하위 에이전트·상향·대체 모델·/goal 판정)도 고르지 않는 모델입니다. 대화의 모델 메뉴, <code>/model</code>, <code>spawn_agent</code>의 <code>model</code>로 직접 지정하면 쓰입니다.</p>
   {detail.excluded.length?<ul className="tier-excluded">{detail.excluded.map(model=><li key={model.provider+model.id}><code>{model.id}</code> — {model.reason}</li>)}</ul>:<p className="muted">제외된 모델이 없습니다.</p>}
  </details>
 </section>;
}

export function ModelTierSettings(){
 const query=useQuery(agentosSettingsQuery),{save,errors,busy,notice,clearNotice}=useTierSave();
 if(query.isPending)return <p role="status">불러오는 중…</p>;
 if(query.isError||!query.data)return <p className="error" role="alert">{errorText(query.error,'모델 등급 설정을 읽지 못했습니다.')}</p>;
 const {items,detail}=readNow(query.data),tiersItem=items.get(tierSettingKeys.tiers);
 // A server from before this screen (during an update) sends no detail: the row is still editable as JSON in 고급 설정.
 if(!tiersItem||!detail)return <section className="model-tier-settings" aria-label="모델 등급"><p role="status">이 서버 버전은 모델 등급 표 정보를 보내지 않습니다. 업데이트가 끝난 뒤 다시 열어 주세요. 그동안 <Link to="/agent-settings/agentos-settings">고급 설정</Link>의 <code>agent.modelTiers</code>에서 JSON으로 바꿀 수 있습니다.</p></section>;
 const shared:Shared={detail,items,save,errors,busy};
 const optional=detail.providers.filter(provider=>provider.optional);
 const toggle=(provider:TierProvider,on:boolean)=>save('provider:'+provider.id,tierSettingKeys.tiers,slotsChange(now=>{
  const slots:Slots={...now.detail.slots};
  if(on)slots[provider.id]={...now.detail.suggested[provider.id]??now.detail.defaults[provider.id]};else delete slots[provider.id];
  return slots;
 }));
 const allDefault=sameSlots(detail.slots,detail.defaults)&&detail.tiers.every(tier=>detail.startEffort[tier]===detail.defaultStartEffort[tier]);
 const resetAll=async()=>{
  if(!sameSlots(detail.slots,detail.defaults))await save('all',tierSettingKeys.tiers,slotsChange(now=>now.detail.defaults));
  if(items.get(tierSettingKeys.efforts)?.canChange&&detail.tiers.some(tier=>detail.startEffort[tier]!==detail.defaultStartEffort[tier]))await save('all',tierSettingKeys.efforts,effortChange(now=>now.detail.defaultStartEffort));
 };
 return <div className="model-tier-settings">
  <section className="tier-main" aria-labelledby="tier-main-heading">
   <h3 id="tier-main-heading">등급별 모델</h3>
   <TierOverview detail={detail}/>
   <div aria-live="polite" className="aos-toast-slot">{notice&&<p className="aos-toast" role="status">{notice} <button type="button" className="secondary" onClick={clearNotice} aria-label="알림 닫기">닫기</button></p>}</div>
   {detail.providers.length===0
    ?<p role="status">자동 선택에 쓸 모델을 내주는 연결이 없습니다. <Link to="/model-connections">AI 프로바이더</Link>에서 Claude나 OpenAI 계정을 연결하세요.</p>
    :<>
     <ul className="tier-providers" aria-label="프로바이더">
      {detail.providers.map(provider=>{
       const accounts=new Map(provider.models.flatMap(model=>model.accounts).map(account=>[account.connectionId,account]));
       const count=(kind:Billing)=>[...accounts.values()].filter(account=>account.billing===kind).length;
       return <li key={provider.id} data-provider={provider.id}>
        <strong>{provider.name}</strong> <small>{[count('subscription')?'구독 '+count('subscription'):'',count('api')?'API 키 '+count('api'):''].filter(Boolean).join(' · ')}</small>
        {(provider.optional||!provider.managed)&&<label className="aos-switch"><input type="checkbox" role="switch" aria-label={provider.name+' 자동 선택에 추가'} checked={provider.managed} disabled={!tiersItem.canChange} onChange={event=>void toggle(provider,event.target.checked)}/><span>{provider.managed?'자동 선택에 추가됨':provider.optional?'기본 제외 — 추가':'제외됨 — 추가'}</span></label>}
        <CellError text={errors['provider:'+provider.id]}/>
       </li>;
      })}
     </ul>
     <table className="tier-table" aria-labelledby="tier-main-heading" data-wide={detail.providers.length>2||undefined}>
      <thead><tr><th scope="col">등급 · 역할</th>{detail.providers.map(provider=><th key={provider.id} scope="col">{provider.name}{provider.managed?null:<small>{provider.optional?' 기본 제외':' 제외됨'}</small>}</th>)}<th scope="col">역할 설정</th></tr></thead>
      <tbody>{detail.tiers.map(tier=><TierRow key={tier} tier={tier} shared={shared}/>)}</tbody>
      <RoleRows shared={shared}/>
     </table>
     <p className="tier-foot">
      <button type="button" className="secondary" disabled={allDefault||!tiersItem.canChange||busy.all} onClick={()=>void resetAll()}>전체 기본값으로 되돌리기</button>
      <small>{appliesNote} 이미 실행 중인 작업은 시작할 때의 모델을 그대로 씁니다.{detail.unconnected.length?' 연결이 없는 프로바이더('+detail.unconnected.join(', ')+')의 칸은 그대로 보관합니다.':''}{optional.length?'':' Gemini 등 다른 프로바이더는 계정을 연결하면 열로 나타나며 기본은 제외입니다.'}</small>
     </p>
     <CellError text={errors.all}/>
    </>}
  </section>
  <LadderSection shared={shared}/>
  <StatusSection detail={detail}/>
 </div>;
}
