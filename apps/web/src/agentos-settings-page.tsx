import {useMemo,useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api,ApiError} from './api.ts';
import {RestartCard} from './agentos-restart-card.tsx';
import './agentos-settings-page.css';
import {errorText} from './format.ts';

/*
 * 설정 → AgentOS 설정 (apps/control/src/agentos-settings-routes.ts): the catalogue the agent's agentos_settings tool also edits. The
 * "작업 구간(턴 제한)" card is first; every other setting follows by group (switch for true/false, select for a fixed list, number for
 * a range, text or JSON otherwise). Secrets only show 설정됨/없음. A change the server marks risky asks first (its 409 text is the dialog).
 */
export interface SettingItem{key:string;group:string;description:string;values:string;value:unknown;readable:boolean;canChange:boolean;reason:string|null;needsConfirm:boolean;appliesAt:string|null;/** Read-only facts of a row with a screen of its own (agent.modelTiers: model-tier-settings.tsx). */detail?:unknown}
export interface SettingsView{groups:{group:string;items:SettingItem[]}[];secrets:{key:string;state:string}[]}
interface SaveResult{key:string;old:unknown;new:unknown;changed:boolean;message:string}
export const agentosSettingsQuery=queryOptions({queryKey:['agentos-settings'],queryFn:()=>api<SettingsView>('/api/agentos-settings')});
const show=(value:unknown)=>{const text=value===undefined?'(없음)':JSON.stringify(value);return text.length>80?text.slice(0,79)+'…':text;};
const turnsRange=/(\d+) ~ (\d+)/;

type Kind={kind:'boolean'}|{kind:'select';options:string[]}|{kind:'number';min:number;max:number}|{kind:'text'}|{kind:'json'};
/** How a row is edited, from its current value and the words that describe the allowed values. */
export function kindOf(item:Pick<SettingItem,'value'|'values'>):Kind{
 if(typeof item.value==='boolean')return {kind:'boolean'};
 if(typeof item.value==='number'){const range=turnsRange.exec(item.values);if(range&&!/null/.test(item.values))return {kind:'number',min:Number(range[1]),max:Number(range[2])};}
 if(typeof item.value==='string'){
  const list=item.values.replace(/ \(.*\)$/,'').split(' | ').map(part=>part.trim());
  if(list.length>1&&list.every(part=>/^[A-Za-z0-9_-]+$/.test(part)))return {kind:'select',options:list.includes(item.value)?list:[...list,item.value]};
  return {kind:'text'};
 }
 return {kind:'json'};
}

type Save=(key:string,value:unknown)=>Promise<boolean>;
function useSave(onNotice:(message:string)=>void){
 const cache=useQueryClient();
 const [busy,setBusy]=useState<string|null>(null),[errors,setErrors]=useState<Record<string,string>>({});
 const save:Save=async(key,value)=>{
  setBusy(key);setErrors(current=>({...current,[key]:''}));
  try{
   let result:SaveResult;
   try{result=await api<SaveResult>('/api/agentos-settings/'+encodeURIComponent(key),{value},'PUT');}
   catch(caught){
    if(!(caught instanceof ApiError&&caught.code==='confirmation_required'))throw caught;
    if(!window.confirm(caught.message+'\n\n그래도 바꿀까요?'))return false;
    result=await api<SaveResult>('/api/agentos-settings/'+encodeURIComponent(key),{value,confirm:true},'PUT');
   }
   onNotice(result.changed?key+': '+show(result.old)+' → '+show(result.new):key+'는 이미 '+show(result.new)+'입니다.');
   await cache.invalidateQueries({queryKey:['agentos-settings']});
   return true;
  }catch(caught){setErrors(current=>({...current,[key]:errorText(caught,'저장하지 못했습니다.')}));return false;}
  finally{setBusy(null);}
 };
 return {save,busy,errors};
}

function Switch({item,busy,save,label,aria}:{item:SettingItem;busy:boolean;save:Save;label?:string;aria?:string}){
 const [pending,setPending]=useState<boolean|null>(null);
 const checked=pending??item.value===true;
 return <label className="aos-switch"><input type="checkbox" role="switch" aria-label={aria??item.key} checked={checked} disabled={busy||!item.canChange} onChange={event=>{const on=event.target.checked;setPending(on);void save(item.key,on).finally(()=>setPending(null));}}/><span>{label??(checked?'켜짐':'꺼짐')}</span></label>;
}

