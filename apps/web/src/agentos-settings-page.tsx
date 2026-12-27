import {useEffect,useMemo,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {queryOptions,useQuery,useQueryClient,type QueryKey} from '@tanstack/react-query';
import {api,ApiError} from './api.ts';
import {AdvancedModelSettings,isVisualModelSetting,visualModelSettings} from './advanced-model-settings.tsx';
import {RestartCard} from './agentos-restart-card.tsx';
import {MacGroup} from './mac-app/group.tsx';
import {MacButton,MacSearchField} from './mac-app/controls.tsx';
import {MacTabPanel,MacTabs} from './mac-app/tabs.tsx';
import {catalogueTabOf,catalogueTabs,matchesWords,settingLabel,turnKeys,useHashTab,useKeyFocus,type CatalogueTabId} from './settings-tabs.ts';
import './mac-app/mac-app.css';
import './agentos-settings-page.css';
import {errorText} from './format.ts';

/*
 * 설정 › 고급 설정 (apps/control/src/agentos-settings-routes.ts): the catalogue the agent's agentos_settings tool also edits, as tabs
 * (settings-tabs.ts catalogueTabs: the catalogue's groups gathered by subject) with a search that crosses them. Each setting is one
 * row of an inset group box: its name or key, what it does, the allowed values, and its editor on the right (switch for true/false,
 * pop-up for a fixed list, number for a range, text or JSON below the text otherwise). A row whose value differs from its default
 * carries a dot; "기본값으로" at the top right of a tab puts that tab's changed rows back. Secrets only show 설정됨/없음. A change the
 * server marks risky asks first (its 409 text is the dialog). The rows and the save hook are shared with 설정 › 에이전트.
 */
export interface SettingItem{key:string;group:string;description:string;values:string;value:unknown;readable:boolean;canChange:boolean;reason:string|null;needsConfirm:boolean;appliesAt:string|null;/** Read-only facts of a row with a screen of its own (agent.modelTiers: model-tier-settings.tsx). */detail?:unknown;/** The value while nobody changed it, when the setting has one. */default?:unknown}
export interface SettingsView{groups:{group:string;items:SettingItem[]}[];secrets:{key:string;state:string}[]}
interface SaveResult{key:string;old:unknown;new:unknown;changed:boolean;message:string}
export const agentosSettingsQuery=queryOptions({queryKey:['agentos-settings'],queryFn:()=>api<SettingsView>('/api/agentos-settings')});
export const showValue=(value:unknown)=>{const text=value===undefined?'(없음)':JSON.stringify(value);return text.length>80?text.slice(0,79)+'…':text;};
const turnsRange=/(\d+) ~ (\d+)/;
/** Whether a row's value differs from the default the server names for it (a row without a default is never "changed"). */
export const hasDefault=(item:SettingItem)=>typeof item.default!=='undefined';
export const isChanged=(item:SettingItem)=>item.readable&&item.default!==undefined&&JSON.stringify(item.value)!==JSON.stringify(item.default);

type Kind={kind:'boolean'}|{kind:'select';options:string[]}|{kind:'number';min:number;max:number}|{kind:'text'}|{kind:'json'};
/** How a row is edited, from its current value and the words that describe the allowed values. */
export function kindOf(item:Pick<SettingItem,'value'|'values'>):Kind{
 if(typeof item.value==='boolean')return {kind:'boolean'};
 if(typeof item.value==='number'){const range=turnsRange.exec(item.values);if(range&&!/null/.test(item.values))return {kind:'number',min:Number(range[1]),max:Number(range[2])};}
 if(typeof item.value==='string'){
  const list=item.values.replace(/[ ,]+\(?기본[^|]*$/,'').replace(/ \(.*\)$/,'').split(' | ').map(part=>part.trim());
  if(list.length>1&&list.every(part=>/^[A-Za-z0-9_-]+$/.test(part)))return {kind:'select',options:list.includes(item.value)?list:[...list,item.value]};
  return {kind:'text'};
 }
 return {kind:'json'};
}

export type Save=(key:string,value:unknown)=>Promise<boolean>;
/** What every row needs from the page: the save call, the key being saved, each key's last error and the key saved last. */
export interface SaveState{save:Save;busy:string|null;errors:Record<string,string>;saved:string|null}
/** Saves one key through the catalogue route; `also` names other queries a change makes stale (the agent's status on 설정 › 에이전트). */
export function useSettingsSave(onNotice:(message:string)=>void,also:readonly QueryKey[]=[]):SaveState{
 const cache=useQueryClient();
 const [busy,setBusy]=useState<string|null>(null),[errors,setErrors]=useState<Record<string,string>>({}),[saved,setSaved]=useState<string|null>(null);
 const save:Save=async(key,value)=>{
  setBusy(key);setSaved(null);setErrors(current=>({...current,[key]:''}));
  try{
   let result:SaveResult;
   try{result=await api<SaveResult>('/api/agentos-settings/'+encodeURIComponent(key),{value},'PUT');}
   catch(caught){
    if(!(caught instanceof ApiError&&caught.code==='confirmation_required'))throw caught;
    if(!window.confirm(caught.message+'\n\n그래도 바꿀까요?'))return false;
    result=await api<SaveResult>('/api/agentos-settings/'+encodeURIComponent(key),{value,confirm:true},'PUT');
   }
   onNotice(isVisualModelSetting(key)?(result.changed?'저장했습니다. 새로 시작하는 실행부터 적용됩니다.':'이미 저장된 설정입니다.'):result.changed?key+': '+showValue(result.old)+' → '+showValue(result.new):key+'는 이미 '+showValue(result.new)+'입니다.');
   await Promise.all([cache.invalidateQueries({queryKey:['agentos-settings']}),...also.map(queryKey=>cache.invalidateQueries({queryKey}))]);
   setSaved(key);
   return true;
  }catch(caught){setErrors(current=>({...current,[key]:errorText(caught,'저장하지 못했습니다.')}));return false;}
  finally{setBusy(null);}
 };
 return {save,busy,errors,saved};
}
/** The page's one notice line (what the last save changed), announced politely. */
export function SettingsNotice({notice,onClose}:{notice:string;onClose:()=>void}){
 return <div aria-live="polite" className="aos-toast-slot">{notice&&<p className="aos-toast" role="status">{notice} <button type="button" className="secondary" onClick={onClose} aria-label="알림 닫기">닫기</button></p>}</div>;
}

/** The accessible name of a row's editor: its name in words with the key (tests and assistive technology find it by either). */
const nameOf=(item:SettingItem,label?:string|null)=>{const words=label===undefined?settingLabel(item.key):label;return words?words+' ('+item.key+')':item.key;};
function Switch({item,busy,save,label,aria}:{item:SettingItem;busy:boolean;save:Save;label?:string;aria?:string}){
 const [pending,setPending]=useState<boolean|null>(null);
 const checked=pending??item.value===true;
 return <label className="aos-switch"><input type="checkbox" role="switch" className="mac-switch" aria-label={aria??item.key} checked={checked} disabled={busy||!item.canChange} onChange={event=>{const on=event.target.checked;setPending(on);void save(item.key,on).finally(()=>setPending(null));}}/><span>{label??(checked?'켜짐':'꺼짐')}</span></label>;
}

function NumberEditor({item,busy,save,min,max,disabled,hint,id,label}:{item:SettingItem;busy:boolean;save:Save;min:number;max:number;disabled?:boolean;hint?:string;id?:string;label?:string}){
 const current=String(item.value),[draft,setDraft]=useState<string|null>(null),text=draft??current;
 const number=Number(text),valid=text.trim()!==''&&Number.isInteger(number)&&number>=min&&number<=max;
 const submit=async(event:FormEvent)=>{event.preventDefault();if(valid&&await save(item.key,number))setDraft(null);};
 return <form className="aos-edit" onSubmit={event=>void submit(event)}>
  <input type="number" inputMode="numeric" className="mac-field" id={id} aria-label={label??item.key} min={min} max={max} step={1} value={text} disabled={busy||disabled||!item.canChange} onChange={event=>setDraft(event.target.value)}/>
  <MacButton type="submit" role="secondary" small disabled={busy||disabled||!item.canChange||!valid||text===current}>저장</MacButton>
  {!valid&&!disabled&&<small className="error">{min}~{max} 사이의 정수여야 합니다.</small>}
  {hint&&<small className="muted">{hint}</small>}
 </form>;
}

function Editor({item,busy,save,name,optionLabel,forceJson}:{item:SettingItem;busy:boolean;save:Save;name:string;optionLabel?:(option:string)=>string;forceJson?:boolean}){
 const kind:Kind=forceJson?{kind:'json'}:kindOf(item),[draft,setDraft]=useState<string|null>(null),[parseError,setParseError]=useState('');
 if(!item.canChange&&item.reason)return <p className="muted aos-readonly">{item.reason} 현재 값: <code>{showValue(item.value)}</code></p>;
 if(item.key==='agent.limits'&&item.value&&typeof item.value==='object'){
  const limits=item.value as Record<string,unknown>;
  const fields=[['childrenPerRun','한 실행이 만들 수 있는 하위 작업',1,256],['activeAgents','동시에 실행할 하위 작업',2,128],['concurrentMainRuns','동시에 실행할 대화',1,32],['perAccount','계정별 실행 (대화 포함)',1,64],['backgroundJobs','실행별 백그라운드 작업',1,32],['heavyCommandSlots','이 컴퓨터의 고부하 명령',1,32]] as const;
  return <fieldset><legend>작업 한도</legend><small>현재 적용되는 값입니다. 직접 저장한 값이 컴퓨터 기본값보다 우선합니다.</small>{fields.filter(([key])=>key in limits).map(([key,label,min,max])=><div key={key}><label htmlFor={'limit-'+key}>{label} ({key})</label><NumberEditor item={{...item,value:limits[key]}} busy={busy} save={(_,value)=>save(item.key,{[key]:value})} min={min} max={max} id={'limit-'+key} label={label}/></div>)}</fieldset>;
 }
 if(kind.kind==='boolean')return <Switch item={item} busy={busy} save={save} aria={name}/>;
 if(kind.kind==='number')return <NumberEditor item={item} busy={busy} save={save} min={kind.min} max={kind.max} label={name}/>;
 if(kind.kind==='select')return <select className="mac-popup" aria-label={name} value={String(item.value)} disabled={busy||!item.canChange} onChange={event=>void save(item.key,event.target.value)}>{kind.options.map(option=><option key={option} value={option}>{optionLabel?.(option)??option}</option>)}</select>;
 const original=kind.kind==='json'?JSON.stringify(item.value,null,2)??'null':String(item.value),text=draft??original;
 const submit=async(event:FormEvent)=>{
  event.preventDefault();setParseError('');
  let value:unknown=text;
  if(kind.kind==='json'){try{value=JSON.parse(text);}catch(caught){setParseError('JSON을 읽지 못했습니다: '+(caught instanceof Error?caught.message:'형식 오류'));return;}}
  if(await save(item.key,value))setDraft(null);
 };
 return <form className="aos-edit aos-edit-wide" onSubmit={event=>void submit(event)}>
  {kind.kind==='json'
   ?<textarea aria-label={name} rows={Math.min(10,Math.max(3,text.split('\n').length))} spellCheck={false} value={text} disabled={busy||!item.canChange} onChange={event=>setDraft(event.target.value)}/>
   :<input type="text" aria-label={name} autoComplete="off" value={text} disabled={busy||!item.canChange} onChange={event=>setDraft(event.target.value)}/>}
  <MacButton type="submit" role="secondary" small disabled={busy||!item.canChange||text===original}>저장</MacButton>
  {parseError&&<small className="error" role="alert">{parseError}</small>}
 </form>;
}

/** The dot of a row whose value is not its default; its label says so and names the default. */
function ChangedDot({item}:{item:SettingItem}){
 if(!isChanged(item))return null;
 const text='기본값에서 바뀜 · 기본값 '+showValue(item.default);
 return <span className="mac-dot" role="img" aria-label={text} title={text}/>;
}
/** While a row is being saved and after it: 저장 중… / 저장됨, beside its control. */
function RowState({item,state}:{item:SettingItem;state:SaveState}){
 const text=state.busy===item.key?'저장 중…':state.saved===item.key?'저장됨':'';
 return text?<span className="aos-state" role="status">{text}</span>:null;
}
/**
 * A row's description: a long one shows its first sentence, the rest under 자세히 (the catalogue's descriptions are the reference
 * text of each setting; a page of them in full is a wall of text).
 */
function Description({text}:{text:ReactNode}){
 if(typeof text!=='string')return <div className="mac-row-description aos-desc">{text}</div>;
 const cut=text.length>120?text.slice(24).search(/[.!?] /):-1,lead=cut<0?text:text.slice(0,24+cut+1),rest=cut<0?'':text.slice(24+cut+2);
 if(rest.length<30)return <div className="mac-row-description aos-desc">{text}</div>;
 return <><div className="mac-row-description aos-desc">{lead}</div><details className="aos-more"><summary>자세히</summary><div className="mac-row-description">{rest}</div></details></>;
}
/**
 * One setting as a row of a group box: name (or key), description and allowed values on the left; the editor, or the page's own
 * `control` for a key that needs more than a value (a model picker), on the right — below the text when `wide` (text, JSON, a form).
 * `label`: the name in words (default: settings-tabs.ts settingLabels; null shows the key).
 */
export function SettingRow({item,state,label,description,control,wide,note,optionLabel,compact}:{item:SettingItem;state:SaveState;label?:string|null;/** Instead of the catalogue's description (a row whose control explains itself). */description?:ReactNode;control?:ReactNode;wide?:boolean;note?:ReactNode;compact?:boolean;optionLabel?:(option:string)=>string}){
 const kind=kindOf(item),words=label===undefined?settingLabel(item.key):label,readOnly=!item.canChange&&!!item.reason;
 const stacked=wide??(control===undefined&&(kind.kind==='text'||kind.kind==='json'||readOnly));
 // Allowed values in words help where the editor is free text; a switch or a pop-up already shows them.
 const allowed=control===undefined&&(kind.kind==='number'||kind.kind==='text'||kind.kind==='json'),defaulted=hasDefault(item);
 return <div className="mac-row aos-item" data-key={item.key} data-changed={isChanged(item)?'':undefined}>
  <div className="mac-row-text">
   <div className="mac-row-label aos-item-head">{words?<span>{words}</span>:<code>{item.key}</code>}<ChangedDot item={item}/>{item.needsConfirm&&<span className="badge" title="값에 따라 저장 전에 확인을 받습니다">확인 필요</span>}</div>
   <Description text={description??item.description}/>
   {item.key==='impl.diskScan'&&typeof item.detail==='string'&&<div className="mac-row-description aos-values">{item.detail}</div>}
   {!compact&&(words||allowed||item.appliesAt||defaulted)&&<div className="mac-row-description aos-values">
    {words&&<code>{item.key}</code>}
    {allowed&&<span>허용 값: {item.values}</span>}
    {defaulted&&!allowed&&<span>기본값 {showValue(item.default)}</span>}
    {item.appliesAt&&<span>적용 시점: {item.appliesAt}</span>}
   </div>}
   {note}
  </div>
  <div className={stacked?'mac-row-stack':'mac-row-control'}>
   {control??<Editor key={item.key+':'+JSON.stringify(item.value)} item={item} busy={state.busy===item.key} save={state.save} name={nameOf(item,label)} optionLabel={optionLabel}/>}
   <RowState item={item} state={state}/>
  </div>
  {state.errors[item.key]&&<p className="error aos-row-error" role="alert">{state.errors[item.key]}</p>}
 </div>;
}

/** 작업 구간(턴 제한): the two turn-limit keys as one card (the number is disabled while 무제한 is on). */
export function TurnsCard({turns,unlimited,state}:{turns?:SettingItem|undefined;unlimited?:SettingItem|undefined;state:SaveState}){
 if(!turns||!unlimited)return null;
 const off=unlimited.value===true;
 return <MacGroup className="aos-card" title="작업 구간(턴 제한)" footer="메인 작업이 한 구간에서 모델을 몇 번 부른 뒤 “계속할까요?”를 묻는지 정합니다. 긴 작업은 높이거나 무제한으로 두세요.">
  <div className="mac-row" data-key={unlimited.key} data-changed={isChanged(unlimited)?'':undefined}>
   <span className="mac-row-text"><span className="mac-row-label aos-item-head"><span>무제한</span><ChangedDot item={unlimited}/></span><span className="mac-row-description">턴·시간 체크포인트를 끄고 토큰 한도 가까이에서만 묻습니다.</span></span>
   <span className="mac-row-control"><Switch item={unlimited} busy={state.busy===unlimited.key} save={state.save} aria="무제한" label={off?'무제한':'제한 있음'}/><RowState item={unlimited} state={state}/></span>
   {state.errors[unlimited.key]&&<p className="error aos-row-error" role="alert">{state.errors[unlimited.key]}</p>}
  </div>
  <div className="mac-row" data-key={turns.key} data-changed={isChanged(turns)?'':undefined}>
   <span className="mac-row-text"><span className="mac-row-label aos-item-head"><span>계속할지 묻기 전 모델 호출 수</span><ChangedDot item={turns}/></span><span className="mac-row-description">{off?'무제한이면 토큰 한도 가까이에서만 묻습니다.':'10~280 사이 (기본 100).'}</span></span>
   <span className="mac-row-control"><NumberEditor key={String(turns.value)} item={turns} busy={state.busy===turns.key} save={state.save} min={10} max={280} disabled={off} id="aos-turns-input" label="계속할지 묻기 전 모델 호출 수"/><RowState item={turns} state={state}/></span>
   {state.errors[turns.key]&&<p className="error aos-row-error" role="alert">{state.errors[turns.key]}</p>}
  </div>
 </MacGroup>;
}

/**
 * The line every tab starts with: what the tab holds on the left and 기본값으로 at the top right, always in the same place. The
 * button puts back this tab's rows that differ from their default, after naming them in a confirmation; it is disabled when none do, and
 * not drawn at all while the server names no default for any row of the tab (the page never claims "모두 기본값" without knowing them).
 */
export function SettingsTabHead({summary,items,state}:{summary:ReactNode;items:readonly SettingItem[];state:SaveState}){
 const changed=items.filter(item=>item.canChange&&isChanged(item)),known=items.some(hasDefault);
 const reset=async()=>{
  const lines=changed.map(item=>'• '+(settingLabel(item.key)??item.key)+': '+showValue(item.value)+' → '+showValue(item.default));
  if(!window.confirm('이 탭에서 기본값과 다른 설정 '+changed.length+'개를 기본값으로 되돌립니다.\n\n'+lines.join('\n')))return;
  // One declined or refused row does not keep the others from going back; its own line says why.
  for(const item of changed)await state.save(item.key,item.default);
 };
 return <div className="aos-tab-head">
  <p className="aos-tab-summary">{summary}{changed.length>0&&<span className="aos-tab-changed"><span className="mac-dot" aria-hidden="true"/>기본값에서 바뀐 설정 {changed.length}개</span>}</p>
  {known&&<MacButton role="secondary" small disabled={!changed.length||state.busy!==null} title={changed.length?'이 탭의 바뀐 설정 '+changed.length+'개를 기본값으로':'이 탭의 설정은 모두 기본값입니다'} onClick={()=>void reset()}>기본값으로</MacButton>}
 </div>;
}
/** A tab's mark for the tab strip: how many of its rows differ from their default. */
export const changedMark=(items:readonly SettingItem[])=>{const count=items.filter(isChanged).length;return count?'기본값에서 바뀐 설정 '+count+'개':undefined;};

export function AgentOSSettingsPage(){
 const query=useQuery(agentosSettingsQuery),[filter,setFilter]=useState(''),[notice,setNotice]=useState('');
 const state=useSettingsSave(setNotice),root=useRef<HTMLDivElement>(null);
 const all=useMemo(()=>query.data?.groups.flatMap(group=>group.items)??[],[query.data]);
 const needle=filter.trim();
 // Each tab: its catalogue groups (a group's rows follow the tab of each key), what a search leaves of them, and the counts.
 const model=useMemo(()=>{
  const match=(item:SettingItem)=>!needle||matchesWords(item.key+' '+item.description+' '+(settingLabel(item.key)??'')+' '+item.group,needle);
  return catalogueTabs.map(tab=>{
   const groups=tab.id==='secrets'?[]:(query.data?.groups??[]).map(group=>({group:group.group,items:group.items.filter(item=>catalogueTabOf(group.group,item.key)===tab.id)})).filter(group=>group.items.length>0);
   const items=groups.flatMap(group=>group.items),shown=groups.map(group=>({group:group.group,items:group.items.filter(match)})).filter(group=>group.items.length>0);
   const secrets=tab.id==='secrets'?(query.data?.secrets??[]).filter(secret=>!needle||matchesWords(secret.key,needle)):[];
   return {tab,items,shown,secrets,total:tab.id==='secrets'?query.data?.secrets.length??0:items.length,matches:tab.id==='secrets'?secrets.length:shown.reduce((sum,group)=>sum+group.items.length,0)};
  // 시스템 is always there: it holds AgentOS 다시 시작 even when the catalogue has no system rows.
  }).filter(entry=>entry.total>0||entry.tab.id==='system');
 },[query.data,needle]);
 const ids=useMemo(()=>model.map(entry=>entry.tab.id),[model]);
 const {tab,key,select}=useHashTab<CatalogueTabId>(ids.length?ids:['agent'],wanted=>{
  const item=all.find(entry=>entry.key===wanted);
  return item?catalogueTabOf(item.group,item.key):query.data?.secrets.some(secret=>secret.key===wanted)?'secrets':null;
 });
 const current=model.find(entry=>entry.tab.id===tab),matches=model.reduce((sum,entry)=>sum+entry.matches,0);
 // A search crosses the tabs: when the open tab has no match, the first tab that has one opens.
 useEffect(()=>{
  if(!needle||!current||current.matches>0)return;
  const first=model.find(entry=>entry.matches>0);
  if(first)select(first.tab.id);
  // Only when the search or the open tab's count changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
 },[needle,current?.matches]);
 useKeyFocus(root,key,query.isSuccess);
 if(query.isPending)return <p role="status">불러오는 중…</p>;
 if(query.isError||!query.data)return <p className="error" role="alert">{errorText(query.error,'AgentOS 설정을 읽지 못했습니다.')}</p>;
 const turnGroup=(group:string)=>group==='작업 구간(체크포인트)';
 return <div className="aos-settings" ref={root}>
  <SettingsNotice notice={notice} onClose={()=>setNotice('')}/>
  <div className="aos-find">
   <MacSearchField label="설정 찾기" placeholder="키나 설명으로 찾기" value={filter} onChange={setFilter} className="aos-search"/>
   {needle&&<p className="aos-find-count" role="status">{matches?'결과 '+matches+'개 · 탭의 숫자는 그 탭의 결과 수':'“'+filter+'”에 맞는 설정이 없습니다.'}</p>}
  </div>
  <MacTabs label="설정 분류" idBase="aos" value={tab} onChange={select} tabs={model.map(entry=>({id:entry.tab.id,label:entry.tab.label,...needle?{count:entry.matches}:{},...changedMark(entry.items)?{mark:changedMark(entry.items)!}:{}}))}/>
  {model.map(entry=><MacTabPanel key={entry.tab.id} idBase="aos" id={entry.tab.id} active={entry.tab.id===tab}>
   <SettingsTabHead summary={entry.tab.summary} items={needle?entry.shown.flatMap(group=>group.items):entry.items} state={state}/>
   {entry.tab.id==='agent'&&!needle&&<TurnsCard turns={all.find(item=>item.key===turnKeys[0])} unlimited={all.find(item=>item.key===turnKeys[1])} state={state}/>}
   {/* The turn limit is the card above; a search still lists its two keys as rows. */}
   {entry.shown.filter(group=>needle||!turnGroup(group.group)).map(group=><MacGroup key={group.group} title={group.group}>
    {group.items.map(item=>{
     if(!isVisualModelSetting(item.key))return <SettingRow key={item.key} item={item} state={state}/>;
     const {label,description}=visualModelSettings[item.key];
     return <SettingRow key={item.key} item={item} state={state} label={label} description={description} compact wide control={
      <AdvancedModelSettings item={item} state={state} subagents={all.find(entry=>entry.key==='agent.subagentModels')?.value} tierDetail={all.find(entry=>entry.key==='agent.modelTiers')?.detail}
       jsonEditor={<Editor key={item.key+':'+JSON.stringify(item.value)} item={item} busy={state.busy!==null} save={state.save} name={nameOf(item,label)} forceJson/>}/>}/>;
    })}
   </MacGroup>)}
   {entry.secrets.length>0&&<MacGroup title="비밀 값">
    {entry.secrets.map(secret=><div key={secret.key} className="mac-row aos-item" data-key={secret.key}><span className="mac-row-text"><span className="mac-row-label"><code>{secret.key}</code></span></span><span className="mac-row-control"><span className={'badge '+(secret.state.startsWith('설정됨')?'on':'off')}>{secret.state}</span></span></div>)}
   </MacGroup>}
   {entry.tab.id==='system'&&!needle&&<div className="mac-group"><div className="mac-group-box aos-restart-box"><div className="mac-group-item"><RestartCard/></div></div></div>}
   {needle&&entry.matches===0&&matches>0&&<p className="muted" role="status">이 탭에는 “{filter}”에 맞는 설정이 없습니다.</p>}
  </MacTabPanel>)}
 </div>;
}
