import {useEffect,useId,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ResetPassOverview,liveResetPasses,resetPassAutoModes,resetPassExpiryMinutes,resetPassIn,resetPassKindLabels,resetPassModeHelp,resetPassModeLabels,resetPassModes,resetPassOutcomeLabels,type ResetPass,type ResetPassAccountView,type ResetPassMode} from '@agent-os/contracts/reset-passes';
import {api} from './api.ts';

/*
 * 초기화권 (docs/reset-passes.md): the limit reset passes of the Claude / ChatGPT subscriptions. Each account card of
 * 설정 › AI 프로바이더 gets a "초기화권" row (how many, when they expire, the account's mode, "지금 사용"); the section below the
 * cards sets the default mode. Using a pass and switching an automatic mode on both ask first.
 */
const queryKey=['reset-passes'] as const;
const useOverview=()=>useQuery({queryKey,queryFn:async()=>ResetPassOverview.parse(await api('/api/reset-passes')),retry:false,refetchOnWindowFocus:false});
const until=(iso:string)=>new Date(iso).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const message=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const blockedWords:Record<string,string>={paused:'일시 중지됨',needs_limit:'한도에 닿아야 사용 가능',cooldown:'대기 시간 중',blocked_five_hour:'5시간 한도 때문에 사용 불가',blocked_seven_day:'주간 한도 때문에 사용 불가',cannot_clear:'지금 한도는 초기화 대상이 아님',unavailable:'지금은 사용 불가'};
const autoQuestion=(mode:ResetPassMode,who:string)=>who+'의 초기화권을 "'+resetPassModeLabels[mode]+'" 모드로 둘까요?\n\n'+resetPassModeHelp[mode]+'\n\n조건이 되면 묻지 않고 초기화권을 사용합니다. 사용한 초기화권은 되돌릴 수 없습니다.';

function PassLine({pass,now,busy,onUse}:{pass:ResetPass;now:number;busy:boolean;onUse:()=>void}){
 const blocked=pass.usableNow===false;
 return <li>
  <span className="reset-pass-what"><strong>{resetPassKindLabels[pass.kind]}</strong>{pass.count>1&&<> · {pass.count}장</>}
   <small>{pass.expiresAt?until(pass.expiresAt)+'까지 ('+resetPassIn(Date.parse(pass.expiresAt),now)+' 만료)':'사용기한 정보 없음'}{blocked&&' · '+(blockedWords[pass.blockedBy??'']??pass.blockedBy??'지금은 사용 불가')}{!blocked&&pass.requiresLimit&&pass.usableNow!==true&&' · 한도에 닿았을 때 사용 가능'}</small></span>
  <button type="button" className="secondary" disabled={busy||blocked} onClick={onUse} title={blocked?'서비스가 지금은 이 초기화권을 쓸 수 없다고 합니다':'확인 뒤 이 초기화권 1장을 지금 사용합니다'}>지금 사용</button>
 </li>;
}