function NumberEditor({item,busy,save,min,max,disabled,hint,id,label}:{item:SettingItem;busy:boolean;save:Save;min:number;max:number;disabled?:boolean;hint?:string;id?:string;label?:string}){
 const current=String(item.value),[draft,setDraft]=useState<string|null>(null),text=draft??current;
 const number=Number(text),valid=text.trim()!==''&&Number.isInteger(number)&&number>=min&&number<=max;
 const submit=async(event:FormEvent)=>{event.preventDefault();if(valid&&await save(item.key,number))setDraft(null);};
 return <form className="aos-edit" onSubmit={event=>void submit(event)}>
  <input type="number" inputMode="numeric" id={id} aria-label={label??item.key} min={min} max={max} step={1} value={text} disabled={busy||disabled||!item.canChange} onChange={event=>setDraft(event.target.value)}/>
  <button type="submit" disabled={busy||disabled||!item.canChange||!valid||text===current}>저장</button>
  {!valid&&!disabled&&<small className="error">{min}~{max} 사이의 정수여야 합니다.</small>}
  {hint&&<small className="muted">{hint}</small>}
 </form>;
}

function Editor({item,busy,save}:{item:SettingItem;busy:boolean;save:Save}){
 const kind=kindOf(item),[draft,setDraft]=useState<string|null>(null),[parseError,setParseError]=useState('');
 if(!item.canChange&&item.reason)return <p className="muted">{item.reason} 현재 값: <code>{show(item.value)}</code></p>;
 if(kind.kind==='boolean')return <Switch item={item} busy={busy} save={save}/>;
 if(kind.kind==='number')return <NumberEditor item={item} busy={busy} save={save} min={kind.min} max={kind.max}/>;
 if(kind.kind==='select')return <select aria-label={item.key} value={String(item.value)} disabled={busy||!item.canChange} onChange={event=>void save(item.key,event.target.value)}>{kind.options.map(option=><option key={option} value={option}>{option}</option>)}</select>;
 const original=kind.kind==='json'?JSON.stringify(item.value,null,2)??'null':String(item.value),text=draft??original;
 const submit=async(event:FormEvent)=>{
  event.preventDefault();setParseError('');
  let value:unknown=text;
  if(kind.kind==='json'){try{value=JSON.parse(text);}catch(caught){setParseError('JSON을 읽지 못했습니다: '+(caught instanceof Error?caught.message:'형식 오류'));return;}}
  if(await save(item.key,value))setDraft(null);
 };
 return <form className="aos-edit aos-edit-wide" onSubmit={event=>void submit(event)}>
  {kind.kind==='json'
   ?<textarea aria-label={item.key} rows={Math.min(10,Math.max(3,text.split('\n').length))} spellCheck={false} value={text} disabled={busy||!item.canChange} onChange={event=>setDraft(event.target.value)}/>
   :<input type="text" aria-label={item.key} autoComplete="off" value={text} disabled={busy||!item.canChange} onChange={event=>setDraft(event.target.value)}/>}
  <button type="submit" disabled={busy||!item.canChange||text===original}>저장</button>
  {parseError&&<small className="error" role="alert">{parseError}</small>}
 </form>;
}

function TurnsCard({turns,unlimited,save,busy,errors}:{turns?:SettingItem;unlimited?:SettingItem;save:Save;busy:string|null;errors:Record<string,string>}){
 if(!turns||!unlimited)return null;
 const off=unlimited.value===true;
 return <section className="aos-card" aria-labelledby="aos-turns-heading">
  <h3 id="aos-turns-heading">작업 구간(턴 제한)</h3>
  <p className="muted">메인 작업이 한 구간에서 모델을 몇 번 부른 뒤 “계속할까요?”를 묻는지 정합니다. 긴 작업은 높이거나 무제한으로 두세요.</p>
  <div className="aos-turns-row">
   <span><strong>무제한</strong></span>
   <Switch item={unlimited} busy={busy===unlimited.key} save={save} aria="무제한" label={off?'무제한':'제한 있음'}/>
  </div>
  {errors[unlimited.key]&&<p className="error" role="alert">{errors[unlimited.key]}</p>}
  <div className="aos-turns-row">
   <label htmlFor="aos-turns-input"><strong>계속할지 묻기 전 모델 호출 수</strong></label>
   <NumberEditor item={{...turns}} busy={busy===turns.key} save={save} min={10} max={280} disabled={off} id="aos-turns-input" label="계속할지 묻기 전 모델 호출 수" hint={off?'무제한이면 토큰 한도 가까이에서만 묻습니다.':'10~280 사이 (기본 100).'}/>
  </div>
  {errors[turns.key]&&<p className="error" role="alert">{errors[turns.key]}</p>}
 </section>;
}

