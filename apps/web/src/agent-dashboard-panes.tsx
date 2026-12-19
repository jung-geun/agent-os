import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api} from './api.ts';

/** GET /api/native-agent/panes (native-panes.ts PaneList): agent sessions as panes, as the pane tool shows them. */
type PaneState='working'|'queued'|'blocked'|'idle'|'done'|'failed';
interface PaneItem {pane:string;kind:'conversation'|'subagent'|'project'|'terminal';sessionId:string|null;parentPane:string|null;parentSessionId?:string|null;title:string;state:PaneState;model:string|null;channel:string;lastAt:string|null;last:string|null;restricted?:boolean}
interface PaneList {items:PaneItem[];summary:{total:number;terminals:number;byState:Record<PaneState,number>};total:number;offset:number;limit:number}

const states:PaneState[]=['working','blocked','queued','idle','done','failed'];
const stateLabel:Record<PaneState,string>={working:'작업 중',queued:'대기',blocked:'질문 대기',idle:'쉼',done:'끝남',failed:'실패'};
const page=40,foldDone=3;

/** The dashboard's pane tree: every conversation with its sub-agents under it, and the terminals; a state dot, the last line, open. */
export function DashboardPanes({onOpen}:{onOpen:(sessionId:string)=>void}){
 const [limit,setLimit]=useState(page),[filter,setFilter]=useState<PaneState|null>(null),[open,setOpen]=useState<ReadonlySet<string>>(new Set());
 const list=useQuery({queryKey:['agent-panes',limit,filter],queryFn:()=>api<PaneList>('/api/native-agent/panes?limit='+limit+(filter?'&state='+filter:'')),refetchInterval:15_000,retry:false});
 const data=list.data;
 if(list.isError||!data)return null;
 // Finished sub-agents past three per conversation fold until opened.
 const seen=new Map<string,number>(),rows:(PaneItem|{fold:string;count:number})[]=[];
 for(const item of data.items){
  const parent=item.parentPane;
  if(parent&&!filter&&(item.state==='done'||item.state==='failed')&&!open.has(parent)){
   const count=(seen.get(parent)??0)+1;seen.set(parent,count);
   if(count>foldDone){const last=rows.at(-1);if(last&&'fold' in last&&last.fold===parent)last.count++;else rows.push({fold:parent,count:1});continue;}
  }
  rows.push(item);
 }
 return <article className="dash-card dash-wide" aria-label="에이전트 패널">
  <h3>에이전트 패널 <em>{data.summary.total}</em></h3>
  <p className="dash-row-sub" role="group" aria-label="상태별 묶음">
   <button type="button" className="chat-icon-button" aria-pressed={filter===null} onClick={()=>setFilter(null)}>전체</button>
   {states.filter(state=>data.summary.byState[state]).map(state=><button key={state} type="button" className="chat-icon-button" aria-pressed={filter===state} onClick={()=>setFilter(filter===state?null:state)}>{stateLabel[state]} {data.summary.byState[state]}</button>)}
  </p>
  <ul>
   {rows.map(row=>'fold' in row
    ?<li key={'fold-'+row.fold}><button type="button" className="dash-row dash-muted" onClick={()=>setOpen(new Set([...open,row.fold]))}>└ 끝난 하위 에이전트 {row.count}개 더 보기</button></li>
    :<li key={row.pane}>
     <button type="button" className="dash-row" disabled={!row.sessionId||row.restricted} onClick={()=>{const target=row.parentSessionId??row.sessionId;if(target)onOpen(target);}}>
      <span className="dash-row-title">
       <strong>{row.parentPane?'└ ':''}<span aria-hidden="true" data-pane-state={row.state}>{row.state==='working'?'●':row.state==='blocked'?'◆':row.state==='queued'?'◌':row.state==='failed'?'✕':'○'}</span> {row.title}</strong>
       <span className="dash-tag" data-bad={row.state==='failed'||row.state==='blocked'||undefined}>{stateLabel[row.state]}</span>
       <span className="dash-tag">{row.pane}</span>
       {row.restricted&&<span className="dash-tag">게스트·멤버</span>}
      </span>
      {row.last&&<span className="dash-row-sub">{row.last}</span>}
     </button>
    </li>)}
   {!rows.length&&<li className="dash-muted">조건에 맞는 패널이 없습니다.</li>}
  </ul>
  {data.total>data.items.length&&<button type="button" className="chat-icon-button" onClick={()=>setLimit(Math.min(200,limit+page))}>{data.total-data.items.length}개 더 보기</button>}
 </article>;
}
