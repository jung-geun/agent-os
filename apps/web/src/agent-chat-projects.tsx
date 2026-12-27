import {groupProjects} from './project-groups.ts';
import {useEffect,useId,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {WorkspaceResolution,type ProjectSidebar} from '@agent-os/contracts/workspace-projects';
import type {NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';
import {FoldChevron} from './agent-chat-sidebar-icons.tsx';
import {FolderPicker} from './folder-picker.tsx';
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

export function ProjectSection({projects,members,active,renderRow,onNew,onStart,starting,startError}:{startError:{projectId:string;message:string}|null;projects:ChatProject[];
 members:ReadonlyMap<string,NativeSessionSummary[]>;active:ReadonlySet<string>;renderRow:(item:NativeSessionSummary,orchestrator?:boolean)=>ReactNode;
 onNew:()=>void;onStart:(project:ChatProject)=>void;starting:string|null}){
 const heading=useId(),[folded,setFolded]=useState(readFolded),[limits,setLimits]=useState<Record<string,number>>({}),[uploadTo,setUploadTo]=useState<ChatProject|null>(null);
 const fold=(id:string,open:boolean)=>setFolded(before=>{
  if(open===!before.has(id))return before;
  const next=new Set(before);if(open)next.delete(id);else next.add(id);
  try{localStorage.setItem(foldKey,JSON.stringify([...next]));}catch{/* Keep the fold for this view. */}
  return next;
 });
 return <li className="chat-projects"><section aria-labelledby={heading}>
  <header><h3 id={heading}>프로젝트</h3><button type="button" className="chat-project-new" onClick={onNew}>＋ 새 프로젝트</button></header>
  <ul className="chat-project-list">
   {groupProjects(projects).map(group=><li className="chat-project-category" key={group.key}>
    {group.label&&<h4 title={group.label}>{group.label}</h4>}
    <ul className="chat-project-list" aria-label={group.label??undefined}>{group.projects.map(project=>{
    const list=members.get(project.id)??[],open=!folded.has(project.id),limit=limits[project.id]??step,listId=heading+'-'+project.id;
    return <li className="chat-project" key={project.id}>
     <div className="chat-project-head">
      <button className="chat-project-fold" type="button" aria-expanded={open} aria-controls={listId} onClick={()=>fold(project.id,!open)}
       onKeyDown={event=>{if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();fold(project.id,event.key==='ArrowRight');}}}>
       <FoldChevron/><span className="chat-project-name" title={project.name}>{project.name}</span>
       {active.has(project.id)&&<i className="chat-state-dot" data-tone="live" role="img" aria-label="작업 중이거나 답을 기다리는 대화 있음"/>}
       <span className="chat-project-count">{list.length}<span className="chat-sr">개 대화</span></span>
      </button>
      <button className="chat-project-add" type="button" aria-label={`${project.name} 폴더 올리기`} title="이 프로젝트에 폴더 올리기" onClick={()=>setUploadTo(project)}><svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 10V2.5M5 5.5l3-3 3 3M2.5 10v3.5h11V10"/></svg></button>
      <button className="chat-project-add" type="button" aria-label={`${project.name} 새 대화`} title="이 프로젝트에서 새 대화" disabled={starting!==null} aria-busy={starting===project.id||undefined}
       onClick={()=>{fold(project.id,true);onStart(project);}}>＋</button>
     </div>
     {open&&<ProjectGit projectId={project.id} name={project.name}/>}
     {startError?.projectId===project.id&&<p className="chat-project-start-error session-menu-error" role="alert">{startError.message}</p>}
     <ul id={listId} hidden={!open} className="chat-project-sessions" aria-label={`${project.name} 대화`}>
      {open&&list.slice(0,limit).map(item=>renderRow(item,item.id===project.orchestratorSessionId))}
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

/** A folder already on the AgentOS computer (typed or chosen), or one sent from this computer, becomes a project. */
export function NewProjectDialog({onClose,onCreated,onOpen}:{onClose:()=>void;onCreated:(notice:string)=>void;onOpen:OpenProject}){
 const [remote,setRemote]=useState(false);
 const [name,setName]=useState(''),[cwd,setCwd]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [choosing,setChoosing]=useState(false),[picked,setPicked]=useState<PickedFolder|null>(null);
 const nameAfter=(folder:string)=>setName(before=>before.trim()?before:folder.slice(0,80));
 async function create(folder:string){
  setError('');setNotice('');setBusy(true);
  try{
   const result=WorkspaceResolution.parse(await api('/api/projects/sidebar/resolve',{name:name.trim(),cwd:folder}));
   if(result.state==='bound')onCreated(result.created?'':'이미 연결된 프로젝트를 사용합니다.');
   else if(result.state==='ambiguous')setError('이 폴더를 쓰는 프로젝트가 여러 개 있습니다.');
   else if(result.state==='neutral')setError(result.reason==='disabled'?'프로젝트 기능이 꺼져 있습니다.':'이 폴더는 프로젝트에 사용할 수 없습니다.');
   else setError('이 폴더를 프로젝트에 연결하지 못했습니다.');
  }catch(reason){setError(messageOf(reason));}finally{setBusy(false);}
 }
 if(choosing)return <ProjectDialog key="choose" title="폴더 고르기" onClose={()=>setChoosing(false)} busy={false}>
  <FolderPicker start={cwd.trim()} onBack={()=>setChoosing(false)} onPick={path=>{setCwd(path);nameAfter(path.split('/').at(-1)??'');setChoosing(false);setError('');}}/>
 </ProjectDialog>;
 if(remote)return <ProjectDialog title="GitHub·GitLab에서 열기" onClose={onClose} busy={false}><RemoteGitOpen onBack={()=>setRemote(false)} onClose={onClose} onOpen={onOpen}/></ProjectDialog>;
 return <ProjectDialog title="새 프로젝트" onClose={onClose} busy={busy}>
  {!picked&&<button type="button" className="remote-git-entry" disabled={busy} onClick={()=>setRemote(true)}>GitHub·GitLab에서 열기</button>}
  <form onSubmit={event=>{event.preventDefault();if(!picked&&!busy)void create(cwd.trim());}}>
   <label>이름<input required maxLength={80} readOnly={busy} value={name} onChange={event=>setName(event.target.value)}/></label>
   {picked?<FolderUpload picked={picked} name={name.trim()} action="올리고 만들기" onBusy={setBusy} onBack={text=>{setPicked(null);setNotice(text??'');}}
     onDone={result=>{setPicked(null);setCwd(result.path);void create(result.path);}}/>
    :<>
     <label>작업 폴더<input required maxLength={4096} placeholder="예: ~/code/my-project" value={cwd} onChange={event=>setCwd(event.target.value)}/></label>
     <div className="folder-ways"><button type="button" disabled={busy} onClick={()=>setChoosing(true)}>폴더 고르기</button>
      <PickFolderButton disabled={busy} onPicked={folder=>{setPicked(folder);nameAfter(folder.name);setError('');setNotice('');}} onEmpty={()=>setError('고른 폴더에 파일이 없습니다.')}/></div>
     <p className="session-dialog-note">AgentOS 컴퓨터의 폴더를 고르거나 입력하세요. 지금 쓰는 컴퓨터의 폴더는 올리면 됩니다.</p>
     {notice&&<p role="status">{notice}</p>}
     {error&&<p className="session-menu-error" role="alert">{error}</p>}
     <div className="session-dialog-actions"><button type="submit" disabled={busy||!name.trim()||!cwd.trim()}>{busy?'확인 중…':'만들기'}</button></div>
    </>}
  </form>
 </ProjectDialog>;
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
