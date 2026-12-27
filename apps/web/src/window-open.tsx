import {useEffect,useId,useRef,useState} from 'react';
import {openCaution,openOutcomeLabels,openStateText,openSupportLabels,quotaTime,type ActiveHours,type OpenRecord,type QuotaControlAccount} from '@agent-os/contracts/quota-control';
import {useRefocus} from './account-first.tsx';
import {useQuotaChange,useQuotaControl} from './quota-control-query.ts';
import './quota-control.css';

/*
 * 5시간 창 미리 열기 (docs/quota-control.md) below the accounts of 설정 › AI 프로바이더: one switch per account, the hours in which windows may
 * be opened, and what was sent. It makes AgentOS send requests by itself, so it is off until the owner has read the caution here and
 * confirmed it; `confirm` is sent only by that button.
 */
const recordText=(record:OpenRecord)=>[openOutcomeLabels[record.outcome]??record.outcome,record.model,record.input+record.output?'토큰 '+(record.input+record.output).toLocaleString('ko-KR'):null,record.resetsAt?quotaTime(record.resetsAt)+' 초기화':null,record.detail].filter(Boolean).join(' · ');

function OpenRow({account}:{account:QuotaControlAccount}){
 const save=useQuotaChange(),box=useRef<HTMLLIElement>(null),question=useRef<HTMLDivElement>(null),refocus=useRefocus(box,save.busy);
 const [asking,setAsking]=useState(false),{open}=account,offered=open.support!=='unsupported';
 useEffect(()=>{if(asking)question.current?.focus();},[asking]);
 async function set(enabled:boolean){if(await save.change('/open/'+account.connectionId,enabled?{enabled,confirm:true}:{enabled}))setAsking(false);refocus();}
 const start=open.enabled?'다시 시작':'켜기';
 return <li ref={box} data-window-open={account.connectionId} data-on={open.enabled&&!open.paused?true:undefined}>
  <div className="window-open-what"><strong>{account.label}</strong><small>{account.provider}{offered&&open.support==='observed'?' · '+openSupportLabels.observed:''}</small>
   <span className={open.paused?'error':undefined}>{openStateText(open)}</span>
   {open.enabled&&open.last&&<small>최근 {quotaTime(open.last.at)} · {openOutcomeLabels[open.last.outcome]??open.last.outcome}</small>}
  </div>
  {offered&&!asking&&<div className="account-actions">
   {(!open.enabled||open.paused)&&<button type="button" className="secondary" aria-label={start+': '+account.label+' 5시간 창 미리 열기'} disabled={save.busy} onClick={()=>{save.clearError();setAsking(true);}}>{start}</button>}
   {open.enabled&&<button type="button" className="secondary" aria-label={'끄기: '+account.label+' 5시간 창 미리 열기'} disabled={save.busy} onClick={()=>void set(false)}>끄기</button>}
  </div>}
  {asking&&<div ref={question} className="window-open-confirm" role="group" aria-label={account.label+' 5시간 창 미리 열기 확인'} tabIndex={-1} onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();setAsking(false);refocus();}}}>
   <p>{openCaution}</p>{open.support==='observed'&&<p>{open.note}</p>}
   <div className="account-actions"><button type="button" disabled={save.busy} onClick={()=>void set(true)}>{save.busy?'저장 중…':'확인했고 켜기'}</button><button type="button" className="secondary" onClick={()=>{save.clearError();setAsking(false);refocus();}}>취소</button></div>
  </div>}
  {save.error&&<p className="error" role="alert">바꾸지 못했습니다: {save.error}</p>}
 </li>;
}

/** When windows may be opened: all day, or between two times of the server's clock (over midnight when the end is earlier). */
function HoursForm({hours,timeZone}:{hours:ActiveHours|null;timeZone:string}){
 const save=useQuotaChange(),group=useId(),[limited,setLimited]=useState(!!hours),[from,setFrom]=useState(hours?.from??'08:00'),[to,setTo]=useState(hours?.to??'23:00'),[saved,setSaved]=useState(false);
 // What the server holds, when it changed there (another window, the CLI) or after saving.
 useEffect(()=>{setLimited(!!hours);if(hours){setFrom(hours.from);setTo(hours.to);}},[hours?.from,hours?.to]);
 const changed=limited!==!!hours||limited&&(from!==hours?.from||to!==hours?.to),same=limited&&from===to,ready=changed&&!same&&(!limited||!!from&&!!to);
 const edit=<T,>(set:(value:T)=>void)=>(value:T)=>{setSaved(false);save.clearError();set(value);};
 return <form className="window-open-hours" onSubmit={event=>{event.preventDefault();if(ready&&!save.busy)void save.change('/active-hours',{hours:limited?{from,to}:null}).then(setSaved);}}>
  <fieldset><legend>여는 시간대{timeZone&&<small> 서버 시각 기준 ({timeZone})</small>}</legend>
   <label className="account-first-option"><input type="radio" name={group} checked={!limited} onChange={()=>edit(setLimited)(false)}/><span>하루 종일</span></label>
   <label className="account-first-option"><input type="radio" name={group} checked={limited} onChange={()=>edit(setLimited)(true)}/><span>정한 시간에만</span></label>
   {limited&&<div className="window-open-times">
    <label>시작<input type="time" value={from} required onChange={event=>edit(setFrom)(event.target.value)}/></label>
    <label>끝<input type="time" value={to} required onChange={event=>edit(setTo)(event.target.value)}/></label>
    {same?<small className="error" role="alert">시작과 끝이 같을 수 없습니다.</small>:from>to&&!!to&&<small className="muted">다음 날 {to}까지</small>}
   </div>}
  </fieldset>
  <button type="submit" className="secondary" disabled={!ready||save.busy}>시간대 저장</button>
  {save.error&&<p className="error" role="alert">저장하지 못했습니다: {save.error}</p>}{saved&&!changed&&<p role="status" className="account-first-notice">저장했습니다.</p>}
 </form>;
}

export function WindowOpenSection(){
 const {data}=useQuotaControl(),heading=useId();
 if(!data?.accounts.length)return null;
 return <section className="window-open" aria-labelledby={heading}>
  <h3 id={heading}>5시간 창 미리 열기</h3>
  <p className="muted">5시간 한도가 초기화되면 짧은 요청 하나를 보내 다음 창을 바로 시작합니다. 켠 계정에서만 보내며, 처음에는 모두 꺼져 있습니다.</p>
  <ul>{data.accounts.map(account=><OpenRow key={account.connectionId} account={account}/>)}</ul>
  {data.accounts.some(account=>account.open.support!=='unsupported')&&<HoursForm hours={data.activeHours} timeZone={data.timeZone}/>}
  {data.history.length>0&&<details><summary>최근 기록 {data.history.length}건</summary><ul>{data.history.slice(0,20).map((record,index)=><li key={record.at+index}><span>{quotaTime(record.at)} · {record.label}</span><small>{recordText(record)}</small></li>)}</ul></details>}
 </section>;
}
