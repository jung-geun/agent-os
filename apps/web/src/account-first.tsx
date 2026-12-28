import {useEffect,useId,useRef,useState,type KeyboardEvent,type RefObject} from 'react';
import {firstDurationLabels,firstNote,firstStateText,firstUntilText,firstWaitText,fiveHourFirstWait,quotaTime,type FirstDuration,type FirstView,type QuotaControlAccount} from '@agent-os/contracts/quota-control';
import {isAuthError} from './api.ts';
import {liveFirsts,useNow,useQuotaChange,useQuotaControl,type QuotaChange} from './quota-control-query.ts';
import './quota-control.css';

/*
 * 먼저 쓰기 (docs/quota-control.md) in 설정 › AI 프로바이더: a line under every sign-in of a provider that has more than one. It offers "이 계정
 * 먼저 쓰기" with how long, shows the chosen account, and while that one cannot serve, why, until when and who stands in. API keys and
 * single sign-ins get no line (`canFirst` of the server). Owner only: for anyone else the server refuses the reading and nothing shows.
 */
const durations:readonly FirstDuration[]=['manual','fiveHour','sevenDay','until'];
/** The date field is Korean time, as every time of this feature is shown (quotaTime), wherever the browser is. */
const kst=9*3600_000,fieldOf=(ms:number)=>new Date(ms+kst).toISOString().slice(0,16);
const timeOf=(field:string)=>/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(field)?Date.parse(field.slice(0,16)+':00+09:00'):NaN;
/** Why a window cannot be chosen as the end, or null; its reset time is the server's reading. */
export function windowBlocked(account:Pick<QuotaControlAccount,'fiveHour'|'sevenDay'>,which:'fiveHour'|'sevenDay',now:number):string|null{
 const resetsAt=account[which]?.resetsAt;
 if(!resetsAt)return which==='fiveHour'?'열린 창이 없거나 초기화 시각을 모릅니다. 한도를 새로고침하세요.':'초기화 시각을 모릅니다. 한도를 새로고침하세요.';
 return Date.parse(resetsAt)<=now?'읽어 둔 창이 이미 끝났습니다. 한도를 새로고침하세요.':null;
}

/** The chosen account: in use until when, or waiting with the reason, when it comes back and who stands in. */
export function FirstStatus({first}:{first:FirstView}){
 if(first.state==='active')return <span className="account-first-badge" data-state="active">{firstStateText(first)}</span>;
 return <div className="account-first-waiting">
  <span className="account-first-badge" data-state="waiting">먼저 쓰기 대기 · {firstUntilText(first)}</span>
  <dl>
   {first.reason===fiveHourFirstWait?<div><dt>이유</dt><dd>{firstWaitText(first)}</dd></div>:<>
    <div><dt>이유</dt><dd>{first.reason??'지금 쓸 수 없음'}</dd></div>
    <div><dt>다시 쓰는 때</dt><dd>{first.recoverAt?quotaTime(first.recoverAt)+' 이후':'쓸 수 있게 되면 바로'}</dd></div>
   </>}
   <div><dt>대신 쓰는 계정</dt><dd>{first.standIn?.label??'대신할 구독 계정을 찾지 못함'}</dd></div>
  </dl>
 </div>;
}

