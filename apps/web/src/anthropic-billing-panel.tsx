import {useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api,noAutoRetry} from './api.ts';
import {secretRefKindOf} from './secret-input.tsx';
import {ErrorNotice} from './agent-ui.tsx';

const path='/api/provider-billing/anthropic';
const key=['provider-billing','anthropic','settings'] as const;
type Settings={configured:boolean;secretRefKind:string|null};
type Report<T>={buckets:{results:T[]}[]};
type Usage={uncachedInputTokens:number;cacheReadInputTokens:number;cacheCreation5mInputTokens:number;cacheCreation1hInputTokens:number;outputTokens:number};
type Cost={amountCents:string;currency:'USD'};
export function AnthropicBillingPanel(){
 const cache=useQueryClient(),settings=useQuery({queryKey:key,queryFn:()=>api<Settings>(path+'/settings'),...noAutoRetry});
 const [ref,setRef]=useState(''),[days,setDays]=useState(7),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 const [report,setReport]=useState<{days:number;usage:Usage;dollars:number}|null>(null);
 const run=async(action:()=>Promise<void>)=>{setBusy(true);setError(null);try{await action();}catch(e){setError(e);}finally{setBusy(false);}};
 const save=(apiKeyRef:string|null)=>run(async()=>{cache.setQueryData(key,await api<Settings>(path+'/settings',{apiKeyRef},'PUT'));setRef('');setReport(null);});
 const read=(event:FormEvent)=>{event.preventDefault();void run(async()=>{setReport(null);const end=Math.floor(Date.now()/86400000)*86400,q=new URLSearchParams({startTime:String(end-days*86400),endTime:String(end)});
  const [usage,cost]=await Promise.all([api<Report<Usage>>(path+'/usage?'+q),api<Report<Cost>>(path+'/costs?'+q)]);
  const sum=usage.buckets.flatMap(b=>b.results).reduce((a,b)=>({uncachedInputTokens:a.uncachedInputTokens+b.uncachedInputTokens,cacheReadInputTokens:a.cacheReadInputTokens+b.cacheReadInputTokens,cacheCreation5mInputTokens:a.cacheCreation5mInputTokens+b.cacheCreation5mInputTokens,cacheCreation1hInputTokens:a.cacheCreation1hInputTokens+b.cacheCreation1hInputTokens,outputTokens:a.outputTokens+b.outputTokens}),{uncachedInputTokens:0,cacheReadInputTokens:0,cacheCreation5mInputTokens:0,cacheCreation1hInputTokens:0,outputTokens:0});
  setReport({days,usage:sum,dollars:cost.buckets.flatMap(b=>b.results).reduce((a,b)=>a+Number(b.amountCents)/100,0)});
 });};
 return <div className="model-form">
  <p className="muted">Anthropic Console 조직 Admin API 키 참조만 등록합니다. 조직 전체 API 사용량이며 다른 앱도 포함됩니다. Claude 구독이나 이 연결만의 비용이 아닙니다. 기존 Usage and Cost API는 Enterprise 조직을 지원하지 않으며 Priority Tier 비용은 제외됩니다.</p>
  <ErrorNotice error={error||settings.error}/><p>{settings.data?.configured?'보고 연결 설정됨':'보고 연결 미설정'}</p>
  <label>관리자 키 참조<input type="password" autoComplete="off" value={ref} maxLength={4096} placeholder="keychain:service/account" onChange={e=>setRef(e.target.value)} disabled={busy}/></label>
  <div className="provider-actions"><button type="button" disabled={busy||!settings.data||!secretRefKindOf(ref)} onClick={()=>void save(ref.trim())}>참조 저장</button>{settings.data?.configured&&<button type="button" className="secondary" disabled={busy} onClick={()=>void save(null)}>보고 연결 해제</button>}</div>
  {settings.data?.configured&&<form className="model-form" onSubmit={read}><label>조회 기간 (완료된 UTC 일)<select value={days} onChange={e=>setDays(Number(e.target.value))} disabled={busy}>{[1,7,30].map(n=><option key={n} value={n}>최근 {n}일</option>)}</select></label><button disabled={busy} type="submit">공급자 보고서 조회</button></form>}
  {report&&<div role="status"><strong>Console 조직 전체 · 완료된 최근 {report.days} UTC일</strong><p>Messages API 토큰: 비캐시 입력 {report.usage.uncachedInputTokens.toLocaleString()} · 캐시 읽기 {report.usage.cacheReadInputTokens.toLocaleString()} · 캐시 생성 { (report.usage.cacheCreation5mInputTokens+report.usage.cacheCreation1hInputTokens).toLocaleString()} · 출력 {report.usage.outputTokens.toLocaleString()}</p><p>공급자 보고 비용: 약 ${report.dollars.toFixed(4)} USD</p><small>최근 데이터는 지연되거나 불완전할 수 있습니다. 잔여 크레딧: 이 API에서 제공하지 않음</small></div>}
 </div>;
}
