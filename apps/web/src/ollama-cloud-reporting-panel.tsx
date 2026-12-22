import {useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api,noAutoRetry} from './api.ts';
import {secretRefKindOf} from './secret-input.tsx';
import {ErrorNotice} from './agent-ui.tsx';

const path='/api/provider-billing/ollama';
const key=['provider-billing','ollama','settings'] as const;
const ranges=['24h','7d','30d'] as const;
type Range=typeof ranges[number];
type Settings={configured:boolean;secretRefKind:string|null};
type Window={from:string;until:string};
type Usage=Window&{range:Range;scope:'self';totals:{request_count:number;usage_usd?:number;input_tokens?:number;cached_input_tokens?:number;output_tokens?:number}};
type Limit={remaining_percent:number;resets_at:string};
type Balance={included:{balance_usd:number;allowance_usd:number;period:Window}|{session:Limit;weekly:Limit};purchased:{balance_usd:number}};
const usd=(n:number|undefined)=>n===undefined?'제공되지 않음':`${n} USD`;
const count=(n:number|undefined)=>n===undefined?'제공되지 않음':n.toLocaleString();
const period=({from,until}:Window)=>`${from} – ${until}`;

export function OllamaCloudReportingPanel(){
 const cache=useQueryClient(),settings=useQuery({queryKey:key,queryFn:()=>api<Settings>(path+'/settings'),...noAutoRetry});
 const [ref,setRef]=useState(''),[range,setRange]=useState<Range>('7d'),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 const [report,setReport]=useState<{usage:PromiseSettledResult<Usage>;balance:PromiseSettledResult<Balance>}|null>(null);
 const run=async(action:()=>Promise<void>)=>{setBusy(true);setError(null);try{await action();}catch(error){setError(error);}finally{setBusy(false);}};
 const save=(apiKeyRef:string|null)=>run(async()=>{
  cache.setQueryData(key,await api<Settings>(path+'/settings',{apiKeyRef},'PUT'));setRef('');setReport(null);
 });
 const read=(event:FormEvent)=>{
  event.preventDefault();
  void run(async()=>{
   setReport(null);
   const [usage,balance]=await Promise.allSettled([api<Usage>(`${path}/usage?range=${range}`),api<Balance>(path+'/balance')]);
   setReport({usage,balance});
  });
 };
 const usage=report?.usage.status==='fulfilled'?report.usage.value:null;
 const balance=report?.balance.status==='fulfilled'?report.balance.value:null;
 const included=balance?.included;
 return <div className="model-form">
  <p className="muted">Ollama Cloud 보고 전용 API 키의 참조만 등록합니다. 로컬 Ollama나 이 연결만의 사용량은 표시하지 않습니다.</p>
  <ErrorNotice error={error||settings.error}/>
  <p>{settings.data?.configured?'보고 연결 설정됨':settings.data?'보고 연결 미설정':'보고 연결 상태 확인 불가'}</p>
  <label>Cloud API 키 참조<input type="password" autoComplete="off" value={ref} maxLength={4096} placeholder="keychain:service/account" onChange={e=>setRef(e.target.value)} disabled={busy}/></label>
  <div className="provider-actions"><button type="button" disabled={busy||!settings.data||!secretRefKindOf(ref)} onClick={()=>void save(ref.trim())}>참조 저장</button>{settings.data?.configured&&<button type="button" className="secondary" disabled={busy} onClick={()=>void save(null)}>보고 연결 해제</button>}</div>
  {settings.data?.configured&&<form className="model-form" onSubmit={read}>
   <label>조회 기간<select value={range} onChange={e=>setRange(e.target.value as Range)} disabled={busy}>{ranges.map(n=><option key={n} value={n}>{n}</option>)}</select></label>
   <button type="submit" disabled={busy}>Ollama Cloud 사용량 및 잔액 조회</button>
  </form>}
  {report&&<div role="status">
   <strong>사용량 · API 키 소유 계정 본인 범위 (다른 앱 포함)</strong>
   {usage?<><p>{usage.range} · {period(usage)}</p><p>요청 {count(usage.totals.request_count)} · 입력 토큰 {count(usage.totals.input_tokens)} (캐시 {count(usage.totals.cached_input_tokens)}) · 출력 토큰 {count(usage.totals.output_tokens)}</p><p>사용량 가치: {usd(usage.totals.usage_usd)} (실제 청구액 아님)</p></>:<><p>사용량 조회 불가</p><ErrorNotice error={report.usage.status==='rejected'?report.usage.reason:null}/></>}
   <strong>잔액 · API 키 계정 또는 팀 공유 잔액</strong>
   <p>포함 크레딧: {included&&'balance_usd' in included?`${usd(included.balance_usd)} / ${usd(included.allowance_usd)} · ${period(included.period)}`:'제공되지 않음'}</p>
   {included&&'session' in included&&<p>레거시 한도: 세션 {included.session.remaining_percent}% (재설정 {included.session.resets_at}) · 주간 {included.weekly.remaining_percent}% (재설정 {included.weekly.resets_at})</p>}
   <p>구매 크레딧: {usd(balance?.purchased.balance_usd)}</p>
   <ErrorNotice error={report.balance.status==='rejected'?report.balance.reason:null}/>
  </div>}
 </div>;
}