/** One catalogue entry: its key, what it does, the allowed values and its editor. */
function SettingRow({item,busy,save,errors}:{item:SettingItem;busy:string|null;save:Save;errors:Record<string,string>}){
 return <li className="aos-item" data-key={item.key}>
  <div className="aos-item-head"><code>{item.key}</code>{item.needsConfirm&&<span className="badge" title="값에 따라 저장 전에 확인을 받습니다">확인 필요</span>}</div>
  <p className="aos-desc">{item.description}</p>
  <p className="muted aos-values">허용 값: {item.values}</p>
  {item.appliesAt&&<p className="muted">적용 시점: {item.appliesAt}</p>}
  <Editor key={item.key+':'+JSON.stringify(item.value)} item={item} busy={busy===item.key} save={save}/>
  {errors[item.key]&&<p className="error" role="alert">{errors[item.key]}</p>}
 </li>;
}

/**
 * One group of the catalogue (the same rows and editors as this page), for a settings screen that gathers that group: 설정 › 에이전트
 * shows the "에이전트" group without the keys its own form already covers (`exclude`).
 */
export function AgentOSSettingsGroup({group,exclude=[],title}:{group:string;exclude?:readonly string[];title?:string}){
 const query=useQuery(agentosSettingsQuery),[notice,setNotice]=useState('');
 const {save,busy,errors}=useSave(setNotice);
 if(query.isPending)return <p role="status">불러오는 중…</p>;
 if(query.isError||!query.data)return <p className="error" role="alert">{errorText(query.error,'AgentOS 설정을 읽지 못했습니다.')}</p>;
 const items=query.data.groups.filter(entry=>entry.group===group).flatMap(entry=>entry.items).filter(item=>!exclude.includes(item.key));
 return <div className="aos-settings">
  <div aria-live="polite" className="aos-toast-slot">{notice&&<p className="aos-toast" role="status">{notice} <button type="button" className="secondary" onClick={()=>setNotice('')} aria-label="알림 닫기">닫기</button></p>}</div>
  <section className="aos-section" aria-label={title??group}>
   <h3>{title??group}</h3>
   {items.length?<ul className="aos-list">{items.map(item=><SettingRow key={item.key} item={item} busy={busy} save={save} errors={errors}/>)}</ul>:<p className="muted">이 그룹에 바꿀 수 있는 설정이 없습니다.</p>}
  </section>
 </div>;
}

export function AgentOSSettingsPage(){
 const query=useQuery(agentosSettingsQuery),[filter,setFilter]=useState(''),[notice,setNotice]=useState('');
 const {save,busy,errors}=useSave(setNotice);
 const all=useMemo(()=>query.data?.groups.flatMap(group=>group.items)??[],[query.data]);
 const needle=filter.trim().toLowerCase();
 const groups=useMemo(()=>(query.data?.groups??[]).map(group=>({group:group.group,items:group.items.filter(item=>!needle||item.key.toLowerCase().includes(needle)||item.description.toLowerCase().includes(needle))})).filter(group=>group.items.length),[query.data,needle]);
 if(query.isPending)return <p role="status">불러오는 중…</p>;
 if(query.isError||!query.data)return <p className="error" role="alert">{errorText(query.error,'AgentOS 설정을 읽지 못했습니다.')}</p>;
 const secrets=query.data.secrets.filter(secret=>!needle||secret.key.toLowerCase().includes(needle));
 return <div className="aos-settings">
  <div aria-live="polite" className="aos-toast-slot">{notice&&<p className="aos-toast" role="status">{notice} <button type="button" className="secondary" onClick={()=>setNotice('')} aria-label="알림 닫기">닫기</button></p>}</div>
  <TurnsCard turns={all.find(item=>item.key==='turns.turns')} unlimited={all.find(item=>item.key==='turns.unlimited')} save={save} busy={busy} errors={errors}/>
  <label className="aos-search"><span>설정 찾기</span><input type="search" value={filter} placeholder="키나 설명으로 찾기" onChange={event=>setFilter(event.target.value)}/></label>
  {groups.map(group=><section key={group.group} className="aos-section" aria-label={group.group}>
   <h3>{group.group}</h3>
   <ul className="aos-list">{group.items.map(item=><SettingRow key={item.key} item={item} busy={busy} save={save} errors={errors}/>)}</ul>
  </section>)}
  <RestartCard/>
  {!groups.length&&<p className="muted" role="status">“{filter}”에 맞는 설정이 없습니다.</p>}
  {secrets.length>0&&<section className="aos-section" aria-label="비밀 값">
   <h3>비밀 값</h3>
   <p className="muted">값은 표시하지 않고 여기서 바꿀 수도 없습니다. 설정 여부만 보입니다.</p>
   <ul className="aos-list">{secrets.map(secret=><li key={secret.key} className="aos-item"><div className="aos-item-head"><code>{secret.key}</code><span className={'badge '+(secret.state.startsWith('설정됨')?'on':'off')}>{secret.state}</span></div></li>)}</ul>
  </section>}
 </div>;
}
