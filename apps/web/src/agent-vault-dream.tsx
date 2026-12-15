import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {DreamStatus,type DreamResult} from '@agent-os/contracts/agent-vault-dream';
import {api} from './api.ts';

const stateLabels:Record<DreamResult['state'],string>={running:'진행 중',succeeded:'완료',skipped:'정리할 것 없음',failed:'실패'};
const when=(value:string|null)=>value?new Date(value).toLocaleString('ko-KR'):'—';

/** 기억 정리 (Agent Vault 상태 탭): the last daily tidy-up of the memory, its result, the schedule and a "지금 실행" button. */
export function VaultDreamPanel(){
 const cache=useQueryClient();
 const status=useQuery({queryKey:['agent-vault','dream'],queryFn:async()=>DreamStatus.parse(await api('/api/agent-vault/dream')),refetchInterval:query=>query.state.data?.running?3000:false});
 const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [notice,setNotice]=useState('');
 async function work(task:()=>Promise<string>){setBusy(true);setError('');setNotice('');try{setNotice(await task());await cache.invalidateQueries({queryKey:['agent-vault','dream']});}catch(reason){setError(reason instanceof Error?reason.message:'처리하지 못했습니다.');}finally{setBusy(false);}}
 const runNow=()=>work(async()=>{await api('/api/agent-vault/dream/run',{});return '기억 정리를 시작했습니다. 끝나면 결과가 여기에 표시됩니다.';});
 const save=(patch:Record<string,unknown>)=>work(async()=>{await api('/api/agent-vault/dream/settings',patch,'PUT');return '기억 정리 설정을 저장했습니다.';});
 const data=status.data,last=data?.last??null;
 return <section aria-labelledby="vault-dream-heading" className="vault-dream">
  <div className="vault-section-head"><h2 id="vault-dream-heading">기억 정리</h2>
   <button type="button" disabled={busy||!data?.available||data.running} onClick={()=>void runNow()}>{data?.running?'정리 중…':'지금 실행'}</button></div>
  <p className="muted">매일 정한 시각에 그날의 작업 기록과 최근 기억을 모아 중복·모순을 찾고, 일기 문서(<code>wiki/dream/날짜.md</code>)를 남기며, 바뀐 사실은 이전 기억을 대체하는 새 기억으로 기록합니다. 기존 기억은 고치거나 지우지 않습니다.</p>
  {status.error&&<p role="alert" className="error">{status.error.message}</p>}{error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {data&&<>
   <fieldset className="vault-filters" disabled={busy}><legend className="visually-hidden">기억 정리 설정</legend>
    <label className="vault-check"><input type="checkbox" checked={data.settings.enabled} onChange={event=>void save({enabled:event.target.checked})}/>매일 자동 정리</label>
    <label>시각<select value={data.settings.hour} onChange={event=>void save({hour:Number(event.target.value)})}>{Array.from({length:24},(_,hour)=><option key={hour} value={hour}>{String(hour).padStart(2,'0')}:00</option>)}</select></label>
   </fieldset>
   <dl className="facts">
    <dt>다음 실행</dt><dd>{data.available?(data.nextRunAt?when(data.nextRunAt):'자동 정리 꺼짐'):'Agent Vault가 없어 쓸 수 없음'}</dd>
    <dt>마지막 실행</dt><dd>{last?<>{when(last.startedAt)} · {last.trigger==='manual'?'수동':'예약'} · <span className="badge">{stateLabels[last.state]}</span>{last.detail?' — '+last.detail:''}</>:'아직 없음'}</dd>
    {last&&last.state!=='running'&&<>
     <dt>검토한 항목</dt><dd>작업 기록 {last.counts.logs}건 · 기억 {last.counts.knowledge}건{last.model?' · 모델 '+last.model:''}</dd>
     {last.light.summary&&<><dt>요약</dt><dd>{last.light.summary}</dd></>}
     <dt>중복·모순 후보</dt><dd>중복 {last.light.duplicates.length}건 · 모순 {last.light.contradictions.length}건</dd>
     <dt>일기 문서</dt><dd>{last.diary?<code>{last.diary}</code>:'—'}</dd>
     <dt>대체한 기억</dt><dd>{last.replacements.length?<ul>{last.replacements.map(item=><li key={item.ref}><code>{item.ref}</code> → <code>{item.replaces}</code> 대체 · {item.title}</li>)}</ul>:'없음'}</dd>
    </>}
   </dl>
   {data.history.length>1&&<details><summary>이전 실행 ({data.history.length-1})</summary><ul>{data.history.slice(1).map(item=><li key={item.id}>{when(item.startedAt)} · {stateLabels[item.state]}{item.diary?' · '+item.diary:''}{item.replacements.length?' · 대체 '+item.replacements.length+'건':''}</li>)}</ul></details>}
  </>}
 </section>;
}
