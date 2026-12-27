import {useEffect,useState} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {meetHistoryStateLabel,meetSourceLabel,type MeetHistoryState,type MeetListenView} from '@agent-os/contracts/meet-listen';
import {api,noAutoRetry} from './api.ts';

type Item={id:string;title:string;count:number;startedAt:number;stoppedAt:number;expiresAt:number;state:MeetHistoryState};
type History={days:number;items:Item[]};
type Minutes={title:string;text:string;conversation:string};
const historyKey=['meet-history'] as const;
export function MeetHistory({refresh}:{refresh:number}){
 const [expanded,setExpanded]=useState(false),cache=useQueryClient();
 const query=useQuery({queryKey:historyKey,queryFn:()=>api<History>('/api/meet/history'),enabled:expanded,...noAutoRetry});
 useEffect(()=>{void cache.invalidateQueries({queryKey:historyKey});void cache.invalidateQueries({queryKey:['meet-transcript']});},[refresh,cache]);
 const [days,setDays]=useState(''),[selected,setSelected]=useState(''),[confirm,setConfirm]=useState(false),[entry,setEntry]=useState('');
 const refreshHistory=()=>cache.invalidateQueries({queryKey:historyKey});
 const retention=useMutation({mutationFn:()=>api('/api/meet/history/settings',{days:Number(days)},'PUT'),onSuccess:()=>{setDays('');return refreshHistory();}});
 const remove=useMutation({mutationFn:()=>api('/api/meet/history/'+selected,undefined,'DELETE'),onSuccess:()=>{cache.removeQueries({queryKey:['meet-transcript',selected]});setSelected('');setConfirm(false);return refreshHistory();}});
 const minutes=useMutation({mutationFn:()=>api<Minutes>('/api/meet/history/'+selected+'/minutes',{},'POST',AbortSignal.timeout(70_000))});
 const save=useMutation({mutationFn:(result:Minutes)=>api<{ref:string}>('/api/agent-vault/notes',{kind:'note',space:'user',title:result.title,content:result.text,docType:'report',autoLink:false}),onSuccess:value=>setEntry(value.ref)});
 const detail=useQuery({queryKey:['meet-transcript',selected],queryFn:()=>api<MeetListenView>('/api/meet/history/'+selected),enabled:!!selected&&expanded,...noAutoRetry,gcTime:0});
 const select=(id:string)=>{if(minutes.isPending||save.isPending||remove.isPending)return;setSelected(id);setConfirm(false);setEntry('');minutes.reset();save.reset();remove.reset();};
 const item=query.data?.items.find(row=>row.id===selected),result=minutes.data,problem=remove.error??minutes.error??save.error??retention.error??detail.error??query.error;
 return <details className="meet-card" onToggle={event=>setExpanded(event.currentTarget.open)}>
  <summary>지난 회의 전사</summary>
  <p className="meet-help">전사는 소유자만 봅니다. 삭제해도 대화와 Vault에 따로 저장한 회의록은 남습니다.</p>
  {query.data&&<>
   <form className="meet-form" onSubmit={event=>{event.preventDefault();retention.mutate();}}>
    <label>보관 기간 (일)<input type="number" min={1} max={30} required value={days||query.data.days} onChange={event=>setDays(event.target.value)}/></label>
    <div className="meet-actions"><button type="submit" className="secondary" disabled={retention.isPending||!days}>보관 기간 저장</button></div>
   </form>
   {!query.data.items.length?<p>보관 중인 전사가 없습니다.</p>:<ul className="meet-list">{query.data.items.map(row=><li key={row.id} className="meet-actions"><button type="button" className="secondary" onClick={()=>select(row.id)} aria-pressed={selected===row.id}>{row.title}</button><span className="meet-help">{new Date(row.startedAt).toLocaleDateString('ko-KR')} · {new Date(row.expiresAt).toLocaleDateString('ko-KR')} 만료{row.state!=='complete'&&' · '+meetHistoryStateLabel[row.state]}</span></li>)}</ul>}
  </>}
  {item&&<div className="meet-card">
   <h3>{item.title}</h3>
   {item.state==='interrupted'&&<p>AgentOS가 예기치 않게 종료되어 전사가 중단되었습니다. {new Date(item.stoppedAt).toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'short'})}까지 저장된 부분만 있습니다.</p>}
   {item.state==='listening'&&<p>아직 듣고 있는 회의입니다. 지금까지 저장된 부분만 보입니다.</p>}
   <div className="meet-actions"><button type="button" disabled={minutes.isPending||!!result} onClick={()=>minutes.mutate()}>{minutes.isPending?'회의록 만드는 중…':'대화에 회의록 만들기'}</button><button type="button" className="danger" disabled={minutes.isPending} onClick={()=>setConfirm(true)}>전사 삭제</button></div>
   {confirm&&<div className="meet-actions"><p>이 회의의 전사를 지금 지울까요?{item.state==='listening'&&' 듣기는 계속되지만 이 회의의 전사는 더 저장하지 않습니다.'}</p><button type="button" className="danger" disabled={remove.isPending} onClick={()=>remove.mutate()}>지우기</button><button type="button" className="secondary" onClick={()=>setConfirm(false)}>취소</button></div>}
   {detail.data&&<ol className="meet-transcript" aria-label="보관한 전사">{[...detail.data.lines].sort((a,b)=>a.at-b.at).map(line=><li key={line.id}><strong>{meetSourceLabel[line.source]}</strong> {line.text}</li>)}</ol>}
  </div>}
  {result&&<div className="meet-card">
   <h3>{result.title}</h3><p className="meet-answer">{result.text}</p>
   <div className="meet-actions"><a className="button secondary" href={'/task-console?session='+encodeURIComponent(result.conversation)}>대화 열기</a><button type="button" className="secondary" disabled={save.isPending||!!entry} onClick={()=>save.mutate(result)}>Vault에 저장</button></div>
   {entry&&<p role="status">Agent Vault에 저장했습니다.</p>}
  </div>}
  {problem&&<p role="alert">{problem.message}</p>}
 </details>;
}
