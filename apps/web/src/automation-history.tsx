import {automationFailureLabels} from '@agent-os/contracts/automation';
import {useQuery} from '@tanstack/react-query';
import type {AutomationHistoryEntry,AutomationRunDetail,AutomationRunStatus} from '@agent-os/contracts/automation';
import {api} from './api.ts';
import {ErrorNotice} from './agent-ui.tsx';
import {detailLabels,reasonLabels,runDuration,statusLabels} from './automation-model.ts';
import {formatAt} from './automation-editor.tsx';

export function StatusBadge({status,detail}:{status:AutomationRunStatus;detail?:AutomationRunDetail|undefined}){return <span className={'badge automation-status automation-status-'+status} title={detail?detailLabels[detail]:undefined}>{statusLabels[status]}{detail&&status!=='ok'?' · '+detailLabels[detail]:''}</span>;}

export function HistoryList({entries,names,loading}:{entries:readonly AutomationHistoryEntry[];names?:ReadonlyMap<string,string>;loading:boolean}){
 if(loading)return <p role="status">불러오는 중…</p>;
 if(!entries.length)return <p className="empty">실행 기록이 없습니다.</p>;
 return <ol className="automation-runs" aria-label="실행 기록">{entries.map(entry=><li key={entry.id}>
  <div className="automation-run-head">
   <StatusBadge status={entry.status} detail={entry.detail}/>
   {entry.failure&&<span className="muted">{automationFailureLabels[entry.failure]}</span>}
   {entry.recovery&&<span className="muted">복구 재시도 {entry.recovery.attempt}회</span>}
   {entry.delivery&&<span>{entry.delivery==='undelivered'?'미전달 · 대체 발송 없음':entry.delivery==='pending'?'전달 중':'전달됨'}</span>}
   {names&&<strong>{names.get(entry.automationId)??'삭제된 자동화'}</strong>}
   <span className="muted">{formatAt(entry.startedAt)} · {runDuration(entry)} · {reasonLabels[entry.reason]}{entry.event?' ('+entry.event+')':''}{entry.exitCode!==undefined?' · 종료 코드 '+entry.exitCode:''}</span>
   {entry.sessionId&&<a className="automation-session" href={'/task-console?session='+encodeURIComponent(entry.sessionId)}>대화 열기</a>}
  </div>
  {entry.diagnosis&&<pre className="automation-excerpt" tabIndex={0} aria-label="읽기 전용 진단">{entry.diagnosis}</pre>}
  {entry.excerpt?<pre className="automation-excerpt" tabIndex={0} aria-label="출력 일부">{entry.excerpt}</pre>:<p className="muted automation-noout">출력이 없습니다.</p>}
 </li>)}</ol>;
}

/** The runs of one automation, read from its own history route. */
export function ItemHistory({id,limit=20}:{id:string;limit?:number}){
 const history=useQuery({queryKey:['automations',id,'history'],queryFn:()=>api<{items:AutomationHistoryEntry[]}>('/api/automations/'+id+'/history'),refetchInterval:5_000});
 return <div className="automation-history"><ErrorNotice error={history.error}/><HistoryList entries={(history.data?.items??[]).slice(0,limit)} loading={history.isPending&&!history.error}/></div>;
}
