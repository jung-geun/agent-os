import {groupProjects} from './project-groups.ts';
import {useEffect,useId,useRef,useState,type FormEvent,type PointerEvent,type ReactNode} from 'react';
import type {ProjectSidebar} from '@agent-os/contracts/workspace-projects';
import type {NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';
import {FoldChevron} from './agent-chat-sidebar-icons.tsx';
import {projectLimits} from '@agent-os/contracts/projects';
import {FolderUpload,PickFolderButton} from './folder-upload.tsx';
import type {PickedFolder} from './project-import.ts';
import {messageOf} from './agent-chat-settings.tsx';
import {ProjectGit} from './project-git.tsx';
import {RemoteGitOpen,type OpenProject} from './remote-git-open.tsx';
import './agent-chat-projects.css';

export type ChatProject=ProjectSidebar['projects'][number];
const foldKey='agentos.chat.projects.folded',step=5;
function readFolded():Set<string>{
 try{const value:unknown=JSON.parse(localStorage.getItem(foldKey)??'[]');return new Set(Array.isArray(value)?value.filter((id):id is string=>typeof id==='string'):[]);}catch{return new Set();}
}

export function ProjectSection({projects,members,active,renderRow,onNew,onRemote,onStart,onOpen,onChanged,starting,startError}:{startError:{projectId:string;message:string}|null;projects:ChatProject[];
 members:ReadonlyMap<string,NativeSessionSummary[]>;active:ReadonlySet<string>;renderRow:(item:NativeSessionSummary,orchestrator?:boolean)=>ReactNode;
 onNew:()=>void;onRemote:()=>void;onStart:(project:ChatProject)=>void;onOpen:(sessionId:string)=>void;onChanged:()=>void;starting:string|null}){
 const drag=useRef<{id:string;pointer:number;x:number;y:number}|null>(null),orderList=useRef<HTMLUListElement>(null),[dropTarget,setDropTarget]=useState<string|null>(null);
 const [orderError,setOrderError]=useState(''),[ordering,setOrdering]=useState(false);
 const reorder=async(projectId:string,beforeId:string,after=false)=>{if(ordering||projectId===beforeId)return;setOrdering(true);setOrderError('');try{await api('/api/projects/sidebar/order',{projectId,beforeId,...after?{after}:{}},'PUT');onChanged();}catch(error){setOrderError(messageOf(error));}finally{setOrdering(false);}};
 function targetAt(event:PointerEvent<HTMLButtonElement>){
  const from=drag.current;
  if(!from||from.pointer!==event.pointerId||Math.hypot(event.clientX-from.x,event.clientY-from.y)<5)return null;
  const target=event.currentTarget.ownerDocument.elementFromPoint(event.clientX,event.clientY)?.closest<HTMLElement>('[data-project-order-id]');
  const id=target&&orderList.current?.contains(target)?target.dataset.projectOrderId:null;
  return id&&id!==from.id?id:null;
 }
 function clearDrag(){drag.current=null;setDropTarget(null);}
 const heading=useId(),[folded,setFolded]=useState(readFolded),[limits,setLimits]=useState<Record<string,number>>({}),[uploadTo,setUploadTo]=useState<ChatProject|null>(null);
 const fold=(id:string,open:boolean)=>setFolded(before=>{
  if(open===!before.has(id))return before;
  const next=new Set(before);if(open)next.delete(id);else next.add(id);
  try{localStorage.setItem(foldKey,JSON.stringify([...next]));}catch{/* Keep the fold for this view. */}
  return next;
 });
 return <li className="chat-projects"><section aria-labelledby={heading}>
  <header><h3 id={heading}>프로젝트</h3><div className="chat-project-header-actions"><button type="button" className="chat-project-new" aria-label="저장소에서 시작하기" onClick={onRemote}>저장소에서 시작하기</button><button type="button" className="chat-project-new" onClick={onNew}>＋ 새 프로젝트</button></div></header>
  {!projects.length&&<p className="chat-project-empty">프로젝트는 하나의 이어지는 대화입니다. 프로젝트 이름을 누르면 본 대화가 열리고, 그 아래에서 작업 대화를 나눌 수 있습니다.</p>}
  {orderError&&<p className="session-menu-error" role="alert">{orderError}</p>}
  <ul className="chat-project-list" ref={orderList}>
   {groupProjects(projects).map(group=><li className="chat-project-category" key={group.key}>
    {group.label&&<h4 title={group.label}>{group.label}</h4>}
    <ul className="chat-project-list" aria-label={group.label??undefined}>{group.projects.map(project=>{
    const list=(members.get(project.id)??[]).filter(item=>item.id!==project.orchestratorSessionId),open=!folded.has(project.id),limit=limits[project.id]??step,listId=heading+'-'+project.id;
    const index=projects.findIndex(item=>item.id===project.id);
    return <li className="chat-project" key={project.id} data-project-order-id={project.id} data-drop-target={dropTarget===project.id||undefined}>
     <div className="chat-project-head">
      <button type="button" className="chat-project-drag" aria-label={`${project.name} 순서 변경`} title="끌어서 순서 변경; 위/아래 화살표로 이동" aria-disabled={ordering} aria-keyshortcuts="ArrowUp ArrowDown"
       onPointerDown={event=>{if(ordering||event.pointerType!=='mouse'||event.button!==0)return;drag.current={id:project.id,pointer:event.pointerId,x:event.clientX,y:event.clientY};event.currentTarget.setPointerCapture(event.pointerId);}}
       onPointerMove={event=>{if(drag.current)setDropTarget(targetAt(event));}}
       onPointerUp={event=>{const id=targetAt(event);clearDrag();if(id)void reorder(project.id,id,index<projects.findIndex(item=>item.id===id));}}
       onLostPointerCapture={clearDrag} onPointerCancel={clearDrag}
       onKeyDown={event=>{if(event.key==='ArrowUp'&&index>0){event.preventDefault();void reorder(project.id,projects[index-1]!.id);}else if(event.key==='ArrowDown'&&index<projects.length-1){event.preventDefault();void reorder(project.id,projects[index+1]!.id,true);}}}>⋮⋮</button>
      <button className="chat-project-fold" type="button" aria-expanded={open} aria-controls={listId} onClick={()=>fold(project.id,!open)}
       onKeyDown={event=>{if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();fold(project.id,event.key==='ArrowRight');}}}>
       <FoldChevron/><span className="chat-sr">{project.name} 작업 대화 접기/펼치기</span></button>
      <button type="button" className="chat-project-name" title="프로젝트 본 대화 열기" onClick={()=>onOpen(project.orchestratorSessionId)}>{project.name}</button>
      <span className="chat-project-status">
       {active.has(project.id)&&<i className="chat-state-dot" data-tone="live" role="img" aria-label="작업 중이거나 답을 기다리는 대화 있음"/>}
       <span className="chat-project-count">{list.length}<span className="chat-sr">개 대화</span></span>
      </span>
      <button className="chat-project-add" type="button" aria-label={`${project.name} 폴더 올리기`} title="이 프로젝트에 폴더 올리기" onClick={()=>setUploadTo(project)}><svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 10V2.5M5 5.5l3-3 3 3M2.5 10v3.5h11V10"/></svg></button>
      <button className="chat-project-add" type="button" aria-label={`${project.name} 새 대화`} title="이 프로젝트에서 새 대화" disabled={starting!==null} aria-busy={starting===project.id||undefined}
       onClick={()=>{fold(project.id,true);onStart(project);}}>＋</button>
     </div>
     {open&&<ProjectGit projectId={project.id} name={project.name}/>}
     {startError?.projectId===project.id&&<p className="chat-project-start-error session-menu-error" role="alert">{startError.message}</p>}
     <ul id={listId} hidden={!open} className="chat-project-sessions" aria-label={`${project.name} 대화`}>
      {open&&!list.length&&<li className="chat-project-empty">작업 대화가 없습니다. ＋를 눌러 새 작업을 시작하세요.</li>}
      {open&&list.slice(0,limit).map(item=>renderRow(item))}
      {open&&list.length>limit&&<li><button className="chat-project-more" type="button" aria-label={`${project.name} 더 보기`} onClick={()=>setLimits(before=>({...before,[project.id]:limit+step}))}>더 보기</button></li>}
     </ul>
    </li>;
   })}</ul></li>)}
  </ul>
  {uploadTo&&<UploadToProjectDialog project={uploadTo} onClose={()=>setUploadTo(null)}/>}
 </section></li>;
}

