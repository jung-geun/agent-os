import {useId,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ProjectTodoDetail,ProjectTodoForSession,ProjectTodoList,projectTodoLimits,projectTodoPriorityLabels,projectTodoStateLabels,type ProjectTodo,type ProjectTodoPriority} from '@agent-os/contracts/project-todos';
import type {ProjectSummary} from '@agent-os/contracts/projects';
import {api} from './api.ts';
import {MacPopup,MacSegmented} from './mac-app/index.ts';
import {ago} from './projects-model.ts';
import {actorLabel,historyLine,todoCountsLabel,todoFilters,type TodoView} from './project-todos-model.ts';
import './project-todos.css';

/*
 * Project TODOs in the web (apps/control/src/project-todos.ts, routes in projects-routes.ts): the board every conversation of a
 * project shares — its orchestrator's and its agents' — apart from each run's own list (the "세션 TODO", todo_write).
 *  - ProjectTodoBoard: the 프로젝트 app's "프로젝트 TODO" view: pick a project, filter, add, and per item close (done with a result,
 *    cancel), reopen, reassign (nobody, the orchestrator, the owner, or a conversation of the project seen on the board), comment
 *    and read its history.
 *  - ProjectTodoPanel: the chat side panel's 프로젝트 TODO tab of a project's conversation (or one of its sub-agents).
 */
export const projectTodosKey=['projects','todos'] as const;
const message=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

/** The board of one project in the 프로젝트 app. */
export function ProjectTodoBoard({projects,projectId,onProject}:{projects:readonly ProjectSummary[];projectId:string|null;onProject:(id:string)=>void}){
 const choices=projects.some(item=>item.state!=='archived')?projects.filter(item=>item.state!=='archived'||item.id===projectId):projects;
 const current=choices.find(item=>item.id===projectId)??choices[0]??null;
 const [view,setView]=useState<TodoView>('open'),[notice,setNotice]=useState(''),[error,setError]=useState('');
 const field=useId();
 const list=useQuery({queryKey:[...projectTodosKey,current?.id,view],enabled:!!current,refetchInterval:15_000,
  queryFn:async()=>ProjectTodoList.parse(await api('/api/projects/'+encodeURIComponent(current!.id)+'/todos?filter='+view))});
 if(!current)return <p className="empty">프로젝트가 없습니다. 먼저 프로젝트를 만드세요.</p>;
 const counts=list.data?.counts;
 return <section className="project-todos" aria-label="프로젝트 TODO">
  <p className="project-todos-intro muted">프로젝트의 모든 대화(오케스트레이터와 작업자)가 함께 쓰는 할 일입니다. 에이전트가 발의하면 다른 에이전트가 맡아 처리하고, 발의·완료·막힘은 오케스트레이터에게 알려집니다. 각 실행의 진행 목록은 채팅의 "세션 TODO"입니다.</p>
  <div className="project-todos-bar">
   <label htmlFor={field}>프로젝트</label>
   <MacPopup id={field} value={current.id} onChange={onProject} options={choices.map(item=>({value:item.id,label:item.name+(item.state==='active'?'':' ('+(item.state==='paused'?'일시정지':'보관됨')+')')}))}/>
   <MacSegmented label="TODO 보기" value={view} onChange={setView} options={todoFilters.map(item=>({value:item.value,label:item.label+(counts&&item.count?' '+item.count(counts):'')}))}/>
  </div>
  {counts&&<p className="project-todos-counts muted">{todoCountsLabel(counts)} · 열린 항목은 프로젝트당 최대 {projectTodoLimits.openMax}개</p>}
  {notice&&<p role="status" className="projects-notice">{notice}</p>}
  {error&&<p role="alert" className="error">{error}</p>}
  {current.state!=='archived'&&<AddTodo projectId={current.id} onDone={text=>{setError('');setNotice(text);}} onError={text=>{setNotice('');setError(text);}}/>}
  {list.error?<p role="alert" className="error">{message(list.error)}</p>:!list.data?<p role="status">불러오는 중…</p>
   :!list.data.items.length?<p className="empty">{view==='open'?'열린 TODO가 없습니다.':'해당하는 TODO가 없습니다.'}</p>
   :<ul className="project-todos-list" aria-label={current.name+' TODO 목록'}>{list.data.items.map(item=><TodoItem key={item.id} item={item} project={current} others={list.data.items}
     onNotice={text=>{setError('');setNotice(text);}} onError={text=>{setNotice('');setError(text);}}/>)}</ul>}
 </section>;
}

