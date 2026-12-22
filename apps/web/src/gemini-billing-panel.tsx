import {useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api,noAutoRetry} from './api.ts';
import {secretRefKindOf} from './secret-input.tsx';
import {ErrorNotice} from './agent-ui.tsx';

const path='/api/provider-billing/gemini';
const key=['provider-billing','gemini','settings'] as const;
type Scope={view:string;location:string};
type Settings={config:Scope|null;maximumBytesBilled:number|string};
type Report={startDate:string;endDate:string;rows:{currency:string;grossCost:number;appliedCredits:number;netCost:number}[]};
const money=(value:number,currency:string)=>`${value.toLocaleString('ko-KR',{maximumFractionDigits:6})} ${currency}`;

export function GeminiBillingPanel(){
 const cache=useQueryClient();
 const settings=useQuery({queryKey:key,queryFn:()=>api<Settings>(path+'/settings'),...noAutoRetry});
 const [ref,setRef]=useState(''),[days,setDays]=useState(7),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null),[report,setReport]=useState<Report|null>(null);
 const run=async(action:()=>Promise<void>)=>{setBusy(true);setError(null);setReport(null);try{await action();}catch(error){setError(error);}finally{setBusy(false);}};
 const save=(config:(Scope&{accessTokenRef:string})|null)=>run(async()=>{
  cache.setQueryData(key,await api<Settings>(path+'/settings',{config},'PUT'));setRef('');
 });
 const saveForm=(event:FormEvent<HTMLFormElement>)=>{
  event.preventDefault();if(busy||!settings.data||!secretRefKindOf(ref))return;
  const fields=new FormData(event.currentTarget);
  void save({view:String(fields.get('view')??'').trim(),location:String(fields.get('location')??'').trim(),accessTokenRef:ref.trim()});
 };
 const read=(event:FormEvent<HTMLFormElement>)=>{
  event.preventDefault();if(busy||!settings.data?.config)return;
  void run(async()=>setReport(await api<Report>(path+'/report',{days},'POST')));
 };
 const config=settings.data?.config;
 return <div className="model-form">
  <p className="muted">Gemini 프로젝트·서비스 범위를 제한한 BigQuery 결제 보고 뷰와 단기 Google OAuth 액세스 토큰의 참조가 필요합니다. Gemini 추론 키와 agy 로그인은 사용하지 않습니다. 토큰이 만료되면 참조 대상에서 갱신하세요.</p>
  <ErrorNotice error={error||settings.error}/>
  {settings.data&&<form key={config?.view+'|'+config?.location} className="model-form" onSubmit={saveForm}>
   <label>BigQuery 보고 뷰<input name="view" required maxLength={255} defaultValue={config?.view} placeholder="project.dataset.gemini_billing" disabled={busy}/></label>
   <label>BigQuery 위치<input name="location" required maxLength={64} defaultValue={config?.location} placeholder="US" disabled={busy}/></label>
   <label>Google OAuth 토큰 참조<input type="password" autoComplete="off" value={ref} onChange={event=>setRef(event.target.value)} maxLength={4096} placeholder="keychain:service/account" required disabled={busy}/></label>
   <div className="provider-actions"><button type="submit" disabled={busy||!secretRefKindOf(ref)}>보고 연결 저장</button>{config&&<button type="button" className="secondary" disabled={busy} onClick={()=>void save(null)}>보고 연결 해제</button>}</div>
  </form>}
  {config&&<form className="model-form" onSubmit={read}>
   <p>조회 범위: {config.view} · {config.location}</p>
   <label>조회 기간<select value={days} onChange={e=>setDays(Number(e.target.value))} disabled={busy}>{[1,7,30].map(n=><option key={n} value={n}>최근 {n}일</option>)}</select></label>
   <p className="muted">수동 조회에는 BigQuery 비용이 발생할 수 있습니다. 쿼리당 최대 청구 바이트: {Number(settings.data?.maximumBytesBilled).toLocaleString('ko-KR')} (금액 상한이 아님).</p>
   <button type="submit" disabled={busy}>BigQuery 비용 보고서 조회</button>
  </form>}
  {report&&<div role="status"><strong>{report.startDate} – {report.endDate} (UTC, 종료일 제외)</strong>
   {report.rows.length?<ul>{report.rows.map(row=><li key={row.currency}>총비용 {money(row.grossCost,row.currency)} · 적용 크레딧 {money(row.appliedCredits,row.currency)} · 크레딧 반영 비용 {money(row.netCost,row.currency)}</li>)}</ul>:<p>해당 기간의 보고 내역이 없습니다.</p>}
   <small>잔여 선불 크레딧과 API 키별 토큰은 이 보고에서 제공하지 않습니다.</small>
  </div>}
 </div>;
}
