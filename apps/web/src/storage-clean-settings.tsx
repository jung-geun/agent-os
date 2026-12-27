import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {storageAreas,storageAreaLabels,type StorageArea,type StorageHistoryEntry,type StorageHistoryItem,type StoragePreview,type StorageSettings,type StorageView,type StorageWorktrees,worktreePool} from '@agent-os/contracts/storage-clean';
import {api,isAuthError} from './api.ts';

const url='/api/housekeeping/storage';
const size=(bytes:number)=>Math.abs(bytes)>=1024**3?`${(bytes/1024**3).toFixed(2)} GiB`:Math.abs(bytes)>=1024**2?`${(bytes/1024**2).toFixed(1)} MiB`:Math.abs(bytes)>=1024?`${(bytes/1024).toFixed(1)} KiB`:`${bytes} B`;
const date=(at:number)=>new Date(at).toLocaleString('ko-KR');
const states:Record<StorageHistoryItem['status'],string>={removed:'정리됨',skipped:'남김',failed:'실패',restored:'복원됨',pending:'정리 결과 확인 필요'};
const sources:Record<StorageHistoryEntry['source'],string>={owner:'직접',cli:'터미널',chat:'대화',scheduled:'예약','low-space':'공간 부족',budget:'예산 초과 예방 정리','finished-child':'종료 후 예방 정리'};
function SpaceResult({entry}:{entry:StorageHistoryEntry}){
 return <p>여유 공간 <strong>{size(entry.freeBefore)} → {size(entry.freeAfter)}</strong> (변화 {size(entry.freed)}{entry.cancelled?' · 중단됨':''})</p>;
}
const numericFields=[
 ['intervalHours','실행 간격 (시간)',1,720,1],['moduleHours','종료 후 의존성·빌드 보관 (시간)',1,8760,1],
 ['worktreeDays','워크트리 보관 (일)',1,3650,1],['toolOutputDays','도구 출력 보관 (일)',1,3650,1],
 ['tempHours','임시 파일 보관 (시간)',1,8760,1],['updateKeep','남길 최신 업데이트 파일 수',1,20,1],
 ['lowSpacePercent','공간 부족 기준 (%)',1,90,0.1],['lowSpaceGb','공간 부족 기준 (GiB)',1,2000,0.1],
] as const;
function StoragePreferences({settings,busy,save}:{settings:StorageSettings;busy:boolean;save:(settings:StorageSettings)=>void}){
 const [draft,change]=useState(settings);
 return <details><summary>저장 공간 자동 정리 설정</summary><form onSubmit={e=>{e.preventDefault();save(draft);}}><fieldset disabled={busy}>
  <legend>자동 정리 기준</legend><label><input type="checkbox" checked={draft.enabled} onChange={e=>change({...draft,enabled:e.target.checked})}/>유휴 상태에서 자동 정리</label>
  {numericFields.map(([key,label,min,max,step])=><label key={key}>{label}<input type="number" required min={min} max={max} step={step} value={Number.isFinite(draft[key])?draft[key]:''} onChange={e=>change({...draft,[key]:e.target.valueAsNumber})}/></label>)}
  <p>여유 공간이 두 기준 중 하나라도 밑돌면 평소보다 먼저 확인합니다.</p>
  <label>AgentOS 저장 공간 예산 (GiB)<input type="number" min={1} max={2000} step="any" placeholder="자동" value={draft.budgetGb??''} onChange={e=>change({...draft,budgetGb:e.target.value===''?null:e.target.valueAsNumber})}/></label>
  <p>비워 두면 볼륨의 10% (최대 25 GiB)입니다. 예산은 경고 기준이며 파일 쓰기를 막지 않습니다.</p>
  <details><summary>자동 정리 영역</summary>{storageAreas.map(area=><label key={area}><input type="checkbox" checked={draft.areas.includes(area)} onChange={e=>change({...draft,areas:e.target.checked?[...draft.areas,area]:draft.areas.filter(a=>a!==area)})}/>{storageAreaLabels[area]}</label>)}</details>
  <button type="submit">저장 공간 설정 저장</button>
 </fieldset></form></details>;
}
/** Per repository: folders in use, free, kept (and why), and the ones git alone made. */
function StorageWorktreeList(){
 const q=useQuery({queryKey:['storage-worktrees'],queryFn:()=>api<StorageWorktrees>(url+'/worktrees'),retry:false,refetchInterval:query=>isAuthError(query.state.error)?false:60_000});
 const [draft,setDraft]=useState<number|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),limit=draft??q.data?.limit;
 async function save(){
  setBusy(true);setError('');
  try{await api(url+'/worktrees',{limit},'PUT');await q.refetch();setDraft(null);}catch(e){setError(e instanceof Error?e.message:'저장하지 못했습니다.');}finally{setBusy(false);}
 }
 if(!q.data)return q.error?<p role="alert">작업 폴더를 읽지 못했습니다: {q.error.message}</p>:null;
 const {repos}=q.data,sum=(of:(row:StorageWorktrees['repos'][number])=>number)=>repos.reduce((total,row)=>total+of(row),0);
 return <details><summary>작업 폴더 · 사용 중 {sum(row=>row.busy)} · 비어 있음 {sum(row=>row.free)} · 남김 {sum(row=>row.kept.length)} · 직접 만든 것 {sum(row=>row.unmanaged.length)}</summary>
  <p>에이전트가 쓰는 git 워크트리입니다. 끝난 폴더는 비워서 다시 쓰고, 브랜치와 커밋은 남깁니다.</p>
  {error&&<p role="alert">{error}</p>}
  <form onSubmit={e=>{e.preventDefault();void save();}}><fieldset aria-label="작업 폴더 수" disabled={busy}><label>저장소마다 남겨 둘 폴더 수<input type="number" required min={0} max={worktreePool.max} step={1} value={limit!=null&&Number.isFinite(limit)?limit:''} onChange={e=>setDraft(e.target.valueAsNumber)}/></label>
   <button type="submit" className="secondary">폴더 수 저장</button></fieldset></form>
  {!repos.length&&<p>작업 폴더가 없습니다.</p>}
  {repos.map(row=><article key={row.repo}><strong>{row.repo.split('/').at(-1)}</strong><span>사용 중 {row.busy} · 비어 있음 {row.free} · 남김 {row.kept.length} · 직접 만든 것 {row.unmanaged.length}</span><p>{row.repo}</p>
   {row.kept.length>0&&<details><summary>남긴 폴더 ({row.kept.length})</summary>{row.kept.map(item=><p key={item.path}>{item.path} — {item.why}{item.files.length?' '+item.files.join(', '):''}</p>)}</details>}
   {row.unmanaged.length>0&&<details><summary>직접 만든 폴더 ({row.unmanaged.length})</summary><p>git으로 직접 만든 폴더입니다. AgentOS가 지우지 않습니다.</p>{row.unmanaged.map(item=><p key={item.path}>{item.path}{item.branch?' · '+item.branch:''}</p>)}</details>}
  </article>)}
 </details>;
}
export function StorageCleanSettings(){
 const q=useQuery({queryKey:['storage-clean'],queryFn:()=>api<StorageView>(url),retry:false,refetchInterval:query=>isAuthError(query.state.error)?false:2000});
 const [preview,setPreview]=useState<StoragePreview|null>(null),[picked,setPicked]=useState<string[]>([]),[areas,setAreas]=useState<StorageArea[]>([...storageAreas]);
 const [action,setAction]=useState<'preview'|'apply'|'restore'|'settings'|null>(null),[cancel,setCancel]=useState(false),[confirm,setConfirm]=useState(false);
 const [error,setError]=useState(''),[result,setResult]=useState<StorageHistoryEntry|null>(null),[status,setStatus]=useState('');
 const view=q.data,progress=view?.progress,busy=!!action||!!progress&&progress.state!=='idle',visible=preview?.items.slice(0,1000)??[];
 async function request(next:NonNullable<typeof action>,fn:()=>Promise<void>){
  if(busy)return;setAction(next);setError('');setStatus('');setConfirm(false);
  try{await fn();}catch(e){setError(e instanceof Error?e.message:'요청하지 못했습니다.');}
  finally{setAction(null);setCancel(false);void q.refetch();}
 }
 async function stop(){setCancel(true);try{const v=await api<{cancelled:boolean}>(url+'/cancel',{});setStatus(v.cancelled?'지금 처리 중인 항목 뒤에 멈춥니다.':'진행 중인 정리가 없습니다.');}catch(e){setError(e instanceof Error?e.message:'취소할 수 없습니다.');setCancel(false);}}
 return <section className="storage-clean" aria-labelledby="storage-clean-title">
  <h3 id="storage-clean-title">AgentOS 저장 공간</h3>
  <p>정리 추정치는 상한입니다. APFS 복제본·스냅샷 때문에 실제 여유 공간은 늘지 않을 수도 있습니다.</p>
  {(error||q.error)&&<p role="alert">{error||q.error?.message}</p>}{status&&<p role="status">{status}</p>}
  {!view&&!q.error&&<p>저장 공간 읽는 중…</p>}
  {view&&<>
   <p>현재 여유 <strong>{size(view.space.free)} / {size(view.space.total)}</strong>{view.space.low?' · 공간 부족':''}</p>
   {view.budget?<>
    <p role={view.budget.exceeded?'alert':undefined}>AgentOS 홈 사용량 <strong>{size(view.budget.used)} / {size(view.budget.limit)}</strong>{view.budget.exceeded?' · 저장 공간 예산 초과':''}</p>
    <details><summary>영역별 사용량</summary><table><caption>상한 추정 · {date(view.budget.at)}</caption>
     <thead><tr><th scope="col">영역</th><th scope="col">크기</th><th scope="col">폴더 변경 경과</th><th scope="col">정리 정책</th></tr></thead>
     <tbody>{view.budget.areas.map(area=><tr key={area.name}><th scope="row">{area.name}</th><td>{size(area.bytes)}</td><td>{area.ageDays===null?'—':area.ageDays+'일'}</td><td>{area.policy}</td></tr>)}
     <tr><th scope="row">시스템 임시 폴더</th><td colSpan={2}>홈 사용량에 포함하지 않음</td><td>실행 기록으로 입증된 항목은 정리 미리보기에서 확인</td></tr></tbody>
    </table></details>
   </>:<p>AgentOS 홈 사용량은 유휴 상태에서 측정합니다.</p>}
   <details><summary>미리 볼 영역 ({areas.length})</summary><fieldset disabled={busy}><legend>정리 영역</legend>{storageAreas.map(area=><label key={area}><input type="checkbox" checked={areas.includes(area)} onChange={e=>setAreas(e.target.checked?[...areas,area]:areas.filter(a=>a!==area))}/>{storageAreaLabels[area]}</label>)}</fieldset></details>
   <div className="hk-actions"><button disabled={busy||!areas.length} onClick={()=>void request('preview',async()=>{const p=await api<StoragePreview>(url+'/preview',{areas});setPreview(p);setPicked([]);setResult(null);})}>정리 미리보기</button>
   {(action==='preview'||action==='apply'||progress?.state==='scanning'||progress?.state==='cleaning'||progress?.state==='cancelling')&&<button disabled={cancel||progress?.state==='cancelling'} onClick={()=>void stop()}>정리 취소</button>}</div>
   {busy&&<div role="status"><p>{progress?.state==='cancelling'?'취소 중…':action==='restore'?'복원 중…':action==='settings'?'저장 중…':progress?.state==='cleaning'||action==='apply'?'정리 중…':'미리보기 중…'} {progress?.current}</p><progress aria-label="저장 공간 작업 진행" max={progress?.total||1} value={progress?.total?progress.done:undefined}/>{!!progress?.total&&<span> {progress.done} / {progress.total}</span>}</div>}
   {preview&&<>
    <p>정리 가능 {preview.items.length}건 · 추정 상한 {size(preview.freeable)}{preview.items.length>visible.length?' · 나머지는 다음 미리보기에서 선택하세요.':''}</p>
    {visible.length>0&&<label><input type="checkbox" disabled={busy} checked={picked.length===visible.length} onChange={e=>{setPicked(e.target.checked?visible.map(i=>i.id):[]);setConfirm(false);}}/>정리 대상 전체 선택</label>}
    {visible.map(item=><article key={item.id}>
     <label><input type="checkbox" disabled={busy} checked={picked.includes(item.id)} onChange={e=>{setPicked(e.target.checked?[...picked,item.id]:picked.filter(id=>id!==item.id));setConfirm(false);}}/><strong>{item.label}</strong></label>
     <span>{item.class} · {storageAreaLabels[item.area]} · 추정 {size(item.bytes)}</span><p>{item.reason}</p>
     <details><summary>경로 ({item.paths.length})</summary>{item.paths.map(path=><p key={path}>{path}</p>)}</details>
    </article>)}
    {preview.refused.length>0&&<details><summary>보호 항목 ({preview.refused.length})</summary>{preview.refused.map(item=><article key={item.id}><strong>{item.label}</strong><p>{item.refused}</p></article>)}</details>}
    {picked.length>0&&<div className="hk-actions">{confirm?<><button disabled={busy} onClick={()=>void request('apply',async()=>{
     const entry=await api<StorageHistoryEntry>(url+'/apply',{previewId:preview.id,ids:picked});setResult(entry);setPreview(null);setPicked([]);
    })}>정리 확인 ({picked.length}건)</button><button onClick={()=>setConfirm(false)}>돌아가기</button></>:<button disabled={busy} onClick={()=>setConfirm(true)}>선택 항목 정리 ({picked.length}건)</button>}</div>}
   </>}
   {result&&<div role="status"><SpaceResult entry={result}/><p>정리 {result.items.filter(i=>i.status==='removed').length}건 · 남김/실패 {result.items.filter(i=>i.status!=='removed').length}건</p></div>}
   <StorageWorktreeList/>
   <StoragePreferences key={JSON.stringify(view.settings)} settings={view.settings} busy={busy} save={settings=>void request('settings',async()=>{await api(url+'/settings',settings,'PUT');setStatus('저장 공간 설정을 저장했습니다.');})}/>
   <details><summary>저장 공간 정리 이력 ({view.history.length})</summary>
    {!view.history.length&&<p>정리 기록이 없습니다.</p>}
    {view.history.map(entry=><article key={entry.id}><strong>{date(entry.at)} · {sources[entry.source]}</strong><SpaceResult entry={entry}/>
     {entry.items.map(item=><div key={item.id}><p>{item.label} · {states[item.status]}{item.reason?' — '+item.reason:''}</p>
      {(item.status==='removed'||item.status==='pending')&&item.restore&&(item.restore.until>Date.now()?<><p>복원 기한: {date(item.restore.until)}</p><button disabled={busy} onClick={()=>void request('restore',async()=>{await api(url+'/restore',{entry:entry.id,item:item.id});setStatus('워크트리를 복원했습니다.');})}>워크트리 복원</button></>:<p>복원 기간이 지났습니다.</p>)}
     </div>)}
    </article>)}
   </details>
  </>}
 </section>;
}
