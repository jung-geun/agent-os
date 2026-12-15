import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {SkillWorkshopView,type SkillDraftState,type SkillDraftView} from '@agent-os/contracts/skill-workshop';
import {api} from './api.ts';
import './skill-workshop.css';

const stateLabels:Record<SkillDraftState,string>={pending:'승인 대기',approved:'승인됨',rejected:'거절됨'};
const outcomeLabels:Record<string,string>={drafted:'초안 생성',not_reusable:'재사용 절차 아님',duplicate:'중복이라 건너뜀',limit:'하루 상한',failed:'실패'};
const when=(value:string|null)=>value?new Date(value).toLocaleString('ko-KR'):'—';

/**
 * 스킬 워크숍 (Library tab): skill drafts the small model wrote from long successful runs. Pending drafts are invisible to the agent
 * until the owner approves them; approval publishes the skill to the Library. Reject, revert (undo a decision) and delete are the
 * owner's; approved skills the agent has not read for a long time are marked as clean-up candidates.
 */
export function SkillWorkshopPanel({onError,onNotice}:{onError:(message:string)=>void;onNotice:(message:string)=>void}){
 const cache=useQueryClient();
 const view=useQuery({queryKey:['skill-workshop'],queryFn:async()=>SkillWorkshopView.parse(await api('/api/skill-workshop'))});
 const [busy,setBusy]=useState('');
 const [open,setOpen]=useState<string|null>(null);
 async function run(key:string,work:()=>Promise<string>){
  setBusy(key);onError('');onNotice('');
  try{onNotice(await work());await cache.invalidateQueries({queryKey:['skill-workshop']});await cache.invalidateQueries({queryKey:['library-resources']});}
  catch(reason){onError(reason instanceof Error?reason.message:'처리하지 못했습니다.');}
  finally{setBusy('');}
 }
 const act=(item:SkillDraftView,action:'approve'|'reject'|'revert')=>run(item.id+action,async()=>{
  await api('/api/skill-workshop/'+item.id+'/'+action,{});
  return action==='approve'?item.name+' 스킬을 승인했습니다. 다음 작업부터 에이전트가 skill_read로 씁니다.'+(view.data?.library?' 라이브러리에도 발행했습니다.':''):action==='reject'?item.name+' 초안을 거절했습니다.':item.name+'을(를) 승인 대기로 되돌렸습니다. 에이전트에게 더 이상 보이지 않습니다(이미 발행된 라이브러리 버전은 불변이라 남습니다).';
 });
 const remove=(item:SkillDraftView)=>{
  if(!window.confirm('"'+item.name+'"을(를) 워크숍에서 삭제합니다. 같은 절차는 다시 제안되지 않습니다. 계속할까요?'))return;
  void run(item.id+'delete',async()=>{await api('/api/skill-workshop/'+item.id,undefined,'DELETE');return item.name+'을(를) 삭제했습니다.';});
 };
 const setting=(patch:Record<string,unknown>)=>run('settings',async()=>{await api('/api/skill-workshop/settings',patch,'PUT');return '스킬 워크숍 설정을 저장했습니다.';});
 if(view.isPending)return <p role="status">스킬 워크숍 불러오는 중…</p>;
 if(view.error)return <p role="alert" className="error">{view.error.message}</p>;
 // Skills the owner added or imported (도구·스킬 app) are managed there; this panel shows what the workshop drafted.
 const data={...view.data,items:view.data.items.filter(item=>item.source==='workshop')},pending=data.items.filter(item=>item.state==='pending').length,stale=data.items.filter(item=>item.stale).length;
 return <div className="workshop">
  <p>도구 호출이 많았던 성공한 작업을 소형 모델이 재사용 가능한 절차(SKILL.md)로 정리한 초안입니다. 승인하기 전에는 에이전트에게 보이지 않으며, 승인하면 라이브러리에 스킬로 발행되고 에이전트가 <code>skill_read</code>로 읽습니다. 비밀값과 개인 경로는 저장 전에 지웁니다.</p>
  <fieldset className="workshop-settings" disabled={busy!==''}><legend>설정</legend>
   <label className="workshop-check"><input type="checkbox" checked={data.settings.enabled} onChange={event=>void setting({enabled:event.target.checked})}/>스킬 초안 만들기</label>
   <label>최소 도구 호출<input type="number" min={3} max={200} defaultValue={data.settings.minToolCalls} key={'min'+data.settings.minToolCalls} onBlur={event=>{const value=Number(event.target.value);if(value!==data.settings.minToolCalls)void setting({minToolCalls:value});}}/></label>
   <label>하루 상한<input type="number" min={1} max={50} defaultValue={data.settings.dailyLimit} key={'limit'+data.settings.dailyLimit} onBlur={event=>{const value=Number(event.target.value);if(value!==data.settings.dailyLimit)void setting({dailyLimit:value});}}/></label>
   <label>정리 후보 기준(일)<input type="number" min={7} max={3650} defaultValue={data.settings.staleDays} key={'stale'+data.settings.staleDays} onBlur={event=>{const value=Number(event.target.value);if(value!==data.settings.staleDays)void setting({staleDays:value});}}/></label>
   <p className="muted">오늘 만든 초안 {data.today.created}/{data.today.limit} · 승인 대기 {pending}개{stale?' · 정리 후보 '+stale+'개':''}</p>
  </fieldset>
  {data.items.length?<ul className="workshop-list">{data.items.map(item=><li key={item.id} className="workshop-item" data-state={item.state}>
   <div className="workshop-head">
    <strong>{item.name}</strong> <span className="badge">{stateLabels[item.state]}</span>{item.stale&&<span className="badge workshop-stale" title={data.settings.staleDays+'일 넘게 쓰이지 않았습니다'}>정리 후보</span>}
    <p>{item.description}</p>
    <small className="muted">만든 때 {when(item.createdAt)} · 도구 호출 {item.toolCalls}회 · 모델 {item.model??'—'}{item.state==='approved'&&<> · 사용 {item.uses}회 · 마지막 사용 {when(item.lastUsedAt)}</>}{item.library&&<> · 라이브러리 <code>{item.library.name}</code> V{item.library.version}</>}</small>
   </div>
   <div className="cell-actions">
    <button type="button" className="secondary" aria-expanded={open===item.id} onClick={()=>setOpen(open===item.id?null:item.id)}>{open===item.id?'접기':'내용 보기'}</button>
    {item.state==='pending'&&<><button type="button" disabled={busy!==''} onClick={()=>void act(item,'approve')}>승인</button><button type="button" className="secondary" disabled={busy!==''} onClick={()=>void act(item,'reject')}>거절</button></>}
    {item.state!=='pending'&&<button type="button" className="secondary" disabled={busy!==''} onClick={()=>void act(item,'revert')}>되돌리기</button>}
    <button type="button" className="danger" disabled={busy!==''} onClick={()=>remove(item)}>삭제</button>
   </div>
   {open===item.id&&<pre className="workshop-content">{item.content}</pre>}
  </li>)}</ul>:<p className="muted">아직 스킬 초안이 없습니다.{data.settings.enabled?'':' 위에서 ‘스킬 초안 만들기’를 켜면 다음 긴 작업부터 검토합니다.'}</p>}
  {data.recent.length>0&&<details><summary>최근 검토한 작업 ({data.recent.length})</summary><ul>{data.recent.map(item=><li key={item.runId+item.at}>{when(item.at)} · 도구 {item.toolCalls}회 · {outcomeLabels[item.outcome]??item.outcome}{item.detail?' — '+item.detail:''}</li>)}</ul></details>}
 </div>;
}
