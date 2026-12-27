import {MeetHistory} from './meet-history.tsx';
import {MeetListen} from './meet-listen.tsx';
import {useId,useState,type FormEvent} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {MeetDraft,meetLink,type MeetCalendarView,type MeetCreateStatus,type MeetEvent,type MeetIssue} from '@agent-os/contracts/meet-calendar';
import {api,noAutoRetry} from './api.ts';
import {decideMcpApproval,mcpApprovalsKey} from './mcp-approvals.tsx';
import './meet.css';

const calendarKey=['meet-calendar'] as const;
const messages:Record<MeetIssue,string>={no_gog:'이 호스트에 gog가 없습니다.',signed_out:'gog에 로그인한 계정이 없습니다.',choose_account:'사용할 Google 계정 하나를 연결하세요.',no_calendar:'이 계정에 Google 캘린더 권한이 없습니다.',read_only:'캘린더 읽기만 가능합니다. 일정을 만들려면 쓰기 도구를 허용하세요.',unavailable:'연결을 확인하지 못했습니다. gog 로그인과 캘린더 권한을 확인하세요.'};
const errorText=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';
const displayTime=(time:string)=>time.length===10?time:new Date(time).toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'short'});

export function MeetPage(){
 const heading=useId();
 const query=useQuery({queryKey:calendarKey,queryFn:()=>api<MeetCalendarView>('/api/meet/calendar'),...noAutoRetry});
 const [selected,setSelected]=useState<MeetEvent|null>(null),[refresh,setRefresh]=useState(0),view=query.data;
 return <section className="meet-page" aria-labelledby={heading}>
  <h2 id={heading}>Google Meet</h2>
  <p>내 Google 캘린더의 14일 일정입니다.</p>
  <div className="meet-actions"><button type="button" className="secondary" disabled={query.isFetching} onClick={()=>void query.refetch()}>새로고침</button></div>
  {query.isPending&&<p role="status">일정을 확인하는 중…</p>}
  {query.error&&<p role="alert">{errorText(query.error)}</p>}
  {selected&&<MeetListen key={selected.id} event={selected} onSaved={()=>setRefresh(n=>n+1)} close={()=>setSelected(null)}/>}
  {view&&<>
   <div className="meet-card">
    <p>계정: {view.connection.account??'연결 안 됨'}</p>
    {view.connection.issue&&<p>{messages[view.connection.issue]}</p>}
    {view.connection.accounts&&<p>{view.connection.accounts.join(', ')}</p>}
    {view.connection.command&&<p><code>{view.connection.command}</code></p>}
    {(view.connection.issue==='read_only'||view.connection.issue==='choose_account')&&<a className="button secondary" href="/tools?tab=mcp" target="_blank" rel="noopener noreferrer">Google 연결 설정</a>}
    <p className="meet-help">Google 전사와 스마트 노트는 지원 요금제가 필요합니다. 개인 Gmail에서 되는지는 확인되지 않았습니다.</p>
   </div>
   <ul className="meet-list" aria-label="다가오는 회의">{view.items.map(event=>{
    const link=meetLink(event.link);
    return <li className="meet-card" key={event.id}>
     <h3 title={event.title}>{event.title}</h3>
     <p><time dateTime={event.start}>{displayTime(event.start)}</time> – <time dateTime={event.end}>{displayTime(event.end)}</time></p>
     {link&&<><p className="meet-help">{link}</p><div className="meet-actions"><a className="button secondary" href={link} target="_blank" rel="noopener noreferrer">참여</a><button type="button" disabled={!!selected} onClick={()=>setSelected(event)}>AgentOS와 함께 듣기</button></div></>}
    </li>;
   })}</ul>
   {!view.items.length&&(!view.connection.issue||view.connection.issue==='read_only')&&<p>다가오는 Meet 일정이 없습니다.</p>}
   {view.more&&<p>일부 일정만 표시합니다. 전체 일정은 Google 캘린더에서 확인하세요.</p>}
   {!view.connection.issue&&<MeetCreate/>}
  </>}
  <MeetHistory refresh={refresh}/>
 </section>;
}

function MeetCreate(){
 const cache=useQueryClient(),[validation,setValidation]=useState(''),[opened,setOpened]=useState(false);
 const create=useMutation({mutationFn:(draft:MeetDraft)=>api<{id:string}>('/api/meet/calendar',draft),onSuccess:()=>void cache.invalidateQueries({queryKey:mcpApprovalsKey})});
 const id=create.data?.id;
 const status=useQuery({queryKey:['meet-create',id],queryFn:()=>api<MeetCreateStatus>('/api/meet/calendar/'+id),enabled:!!id,...noAutoRetry,refetchInterval:q=>q.state.data&&q.state.data.state!=='waiting'||q.state.error?false:1000});
 const decide=useMutation({mutationFn:({id,approve}:{id:string;approve:boolean})=>decideMcpApproval(id,approve?'approve-once':'deny'),onSettled:()=>void status.refetch()});
 const waiting=create.isPending||!!id&&(!status.data||status.data.state==='waiting');
 const submit=(event:FormEvent<HTMLFormElement>)=>{
  event.preventDefault();if(waiting)return;
  const data=new FormData(event.currentTarget),start=new Date(String(data.get('start'))),end=new Date(String(data.get('end')));
  if(!Number.isFinite(start.valueOf())||!Number.isFinite(end.valueOf())){setValidation('시작 시간과 끝 시간을 입력하세요.');return;}
  const parsed=MeetDraft.safeParse({title:data.get('title'),start:start.toISOString(),end:end.toISOString()});
  if(!parsed.success){setValidation('제목을 입력하고 끝 시간을 확인하세요.');return;}
  setValidation('');decide.reset();create.mutate(parsed.data);
 };
 const result=status.data;
 const link=result?.state==='created'?meetLink(result.event?.link):null;
 return <details className="meet-card" open={waiting||opened} onToggle={event=>setOpened(event.currentTarget.open)}>
  <summary>회의 만들기</summary>
  <form className="meet-form" onSubmit={submit}>
   <label>제목<input name="title" required maxLength={200} disabled={waiting}/></label>
   <label>시작<input name="start" type="datetime-local" required disabled={waiting}/></label>
   <label>끝<input name="end" type="datetime-local" required disabled={waiting}/></label>
   <div className="meet-actions"><button type="submit" disabled={waiting}>생성 승인 요청</button></div>
  </form>
  {result?.state==='waiting'&&<><p role="status">승인 전에는 일정을 만들지 않습니다.</p>{result.approvalId&&<div className="meet-actions">
   <button type="button" disabled={decide.isPending} onClick={()=>decide.mutate({id:result.approvalId!,approve:true})}>한 번 승인</button>
   <button type="button" className="secondary" disabled={decide.isPending} onClick={()=>decide.mutate({id:result.approvalId!,approve:false})}>거절</button>
  </div>}</>}
  {result?.state==='created'&&<div className="meet-actions"><p role="status">일정을 만들었습니다.{!link&&' 링크는 Google 캘린더에서 확인하세요.'}</p>{link&&<a className="button secondary" href={link} target="_blank" rel="noopener noreferrer">참여</a>}<button type="button" className="secondary" onClick={()=>void cache.invalidateQueries({queryKey:calendarKey})}>목록 갱신</button></div>}
  {(validation||create.error||status.error||decide.error||result?.state==='failed')&&<p role="alert">{validation||(result?.state==='failed'?result.message:errorText(create.error??status.error??decide.error))}</p>}
 </details>;
}