/** The top layer stays above a narrow chat sheet and traps keyboard focus. */
function ProjectDialog({title,onClose,busy,children}:{title:string;onClose:()=>void;busy:boolean;children:ReactNode}){
 const ref=useRef<HTMLDialogElement>(null),heading=useId();
 useEffect(()=>{const dialog=ref.current;dialog?.showModal();dialog?.querySelector<HTMLElement>('input:not([type=file]),select,.folder-ways button')?.focus();return ()=>dialog?.close();},[]);
 return <dialog ref={ref} className="session-dialog chat-project-dialog" aria-labelledby={heading} onCancel={event=>{event.preventDefault();if(!busy)onClose();}}>
  <header><strong id={heading}>{title}</strong><button type="button" disabled={busy} aria-label="닫기" onClick={onClose}>×</button></header>
  <div className="session-dialog-body">{children}</div>
 </dialog>;
}

/** Creates a project in AgentOS's workspace without asking for a folder. */
export function NewProjectDialog({item,onClose,onCreated}:{item?:NativeSessionSummary|undefined;onClose:()=>void;onCreated:()=>void}){
 const [name,setName]=useState(()=>item?.title.slice(0,projectLimits.nameMax)??''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const submit=async(event:FormEvent)=>{
  event.preventDefault();if(busy||!name.trim())return;
  setError('');setBusy(true);
  try{
   await api(item?'/api/projects/session/'+encodeURIComponent(item.id):'/api/projects',{name:name.trim()});
   onCreated();
  }catch(reason){setError(messageOf(reason));}finally{setBusy(false);}
 };
 return <ProjectDialog title={item?'이 대화로 프로젝트 만들기':'새 프로젝트'} onClose={onClose} busy={busy}>
  <form onSubmit={event=>void submit(event)}>
   <label>이름<input required maxLength={projectLimits.nameMax} readOnly={busy} value={name} onChange={event=>setName(event.target.value)}/></label>
   <p className="session-dialog-note">AgentOS가 작업 폴더를 자동으로 만듭니다.{item&&' 이 대화는 새 프로젝트에 표시되며, 기존 기록과 실행 경로는 그대로 유지됩니다.'}</p>
   {error&&<p className="session-menu-error" role="alert">{error}</p>}
   <div className="session-dialog-actions"><button type="submit" disabled={busy||!name.trim()}>{busy?'만드는 중…':'만들기'}</button></div>
  </form>
 </ProjectDialog>;
}

export function RemoteProjectDialog({onClose,onOpen}:{onClose:()=>void;onOpen:OpenProject}){
 return <ProjectDialog title="저장소에서 시작하기" onClose={onClose} busy={false}><RemoteGitOpen onBack={onClose} onClose={onClose} onOpen={onOpen}/></ProjectDialog>;
}

/** Sends a folder of this computer into a project's work folder, as a folder of the same name. */
function UploadToProjectDialog({project,onClose}:{project:ChatProject;onClose:()=>void}){
 const [picked,setPicked]=useState<PickedFolder|null>(null),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');
 return <ProjectDialog title={project.name+'에 폴더 올리기'} onClose={onClose} busy={busy}>
  {picked?<FolderUpload picked={picked} name={picked.name} projectId={project.id} action="올리기" onBusy={setBusy} onBack={text=>{setPicked(null);setNotice(text??'');}}
    onDone={result=>{setPicked(null);setNotice('파일 '+result.written.toLocaleString('ko-KR')+'개를 올렸습니다.'+(result.replaced?' 그중 '+result.replaced+'개는 기존 파일을 바꿨습니다.':'')+(result.skipped?' 이미 있던 '+result.skipped+'개는 그대로 두었습니다.':'')+' 위치: '+result.path);}}/>
   :<>
    <p className="session-dialog-note">고른 폴더가 프로젝트의 작업 폴더 안에 같은 이름으로 들어갑니다. 다 올라간 뒤에 한꺼번에 나타납니다.</p>
    {notice&&<p role="status">{notice}</p>}
    {error&&<p className="session-menu-error" role="alert">{error}</p>}
    <div className="folder-ways"><PickFolderButton onPicked={folder=>{setPicked(folder);setNotice('');setError('');}} onEmpty={()=>setError('고른 폴더에 파일이 없습니다.')}/></div>
   </>}
 </ProjectDialog>;
}

export const moveChatProject=(sessionId:string,projectId:string|null)=>api('/api/projects/sidebar/sessions/'+encodeURIComponent(sessionId),{projectId},'PUT');
export function MoveProjectDialog({item,projects,current,suggested,onClose,onMoved}:{item:NativeSessionSummary;projects:ChatProject[];current:string|undefined;
 suggested:string|undefined;onClose:()=>void;onMoved:()=>void}){
 const select=useId(),[projectId,setProjectId]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 async function submit(event:FormEvent){
  event.preventDefault();if(!projectId)return;setError('');setBusy(true);
  try{await moveChatProject(item.id,projectId);onMoved();}catch(reason){setError(messageOf(reason));}finally{setBusy(false);}
 }
 return <ProjectDialog title="프로젝트로 옮기기" onClose={onClose} busy={busy}>
  <form onSubmit={event=>void submit(event)}>
   <div className="chat-project-field"><label htmlFor={select}>프로젝트</label><select id={select} required value={projectId} onChange={event=>setProjectId(event.target.value)}>
    <option value="">프로젝트 선택</option>
    {projects.filter(project=>project.id!==current).map(project=><option key={project.id} value={project.id}>{project.name}{project.id===suggested?' (작업 폴더)':''}</option>)}
   </select></div>
   {error&&<p className="session-menu-error" role="alert">{error}</p>}
   <div className="session-dialog-actions"><button type="submit" disabled={busy||!projectId}>{busy?'옮기는 중…':'옮기기'}</button></div>
  </form>
 </ProjectDialog>;
}