function AddTodo({projectId,onDone,onError}:{projectId:string;onDone:(text:string)=>void;onError:(text:string)=>void}){
 const cache=useQueryClient(),base=useId(),[busy,setBusy]=useState(false);
 const [title,setTitle]=useState(''),[detail,setDetail]=useState(''),[priority,setPriority]=useState<ProjectTodoPriority>('normal');
 const submit=async(event:FormEvent)=>{
  event.preventDefault();setBusy(true);
  try{
   const made=await api<{number:number}>('/api/projects/'+encodeURIComponent(projectId)+'/todos',{title:title.trim(),...detail.trim()?{detail}:{},priority});
   setTitle('');setDetail('');setPriority('normal');onDone('TODO #'+made.number+'을(를) 추가했습니다.');
   await cache.invalidateQueries({queryKey:['projects']});
  }catch(error){onError(message(error));}finally{setBusy(false);}
 };
 return <form className="project-todos-add" onSubmit={event=>void submit(event)} aria-label="TODO 추가">
  <label htmlFor={base+'title'}>새 TODO<input id={base+'title'} value={title} maxLength={projectTodoLimits.titleMax} onChange={event=>setTitle(event.target.value)} placeholder="무엇을 해야 하나요?"/></label>
  <label htmlFor={base+'priority'}>우선순위<select id={base+'priority'} value={priority} onChange={event=>setPriority(event.target.value as ProjectTodoPriority)}>
   {(['low','normal','high'] as const).map(value=><option key={value} value={value}>{projectTodoPriorityLabels[value]}</option>)}
  </select></label>
  <label htmlFor={base+'detail'} className="project-todos-wide">설명 (선택)<textarea id={base+'detail'} rows={2} value={detail} maxLength={projectTodoLimits.detailMax} onChange={event=>setDetail(event.target.value)}/></label>
  <div className="projects-actions"><button type="submit" disabled={busy||!title.trim()}>{busy?'추가하는 중…':'추가'}</button></div>
 </form>;
}

/** One item: what, state, who holds and who proposed it, its result; the owner's actions and its history. */
function TodoItem({item,project,others,onNotice,onError,compact=false}:{item:ProjectTodo;project:{id:string;sessionId:string};others:readonly ProjectTodo[];onNotice:(text:string)=>void;onError:(text:string)=>void;compact?:boolean}){
 const cache=useQueryClient(),[busy,setBusy]=useState(false),[mode,setMode]=useState<null|'done'|'cancelled'|'comment'>(null),[text,setText]=useState(''),[history,setHistory]=useState(false);
 const panel=useId(),noteField=useId(),assignField=useId();
 const closed=item.state==='done'||item.state==='cancelled';
 const change=async(body:Record<string,unknown>,done:string)=>{
  setBusy(true);
  try{await api('/api/projects/'+encodeURIComponent(project.id)+'/todos/'+item.number,body);onNotice(done);setMode(null);setText('');await cache.invalidateQueries({queryKey:['projects']});}
  catch(error){onError(message(error));}finally{setBusy(false);}
 };
 // Whom it can go to: nobody, the orchestrator, the owner, or an agent conversation already on the board.
 const agents=new Map<string,string>();
 for(const other of others)for(const actor of [other.proposedBy,other.assignee])if(actor?.kind==='agent'&&actor.sessionId)agents.set(actor.sessionId,actor.label);
 const assignee=!item.assignee?'none':item.assignee.kind==='orchestrator'?'orchestrator':item.assignee.kind==='owner'?'owner':item.assignee.sessionId??'none';
 const assignOptions=[{value:'none',label:'담당 없음'},{value:'orchestrator',label:'오케스트레이터'},{value:'owner',label:'소유자'},...[...agents].map(([id,label])=>({value:id,label:'작업자 · '+label}))];
 return <li className="project-todo" data-state={item.state} aria-labelledby={panel+'-title'}>
  <div className="project-todo-head">
   <strong id={panel+'-title'}><span className="project-todo-number">#{item.number}</span> {item.title}</strong>
   <span className="badge project-todo-state" data-state={item.state}>{projectTodoStateLabels[item.state]}</span>
   {item.priority!=='normal'&&<span className="badge project-todo-priority" data-priority={item.priority}>{projectTodoPriorityLabels[item.priority]}</span>}
  </div>
  <p className="project-todo-meta muted">담당 {actorLabel(item.assignee)} · 발의 {actorLabel(item.proposedBy)} · {ago(item.updatedAt)}</p>
  {!compact&&item.detail.trim()&&<p className="project-todo-detail">{item.detail}</p>}
  {item.result&&<p className="project-todo-result"><span className="muted">{item.state==='cancelled'?'취소 이유':'결과'}</span> {item.result}</p>}
  {!compact&&<div className="projects-actions">
   {!closed&&<button type="button" disabled={busy} aria-expanded={mode==='done'} onClick={()=>setMode(mode==='done'?null:'done')}>완료</button>}
   {!closed&&<button type="button" className="secondary" disabled={busy} aria-expanded={mode==='cancelled'} onClick={()=>setMode(mode==='cancelled'?null:'cancelled')}>취소</button>}
   {closed&&<button type="button" className="secondary" disabled={busy} onClick={()=>void change({state:'open'},'TODO #'+item.number+'을(를) 다시 열었습니다.')}>다시 열기</button>}
   {!closed&&<span className="project-todo-assign"><label htmlFor={assignField}>담당</label><MacPopup id={assignField} disabled={busy} value={assignee} options={assignOptions}
    onChange={value=>void change({assignee:value},'TODO #'+item.number+'의 담당을 '+(assignOptions.find(option=>option.value===value)?.label??value)+'(으)로 바꿨습니다.')}/></span>}
   <button type="button" className="secondary" disabled={busy} aria-expanded={mode==='comment'} onClick={()=>setMode(mode==='comment'?null:'comment')}>의견</button>
   <button type="button" className="secondary" aria-expanded={history} aria-controls={panel+'-history'} onClick={()=>setHistory(value=>!value)}>{history?'기록 닫기':'기록'}</button>
  </div>}
  {mode&&<form className="project-todo-note" onSubmit={event=>{event.preventDefault();void change(mode==='comment'?{comment:text.trim()}:{state:mode,...text.trim()?{result:text.trim()}:{}},
   'TODO #'+item.number+(mode==='comment'?'에 의견을 남겼습니다.':mode==='done'?'을(를) 완료로 닫았습니다.':'을(를) 취소했습니다.'));}}>
   <label htmlFor={noteField}>{mode==='comment'?'의견':mode==='done'?'결과 (선택)':'취소 이유 (선택)'}</label>
   <textarea id={noteField} rows={2} value={text} maxLength={mode==='comment'?projectTodoLimits.commentMax:projectTodoLimits.resultMax} onChange={event=>setText(event.target.value)}/>
   <div className="projects-actions"><button type="submit" disabled={busy||mode==='comment'&&!text.trim()}>{mode==='comment'?'남기기':mode==='done'?'완료로 닫기':'취소하기'}</button></div>
  </form>}
  {history&&<TodoHistory id={panel+'-history'} projectId={project.id} number={item.number}/>}
 </li>;
}