export function FirstForm({account,name,mine,replaced,busy,onSave,onCancel,compact=false}:{compact?:boolean;account:QuotaControlAccount;name:string;mine:FirstView|undefined;replaced:FirstView|undefined;busy:boolean;onSave:(duration:FirstDuration,until:string|undefined)=>void;onCancel:()=>void}){
 const now=useNow(),group=useId(),form=useRef<HTMLFormElement>(null);
 const [duration,setDuration]=useState<FirstDuration>(mine?.duration??(compact?'sevenDay':'manual')),[field,setField]=useState(mine?.duration==='until'&&mine.until?fieldOf(Date.parse(mine.until)):'');
 useEffect(()=>{(form.current?.querySelector<HTMLInputElement>('input[type=radio]:checked:not(:disabled)')??form.current?.querySelector<HTMLInputElement>('input[type=radio]:not(:disabled)'))?.focus();},[]);
 const blocked=(option:FirstDuration)=>option==='fiveHour'||option==='sevenDay'?windowBlocked(account,option,now):null;
 const until=timeOf(field),past=Number.isFinite(until)&&until<=now,ready=!blocked(duration)&&(duration!=='until'||Number.isFinite(until)&&!past);
 return <form ref={form} className="account-first-form" aria-label={name+' 먼저 쓰기'} noValidate onSubmit={event=>{event.preventDefault();if(ready&&!busy)onSave(duration,duration==='until'?new Date(until).toISOString():undefined);}}
  onKeyDown={(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();onCancel();}}}>
  <fieldset><legend>언제까지 먼저 쓸까요?</legend>
   {durations.map(option=>{
    const why=blocked(option),reset=option==='fiveHour'?account.fiveHour?.resetsAt:option==='sevenDay'?account.sevenDay?.resetsAt:null;
    return <label key={option} className="account-first-option" data-disabled={why?true:undefined}>
     <input type="radio" name={group} value={option} checked={duration===option} disabled={!!why} onChange={()=>setDuration(option)}/>
     <span>{firstDurationLabels[option]}{(why??reset)&&<small>{why??quotaTime(reset!)+' 초기화'}</small>}</span>
    </label>;
   })}
   {duration==='until'&&<label className="account-first-until">끝나는 날짜·시각 (한국 시간)
    <input type="datetime-local" value={field} min={fieldOf(now)} required aria-invalid={past||undefined} aria-describedby={past?group+'past':undefined} onChange={event=>setField(event.target.value)}/>
    {past&&<small id={group+'past'} className="error" role="alert">이미 지난 시각입니다. 앞으로의 시각을 고르세요.</small>}
   </label>}
  </fieldset>
  {replaced&&<p className="account-first-replace">프로바이더마다 하나만 고를 수 있습니다. 지금 고른 <strong>{replaced.label}</strong> 대신 이 계정을 먼저 씁니다.</p>}
  {!compact&&<small className="muted">{firstNote}</small>}
  <div className="account-actions"><button type="submit" disabled={busy||!ready}>{busy?'저장 중…':mine?'기간 저장':'먼저 쓰기'}</button><button type="button" className="secondary" onClick={onCancel}>취소</button></div>
 </form>;
}

/** Puts the keyboard back on the first button of `box` once the change is over (the button pressed may be gone or was disabled). */
export function useRefocus(box:RefObject<HTMLElement|null>,busy:boolean):()=>void{
 const [wanted,setWanted]=useState(false);
 useEffect(()=>{if(!wanted||busy)return;box.current?.querySelector<HTMLButtonElement>('.account-actions button:not(:disabled)')?.focus();setWanted(false);},[wanted,busy,box]);
 return ()=>setWanted(true);
}
const turnOff=(change:QuotaChange,first:FirstView)=>change.change('/first/clear',{family:first.family});

