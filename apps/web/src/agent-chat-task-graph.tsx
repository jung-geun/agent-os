import {useQuery} from '@tanstack/react-query';
import {NativeTaskGraphList,taskGraphNodeWord,taskGraphWord,type NativeTaskGraph,type NativeTaskGraphNode} from '@agent-os/contracts/native-task-graph';
import {api,ApiError} from './api.ts';
import {formatElapsed} from './agent-chat-model.ts';
import './agent-chat-task-graph.css';

/*
 * The conversation's task graphs in the 태스크 panel (apps/control native-task-graph.ts, docs/task-graphs.md): every task with its state,
 * what it waits for and the sub-agent that works on it. Read only: retrying or cancelling is asked in the conversation.
 */

/** The graphs of a conversation, read while the panel shows them: often while one runs, rarely otherwise. */
export function useTaskGraphs(sessionId:string|null,shown:boolean):readonly NativeTaskGraph[]{
 const query=useQuery({
  queryKey:['native-agent','task-graphs',sessionId],enabled:shown&&sessionId!==null,retry:false,refetchOnWindowFocus:false,
  queryFn:async()=>NativeTaskGraphList.parse(await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId!)+'/task-graphs')),
  // A Control from before this route answers 404: not asked again.
  refetchInterval:({state})=>state.error instanceof ApiError&&state.error.status===404?false:state.data?.items.some(item=>item.state==='running')?3000:15_000,
 });
 return query.data?.items??[];
}

const elapsed=(node:NativeTaskGraphNode,nowMs:number)=>{
 const from=node.startedAt?Date.parse(node.startedAt):NaN,to=node.finishedAt?Date.parse(node.finishedAt):nowMs;
 return Number.isFinite(from)?formatElapsed(from,Math.max(to,from+1000)):'';
};

function GraphNode({node,nowMs,onOpen}:{node:NativeTaskGraphNode;nowMs:number;onOpen:(sessionId:string)=>void}){
 const took=elapsed(node,nowMs),note=node.error??node.waiting;
 return <li className="chat-graph-node" data-state={node.state}>
  <span className="chat-task-top"><strong title={node.title}>{node.title}</strong><span className="chat-graph-state" data-state={node.state}>{taskGraphNodeWord[node.state]}</span></span>
  <span className="chat-task-meta">
   <span className="chat-graph-id" title={node.id}>{node.id}</span>
   {node.dependsOn.length>0&&<span className="chat-graph-deps" title={'먼저 끝나야 하는 작업: '+node.dependsOn.join(', ')}>← {node.dependsOn.join(', ')}</span>}
   {node.attempt>1&&<span>{node.attempt}번째 시도</span>}
   {took&&<span>{took}</span>}
  </span>
  {note&&<span className="chat-task-result" data-tone={node.error?'bad':'warn'} title={note}>{note}</span>}
  {node.sessionId&&<button type="button" className="chat-link-button" aria-label={node.title+' 하위 세션 열기'} onClick={()=>onOpen(node.sessionId!)}>하위 세션 열기 ›</button>}
 </li>;
}

function Graph({graph,nowMs,onOpen}:{graph:NativeTaskGraph;nowMs:number;onOpen:(sessionId:string)=>void}){
 const done=graph.nodes.filter(node=>node.state==='succeeded').length;
 return <details className="chat-graph" open={graph.state==='running'||undefined}>
  <summary><strong title={graph.title}>{graph.title}</strong><span className="chat-graph-state" data-state={graph.stuck?'waiting':graph.state}>{graph.stuck?'확인 대기':taskGraphWord[graph.state]}</span><span className="chat-graph-count">{done}/{graph.nodes.length}</span></summary>
  {graph.stuck&&<p className="chat-task-result" data-tone="warn">소유자의 확인을 기다립니다: {graph.stuck}</p>}
  <ol className="chat-task-list">{graph.nodes.map(node=><GraphNode key={node.id} node={node} nowMs={nowMs} onOpen={onOpen}/>)}</ol>
 </details>;
}

export function TaskGraphs({graphs,nowMs,onOpen}:{graphs:readonly NativeTaskGraph[];nowMs:number;onOpen:(sessionId:string)=>void}){
 if(!graphs.length)return null;
 return <section className="chat-tasks-group" aria-label={'작업 그래프 '+graphs.length+'개'}>
  <h3>작업 그래프<span>{graphs.length}</span></h3>
  {graphs.map(graph=><Graph key={graph.id} graph={graph} nowMs={nowMs} onOpen={onOpen}/>)}
 </section>;
}
