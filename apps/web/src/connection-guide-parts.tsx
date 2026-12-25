import {refreshChoice} from './composer-refresh.ts';
/**
 * The first-time guide of the AI provider screen: choosing what to connect (subscription · API key · this computer), the provider's own
 * steps with its links, a connection check in plain words, what an error means for this connection and how to fix it, and what to do
 * after connecting. The words come from @agent-os/contracts/model-connection-guide, shared with chats, Discord and `agentos connect`.
 */
import {useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {NativeConfig} from '@agent-os/contracts/native-agent';
import {badgeLabels,checkSummary,connectionFix,connectionKinds,kindLabels,providerGuide,routingRules,type ConnectionBadge,type ConnectionCheckResult,type ConnectionKindId,type FixAction} from '@agent-os/contracts/model-connection-guide';
import {api} from './api.ts';
import {ErrorNotice} from './agent-ui.tsx';
import {SecureLink,withCode} from './provider-connect-parts.tsx';
import type {AccountKindId} from './provider-account-kinds.ts';

/** The wizard's kind and the add flow's account-kind tab it selects. */
export const kindToAccountKind:Record<Exclude<ConnectionKindId,'other'>,AccountKindId>={subscription:'subscription',api:'api_key',local:'local'};
export const accountKindToKind=(kind:AccountKindId|undefined):ConnectionKindId=>kind==='subscription'?'subscription':kind==='api_key'?'api':kind==='local'?'local':'other';

/** Step ①: a card per kind, each with its cost, its strength and its catch in one line; the subscription one is marked 추천. `offered` leaves out the kinds no listed provider has. */
export function KindChooser({value,disabled,offered,onChange}:{value:ConnectionKindId|undefined;disabled:boolean;offered?:readonly ConnectionKindId[]|undefined;onChange:(kind:Exclude<ConnectionKindId,'other'>)=>void}){
 return <div className="connect-kinds" role="radiogroup" aria-label="무엇을 연결할까요">
  {connectionKinds.filter(kind=>!offered||offered.includes(kind.id)).map(kind=><button key={kind.id} type="button" role="radio" aria-checked={value===kind.id} className="connect-kind" disabled={disabled} onClick={()=>onChange(kind.id)}>
   <span className="connect-kind-title">{kind.label}{kind.recommended&&<span className="connect-kind-mark">추천</span>}</span>
   <span className="connect-kind-for">{kind.forWhom}</span>
   <span><b>비용</b> {kind.cost}</span>
   <span><b>장점</b> {kind.good}</span>
   <span><b>주의</b> {kind.watch}</span>
  </button>)}
 </div>;
}

/** Step ③: what the owner does outside AgentOS for this provider and kind, in order, with the provider's pages. */
export function ProviderGuidePanel({providerId,kind}:{providerId:string;kind:AccountKindId}){
 const guide=providerGuide(providerId);
 if(!guide)return null;
 if(kind==='subscription'&&guide.subscription){
  const sub=guide.subscription;
  return <section className="connect-guide" aria-label="구독 로그인 순서">
   <h4>이렇게 연결합니다 · {sub.plans}</h4>
   <ol>{sub.steps.map(step=><li key={step}>{withCode(step)}</li>)}</ol>
   <p className="muted">구독 한도 안에서 쓰므로 추가 요금이 없습니다. {sub.usageUrl&&<SecureLink url={sub.usageUrl} label="내 구독 사용량 보기"/>}</p>
  </section>;
 }
 if(kind==='api_key'&&guide.apiKey){
  const key=guide.apiKey;
  return <section className="connect-guide" aria-label="API 키 발급 순서">
   <h4>API 키 만들기 · {guide.name}</h4>
   <ol>{key.steps.map(step=><li key={step}>{withCode(step)}</li>)}</ol>
   <dl className="connect-guide-facts">
    <div><dt>키 모양</dt><dd><code>{key.shape}</code></dd></div>
    <div><dt>결제</dt><dd>{key.billing}</dd></div>
   </dl>
   <p className="connect-guide-links"><SecureLink url={key.keyUrl} label="API 키 발급 페이지 열기"/>{key.billingUrl&&<SecureLink url={key.billingUrl} label="결제·크레딧 페이지 열기"/>}</p>
  </section>;
 }
 if(kind==='local'&&guide.local){
  const local=guide.local;
  return <section className="connect-guide" aria-label="로컬 서버 준비 순서">
   <h4>먼저 이 컴퓨터에서 · {guide.name}</h4>
   <ol>{local.steps.map(step=><li key={step}>{withCode(step)}</li>)}</ol>
   <p className="connect-guide-links"><SecureLink url={local.downloadUrl} label={guide.name+' 내려받기'}/></p>
  </section>;
 }
 return null;
}

/** What an error means for this connection and how to fix it: cause, numbered steps, the provider's pages and buttons for what AgentOS can do here. */
export function FixPanel({code,providerId,kind,message,busy,onAction}:{code:string;providerId?:string|undefined;kind:ConnectionKindId;message?:string|undefined;busy?:boolean;onAction?:((action:FixAction)=>void)|undefined}){
 const fix=connectionFix(code,{providerId,kind});
 const labels:Partial<Record<FixAction,string>>={relogin:'다시 로그인',new_key:'새 키로 교체',add_subscription:'구독 로그인 연결 추가',refresh_models:'모델 목록 갱신',test:'연결 시험',retry:'다시 시도',check_server:'연결 시험'};
 const buttons=[...new Set(fix.actions)].filter(action=>labels[action]&&onAction&&action!=='wait'&&action!=='billing'&&!(action==='check_server'&&fix.actions.includes('test')));
 return <section className="connect-fix" data-badge={fix.badge} role="group" aria-label={'해결 방법: '+fix.title}>
  <p className="connect-fix-title"><strong>{fix.title}</strong> <small>{kindLabels[kind]} 연결 · {fix.code}</small></p>
  {message&&<p className="connect-fix-raw">{message}</p>}
  <p>{fix.cause}</p>
  <ol>{fix.steps.map(step=><li key={step}>{step}</li>)}</ol>
  {Boolean(fix.links.length||buttons.length)&&<div className="agent-inline connect-fix-actions">
   {fix.links.map(link=><SecureLink key={link.url} url={link.url} label={link.label+' 열기'}/>)}
   {buttons.map(action=><button key={action} type="button" className="secondary" disabled={busy} onClick={()=>onAction?.(action)}>{labels[action]}</button>)}
  </div>}
 </section>;
}

/** A check's result as a sentence, with the fix when it failed. */
export function CheckResultView({result,providerId,kind,busy,onAction}:{result:ConnectionCheckResult;providerId:string;kind:ConnectionKindId;busy?:boolean;onAction?:(action:FixAction)=>void}){
 if(result.ok)return <p role="status" className="connect-check-ok">{checkSummary(result)}</p>;
 return <div className="connect-check-failed" role="status"><p>{result.stage==='models'?'연결 실패 (모델 목록 단계)':'연결은 됐지만 실제 호출이 실패했습니다'}{result.models?' · 모델 '+result.models+'개 확인':''}</p><FixPanel code={result.code??'provider_error'} providerId={providerId} kind={kind} message={result.message} busy={busy} onAction={onAction}/></div>;
}

/** The state badge of a connection card ("정상", "한도 소진", "인증 필요", …). */
export function StateBadge({badge}:{badge:ConnectionBadge}){
 const tone=badge==='ok'?'ok':badge==='off'||badge==='unknown'?'off':'warn';
 return <span className="provider-state" data-tone={tone} data-badge={badge}>{badgeLabels[badge]}</span>;
}

const when=(iso:string)=>new Date(iso).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
/** "마지막 성공 12. 18. 10:42 · 마지막 실패 12. 18. 10:51 (크레딧·쿼터 부족)". */
export function activityLine(activity:{lastOkAt?:string;lastFailure?:{at:string;code:string}}|undefined,kind:ConnectionKindId):string|null{
 if(!activity?.lastOkAt&&!activity?.lastFailure)return null;
 return [activity.lastOkAt?'마지막 성공 '+when(activity.lastOkAt):'',activity.lastFailure?'마지막 실패 '+when(activity.lastFailure.at)+' ('+connectionFix(activity.lastFailure.code,{kind}).title+')':''].filter(Boolean).join(' · ');
}

/** Where this connection sits in automatic model choice, for its kind. Explains the balancer, never changes it. */
export function RoutingNote({kind}:{kind:ConnectionKindId}){
 const own=kind==='subscription'?'이 연결은 구독이라 자동 선택에서 먼저 쓰입니다. 같은 공급자의 구독이 여럿이면 남은 한도에 맞춰 나눠 씁니다.':kind==='api'?'이 연결은 API 키라 대체로만 쓰입니다: 구독이 모두 한도 소진·오류일 때만 일을 받고, 구독이 돌아오면 다시 쉽니다. 구독이 없는 공급자라면 이 키가 바로 쓰입니다.':kind==='local'?'로컬 연결은 API 키와 같은 대체 계층입니다. 직접 기본 모델로 고르면 항상 이 서버를 씁니다.':'이 연결은 대체 계층으로 다뤄집니다.';
 return <section className="connect-routing" aria-label="자동 선택 규칙">
  <p>{own}</p>
  <details><summary>자동 선택 규칙 자세히</summary><ul>{routingRules.map(rule=><li key={rule}>{rule}</li>)}</ul></details>
 </section>;
}

/** Makes one model of a connection the agent's default (and switches the agent on when it is off, as `agentos model add --default` does). */
export function DefaultModelForm({connectionId,models,busy}:{connectionId:string;models:readonly {id:string;name?:string}[];busy:boolean}){
 const cache=useQueryClient();
 const [model,setModel]=useState(models[0]?.id??''),[working,setWorking]=useState(false),[error,setError]=useState(''),[done,setDone]=useState('');
 async function save(){
  if(!model)return;setWorking(true);setError('');setDone('');
  try{
   const status=await api<{config:unknown}>('/api/native-agent');
   const current=NativeConfig.parse(status.config);
   await api('/api/native-agent/config',NativeConfig.parse({...current,connectionId,model,enabled:true}),'PUT');
   await refreshChoice(cache,'config',null);
   setDone('기본 모델을 '+model+'(으)로 지정했습니다.'+(current.enabled?'':' 에이전트도 켰습니다.'));
  }catch(reason){setError(reason instanceof Error?reason.message:'기본 모델을 지정하지 못했습니다.');}
  finally{setWorking(false);}
 }
 if(!models.length)return <p className="muted">이 연결에 모델 목록이 아직 없습니다. 연결 시험을 먼저 하세요.</p>;
 return <div className="connect-default">
  <ErrorNotice error={error}/>
  <label>기본 모델<select value={model} disabled={busy||working} onChange={event=>setModel(event.target.value)}>{models.map(item=><option key={item.id} value={item.id}>{item.name&&item.name!==item.id?item.name+' · '+item.id:item.id}</option>)}</select><small>대화에서 따로 고르지 않으면 이 모델을 씁니다. 에이전트가 꺼져 있으면 함께 켭니다.</small></label>
  <button type="button" disabled={busy||working||!model} onClick={()=>void save()}>{working?'지정 중…':'기본 모델로 지정'}</button>
  {done&&<p role="status">{done}</p>}
 </div>;
}
