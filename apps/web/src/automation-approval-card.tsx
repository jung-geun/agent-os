import {useId,useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {automationApprovalChoices as choices,type AutomationApprovalCard as Card,type AutomationApprovalDecision,type AutomationApprovalResult} from '@agent-os/contracts/automation-approval';
import {api} from './api.ts';
import './automation-approval.css';

type Decision=AutomationApprovalDecision['decision'];
export function AutomationApprovalCard({card,closed,disabled=false,trial,onDecision}:{card:Card;closed?:string|undefined;disabled?:boolean;trial?:string|undefined;onDecision?:(decision:Decision,reason?:string)=>Promise<void>|void}){
 const [reason,setReason]=useState(''),[asking,setAsking]=useState<'refuse'|'revise'|null>(null),[busy,setBusy]=useState(false),[result,setResult]=useState<AutomationApprovalResult|null>(null),[error,setError]=useState('');
 const heading=useId(),cache=useQueryClient(),expired=Date.parse(card.expiresAt)<=Date.now();
 const settled=closed??(result&&!result.waiting?result.message:expired?'승인 요청이 만료되었습니다.':null);
 const run=async(decision:Decision)=>{
  if(busy||disabled||settled)return;
  setBusy(true);setError('');
  try{
   const why=asking?reason.trim():undefined;
   if(onDecision)await onDecision(decision,why);
   else setResult(await api<AutomationApprovalResult>('/api/automations/approvals/'+card.id,{decision,hash:card.hash,...why?{reason:why}:{}}));
   setAsking(null);setReason('');
  }catch(error){setError(error instanceof Error?error.message:'자동화 승인에 답하지 못했습니다.');}
  finally{
   setBusy(false);
   void cache.invalidateQueries({queryKey:['automations']});
   void cache.invalidateQueries({queryKey:['native-agent','questions']});
  }
 };
 return <section className="automation-approval-card" aria-labelledby={heading} id={card.id}>
  <header><strong id={heading}>{card.name}</strong><span>{settled?'처리됨':'승인 대기'} · {card.operation==='delete'?'삭제':card.operation==='change'?'변경':'켜기'}</span></header>
  <pre tabIndex={0} aria-label="승인할 자동화 정의">{card.details}</pre>
  {!settled&&<>
   <small>만료: <time dateTime={card.expiresAt}>{new Date(card.expiresAt).toLocaleString('ko-KR')}</time></small>
   <div className="automation-approval-actions">
    <button type="button" disabled={busy||disabled} onClick={()=>void run('approve')}>{card.operation==='delete'?choices.delete:choices.enable}</button>
    {card.operation!=='delete'&&<button type="button" disabled={busy||disabled} onClick={()=>void run('trial')}>{choices.trial}</button>}
    <button type="button" disabled={busy||disabled} aria-expanded={asking==='refuse'} onClick={()=>setAsking(asking==='refuse'?null:'refuse')}>{choices.refuse}</button>
    <button type="button" disabled={busy||disabled} aria-expanded={asking==='revise'} onClick={()=>setAsking(asking==='revise'?null:'revise')}>{choices.revise}</button>
   </div>
   {asking&&<form onSubmit={event=>{event.preventDefault();if(reason.trim())void run(asking);}}>
    <label>{asking==='refuse'?'거절 이유':'수정할 내용'}<textarea maxLength={2000} required value={reason} onChange={event=>setReason(event.target.value)}/></label>
    <button type="submit" disabled={busy||disabled||!reason.trim()}>{asking==='refuse'?'이유와 함께 거절':'수정 요청 보내기'}</button>
   </form>}
  </>}
  {(settled||trial||card.trialResult||result?.message)&&<p role="status">{settled??trial??card.trialResult??result?.message}</p>}
  {error&&<p role="alert">{error}</p>}
 </section>;
}

export const approvalAnswer=(card:Card,decision:Decision,reason?:string)=>decision==='approve'?(card.operation==='delete'?choices.delete:choices.enable):decision==='trial'?choices.trial:(decision==='refuse'?choices.refuse:choices.revise)+': '+(reason??'');