function TodoHistory({id,projectId,number}:{id:string;projectId:string;number:number}){
 const detail=useQuery({queryKey:[...projectTodosKey,projectId,'item',number],queryFn:async()=>ProjectTodoDetail.parse(await api('/api/projects/'+encodeURIComponent(projectId)+'/todos/'+number))});
 return <div id={id} className="project-todo-history">
  {detail.error?<p role="alert" className="error">{message(detail.error)}</p>:!detail.data?<p role="status">불러오는 중…</p>
   :<ol>{detail.data.history.map(entry=><li key={entry.id}><span className="muted">{ago(entry.at)}</span> {historyLine(entry)}</li>)}</ol>}
 </div>;
}

/**
 * The chat side panel's 프로젝트 TODO tab: the board of the project this conversation (or the conversation of this sub-agent) belongs to.
 * `board` is what the panel already fetched (GET /api/projects/session/:id/todos).
 */
export function ProjectTodoPanel({board}:{board:ProjectTodoForSession}){
 const [notice,setNotice]=useState(''),[error,setError]=useState('');
 if(!board.project)return null;
 const project=board.project;
 return <div className="project-todos project-todos-side">
  <p className="chat-muted chat-side-note">프로젝트 "{project.name}"의 모든 대화가 함께 쓰는 할 일{board.counts?' · '+todoCountsLabel(board.counts):''}. 관리(완료·담당·기록)는 프로젝트 앱의 TODO에서 합니다.</p>
  {notice&&<p role="status" className="projects-notice">{notice}</p>}
  {error&&<p role="alert" className="chat-error">{error}</p>}
  {project.state!=='archived'&&<AddTodo projectId={project.id} onDone={text=>{setError('');setNotice(text);}} onError={text=>{setNotice('');setError(text);}}/>}
  {!board.items.length?<p className="chat-muted chat-tasks-empty">열린 프로젝트 TODO가 없습니다. 에이전트가 project_todo로 발의하거나 여기서 추가할 수 있습니다.</p>
   :<ul className="project-todos-list">{board.items.map(item=><TodoItem key={item.id} item={item} project={project} others={board.items} onNotice={setNotice} onError={setError} compact/>)}</ul>}
 </div>;
}

/** The board of the project a chat conversation belongs to (project null: not a project's conversation, or not readable). */
export function useSessionProjectTodos(sessionId:string|null,enabled:boolean){
 return useQuery({queryKey:[...projectTodosKey,'session',sessionId],enabled:enabled&&!!sessionId,retry:false,refetchInterval:20_000,refetchOnWindowFocus:false,
  queryFn:async()=>ProjectTodoForSession.parse(await api('/api/projects/session/'+encodeURIComponent(sessionId!)+'/todos'))});
}