/** The "초기화권" row of one account card; nothing for a connection that cannot hold passes (an API key, a local server). */
export function ResetPassRow({connectionId,checkedAt,disabled=false}:{connectionId:string;/** The account's last quota reading: a new one reads the passes again. */checkedAt?:string|undefined;disabled?:boolean}){
 const cache=useQueryClient(),overview=useOverview(),selectId=useId();
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 useEffect(()=>{if(checkedAt)void cache.invalidateQueries({queryKey});},[cache,checkedAt]);
 const account:ResetPassAccountView|undefined=overview.data?.accounts.find(item=>item.connectionId===connectionId);
 if(!account||!overview.data)return null;
 const now=Date.now(),passes=liveResetPasses(account.reading,now),fallback=overview.data.settings.mode;
 const run=async(job:()=>Promise<string>)=>{if(busy)return;setBusy(true);setError('');setNotice('');try{setNotice(await job());}catch(reason){setError(message(reason));}finally{setBusy(false);await cache.invalidateQueries({queryKey});}};
 const setMode=(value:string)=>{
  const mode=value===''?null:value as ResetPassMode;
  if(mode&&resetPassAutoModes.includes(mode)&&!window.confirm(autoQuestion(mode,account.label)))return;
  void run(async()=>{await api('/api/reset-passes/'+connectionId+'/mode',{mode});return mode?'이 계정의 모드를 "'+resetPassModeLabels[mode]+'"(으)로 바꿨습니다.':'이 계정은 다시 기본값을 따릅니다.';});
 };
 const use=(pass:ResetPass)=>{
  if(!window.confirm(account.label+'의 '+resetPassKindLabels[pass.kind]+'권 1장을 지금 사용할까요?\n\n사용하면 되돌릴 수 없습니다. 한도가 남아 있어도 그대로 사용됩니다.'))return;
  void run(async()=>{
   const result=await api<{outcome:string;detail?:string}>('/api/reset-passes/'+connectionId+'/use',{passId:pass.id,confirm:true});
   await cache.invalidateQueries({queryKey:['model-connections']});
   if(result.outcome!=='reset')throw new Error('초기화되지 않았습니다: '+(resetPassOutcomeLabels[result.outcome]??result.outcome)+(result.detail?' ('+result.detail+')':''));
   return '초기화권을 사용했습니다. 한도를 다시 읽었습니다.'+(result.detail?' ('+result.detail+')':'');
  });
 };
 return <div className="reset-pass-fact"><dt>초기화권</dt><dd><div className="reset-pass" data-reset-pass={connectionId}>
  <p className="reset-pass-state"><strong>{account.summary}</strong></p>
  {passes.length>0&&<ul className="reset-pass-list">{passes.map(pass=><PassLine key={pass.id} pass={pass} now={now} busy={busy||disabled} onUse={()=>use(pass)}/>)}</ul>}
  <label className="reset-pass-mode" htmlFor={selectId}><span>모드</span>
   <select id={selectId} value={account.own??''} disabled={busy||disabled} onChange={event=>setMode(event.target.value)}>
    <option value="">기본값 따르기 ({resetPassModeLabels[fallback]})</option>
    {resetPassModes.map(mode=><option key={mode} value={mode}>{resetPassModeLabels[mode]}</option>)}
   </select></label>
  <small className="muted">{resetPassModeHelp[account.mode]}{account.held&&' 기본값은 자동 모드지만 이 계정은 그 뒤에 연결되어 알림만 합니다. 자동으로 쓰려면 여기서 직접 고르세요.'}</small>
  {error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status" className="reset-pass-notice">{notice}</p>}
 </div></dd></div>;
}

const triggerWords:Record<string,string>={'auto-on-exhausted':'자동 · 한도 소진','before-expiry':'자동 · 만료 임박',manual:'직접 사용',mode:'모드 변경'};
/** The default mode, the "about to expire" window and the latest uses, once below the account cards; hidden without a subscription. */
export function ResetPassDefaults({disabled=false}:{disabled?:boolean}){
 const cache=useQueryClient(),overview=useOverview(),modeId=useId(),minutesId=useId();
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[minutes,setMinutes]=useState('');
 const settings=overview.data?.settings;
 useEffect(()=>{if(settings)setMinutes(String(settings.expiryMinutes??settings.expiryHours*60));},[settings?.expiryMinutes,settings?.expiryHours]);
 if(!overview.data||!settings||!overview.data.accounts.length)return null;
 const save=async(body:{mode?:ResetPassMode;expiryMinutes?:number})=>{if(busy)return;setBusy(true);setError('');try{await api('/api/reset-passes/settings',body);}catch(reason){setError(message(reason));}finally{setBusy(false);await cache.invalidateQueries({queryKey});}};
 const setMode=(mode:ResetPassMode)=>{if(resetPassAutoModes.includes(mode)&&!window.confirm(autoQuestion(mode,'지금 연결된 모든 구독 계정')+'\n\n나중에 새로 연결하는 계정에는 적용되지 않습니다(계정 카드에서 직접 켜야 합니다).'))return;void save({mode});};
 const saveMinutes=()=>{const value=Number(minutes);if(!Number.isInteger(value)||value<resetPassExpiryMinutes.min||value>resetPassExpiryMinutes.max){setError(resetPassExpiryMinutes.min+'~'+resetPassExpiryMinutes.max+' 사이의 정수(분)를 넣으세요.');return;}if(value!==(settings.expiryMinutes??settings.expiryHours*60))void save({expiryMinutes:value});};
 const uses=overview.data.audit,notices=overview.data.notices??[];
 return <section className="reset-pass-defaults" aria-labelledby="reset-pass-heading">
  <h3 id="reset-pass-heading">초기화권</h3>
  <p className="muted">구독(Claude·ChatGPT)이 주는 한도 초기화권을 계정 카드의 "초기화권" 줄에서 확인하고, 대신 사용하는 방식을 고릅니다. 여기서는 계정에 따로 정하지 않았을 때의 기본값을 정합니다.</p>
  <div className="reset-pass-fields">
   <label htmlFor={modeId}><span>기본 모드</span><select id={modeId} value={settings.mode} disabled={busy||disabled} onChange={event=>setMode(event.target.value as ResetPassMode)}>{resetPassModes.map(mode=><option key={mode} value={mode}>{resetPassModeLabels[mode]}</option>)}</select></label>
   <label htmlFor={minutesId}><span>만료 임박 기준 (분 전)</span><input id={minutesId} type="number" inputMode="numeric" min={resetPassExpiryMinutes.min} max={resetPassExpiryMinutes.max} value={minutes} disabled={busy||disabled} onChange={event=>setMinutes(event.target.value)} onBlur={saveMinutes}/></label>
  </div>
  <small className="muted">{resetPassModeHelp[settings.mode]}</small>
  {error&&<p className="error" role="alert">{error}</p>}
  {notices.length>0&&<details className="reset-pass-audit" data-reset-pass-notices><summary>최근 알림 {notices.length}건</summary><ul>{notices.map((entry,index)=><li key={entry.at+index}><span>{entry.text}</span><small>{until(entry.at)}</small></li>)}</ul></details>}
  {uses.length>0&&<details className="reset-pass-audit" data-reset-pass-uses><summary>최근 사용·변경 기록 {uses.length}건</summary><ul>{uses.map((entry,index)=><li key={entry.at+index}><span>{until(entry.at)} · {triggerWords[entry.trigger]??entry.trigger} · {entry.label}</span><small>{entry.trigger==='mode'?(entry.outcome==='default'?'기본값 따르기':resetPassModeLabels[entry.outcome as ResetPassMode]??entry.outcome):(resetPassOutcomeLabels[entry.outcome]??entry.outcome)+(entry.detail?' · '+entry.detail:'')}</small></li>)}</ul></details>}
 </section>;
}
