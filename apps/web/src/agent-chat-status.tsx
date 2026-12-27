import {gatedModels,isOpenAIChatGPT,modelAccessAction,modelAccessQuotaNotice,modelAccessState,modelAccessText} from '@agent-os/contracts/openai-model-access';
import {refreshChoice} from './composer-refresh.ts';
import {AntigravityEffortAliases} from '@agent-os/contracts/antigravity-gemini';
import {useEffect,useId,useRef,useState,type MutableRefObject,type ReactNode,type ToggleEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import {NativeConfig,NativeEffort,effectiveEffort,effortText,effortsOf,type NativeEffortSetting,type NativeStatus} from '@agent-os/contracts/native-agent';
import {shortModelName} from '@agent-os/contracts/native-failover';
import {modelLabel} from '@agent-os/contracts/native-run-status';
import {canonicalCatalogModelId,findCatalogModel,geminiTransportName,groupProviders,providerKey,providerOf,selectorProviderOf,selectorModelOptions,type ProviderGroup} from '@agent-os/contracts/model-catalog';
import {api} from './api.ts';
import {modelBlockedReason} from './subscription-plans.ts';
import {messageOf} from './agent-chat-settings.tsx';
import type {RunUsage} from './agent-chat-run-status.tsx';
import {NeonPlannerChoice,useNeon} from './neon-plan.tsx';

const Window=z.looseObject({usedPercent:z.number(),resetsAt:z.number().optional()});
const Connections=z.object({items:z.array(z.looseObject({
 methodId:z.string().optional(),modelAccess:z.record(z.string(),z.object({state:z.enum(['confirmed','refused']),at:z.string(),via:z.enum(['request','catalog']).optional()})).optional().catch(undefined),
 id:z.uuid(),label:z.string(),providerId:z.string(),status:z.string(),plan:z.looseObject({primary:z.string().optional()}).optional().catch(undefined),
 account:z.looseObject({usage:z.looseObject({checkedAt:z.string(),fiveHour:Window.optional(),sevenDay:Window.optional(),status:z.string().optional()}).optional()}).optional().catch(undefined),
 models:z.array(z.looseObject({id:z.string(),name:z.string().optional(),contextWindow:z.number().optional(),reasoning:z.boolean().optional(),efforts:z.array(z.string()).optional().catch(undefined),defaultEffort:z.string().optional().catch(undefined),antigravityEffortAliases:AntigravityEffortAliases.optional()})),
}))});
/** The model connections, read once for the model picker and the choice of a CLI agent's model (agent-chat-harness.tsx). */
export const connectionsQuery={queryKey:['native-agent','connections'],queryFn:async()=>Connections.parse(await api('/api/model-connections')),retry:false,refetchOnWindowFocus:false} as const;
type Connection=z.infer<typeof Connections>['items'][number];
type Group=ProviderGroup<Connection>;
type Presets=Record<string,{model?:string;effort?:NativeEffort;permissionMode?:string}>;

/** 45200 → "45.2k", 1000000 → "1M". */
export function formatTokens(value:number):string{
 if(value>=1_000_000)return Number((value/1_000_000).toFixed(value%1_000_000?1:0))+'M';
 if(value>=1000)return Number((value/1000).toFixed(value>=100_000?0:1))+'k';
 return String(value);
}
const percent=(used:number,total:number)=>total>0?Math.min(100,Math.round(used/total*100)):0;
const tone=(value:number)=>value>=95?'bad':value>=80?'warn':'ok';
/** "턴 46 · 17.2M" beside the ring (`long`: "턴 46/∞ · 토큰 17.2M" for the accessible name); '' before the run has used the model. */
export function runText(run:RunUsage|null|undefined,long=false):string{
 if(!run||run.turns<=0&&run.tokens<=0)return '';
 const turns='턴 '+run.turns+(long&&run.turnLimit?'/'+(run.turnLimit.unlimited?'∞':run.turnLimit.turns):'');
 return run.tokens>0?turns+' · '+(long?'토큰 ':'')+formatTokens(run.tokens):turns;
}
/** The reasoning effort a model gets from the setting, as the composer shows it: "추론: 자동·medium"; null for a model without reasoning. */
export function effortBadge(setting:NativeEffortSetting,model:{reasoning?:boolean;efforts?:readonly string[];defaultEffort?:string}|undefined):string|null{
 if(model?.reasoning===false)return null;
 return '추론: '+effortText(setting,effectiveEffort(setting,model));
}

const effortWords:Record<NativeEffort,string>={off:'추론 끔',minimal:'최소',low:'낮음',medium:'중간',high:'높음',xhigh:'최고'};
/** The effort a model gets, in one short word for the composer: "중간", "높음"; null for a model without reasoning. */
export function effortWord(setting:NativeEffortSetting,model:{reasoning?:boolean;efforts?:readonly string[];defaultEffort?:string}|undefined):string|null{
 if(model?.reasoning===false)return null;
 return effortWords[effectiveEffort(setting,model)];
}
/** "Claude Opus 5.5" → "Opus 5.5"; without a catalog name the id is read ("claude-opus-5-5" → "Opus 5.5"). */
export function shortModel(item:{id:string;name?:string}|undefined,id:string|null|undefined):string{
 if(item?.name)return shortModelName(item.name);
 const raw=item?.id??id;
 return raw?modelLabel(raw):'모델 선택';
}

/**
 * Whether a popover's toggle event opened it. React's synthetic toggle event does not copy `newState` from the native event, so it is
 * read from there (without it nothing placed the popovers: they opened in the window's top-left corner, far from their button).
 */
export const opening=(event:{newState?:string;nativeEvent?:Event}):boolean=>((event.nativeEvent as {newState?:string}|undefined)?.newState??event.newState)==='open';

/**
 * Opens a popover above the button that toggles it, in the top layer so the chat's clipping never cuts it off; below it when it does not
 * fit above and there is more room below (the composer in the middle of the start screen). `--popover-room` is the content height that fits there. It stays attached to
 * the button: `right` (default) ends at the button's right edge, `left` starts at its left edge; always kept inside the window.
 */
export function placeAbove(event:ToggleEvent<HTMLElement>,buttonId:string,align:'left'|'right'='right'){
 const button=document.getElementById(buttonId),el=event.currentTarget;
 // Hidden (by CSS, `[data-placed]`) from opening until it has its place, so it never shows in a corner first.
 if(!opening(event)){delete el.dataset.placed;return;}
 if(!button){el.dataset.placed='';return;}
 el.style.removeProperty('--popover-room');
 const box=button.getBoundingClientRect(),above=box.top-16,below=innerHeight-box.bottom-16,up=above>=el.offsetHeight||above>=below;
 el.style.setProperty('--popover-room',Math.max(120,(up?above:below)-14)+'px');
 const left=align==='left'?box.left:box.right-el.offsetWidth;
 el.style.left=Math.max(8,Math.min(left,innerWidth-el.offsetWidth-8))+'px';
 el.style.bottom=up?(innerHeight-box.top+8)+'px':'auto';
 el.style.top=up?'auto':(box.bottom+8)+'px';
 el.dataset.placed='';
}

/** What tells a provider's accounts apart: "계정 자동 분산" for several, else the account's own label or plan. */
function providerDetail(group:Group):string|undefined{
 const alone=group.connections.length===1?group.connections[0]!:undefined;
 return group.key==='google'?[...new Set(group.connections.map(item=>geminiTransportName(item.providerId)))].filter(Boolean).join(' · '):alone?alone.label!==group.name?alone.label:alone.plan?.primary:'계정 자동 분산';
}

/** A conversation and the model it chose for itself (both null: it follows the default). */
export interface SessionModel {sessionId:string;connectionId:string|null;model:string|null}

/**
 * The quiet row under the composer, right-aligned: the model and its reasoning effort in one button ("Opus 5.5 중간"; click to pick
 * another model or effort, or follow the default), the permission mode (`modeSlot`), and a small ring that fills with the conversation's
 * context, with the newest run's turns and tokens beside it (tooltip only in a narrow window); clicking the ring opens the side panel's
 * 컨텍스트 view (`onContext`). A model standing in after a failover is a ⚠️ beside the name.
 * Accounts of one provider are one group in the picker: a model is chosen for the provider, and each run goes to the account
 * whose quota resets soonest. `opener` gets a function that opens the picker (for `/model`); it returns false when it cannot.
 */
export function ComposerControls({status,session,usage,run=null,working,opener,contextOpen=false,onContext,modeSlot,subsSlot,harnessSlot,ownModel=true}:{/** Who works (agent-chat-harness.tsx), before the model. */harnessSlot?:ReactNode;/** False while a CLI agent works, which brings its own model. */ownModel?:boolean;status:NativeStatus|undefined;session:SessionModel|null;usage:{contextTokens:number;contextWindow:number}|null;/** The newest main run: turns, tokens, quota and a stand-in model. */run?:RunUsage|null;working:boolean;opener?:MutableRefObject<(()=>boolean)|null>;/** Whether the side panel shows the 컨텍스트 view now. */contextOpen?:boolean;/** Opens (or closes) the side panel's 컨텍스트 view. */onContext?:()=>void;/** The permission mode chip, between the model and the ring. */modeSlot?:ReactNode;/** The sub-agents chip, at the left end of the row. */subsSlot?:ReactNode}){
 const cache=useQueryClient(),base=useId(),picker=useRef<HTMLDivElement>(null);
 const [error,setError]=useState(''),[saving,setSaving]=useState(false);
 // The picker's step: null lists the providers, a provider key lists that provider's models. `open` follows the popover.
 const [step,setStep]=useState<string|null>(null),[open,setOpen]=useState(false),cameFrom=useRef<string|null>(null);
 const connections=useQuery(connectionsQuery);
 const presetsQuery=useQuery({queryKey:['native-agent','presets'],queryFn:async()=>await api('/api/native-agent/presets') as Presets,retry:false,refetchOnWindowFocus:false});
 const presets=presetsQuery.data??{};
 const config=status?.config,all=connections.data?.items??[],ready=all.filter(item=>item.status==='configured');
 const groups=groupProviders(ready,{geminiFamily:true,first:selectorProviderOf(all,config?.connectionId)});
 const [pending,setPending]=useState<{id:string|null;connectionId:string|null;model:string|null}|null>(null);
 const preview=pending&&pending.id===(session?.sessionId??null)?pending:null;
 const selected=session?(preview??session):null;
 const own=selected?.connectionId&&selected.model?{connectionId:selected.connectionId,model:selected.model}:null;
 const active=own??(!session?preview:null)??(config?{connectionId:config.connectionId,model:config.model}:null);
 /** The stored connection when it offers the model, else another signed-in account of its provider that does. */
 const find=(connectionId:string|null|undefined,modelId:string|null|undefined)=>{
  const key=providerOf(all,connectionId),offers=(entry:Connection)=>findCatalogModel(entry.models,modelId);
  const item=ready.find(entry=>entry.id===connectionId&&offers(entry))??ready.find(entry=>key!==null&&providerKey(entry)===key&&offers(entry))??ready.find(entry=>entry.id===connectionId);
  return {connection:item,model:findCatalogModel(item?.models??[],modelId),group:groups.find(group=>group.key===selectorProviderOf(all,connectionId))};
 };
 const {model,connection:activeConnection,group:activeGroup}=find(active?.connectionId,active?.model),fallback=find(config?.connectionId,config?.model);
 // The window of the model in use now: after a switch the next request is measured against it, not the old one.
 const limit=model?.contextWindow||usage?.contextWindow||0,used=usage?.contextTokens??0,filled=percent(used,limit);
 const label=(item:{id:string;name?:string}|undefined,id:string|null|undefined)=>item?item.name??item.id:id??'모델 선택';
 useEffect(()=>{
  if(!opener)return;
  opener.current=()=>{
   const button=document.getElementById(base+'model') as HTMLButtonElement|null,panel=picker.current;
   if(!panel||!button||button.disabled)return false;
   if(!panel.matches(':popover-open'))panel.showPopover();
   return true;
  };
  return ()=>{opener.current=null;};
 },[opener,base]);
 async function save(path:string,body:unknown,close=true){
  setSaving(true);setError('');
  try{await api(path,body,'PUT');if(close)picker.current?.hidePopover();
   await refreshChoice(cache,path.endsWith('/preset')?'preset':path.endsWith('/model')||path.endsWith('/model/cancel')?'model':'config',session?.sessionId??null);}
  catch(reason){setError(messageOf(reason));}
  finally{setPending(null);setSaving(false);}
 }
 // In a conversation the choice is that conversation's own; before the first message it is the default for new conversations.
 // A choice is stored with one account of its provider (the one already stored when it offers the model).
 const choose=(connectionId:string|null,modelId:string|null)=>{
  if(saving||(!session&&(!config||!connectionId||!modelId)))return;
  setPending({id:session?.sessionId??null,connectionId,model:modelId});
  return session
   ?save('/api/native-agent/sessions/'+encodeURIComponent(session.sessionId)+'/model',{connectionId,model:connectionId?modelId:null})
   :config&&connectionId&&modelId?save('/api/native-agent/config',NativeConfig.parse({...config,connectionId,model:modelId})):undefined;
 };
 async function checkAndChoose(connectionId:string,modelId:string){
  if(saving)return;
  setSaving(true);setError('');
  try{
   const result=await api<{state:string;message:string}>('/api/model-connections/'+encodeURIComponent(connectionId)+'/model-access',{modelId});
   void cache.invalidateQueries({queryKey:['native-agent','connections']});
   void cache.invalidateQueries({queryKey:['model-connections']});
   if(result.state==='confirmed')await choose(connectionId,modelId);
   else setError(result.message);
  }catch(reason){setError(messageOf(reason));}finally{setSaving(false);}
 }
 // The effort is one setting for every conversation; changing it keeps the picker open.
 const chooseEffort=(effort:NativeEffortSetting)=>config&&effort!==config.effort?save('/api/native-agent/config',NativeConfig.parse({...config,effort}),false):undefined;
 const makeDefault=()=>config&&own?save('/api/native-agent/config',NativeConfig.parse({...config,connectionId:own.connectionId,model:own.model})):undefined;
 // Shown once the model is known, so it names the level that model really gets.
 const effort=config?effortWord(config.effort,model):null,effortDetail=config?effortBadge(config.effort,model):null;
 const ring=2*Math.PI*7;
 // The conversation's Neon switch is on: said beside the model, because it lets words of this conversation go to another model.
 const neonOn=useNeon(session?.sessionId??null).data?.enabled===true;
 const picked=session?own:active,pickedKey=selectorProviderOf(all,picked?.connectionId);
 const defaultKey=selectorProviderOf(all,config?.connectionId),shown=step===null?undefined:groups.find(group=>group.key===step);
 // Opening shows the models of the provider in use (the back button lists every provider); without one, the providers.
 const onPickerToggle=(event:ToggleEvent<HTMLElement>)=>{
  placeAbove(event,base+'model');
  const opened=opening(event);
  setOpen(opened);
  if(opened){cameFrom.current=null;setStep(pickedKey&&groups.some(group=>group.key===pickedKey)?pickedKey:null);}
 };
 const goTo=(key:string|null)=>{cameFrom.current=step;setStep(key);};
 // Each step takes the focus, so the keyboard goes on from where the click was: the provider just left, else the first choice.
 useEffect(()=>{
  const panel=picker.current;
  if(!open||!panel)return;
  const back=cameFrom.current?panel.querySelector<HTMLButtonElement>(`[data-provider="${CSS.escape(cameFrom.current)}"]`):null;
  (back??panel.querySelector<HTMLButtonElement>('.chat-model-step li button:not(:disabled)')??panel.querySelector<HTMLButtonElement>('.chat-model-back')??panel.querySelector<HTMLButtonElement>('li button:not(:disabled)'))?.focus();
 },[open,step,connections.isPending]);
 const effortModel=model,cliDefault=geminiTransportName(activeConnection?.providerId)==='Antigravity CLI'&&effortModel?.reasoning===false;
 const effortLevels=cliDefault?[]:effortsOf(effortModel),autoLevel=effectiveEffort('auto',effortModel);
 return <>
  {subsSlot}
  {error&&<span role="alert" className="chat-controls-error" title={error}>{error}</span>}
  {harnessSlot}
  {ownModel&&<button type="button" id={base+'model'} className="chat-model-button" popoverTarget={base+'picker'} aria-haspopup="dialog" disabled={!status} aria-label={'모델 '+label(model,active?.model)+(effortDetail?' · '+effortDetail:'')+(run?.standIn?' · 지금은 '+run.standIn.name+'이(가) 대신 답합니다':'')+(run?.pending?' · 다음 턴: '+run.pending.name:'')+(neonOn?' · 계획: Neon 오케스트레이터':'')+' · 모델·추론 강도 선택'}
   title={open?undefined:label(model,active?.model)+' · '+(geminiTransportName(activeConnection?.providerId)??activeGroup?.label??'')+(own?' · 이 대화 전용 모델':' · 기본 모델')+(effortDetail?'\n'+effortDetail+' (모든 대화 공통)':'')+(run?.standIn?'\n⚠️ '+run.standIn.name+' 사용 중 ('+run.standIn.replaced+' 대신)':'')}>
   {status?.blocker&&<span className="chat-model-warn" aria-hidden="true">!</span>}
   {run?.standIn&&<span className="chat-model-standin" aria-hidden="true">⚠️</span>}
   <span className="chat-model-name">{shortModel(model,active?.model)}</span>
   {effort&&<span className="chat-model-effort">{effort}</span>}
   {neonOn&&<span className="chat-neon-mark">+Neon</span>}
   <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
  </button>}
  {session&&run?.pending&&<span className="chat-model-pending" role="status" title={'진행 중인 턴은 지금 모델로 마치고, 다음 턴부터 '+run.pending.name+'(으)로 바뀝니다'}>
   다음 턴: {run.pending.name}
   <button type="button" disabled={saving} aria-label="다음 턴 모델 변경 취소" title="취소" onClick={()=>void save('/api/native-agent/sessions/'+encodeURIComponent(session.sessionId)+'/model/cancel',{},false)}>×</button>
  </span>}
  {config?.fast&&<span className="chat-mode-chip" title="빠른 모드 (/fast)" aria-label="빠른 모드">⚡</span>}
  {modeSlot}
  <button type="button" id={base+'usage'} className="chat-ring" aria-controls="chat-side-panel" aria-pressed={contextOpen} disabled={!onContext} onClick={onContext} data-tone={tone(filled)}
   aria-label={(limit?`컨텍스트 ${filled}% 사용 (${formatTokens(used)}/${formatTokens(limit)})`:'컨텍스트')+(runText(run)?' · '+runText(run,true):'')+' · 자세히'}
   title={(limit?`컨텍스트 ${filled}% · ${formatTokens(used)}/${formatTokens(limit)}`:'컨텍스트')+(run?.line?'\n'+run.line:'')+'\n누르면 컨텍스트 자세히 (사이드 패널)'}>
   <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true"><circle cx="9" cy="9" r="7" className="chat-ring-track"/><circle cx="9" cy="9" r="7" className="chat-ring-fill" strokeDasharray={ring} strokeDashoffset={ring*(1-filled/100)} transform="rotate(-90 9 9)"/></svg>
   {runText(run)&&<span className="chat-ring-text" aria-hidden="true">{runText(run)}</span>}
  </button>
  <div ref={picker} id={base+'picker'} popover="auto" className="chat-popover chat-model-picker" role="dialog" aria-label="모델 선택" onToggle={onPickerToggle}>
   <header><strong>{session?'이 대화의 모델':'새 대화의 기본 모델'}</strong><span>{shown?'2/2 모델':'1/2 프로바이더'}</span></header>
   {connections.isPending&&<p className="chat-muted">불러오는 중…</p>}
   {!connections.isPending&&!ready.length&&<p className="chat-muted">로그인된 AI 프로바이더가 없습니다. AI 프로바이더 앱에서 연결하세요.</p>}
   {working&&<p className="chat-model-note">{run?.pending?'다음 턴부터 '+run.pending.name+'(으)로 바뀝니다. 다시 고르면 마지막 선택이 적용됩니다.':'작업 중에 바꾸면 진행 중인 턴은 지금 모델로 마치고 다음 턴부터 바뀝니다.'}</p>}
   {shown?<section className="chat-model-step" aria-label={shown.label+' 모델'}>
    <div className="chat-model-crumb">
     <button type="button" className="chat-model-back" onClick={()=>goTo(null)} aria-label="프로바이더 목록으로 돌아가기">‹ 프로바이더</button>
     <h3 title={shown.connections.map(item=>item.label).join('\n')}>{shown.label}{providerDetail(shown)&&<small>{providerDetail(shown)}</small>}</h3>
    </div>
    {shown.connections.filter(isOpenAIChatGPT).flatMap(item=>gatedModels.map(gated=><div className="chat-model-note" key={item.id+gated.id}>
     <p>{item.label}: {modelAccessText(item,gated.id)}</p>
     {modelAccessState(item,gated.id).state==='unknown'&&<><p>{modelAccessQuotaNotice}</p><button type="button" disabled={saving||(!session&&!config)} onClick={()=>void checkAndChoose(item.id,gated.id)}>{gated.label} · {modelAccessAction} 후 선택</button></>}
    </div>))}
    <ul>{selectorModelOptions(shown,active?.connectionId).map(({model:option,connectionId,value,transport,accounts})=>{
     const pinned=all.find(item=>item.id===picked?.connectionId);
     const current=pickedKey===shown.key&&canonicalCatalogModelId(pinned?.models??[],picked?.model)===option.id&&accounts.some(account=>account.id===pinned?.id);
     const blocked=modelBlockedReason({connections:accounts},{connectionIds:accounts.map(item=>item.id)});
     return <li key={value}><button type="button" aria-current={current||undefined} disabled={saving||current||Boolean(blocked)} title={blocked} onClick={()=>void choose(connectionId,option.id)}>
      <span>{option.name??option.id}{transport&&<small> · {transport}</small>}</span>{blocked&&<small>결제 필요</small>}{option.contextWindow&&<small>{formatTokens(option.contextWindow)}</small>}{current&&<b>사용 중</b>}
     </button></li>;
    })}</ul>
   </section>:<>
    {session&&<ul className="chat-model-default"><li><button type="button" aria-current={!own||undefined} disabled={saving||!own} onClick={()=>void choose(null,null)}>
     <span>기본 모델 따르기<small> · {label(fallback.model,config?.model)}</small></span>{!own&&<b>사용 중</b>}
    </button></li></ul>}
    {groups.length>0&&<ul className="chat-model-providers" aria-label="프로바이더">{groups.map(group=>{
     const inUse=pickedKey===group.key,accounts=group.connections.length;
     return <li key={group.key}><button type="button" data-provider={group.key} aria-current={inUse||undefined} title={group.connections.map(item=>item.label).join('\n')} onClick={()=>goTo(group.key)}>
      <span>{group.name}<small> · {accounts>1?'계정 '+accounts+'개 · ':''}모델 {group.models.length}개</small></span>
      {inUse?<b>사용 중</b>:group.key===defaultKey&&session?<small>기본</small>:null}
      <i aria-hidden="true">›</i>
     </button></li>;
    })}</ul>}
    {session&&Object.keys(presets).length>0&&<ul className="chat-model-providers" aria-label="프리셋">{Object.entries(presets).map(([name,preset]:[string,any])=>{
     return <li key={name}><button type="button" disabled={saving} onClick={()=>void save('/api/native-agent/sessions/'+encodeURIComponent(session.sessionId)+'/preset',{name})}>
      <span>{name}<small> · {preset.model??'모델 유지'}{preset.effort?' · '+effortWords[preset.effort as NativeEffort]:''}{preset.permissionMode?' · '+preset.permissionMode:''}</small></span>
     </button></li>;
    })}</ul>}
   </>}
   <NeonPlannerChoice sessionId={session?.sessionId??null}/>
   <footer>
    {config&&<label className="chat-model-effort-control" title="모든 대화에 공통입니다. 자동이면 모델마다 기본 강도를 씁니다.">
     <span>추론 강도</span>
     <select value={config.effort} disabled={saving} onChange={event=>void chooseEffort(event.target.value as NativeEffortSetting)}>
      <option value="auto">{cliDefault?'자동 (CLI 기본값)':effortModel?.reasoning===false?'자동 (이 모델은 추론 없음)':'자동 ('+autoLevel+')'}</option>
      {NativeEffort.options.map(level=><option key={level} value={level} disabled={!effortLevels.includes(level)&&level!==config.effort}>{level}{effortLevels.includes(level)?'':' (이 모델 미지원)'}</option>)}
     </select>
    </label>}
    {own&&<button type="button" className="chat-popover-action" disabled={saving} onClick={()=>void makeDefault()}>이 모델을 기본으로 지정</button>}
    <small>빠른 모드 /fast · 사용량 /usages</small>
   </footer>
  </div>
 </>;
}
