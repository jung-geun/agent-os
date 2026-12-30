import {useEffect,useId,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {RemoteGitProject,RemoteGitRequestDraft,RemoteGitRequestResult} from '@agent-os/contracts/remote-git-workspace';
import {ApiError,api,noAutoRetry} from './api.ts';
import {RemoteGitOpen} from './remote-git-open.tsx';
import {messageOf} from './agent-chat-settings.tsx';
import './agent-chat-session-menu.css';
import './remote-git.css';

/*
 * A project's git line (apps/control/src/remote-git-routes.ts, docs/git-sources.md): the branch of its folder, the files changed and not
 * committed, and "PR 만들기" ("MR" on GitLab) where it was cloned from a registered host. Shown in the chat's project list and on the
 * card of the 프로젝트 app, including a connection action for plain folders. The request is made only by the button in the dialog, with the
 * title and text the owner read there.
 */
type Git=NonNullable<RemoteGitProject['git']>;
const base=(projectId:string)=>'/api/projects/'+encodeURIComponent(projectId)+'/git';
export function ProjectGit({projectId,name}:{projectId:string;name:string}){
 const [open,setOpen]=useState(false),button=useRef<HTMLButtonElement>(null),wasOpen=useRef(false);
 // Back to the button once the dialog is gone: while it is open the page behind it takes no focus.
 useEffect(()=>{if(wasOpen.current&&!open)button.current?.focus();wasOpen.current=open;},[open]);
 const [edit,setEdit]=useState(false),[notice,setNotice]=useState(''),editButton=useRef<HTMLButtonElement>(null),wasEditing=useRef(false),cache=useQueryClient();
 useEffect(()=>{if(wasEditing.current&&!edit)editButton.current?.focus();wasEditing.current=edit;},[edit]);
 const query=useQuery({queryKey:['projects',projectId,'git'],queryFn:async()=>RemoteGitProject.parse(await api(base(projectId))),...noAutoRetry,refetchInterval:60_000,refetchIntervalInBackground:false,staleTime:15_000});
 const git=query.data?.git,connection=query.data?.connection;
 if(!query.data)return query.error?<p className="session-menu-error" role="alert">{messageOf(query.error)}</p>:null;
 const word=git?.remote?.provider==='gitlab'?'MR':'PR';
 return <div className="project-git">
  <span className="project-git-repository" title={connection?connection.host+'/'+connection.repository:query.data.workDir}>{connection?connection.repository:git?'로컬 저장소':'저장소 미연결'}</span>
  <button ref={editButton} type="button" className="project-git-send" aria-label={name+(connection?' 저장소 변경':' 저장소 연결')} onClick={()=>{setNotice('');setEdit(true);}}>{connection?'저장소 변경':'저장소 연결'}</button>
  {git&&<><span className="project-git-branch" title={git.branch??undefined}><span aria-hidden="true">⑂ </span><span className="remote-git-sr">브랜치 </span>{git.branch??'브랜치 없음'}</span>
  {git.changed!==null&&<span className="project-git-changed">{git.changed?'변경 '+git.changed+'개':'변경 없음'}</span>}
  {git.remote&&<button ref={button} type="button" className="project-git-send" aria-label={name+' '+word+' 만들기'} onClick={()=>setOpen(true)}>{word} 만들기</button>}
  {open&&git.remote&&<RequestDialog projectId={projectId} git={git} repository={git.remote.repository} word={word} onClose={()=>setOpen(false)}/>}</>}
  {notice&&<span role="status" className="session-dialog-note">{notice}</span>}
  {edit&&<Dialog title={name+' · 저장소 설정'} busy={false} onClose={()=>setEdit(false)}>
   {connection&&<p>현재 저장소: {connection.host}/{connection.repository}{connection.source?' · Git 소스 '+(connection.sourceName??connection.source):''}</p>}
   {query.data.workDir&&<p className="session-dialog-note">현재 작업 폴더: {query.data.workDir}</p>}
   <RemoteGitOpen targetProjectId={projectId} onBack={()=>setEdit(false)} onClose={()=>setEdit(false)} onOpen={(_,message)=>{
    setNotice(message);setEdit(false);void cache.invalidateQueries({queryKey:['projects']});
   }}/>
  </Dialog>}
 </div>;
}

function Dialog({title,busy,onClose,children}:{title:string;busy:boolean;onClose:()=>void;children:ReactNode}){
 const ref=useRef<HTMLDialogElement>(null),heading=useId();
 useEffect(()=>{const dialog=ref.current;dialog?.showModal();return ()=>dialog?.close();},[]);
 return <dialog ref={ref} className="session-dialog remote-git-dialog" aria-labelledby={heading} onCancel={event=>{event.preventDefault();if(!busy)onClose();}}>
  <header><strong id={heading}>{title}</strong><button type="button" disabled={busy} aria-label="닫기" onClick={onClose}>×</button></header>
  <div className="session-dialog-body"><div className="remote-git">{children}</div></div>
 </dialog>;
}

function RequestDialog({projectId,git,repository,word,onClose}:{projectId:string;git:Git;repository:string;word:string;onClose:()=>void}){
 // The list is read again behind the dialog: what the owner chose stays.
 const [branches]=useState(git.branches),[branch,setBranch]=useState(branches[0]??''),[busy,setBusy]=useState(false),[made,setMade]=useState<RemoteGitRequestResult|null>(null),path=base(projectId)+'/request';
 const draft=useQuery({queryKey:['project-request',projectId,branch],enabled:branch!=='',queryFn:async()=>RemoteGitRequestDraft.parse(await api(path+'?'+new URLSearchParams({branch}))),...noAutoRetry,staleTime:0,gcTime:0});
 return <Dialog title={word+' 만들기'} busy={busy} onClose={onClose}>
  {made?<>
   <p role="status">{made.created?word+'을 만들었습니다.':'열려 있던 '+word+'에 새 커밋을 올렸습니다.'}</p>
   <p><a href={made.url} target="_blank" rel="noopener noreferrer">{word} #{made.number} 열기 ↗</a></p>
   <div className="session-dialog-actions"><button type="button" autoFocus onClick={onClose}>닫기</button></div>
  </>:!branches.length?<p>{git.protected?'지금 브랜치 '+git.branch+'은(는) 보호 브랜치라 올리지 않습니다. ':''}작업 브랜치를 만들어 커밋하면 {word}을 만들 수 있습니다.</p>
  :<>
   <strong className="remote-git-name">{repository}</strong>
   <label>보낼 브랜치<select value={branch} disabled={busy} onChange={event=>setBranch(event.target.value)}>{branches.map(item=><option key={item} value={item}>{item}</option>)}</select></label>
   {draft.data?<RequestForm key={branch} draft={draft.data} word={word} path={path} onBusy={setBusy} onMade={setMade} refresh={()=>void draft.refetch()}/>
   :draft.error?<><p className="session-menu-error" role="alert">{messageOf(draft.error)}</p><div className="session-dialog-actions"><button type="button" disabled={draft.isFetching} onClick={()=>void draft.refetch()}>다시 확인</button></div></>
   :<p role="status">확인하는 중…</p>}
  </>}
 </Dialog>;
}

function RequestForm({draft,word,path,onBusy,onMade,refresh}:{draft:RemoteGitRequestDraft;word:string;path:string;onBusy:(busy:boolean)=>void;onMade:(made:RemoteGitRequestResult)=>void;refresh:()=>void}){
 const cache=useQueryClient(),[target,setTarget]=useState(draft.base),[title,setTitle]=useState(draft.title),[body,setBody]=useState(draft.body),{existing}=draft;
 const send=useMutation({
  mutationFn:async()=>RemoteGitRequestResult.parse(await api(path,{repository:draft.repository,branch:draft.branch,head:draft.head,base:target.trim(),title:title.trim(),body})),
  onMutate:()=>onBusy(true),onSettled:()=>onBusy(false),
  onSuccess:made=>{void cache.invalidateQueries({queryKey:['projects']});onMade(made);},
  // The branch moved while the owner read: its new commit is loaded, and what was typed stays.
  onError:error=>{if(error instanceof ApiError&&error.code==='branch_moved')refresh();},
 });
 const busy=send.isPending;
 function submit(event:FormEvent){event.preventDefault();if(!busy)send.mutate();}
 return <form onSubmit={submit}>
  <label>받을 브랜치<input required maxLength={200} autoComplete="off" spellCheck={false} readOnly={existing!==null} disabled={busy} value={target} onChange={event=>setTarget(event.target.value)}/></label>
  {existing?<p>이미 열린 <a href={existing.url} target="_blank" rel="noopener noreferrer">{word} #{existing.number}</a>에 새 커밋만 더합니다.</p>:<>
   <label>제목<input required maxLength={250} disabled={busy} value={title} onChange={event=>setTitle(event.target.value)}/></label>
   <label>내용<textarea rows={6} maxLength={20_000} disabled={busy} value={body} onChange={event=>setBody(event.target.value)}/></label>
  </>}
  <p className="session-dialog-note">{draft.commits===null?'':'새 커밋 '+draft.commits+(draft.commits>=200?'개 이상. ':'개. ')}{draft.changed?'커밋하지 않은 변경 '+draft.changed+'개는 빠집니다. ':''}병합은 하지 않습니다.</p>
  {send.error&&<p className="session-menu-error" role="alert">{messageOf(send.error)}</p>}
  <div className="session-dialog-actions"><button type="submit" disabled={busy||!target.trim()||(!existing&&!title.trim())}>{busy?'보내는 중…':existing?'커밋 올리기':word+' 만들기'}</button></div>
 </form>;
}
