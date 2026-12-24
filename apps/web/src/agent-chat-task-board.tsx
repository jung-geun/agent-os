import {useQuery} from '@tanstack/react-query';
import {BoardList,type BoardSnapshot,type BoardMessage} from '@agent-os/contracts/native-agent-board';
import {api,ApiError} from './api.ts';
import {formatElapsed} from './agent-chat-model.ts';
import './agent-chat-task-board.css';

const kinds:Record<BoardMessage['kind'],string>={finding:'발견',request:'요청',objection:'이견',decision:'결정',blocker:'막힘',verification:'검증'};
const confidence={low:'낮음',medium:'보통',high:'높음'};
const outcomes={confirmed:'검증 확인',refuted:'검증 반증',not_checked:'검증하지 않음',pending:'검증 대기'};
const number=new Intl.NumberFormat('ko-KR');

function BoardCard({board,initialOpen}: {board:BoardSnapshot;initialOpen:boolean}){
 const worker=(id:string)=>board.workers.find(item=>item.sessionId===id);
 const name=(id:string)=>worker(id)?.title??'코디네이터';
 return <details className="task-board-card" open={initialOpen||undefined}>
  <summary><strong>{board.graphId?'그래프 작업':'하위 에이전트 작업'}</strong><span>메시지 {number.format(board.measurements.messages)}</span></summary>
  <p className="task-board-meta">{board.independent&&'독립 조사 · '}{board.stopped&&'중지 · '}{formatElapsed(0,Math.max(1000,board.measurements.elapsedMs))} · {number.format(board.measurements.tokens)} 토큰 · 깨움 {number.format(board.measurements.wakeUps)}회</p>
  {!!board.verifications.length&&<ul className="task-board-checks" aria-label="작업 결과와 검증 결과">
   {board.verifications.map(check=>{
    const state=check.workState;
    return <li key={check.request}><strong>{name(check.worker)}</strong> <span>작업: {state==='succeeded'?'완료':state==='running'||state==='queued'?'진행 중':state?'미완료':'이전 실행'} · </span>
     <span className="task-board-outcome" data-outcome={check.outcome??'pending'}>{outcomes[check.outcome??'pending']}</span><span> · #{check.answer??check.request}</span></li>;
   })}
  </ul>}
  {!board.messages.length&&<p className="task-board-meta">보관 중인 메시지가 없습니다.</p>}
  <ol className="task-board-messages" aria-label="최근 보드 메시지">
   {board.messages.map(message=><li key={message.seq}>
    <p className="task-board-meta"><b>{kinds[message.kind]} #{message.seq}</b> · {name(message.sender)}{message.recipients.length>0&&' → '+message.recipients.map(name).join(', ')} · 신뢰도 {confidence[message.confidence]}{message.reference&&' · 답변 대상 #'+message.reference}</p>
    <p>{message.summary}</p>
    {message.evidence.map((item,index)=><p key={index} className="task-board-evidence">{item.path&&<code>{item.path}</code>}{item.commandResult&&<code>{item.commandResult}</code>}{item.time&&<time dateTime={item.time}>{new Date(item.time).toLocaleString('ko-KR')}</time>}</p>)}
   </li>)}
  </ol>
 </details>;
}

/** Owner-only, read-only surface. Agent wake-up is server-side and never depends on this refresh. */
export function useTaskBoards(sessionId:string|null){
 const query=useQuery({queryKey:['native-agent','task-boards',sessionId],enabled:!!sessionId,retry:false,refetchOnWindowFocus:false,
  queryFn:async()=>BoardList.parse(await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId!)+'/task-boards')),
  refetchInterval:({state})=>state.error instanceof ApiError&&[403,404].includes(state.error.status)?false:5000});
 return query.data?.items??[];
}

export function TaskBoardPanel({boards}:{boards:readonly BoardSnapshot[]}){
 if(!boards.length)return null;
 return <section className="chat-tasks-group task-board" aria-label="작업 보드"><h3>작업 보드<span>{boards.length}</span></h3>{boards.map((board,index)=><BoardCard key={board.id} board={board} initialOpen={index===0}/>)}</section>;
}
