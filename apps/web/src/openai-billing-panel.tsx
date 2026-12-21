import {useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api,noAutoRetry} from './api.ts';
import {secretRefKindOf} from './secret-input.tsx';
import {ErrorNotice} from './agent-ui.tsx';

const path='/api/provider-billing/openai';
const key=['provider-billing','openai','settings'] as const;
type Settings={configured:boolean;secretRefKind:string|null};
type Report<T>={scope:{kind:'organization'|'project';projectId?:string};buckets:{results:T[]}[]};
type Usage={inputTokens:number;outputTokens:number;modelRequests:number};
type Cost={amount:{value:number;currency:string}};
export function OpenAiBillingPanel(){
 const cache=useQueryClient(),settings=useQuery({queryKey:key,queryFn:()=>api<Settings>(path+'/settings'),...noAutoRetry});
 const [ref,setRef]=useState(''),[project,setProject]=useState(''),[days,setDays]=useState(7),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 const [report,setReport]=useState<{scope:string;days:number;usage:Usage;costs:Record<string,number>}|null>(null);
 const run=async(action:()=>Promise<void>)=>{setBusy(true);setError(null);try{await action();}catch(error){setError(error);}finally{setBusy(false);}};
 const save=(adminKeyRef:string|null)=>run(async()=>{cache.setQueryData(key,await api<Settings>(path+'/settings',{adminKeyRef},'PUT'));setRef('');setReport(null);});
 const read=(event:FormEvent)=>{
  event.preventDefault();
  void run(async()=>{
   setReport(null);
   const end=Math.floor(Date.now()/1000),q=new URLSearchParams({startTime:String(end-days*86400),endTime:String(end)});
   if(project.trim())q.set('projectId',project.trim());
   const [usage,cost]=await Promise.all([api<Report<Usage>>(path+'/usage?'+q),api<Report<Cost>>(path+'/costs?'+q)]);
   const sum=usage.buckets.flatMap(b=>b.results).reduce((a,b)=>({inputTokens:a.inputTokens+b.inputTokens,outputTokens:a.outputTokens+b.outputTokens,modelRequests:a.modelRequests+b.modelRequests}),{inputTokens:0,outputTokens:0,modelRequests:0});
   const costs:Record<string,number>={};for(const {amount} of cost.buckets.flatMap(b=>b.results))costs[amount.currency]=(costs[amount.currency]??0)+amount.value;
   setReport({scope:usage.scope.kind==='project'?'프로젝트 '+usage.scope.projectId:'조직 전체',days,usage:sum,costs});
  });
 };
 return <div className="model-form">
  <p className="muted">OpenAI 조직 Admin API 키의 참조만 등록합니다. 조회 결과에는 다른 앱의 사용량도 포함될 수 있으며, 이 연결의 추정 비용이나 잔여 크레딧과 별개입니다.</p>
  <ErrorNotice error={error||settings.error}/>
  <p>{settings.data?.configured?'보고 연결 설정됨':'보고 연결 미설정'}</p>
  <label>관리자 키 참조<input type="password" autoComplete="off" value={ref} maxLength={4096} placeholder="keychain:service/account" onChange={e=>setRef(e.target.value)} disabled={busy}/></label>
  <div className="provider-actions"><button type="button" disabled={busy||!settings.data||!secretRefKindOf(ref)} onClick={()=>void save(ref.trim())}>참조 저장</button>{settings.data?.configured&&<button type="button" className="secondary" disabled={busy} onClick={()=>void save(null)}>보고 연결 해제</button>}</div>
  {settings.data?.configured&&<form className="model-form" onSubmit={read}>
   <label>보고 범위: 프로젝트 ID (비우면 조직 전체)<input value={project} pattern="proj_[A-Za-z0-9_\-]+" maxLength={128} onChange={e=>setProject(e.target.value)} disabled={busy}/></label>
   <label>조회 기간<select value={days} onChange={e=>setDays(Number(e.target.value))} disabled={busy}>{[1,7,30].map(n=><option key={n} value={n}>최근 {n}일</option>)}</select></label>
   <button disabled={busy} type="submit">공급자 보고서 조회</button>
  </form>}
  {report&&<div role="status"><strong>{report.scope} · 최근 {report.days}일</strong><p>입력 {report.usage.inputTokens.toLocaleString()} · 출력 {report.usage.outputTokens.toLocaleString()} 토큰 · 요청 {report.usage.modelRequests.toLocaleString()}건</p><p>공급자 보고 비용: {Object.entries(report.costs).map(([code,value])=>new Intl.NumberFormat('ko-KR',{style:'currency',currency:code.toUpperCase(),maximumFractionDigits:4}).format(value)).join(' · ')||'보고 내역 없음'}</p><small>잔여 크레딧: 이 API에서 제공하지 않음</small></div>}
 </div>;
}
