import {useEffect,useRef,useState,type FormEvent} from 'react';
import {useQuery} from '@tanstack/react-query';
import {PipelinePage,taskConversationLink,taskQuery,taskStatusLabels,type PipelineTask,type TaskFilters} from '@agent-os/contracts/native-task-pipeline';
import {NativeResumeAccepted} from '@agent-os/contracts/native-resume';
import {api,ApiError,noAutoRetry} from './api.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import './task-pipeline.css';

export function groupPipeline(items:readonly PipelineTask[]){
 return Map.groupBy(items,item=>item.projectId);
}
const errorText=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

function TaskRow({item,refresh}:{item:PipelineTask;refresh:()=>void}){
 const desktop=useWebDesktop(),link=taskConversationLink(item);
 const attempt=useRef<{runId:string;key:string}|null>(null),busy=useRef(false);
 const [sending,setSending]=useState(false),[error,setError]=useState('');
 useEffect(()=>setError(''),[item.runId]);
 async function resume(){
  if(busy.current)return;
  busy.current=true;setError('');setSending(true);
  const next=attempt.current?.runId===item.runId?attempt.current:{runId:item.runId,key:crypto.randomUUID()};
  attempt.current=next;
  try{
   const accepted=NativeResumeAccepted.parse(await api('/api/native-agent/tasks/continue',{id:item.id,runId:next.runId,idempotencyKey:next.key}));
   attempt.current=null;refresh();
   const target=taskConversationLink({rootSessionId:accepted.sessionId});
   if(desktop)desktop.openApp('task-console',target);else window.location.assign(target);
  }catch(cause){
   if(cause instanceof ApiError&&cause.status>=400&&cause.status<500)attempt.current=null;
   setError(errorText(cause));
  }finally{busy.current=false;setSending(false);}
 }
 return <li className="task-pipeline-item">
  <div><strong>{item.title}</strong> <span className="task-pipeline-badge">{taskStatusLabels[item.status]}</span></div>
  <div className="task-pipeline-meta">{item.conversation} · <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString()}</time>{item.branch&&<> · <code>{item.branch}</code></>}</div>
  {item.origin&&<p>요청: {item.origin}</p>}{item.reason&&<p>사유: {item.reason}</p>}{item.nextStep&&<p>다음: {item.nextStep}</p>}
  <div className="task-pipeline-actions"><a href={link} onClick={event=>{if(desktop&&!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&!event.altKey){event.preventDefault();desktop.openApp('task-console',link);}}}>원래 대화 열기</a>
   {item.canContinue&&<button type="button" disabled={sending} onClick={()=>void resume()}>{sending?'요청 중…':item.status==='deferred'?'재개':'이어서 진행'}</button>}
   <details><summary>실행 정보</summary><small>세션: {item.sessionId}<br/>실행: {item.runId}<br/>최초 실행: {item.originRunId}{item.ledgerId&&<><br/>TODO ID: <code>{item.ledgerId}</code></>}</small></details>
  </div>{error&&<p role="alert">{error}</p>}
 </li>;
}
export function TaskPipelinePage(){
 const [filters,setFilters]=useState<TaskFilters>({status:'open',q:''}),[draft,setDraft]=useState(''),[offset,setOffset]=useState(0);
 const query=useQuery({...noAutoRetry,queryKey:['owner-task-pipeline',filters,offset],queryFn:async({signal})=>PipelinePage.parse(await api('/api/native-agent/tasks?'+taskQuery(filters,offset),undefined,'GET',signal))});
 const nextOffset=query.data?.nextOffset;
 const groups=groupPipeline(query.data?.items??[]);
 const search=(event:FormEvent)=>{event.preventDefault();setOffset(0);setFilters(value=>({...value,q:draft.trim()}));};
 return <section className="task-pipeline"><header><h1>작업 목록</h1><p>대화별 요청과 하위 작업을 확인하고 멈춘 곳부터 이어서 진행합니다.</p></header>
  <form className="task-pipeline-actions" role="search" onSubmit={search}>
   <label>상태 <select value={filters.status} onChange={event=>{setOffset(0);setFilters(value=>({...value,status:event.target.value as TaskFilters['status']}));}}>
    <option value="open">미완료</option><option value="all">전체</option>{Object.entries(taskStatusLabels).map(([key,label])=><option key={key} value={key}>{label}</option>)}
   </select></label>
   <label>검색 <input type="search" value={draft} onChange={event=>setDraft(event.target.value)} maxLength={200}/></label>
   <button type="submit">검색</button><button type="button" onClick={()=>void query.refetch()} disabled={query.isFetching}>새로고침</button>
  </form>
  {query.isPending?<p role="status">작업 목록을 읽는 중…</p>:query.isError?<p role="alert">{errorText(query.error)}</p>:query.data&&!query.data.items.length?<p>조건에 맞는 작업이 없습니다.</p>:null}
  {!query.isError&&[...groups].map(([project,items])=><section key={project??'unassigned'}><h2>{items[0]?.project??'프로젝트 없음'}</h2><ul>{items.map(item=><TaskRow key={item.id} item={item} refresh={()=>void query.refetch()}/>)}</ul></section>)}
  <nav aria-label="작업 목록 페이지" className="task-pipeline-actions">
   {offset>0&&<button type="button" onClick={()=>setOffset(Math.max(0,offset-40))}>이전</button>}
   {nextOffset!=null&&<button type="button" onClick={()=>setOffset(nextOffset)}>다음</button>}
  </nav>
 </section>;
}