/** The line under one account of the table; nothing where 먼저 쓰기 cannot be chosen. */
export function AccountFirstRow({connectionId,name,columns}:{connectionId:string;name:string;columns:number}){
 const {data}=useQuotaControl(),now=useNow(),save=useQuotaChange(),box=useRef<HTMLDivElement>(null),refocus=useRefocus(box,save.busy);
 const [open,setOpen]=useState(false),[notice,setNotice]=useState<{chosen:boolean;text:string}|null>(null);
 const account=data?.accounts.find(item=>item.connectionId===connectionId);
 const current=account&&liveFirsts(data,now).find(first=>first.family===account.family),mine=current?.connectionId===connectionId?current:undefined;
 // An account chosen while there were two keeps its line, so that it can still be turned off.
 if(!account||!account.canFirst&&!mine)return null;
 const replaced=mine?undefined:current;
 async function choose(duration:FirstDuration,until:string|undefined){
  setNotice(null);
  const done=await save.change('/first',{connectionId,duration,...until?{until}:{}});
  refocus();
  if(!done)return;
  setOpen(false);
  setNotice({chosen:true,text:replaced?replaced.label+' 대신 이 계정을 먼저 씁니다.':'다음 작업부터 이 계정을 먼저 씁니다.'});
 }
 async function off(){setNotice(null);setOpen(false);if(await turnOff(save,mine!)){setNotice({chosen:false,text:'먼저 쓰기를 껐습니다.'});}refocus();}
 return <tr className="account-extra" data-extra="first" data-first={mine?.state}><td colSpan={columns}><div ref={box} className="account-first">
  {mine&&<FirstStatus first={mine}/>}
  {!open&&<div className="account-actions">
   {account.canFirst&&<button type="button" className="secondary" aria-expanded={false} aria-label={(mine?'기간 바꾸기: ':'이 계정 먼저 쓰기: ')+name} disabled={save.busy} onClick={()=>{save.clearError();setNotice(null);setOpen(true);}}>{mine?'기간 바꾸기':'이 계정 먼저 쓰기'}</button>}
   {mine&&<button type="button" className="secondary" aria-label={'끄기: '+name+' 먼저 쓰기'} disabled={save.busy} onClick={()=>void off()}>끄기</button>}
  </div>}
  {open&&<FirstForm account={account} name={name} mine={mine} replaced={replaced} busy={save.busy} onSave={(duration,until)=>void choose(duration,until)} onCancel={()=>{save.clearError();setOpen(false);refocus();}}/>}
  {save.error&&<p className="error" role="alert">바꾸지 못했습니다: {save.error}</p>}
  {notice&&notice.chosen===!!mine&&<p className="account-first-notice" role="status">{notice.text}</p>}
 </div></td></tr>;
}

/** One line under a table whose only sign-in has nothing to be chosen before. */
export function FirstHint({connectionIds}:{connectionIds:readonly string[]}){
 const {data}=useQuotaControl(),accounts=data?.accounts.filter(account=>connectionIds.includes(account.connectionId)&&account.family!=='antigravity-cli')??[];
 return accounts.length===1&&!accounts[0]!.canFirst?<p className="muted account-note">같은 프로바이더의 구독 계정을 하나 더 연결하면 먼저 쓸 계정을 고를 수 있습니다.</p>:null;
}

function FirstOrphan({first}:{first:FirstView}){
 const save=useQuotaChange();
 return <div className="account-first is-orphan" role="group" aria-label={'먼저 쓰기: '+first.label}>
  <strong>{first.label}</strong><FirstStatus first={first}/>
  <div className="account-actions"><button type="button" className="secondary" aria-label={'끄기: '+first.label+' 먼저 쓰기'} disabled={save.busy} onClick={()=>void turnOff(save,first)}>끄기</button></div>
  {save.error&&<p className="error" role="alert">끄지 못했습니다: {save.error}</p>}
 </div>;
}
/**
 * Above the tables: a chosen account that is in none of them (signed out or removed), and a state that could not be read. This is also
 * where the screen keeps the reading fresh.
 */
export function FirstOrphans({connectionIds}:{connectionIds:readonly string[]}){
 const overview=useQuotaControl({poll:true}),now=useNow(),gone=liveFirsts(overview.data,now).filter(first=>!connectionIds.includes(first.connectionId));
 return <>
  {overview.error&&!isAuthError(overview.error)&&<p className="account-first-failed" role="alert">먼저 쓰기 상태를 읽지 못했습니다: {overview.error.message} <button type="button" className="link" disabled={overview.isFetching} onClick={()=>void overview.refetch()}>다시 시도</button></p>}
  {gone.map(first=><FirstOrphan key={first.family} first={first}/>)}
 </>;
}
