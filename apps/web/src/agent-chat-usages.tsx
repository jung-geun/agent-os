import type {ReactNode} from 'react';
import {paceText,quotaPace} from '@agent-os/contracts/quota-pace';
import './quota-pace.css';
import {antigravitySharedQuotaLabel} from '@agent-os/contracts/antigravity-gemini';
import {ownWindows,quotaReading,windowView} from '@agent-os/contracts/stored-quota';
import {type NativeUsageAccount,type NativeUsageState,type NativeUsages} from '@agent-os/contracts/native-agent';

const marks:Record<NativeUsageState,{mark:string;label:string}>={ok:{mark:'✓',label:'여유'},warn:{mark:'!',label:'80% 이상 사용'},exhausted:{mark:'✗',label:'소진 또는 거부'},unknown:{mark:'?',label:'아직 확인 전'}};
/** Bar colour by what is left, on the same thresholds as the marks: orange from 80% used, red once spent (98%). */
export const remainingTone=(remaining:number)=>remaining<=2?'bad':remaining<=20?'warn':'ok';
const clock=(iso:string)=>new Date(iso).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});

/** What stands under an account's windows, or instead of them. */
const readingNote=(account:NativeUsageAccount,now:number)=>quotaReading(account,now).text||(account.windows.length?'':account.state==='exhausted'?'프로바이더가 거부했습니다.':'아직 한도를 읽지 않았습니다.');
function Mark({state}:{state:NativeUsageState}){
 return <span className="chat-usages-mark" data-state={state} title={marks[state].label} aria-label={marks[state].label}>{marks[state].mark}</span>;
}

/**
 * `/usages` beside the conversation: every signed-in provider with its accounts, each quota window as a bar of what is left,
 * when it resets, and how new runs are spread over the accounts: each account's share (weighted balancing, native-account-balancer.ts
 * on the server) or, in the older priority mode or from an older server, which account takes the next run.
 */
export function UsagesView({usages,nowMs=Date.now(),controls}:{usages:NativeUsages;nowMs?:number;/** What the owner can choose for a provider, under its name (agent-chat-first.tsx). */controls?:(connectionIds:readonly string[])=>ReactNode}){
 if(!usages.providers.length)return <p className="chat-side-note">로그인된 AI 프로바이더가 없습니다. AI 프로바이더 앱에서 연결하세요.</p>;
 const oldest=usages.providers.flatMap(provider=>provider.accounts.map(account=>account.checkedAt)).filter((value):value is string=>!!value).sort()[0];
 return <div className="chat-usages">
  {usages.providers.map(provider=><section key={provider.key} className="chat-usages-provider" aria-label={provider.name}>
   <header><strong>{provider.name}</strong><Mark state={provider.state}/></header>
   {provider.accounts.length>0&&controls?.(provider.accounts.map(account=>account.connectionId))}
   <ul>{provider.accounts.map(account=><li key={account.connectionId}>
    <div className="chat-usages-account">
     <span className="chat-usages-name" title={account.label}>{account.label}</span>
     {account.plan&&<small className="chat-usages-plan">{account.plan}</small>}
     <Mark state={account.state}/>
     {account.share!==undefined&&provider.accounts.length>1
      ?<em className="chat-usages-tag" data-tone={account.manualWeight===0||account.share===0?'warn':undefined} title={'새 실행·하위 에이전트가 이 계정에 가는 비율'+(account.weight!==undefined?' · 가중치 '+account.weight:'')+(account.manualWeight!==undefined?' · 수동 가중치 '+account.manualWeight:'')}>{account.manualWeight===0?'사용 안 함':'분배 '+account.share+'%'}</em>
      :account.preferred&&<em className="chat-usages-tag" title="계정 분산이 다음 실행에 고를 계정">다음 실행</em>}
     {account.cooling&&<em className="chat-usages-tag" data-tone="warn" title="한도 오류가 나서 잠시 쓰지 않습니다">잠시 쉼</em>}
     {account.issue&&<em className="chat-usages-tag" data-tone="warn" title={account.issue}>연결 문제</em>}
    </div>
    {account.issue&&<small className="chat-usages-empty">{account.issue}</small>}
    {account.why&&provider.accounts.length>1&&<small className="chat-usages-empty">{account.tier==='api'?'API 키 · ':''}{account.why}{account.share!==undefined?' · 분배 '+account.share+'%':''}</small>}
    {ownWindows(account).map(window=>{
     const {left,value,reset}=windowView(account,window,nowMs),pace=left===null||window.resetsAt!==null&&window.resetsAt*1000<=nowMs||account.stored&&window.windowSeconds===null?null:quotaPace(window,nowMs);
     if(left===null)return <div key={window.key} className="chat-usages-window" data-unknown="true"><span className="chat-usages-label">{window.label}</span><span className="chat-usages-bar" aria-hidden="true"/><b>{value}</b><small>{reset}</small></div>;
     const tone=pace?.state==='fast'&&remainingTone(left)==='ok'?'warn':remainingTone(left);
     return <div key={window.key} className="chat-usages-window">
      <span className="chat-usages-label">{window.label}</span>
      <span className="chat-usages-bar" data-tone={tone} role="meter" aria-label={account.label+' '+window.label+' 남은 한도'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={left} aria-valuetext={left+'% 남음'+(pace?' · '+paceText(pace):'')} title={pace?paceText(pace):undefined}><i style={{width:left+'%'}}/>{pace&&<b className="quota-marker" style={{left:pace.markerPercent+'%'}} aria-hidden="true"/>}</span>
      <b data-tone={tone}>{left}% 남음</b>
      <small>{reset}</small>
      {pace&&<small className="quota-pace-text" data-pace={pace.state}>{paceText(pace)}</small>}
     </div>;
    })}
    {readingNote(account,nowMs)&&<small className="chat-usages-empty">{readingNote(account,nowMs)}</small>}
   </li>)}
   {provider.sharedQuota&&(()=>{
    const shared={stored:{problem:null},checkedAt:provider.sharedQuota.checkedAt};
    return <li><strong title={quotaReading(shared,nowMs).text}>{antigravitySharedQuotaLabel}</strong>
     {provider.sharedQuota.windows.map(window=>{
      const {left,value,reset}=windowView(shared,window,nowMs);
      return <div key={window.key} className="chat-usages-window" data-unknown={left===null||undefined}>
       <span className="chat-usages-label">{window.label}</span>
       {left===null?<span className="chat-usages-bar" aria-hidden="true"/>:<span className="chat-usages-bar" data-tone={remainingTone(left)} role="meter" aria-label={antigravitySharedQuotaLabel+' '+window.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={left} aria-valuetext={left+'% 남음'}><i style={{width:left+'%'}}/></span>}
       <b>{value}{left!==null?' 남음':''}</b><small>{reset}</small>
      </div>;
     })}
    </li>;
   })()}
   </ul>
  </section>)}
  <small className="chat-usages-foot">✓ 여유 · ! 80% 이상 사용 · ✗ 소진 · ? 확인 전{oldest?' · 가장 오래된 기록 '+clock(oldest):''}</small>
 </div>;
}
