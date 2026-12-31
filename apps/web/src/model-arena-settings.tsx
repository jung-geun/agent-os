import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {arenaKey,arenaKindLabel,arenaKinds,arenaLicense,arenaSource,type ArenaCandidate,type ArenaDecision,type ArenaEdits,type ArenaModel,type ArenaRule,type ArenaSettingsView} from '@agent-os/contracts/model-arena';
import {api,noAutoRetry} from './api.ts';
import {errorText} from './format.ts';
import './model-arena-settings.css';

const root='/api/model-arena';
const label=(model:{id:string;effort:string|null}|null)=>model?`${model.id}${model.effort?' · '+model.effort:''}`:'없음';
const num=(value:number)=>value.toLocaleString('ko-KR',{maximumFractionDigits:3});
const first=(rule:ArenaRule|undefined)=>rule?.pin??rule?.order[0]??null;
const timestamp=(value:string)=>new Date(value).toLocaleString('ko-KR');
const why={first:'첫 표',score:'신뢰구간이 겹치지 않음',cost:'비용 30% 이상 변동'};

function ModelFacts({candidate}:{candidate:ArenaCandidate|null}){
 if(!candidate)return <span>후보 없음</span>;
 return <div className="arena-facts"><strong>{label(candidate)}</strong>
  {candidate.metrics.map(metric=><small key={metric.name}>{metric.name}: {num(metric.score)} (신뢰구간 {num(metric.lower)}~{num(metric.upper)}, {num(metric.samples)}건)</small>)}
  {candidate.fusion&&<small>융합 점수 {num(candidate.fusion.score*100)}점 · Arena 백분위 {num(candidate.fusion.arenaPercentile*100)} · 실제 {num(candidate.fusion.localRuns)}건 {candidate.fusion.localSuccessRate==null?'':`성공률 ${num(candidate.fusion.localSuccessRate*100)}%`} · 실제 가중치 {num(candidate.fusion.localWeight*100)}%</small>}
  <small>작업당 {candidate.cost==null?'비용 모름':`$${num(candidate.cost)}`}</small>
 </div>;
}
function CandidateList({title,candidates}:{title:string;candidates:ArenaCandidate[]}){
 return candidates.length>0&&<details><summary>{title} · {candidates.length}개</summary><ol>{candidates.map(candidate=><li key={arenaKey(candidate)}><ModelFacts candidate={candidate}/></li>)}</ol></details>;
}
function RulePriority({rule,edit,onEdit,blocked}:{rule:ArenaRule;edit:NonNullable<ArenaEdits[keyof ArenaEdits]>;onEdit:(edit:NonNullable<ArenaEdits[keyof ArenaEdits]>)=>void;blocked:boolean}){
 const entry=(model:ArenaModel)=>rule.order.find(candidate=>arenaKey(candidate)===arenaKey(model))??null;
 const move=(index:number,delta:number)=>{
  const order=[...edit.order],other=index+delta;
  const a=order[index],b=order[other];if(!a||!b)return;
  order[index]=b;order[other]=a;onEdit({...edit,order});
 };
 return <>
  <ol>{edit.order.map((model,index)=><li key={arenaKey(model)}><ModelFacts candidate={entry(model)}/><div className="arena-actions">
   <button type="button" aria-label={`${label(model)} 위로`} disabled={blocked||index===0} onClick={()=>move(index,-1)}>위로</button>
   <button type="button" aria-label={`${label(model)} 아래로`} disabled={blocked||index===edit.order.length-1} onClick={()=>move(index,1)}>아래로</button>
  </div></li>)}</ol>
  <label className="arena-facts">첫 후보 고정
   <select disabled={blocked} value={edit.pin?arenaKey(edit.pin):''} onChange={event=>onEdit({...edit,pin:[...edit.order,...rule.pin?[rule.pin]:[]].find(model=>arenaKey(model)===event.target.value)??null})}>
    <option value="">고정 안 함</option>
    {rule.pin&&!entry(rule.pin)&&<option value={arenaKey(rule.pin)}>{label(rule.pin)} (기존 고정)</option>}
    {edit.order.map(model=><option key={arenaKey(model)} value={arenaKey(model)}>{label(model)}</option>)}
   </select>
  </label>
 </>;
}
function Proposal({view,submit,busy}:{view:ArenaSettingsView;submit:(decision:ArenaDecision)=>void;busy:boolean}){
 const proposal=view.proposal!;
 const [edits,setEdits]=useState<ArenaEdits>({});
 return <section className="arena-card" aria-label="표 승인 요청">
  <h3>표 승인 요청</h3><p>아래 내용을 확인하고 승인하거나 거절하세요. 응답하지 않으면 기존 표를 유지합니다.</p>
  {arenaKinds.map(kind=>{
   const rule=proposal.table.rules[kind],reason=proposal.reasons[kind],rowEdit=edits[kind]??{order:rule.order,pin:rule.pin};
   const chosen=rowEdit.pin??rowEdit.order[0];
   const current=[...rule.order,...rule.pin?[rule.pin]:[]].find(item=>chosen&&arenaKey(item)===arenaKey(chosen))??null;
   return <section className="arena-kind" key={kind}><h4>{arenaKindLabel[kind]}{reason?' · '+why[reason]:''}</h4>
    <div><span>이전 →</span><ModelFacts candidate={first(view.approved?.rules[kind])}/></div>
    <div><span>제안{rowEdit.pin?' (고정)':''}</span><ModelFacts candidate={current}/></div>
    {(rule.order.length>0||rule.pin)&&<details><summary>순서 바꾸기 · 고정</summary><RulePriority rule={rule} edit={rowEdit} blocked={busy} onEdit={value=>setEdits(old=>({...old,[kind]:value}))}/></details>}
    <CandidateList title="승인하면 사용" candidates={rule.approvalOnly}/>
    <CandidateList title="Max · 실행 후보 아님" candidates={rule.maxOnly}/>
   </section>;
  })}
  <div className="arena-actions"><button type="button" disabled={busy} onClick={()=>submit({decision:'approve',edits:Object.fromEntries(Object.entries(edits).map(([kind,{order,pin}])=>{
   const ref=({id,effort}:ArenaModel)=>({id,effort});return [kind,{order:order.map(ref),pin:pin?ref(pin):null}];
  }))})}>표 승인</button><button type="button" disabled={busy} onClick={()=>submit({decision:'refuse'})}>거절</button></div>
 </section>;
}
export function ModelArenaSettings(){
 const query=useQuery({...noAutoRetry,queryKey:['model-arena'],queryFn:()=>api<ArenaSettingsView>(root),refetchInterval:30_000});
 const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
 const run=async(action:()=>Promise<string>)=>{
  if(busy)return;
  setBusy(true);setError('');setMessage('');
  try{setMessage(await action());}catch(e){setError(errorText(e,'변경을 저장하지 못했습니다.'));}finally{await query.refetch();setBusy(false);}
 };
 if(query.isPending)return <p>작업별 모델 표를 읽고 있습니다.</p>;
 const view=query.data;
 if(!view)return <p role="alert">{errorText(query.error,'작업별 모델 표를 읽지 못했습니다.')} <button type="button" onClick={()=>void query.refetch()}>다시 읽기</button></p>;
 return <div className="arena-settings">
  <p><strong>지금은 기록만 합니다.</strong> 실제로 쓰는 모델은 바뀌지 않습니다.</p>
  <section className="arena-card" aria-label="Arena 자료">
   <p>출처: <a href={arenaSource} target="_blank" rel="noreferrer">LM Arena AI · Leaderboard Dataset</a> (<a href={arenaLicense} target="_blank" rel="noreferrer">CC BY 4.0</a>). AgentOS가 필요한 점수와 비용을 골라 표로 정리했습니다.</p>
   <p>{view.latest?<>자료 날짜: <time dateTime={view.latest.lastModified}>{timestamp(view.latest.lastModified)}</time> · {view.latest.sha.slice(0,10)}</>:'아직 수집한 자료가 없습니다.'}</p>
   {view.checkedAt&&<p>마지막 확인 시도: <time dateTime={view.checkedAt}>{timestamp(view.checkedAt)}</time></p>}
   {view.successAt&&<p>마지막 수집 성공: <time dateTime={view.successAt}>{timestamp(view.successAt)}</time></p>}
   {view.lastError&&<p role="alert">최근 오류: {view.lastError}</p>}
   <p>Max는 Arena 표기입니다. xhigh와 같다는 근거가 없어 별도로 표시합니다.</p>
   <div className="arena-actions">
    <button type="button" disabled={busy} onClick={()=>void run(async()=>{await api(root,{enabled:!view.enabled},'PUT');return view.enabled?'수집을 껐습니다.':'수집을 켰습니다.';})}>{view.enabled?'수집 끄기':'수집 켜기'}</button>
    <button type="button" disabled={busy||query.isFetching} onClick={()=>void query.refetch()}>새로 읽기</button>
   </div>
  </section>
  {message&&<p role="status">{message}</p>}{error&&<p className="error" role="alert">{error}</p>}
  {view.proposal&&<Proposal key={view.proposal.id} view={view} busy={busy} submit={decision=>void run(async()=>{
   const result=await api<{message:string}>(`${root}/proposals/${view.proposal!.id}`,decision);return result.message;
  })}/>}
  <section className="arena-card"><h3>Arena + 실제 결과 표 (참고용)</h3>
   <p>작업별 Arena 후보의 주 지표 백분위와 같은 모델·추론 강도의 실제 성공률을 결합합니다. 실제 가중치 = 실행 수 / (실행 수 + 40). 20건 미만은 Arena 비중이 더 큽니다. 취소는 제외하며 30초마다 새로 읽습니다. 이 표는 모델 선택이나 승인된 표를 바꾸지 않습니다.</p>
   {view.fused?arenaKinds.map(kind=>{const rule=view.fused!.rules[kind];return <section className="arena-kind" key={kind}><h4>{arenaKindLabel[kind]}</h4><CandidateList title="기본 후보" candidates={rule.order}/><CandidateList title="승인 전용" candidates={rule.approvalOnly}/><CandidateList title="Max" candidates={rule.maxOnly}/></section>;}):<p>아직 수집한 자료가 없습니다.</p>}
  </section>
  <section className="arena-card"><h3>승인된 표</h3>
   {view.approved?<><p>표의 자료 날짜: <time dateTime={view.approved.revision.lastModified}>{timestamp(view.approved.revision.lastModified)}</time></p>
    {arenaKinds.map(kind=>{
     const rule=view.approved!.rules[kind];
     return <section className="arena-kind" key={kind}><h4>{arenaKindLabel[kind]}</h4>
      <small>{rule.requirements.map(item=>`${item.name} ≥ ${num(item.min)}`).join(' · ')}</small>
      {rule.pin&&<p>고정: {label(rule.pin)}</p>}
      <ModelFacts candidate={first(rule)}/>
      <CandidateList title="후보 순서" candidates={rule.order}/>
      <CandidateList title="승인하면 사용" candidates={rule.approvalOnly}/>
      <CandidateList title="Max · 실행 후보 아님" candidates={rule.maxOnly}/>
     </section>;
    })}</>:<p>아직 승인된 표가 없습니다.</p>}
  </section>
  {view.unmapped.length>0&&<details className="arena-card"><summary>연결하지 못한 Arena 이름 · {view.unmapped.length}개</summary><ul>{view.unmapped.map(item=><li key={item.name}>{item.name} — {item.reason==='ambiguous'?'일치하는 모델이 여러 개':item.reason==='effort'?'추론 강도를 확인할 수 없음':'같은 이름의 모델 없음'}</li>)}</ul></details>}
  <section className="arena-card"><h3>실행 비교</h3><p>표의 후보와 실제 시작 모델을 나란히 기록합니다. 결과는 실제 실행만 집계합니다. 20건 미만은 건수만 표시합니다.</p>
   {view.cells.length===0?<p>아직 끝난 하위 작업 기록이 없습니다.</p>:<ul>{view.cells.map(cell=><li key={JSON.stringify([cell.kind,cell.wouldPick,cell.actual])}>
    <strong>{arenaKindLabel[cell.kind]} · {num(cell.count)}건</strong>
    <div>표: {label(cell.wouldPick)} → 실제: {label(cell.actual)}</div>
    {cell.result&&<small>성공률 {num(cell.result.successRate*100)}% · 평균 {cell.result.meanTokens==null?'토큰 모름':num(cell.result.meanTokens)+' 토큰'} · {cell.result.meanDurationMs==null?'시간 모름':num(cell.result.meanDurationMs/1000)+'초'}</small>}
   </li>)}</ul>}
  </section>
 </div>;
}
