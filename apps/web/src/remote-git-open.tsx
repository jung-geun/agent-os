import {lazy,Suspense,useEffect,useId,useRef,useState,type FormEvent} from 'react';
import {useInfiniteQuery,useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {RemoteGitBranchList,RemoteGitClone,RemoteGitRepositoryList,RemoteGitSources,remoteGitRepositoryFrom,type RemoteGitProjectRef,type RemoteGitRepository} from '@agent-os/contracts/remote-git-workspace';
import {api,ApiError,noAutoRetry} from './api.ts';
import {SettingsLink} from './agent-chat-panel.tsx';
import {messageOf} from './agent-chat-settings.tsx';
import type {RemoteGitFix} from './remote-git-login.tsx';
import './git-sources.css';
import './remote-git.css';

/*
 * 새 프로젝트 › "GitHub·GitLab에서 열기" (apps/control/src/remote-git-routes.ts, docs/git-sources.md): a registered host, one of the
 * repositories the owner allowed, a branch, then the clone. An SSH key cannot list repositories, so there the owner types one. What
 * cannot be used (no source, an ended sign-in, a refused token) is mended in this dialog and comes back to the list. Closing the dialog does not stop a clone: opened again, it shows it.
 */
const RemoteGitLogin=lazy(()=>import('./remote-git-login.tsx'));
const root='/api/git-workspaces/',key='git-workspaces';
const phases:Record<RemoteGitClone['phase'],string>={check:'이미 받은 저장소인지 확인하는 중',receive:'저장소를 받는 중',files:'파일을 쓰는 중',link:'프로젝트에 저장소를 연결하는 중'};
/** The value once typing has paused. */
function useSettled(value:string){
 const [settled,setSettled]=useState(value);
 useEffect(()=>{const timer=setTimeout(()=>setSettled(value.trim()),300);return ()=>clearTimeout(timer);},[value]);
 return settled;
}
const address=(path:string,values:Record<string,string|number>)=>root+path+'?'+new URLSearchParams(Object.entries(values).filter(([,value])=>value!=='').map(([name,value])=>[name,String(value)]));
export type OpenProject=(project:RemoteGitProjectRef,notice:string)=>void;
const openedNotice=(name:string)=>'이미 연 저장소입니다. 프로젝트 "'+name+'"를 엽니다.';

export function RemoteGitOpen({onBack,onClose,onOpen,targetProjectId}:{onBack:()=>void;onClose:()=>void;onOpen:OpenProject;targetProjectId?:string}){
 const sources=useQuery({queryKey:[key,'sources',targetProjectId],queryFn:async()=>RemoteGitSources.parse(await api(targetProjectId?address('sources',{projectId:targetProjectId}):root+'sources')),...noAutoRetry,gcTime:0});
 const [picked,setPicked]=useState<string|null>(null),[repository,setRepository]=useState<RemoteGitRepository|null>(null),[clone,setClone]=useState<string|null>(null),[error,setError]=useState('');
 const [login,setLogin]=useState<RemoteGitFix|null>(null),[notice,setNotice]=useState(''),[typed,setTyped]=useState(''),cache=useQueryClient();
 const list=sources.data?.sources??[],source=list.find(item=>item.id===picked)??list.find(item=>!item.problem&&item.access==='list')??list.find(item=>!item.problem)??list[0];
 const running=clone??sources.data?.running?.id??null,box=useRef<HTMLDivElement>(null),step=running?'clone':login?'login':repository?'branch':sources.data?'list':'load';
 // Each step replaces the last one: the keyboard goes on from its first control.
 useEffect(()=>{box.current?.querySelector<HTMLElement>('[data-first]')?.focus();},[step]);
 const ended=(message:string)=>{setError(message);void sources.refetch().finally(()=>setClone(null));};
 const fix=(way:RemoteGitFix['way'])=>{setError('');setNotice('');setLogin({way,source:source?.id??null});};
 const mended=(id:string|null)=>{
  if(id){cache.removeQueries({queryKey:[key,'repositories']});void sources.refetch();setPicked(id);setNotice('연결했습니다. 열 저장소를 고르세요.');}
  setLogin(null);
 };
 if(running)return <div className="remote-git" ref={box}><Progress key={running} id={running} onOpen={onOpen} onEnd={ended}/></div>;
 if(login)return <div className="remote-git-login gts" ref={box}>
  <button type="button" className="remote-git-link" data-first onClick={()=>setLogin(null)}>← 저장소 목록</button>
  <Suspense fallback={<p role="status">불러오는 중…</p>}><RemoteGitLogin fix={login} onDone={mended}/></Suspense>
  <Settings onClose={onClose}/>
 </div>;
 if(repository&&source)return <div className="remote-git" ref={box}>
  <Branch targetProjectId={targetProjectId} source={source.id} repository={repository} error={error} onBack={()=>{setRepository(null);setError('');}} onOpen={onOpen} onStarted={id=>{setError('');setClone(id);}}/>
 </div>;
 return <div className="remote-git" ref={box}>
  <button type="button" className="remote-git-link" data-first={step==='load'||!source||undefined} onClick={onBack}>{targetProjectId?'← 돌아가기':'← 폴더로 만들기'}</button>
  {sources.error?<p className="session-menu-error" role="alert">{messageOf(sources.error)}</p>:!sources.data?<p role="status">불러오는 중…</p>
  :!source?<><p>등록한 GitHub·GitLab이 없습니다. 로그인하면 저장소 목록이 여기에 나옵니다.</p><Mend onFix={fix} fixes={['new']}/><Settings onClose={onClose}/></>
  :<>
   {error&&<p className="session-menu-error" role="alert">{error}</p>}
   {notice&&<p role="status">{notice}</p>}
   {!targetProjectId&&!!sources.data.recent?.length&&<div><strong>최근 프로젝트 저장소</strong><ul className="remote-git-list" aria-label="최근 프로젝트 저장소">{sources.data.recent.map(item=><li key={item.project.id}><button type="button" onClick={()=>onOpen(item.project,openedNotice(item.project.name))}>
    <span className="remote-git-path">{item.repository}</span><small>{item.project.name}</small>
   </button></li>)}</ul></div>}
   <label>호스트<select data-first={list.length>1||undefined} value={source.id} onChange={event=>{setError('');setNotice('');setTyped('');setPicked(event.target.value);}}>
    {list.map(item=><option key={item.id} value={item.id}>{item.name} · {new URL(item.host).host}{item.access==='address'&&' · SSH 키'}</option>)}
   </select></label>
   {source.problem?<><p className="session-menu-error" role="alert">{source.problem}</p><Mend onFix={fix} fixes={[...source.fix==='login'?['again' as const]:source.fix==='host-key'?['host-key' as const]:[],...source.access==='address'?['new' as const]:[]]}/></>
   :source.access==='address'?<Address key={source.id} source={source} first={list.length===1} typed={typed} onType={setTyped} onPick={item=>{setError('');setNotice('');setRepository(item);}} onFix={fix}/>
   :<Repositories key={source.id} source={source.id} first={list.length===1} onPick={item=>{setError('');setNotice('');setRepository(item);}} onFix={fix}/>}
   <Settings onClose={onClose}/>
  </>}
 </div>;
}

const fixLabels:Record<RemoteGitFix['way'],string>={new:'GitHub·GitLab 로그인',again:'다시 로그인 · 토큰 교체','host-key':'호스트 키 확인'};
type OnFix=(way:RemoteGitFix['way'])=>void;
const Mend=({fixes,onFix}:{fixes:readonly RemoteGitFix['way'][];onFix:OnFix})=>fixes.length?<div className="session-dialog-actions remote-git-mend">{fixes.map(way=><button key={way} type="button" onClick={()=>onFix(way)}>{fixLabels[way]}</button>)}</div>:null;
const Settings=({onClose}:{onClose:()=>void})=><p className="session-dialog-note" onClick={event=>{if((event.target as HTMLElement).closest('a'))onClose();}}><SettingsLink path="/agent-settings/git-sources">설정 › Git 소스 ↗</SettingsLink></p>;

/** An SSH key reads git only: the repository is typed, its branches come next. */
function Address({source,first,typed,onType,onPick,onFix}:{source:RemoteGitSources['sources'][number];first:boolean;typed:string;onType:(value:string)=>void;onPick:(item:RemoteGitRepository)=>void;onFix:OnFix}){
 const [problem,setProblem]=useState(''),note=useId();
 function submit(event:FormEvent){
  event.preventDefault();const found=remoteGitRepositoryFrom(source,typed);
  if('problem' in found)setProblem(found.problem);else onPick({path:found.repository,defaultBranch:null,private:false,archived:false,project:null});
 }
 return <>
  <form onSubmit={submit}>
   <label>저장소 주소<input data-first={first||undefined} maxLength={400} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-describedby={note} placeholder="owner/repo 또는 저장소 URL" value={typed} onChange={event=>{setProblem('');onType(event.target.value);}}/></label>
   <p id={note} className="session-dialog-note">{source.scopes.length?'허용한 저장소: '+source.scopes.join(', '):'이 SSH 키로 받을 수 있는 저장소를 적습니다.'}</p>
   {problem&&<p className="session-menu-error" role="alert">{problem}</p>}
   <div className="session-dialog-actions"><button type="submit" disabled={!typed.trim()}>브랜치 고르기</button></div>
  </form>
  <p className="session-dialog-note">SSH 키로는 저장소 목록을 볼 수 없습니다. 로그인하면 목록에서 고를 수 있습니다.</p>
  <Mend onFix={onFix} fixes={['new']}/>
 </>;
}

function Repositories({source,first,onPick,onFix}:{source:string;first:boolean;onPick:(item:RemoteGitRepository)=>void;onFix:OnFix}){
 const [typed,setTyped]=useState(''),search=useSettled(typed);
 const found=useInfiniteQuery({queryKey:[key,'repositories',source,search],initialPageParam:1,
  queryFn:async({pageParam})=>RemoteGitRepositoryList.parse(await api(address('repositories',{source,query:search,page:pageParam}))),
  getNextPageParam:last=>last.nextPage,...noAutoRetry,staleTime:30_000});
 const items=[...new Map(found.data?.pages.flatMap(page=>page.items).map(item=>[item.path,item])).values()];
 return <>
  <label>저장소 검색<input data-first={first||undefined} type="search" maxLength={100} autoComplete="off" spellCheck={false} placeholder="이름 또는 owner/repo" value={typed} onChange={event=>setTyped(event.target.value)}/></label>
  {found.isPending?<p role="status">저장소를 찾는 중…</p>:<>
   {found.error&&<p className="session-menu-error" role="alert">{messageOf(found.error)}</p>}
   {found.error instanceof ApiError&&['auth_failed','permission_denied'].includes(found.error.code)&&<Mend onFix={onFix} fixes={['again']}/>}
   {!items.length&&!found.error&&<p role="status" className="session-dialog-note">{found.hasNextPage?'아직 찾지 못했습니다. 더 찾아볼 수 있습니다.':'허용한 저장소 가운데 맞는 것이 없습니다.'}</p>}
   {!search&&items.length>0&&<strong>최근 업데이트된 저장소</strong>}
   <ul className="remote-git-list" aria-label="저장소">{items.map(item=><li key={item.path}><button type="button" onClick={()=>onPick(item)}>
    <span className="remote-git-path">{item.path}</span>
    <small>{[item.project&&'프로젝트 있음',item.private&&'비공개',item.archived&&'보관됨'].filter(Boolean).join(' · ')}</small>
   </button></li>)}</ul>
   {found.hasNextPage&&<button type="button" className="remote-git-link" disabled={found.isFetchingNextPage} onClick={()=>void found.fetchNextPage()}>{found.isFetchingNextPage?'찾는 중…':'더 보기'}</button>}
  </>}
 </>;
}

function Branch({source,repository,error,onBack,onOpen,onStarted,targetProjectId}:{targetProjectId?:string;source:string;repository:RemoteGitRepository;error:string;onBack:()=>void;onOpen:OpenProject;onStarted:(id:string)=>void}){
 const [typed,setTyped]=useState(''),search=useSettled(typed),[chosen,setChosen]=useState<string|null>(null),[full,setFull]=useState(false),note=useId(),project=targetProjectId?null:repository.project;
 const [confirmed,setConfirmed]=useState(false);
 const found=useInfiniteQuery({queryKey:[key,'branches',source,repository.path,search],initialPageParam:1,enabled:!project,
  queryFn:async({pageParam})=>RemoteGitBranchList.parse(await api(address('branches',{source,repository:repository.path,query:search,page:pageParam}))),
  getNextPageParam:last=>last.nextPage,...noAutoRetry,staleTime:30_000});
 const items=[...new Set(found.data?.pages.flatMap(page=>page.items.map(item=>item.name)))],branch=chosen!==null&&items.includes(chosen)?chosen:items[0];
 const start=useMutation({mutationFn:async()=>RemoteGitClone.parse(await api(root+'clones',{source,repository:repository.path,branch,full,...targetProjectId?{targetProjectId,...confirmed?{confirmKeepFolder:true}:{}}:{}})),onSuccess:job=>onStarted(job.id)});
 const problem=start.error?messageOf(start.error):found.error?messageOf(found.error):error;
 function submit(event:FormEvent){
  event.preventDefault();
  if(project)onOpen(project,openedNotice(project.name));else if(branch&&!start.isPending&&(!targetProjectId||confirmed))start.mutate();
 }
 return <form onSubmit={submit}>
  <button type="button" className="remote-git-link" disabled={start.isPending} onClick={onBack}>← 저장소 목록</button>
  <strong className="remote-git-name">{repository.path}</strong>
  {project?<p>프로젝트 "{project.name}"에서 이미 쓰는 저장소입니다.</p>:<>
   {(found.hasNextPage||search||typed)&&<label>브랜치 검색<input type="search" maxLength={100} autoComplete="off" spellCheck={false} value={typed} onChange={event=>setTyped(event.target.value)}/></label>}
   <label>브랜치<select data-first value={branch??''} aria-busy={found.isPending||undefined} onChange={event=>setChosen(event.target.value)}>
    {!items.length&&<option value="">{found.isPending?'불러오는 중…':'브랜치가 없습니다'}</option>}
    {items.map(name=><option key={name} value={name}>{name}</option>)}
   </select></label>
   {found.hasNextPage&&<button type="button" className="remote-git-link" disabled={found.isFetchingNextPage} onClick={()=>void found.fetchNextPage()}>{found.isFetchingNextPage?'불러오는 중…':'브랜치 더 불러오기'}</button>}
   <div>
    <label className="remote-git-check"><input type="checkbox" checked={full} aria-describedby={note} onChange={event=>setFull(event.target.checked)}/>전체 기록 받기</label>
    <p id={note} className="session-dialog-note">{full?'이 브랜치의 커밋을 모두 받습니다. 큰 저장소는 오래 걸립니다.':'이 브랜치의 최신 커밋만 빠르게 받습니다.'}</p>
   </div>
  </>}
  {targetProjectId&&<>
   <p className="session-dialog-note">다른 저장소는 별도 폴더에 받습니다. 기존 파일과 대화·메신저 연결은 그대로 유지합니다. 저장소를 다시 연결해도 기존 브랜치를 강제로 전환하지 않습니다.</p>
   <label className="remote-git-check"><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>기존 폴더를 그대로 두고 이 저장소를 프로젝트 기본으로 사용</label>
  </>}
  {problem&&<p className="session-menu-error" role="alert">{problem}</p>}
  <div className="session-dialog-actions"><button type="submit" data-first={project?true:undefined} disabled={!project&&(!branch||start.isPending||!!targetProjectId&&!confirmed)}>{project?'프로젝트 열기':start.isPending?'시작하는 중…':targetProjectId?'이 저장소 연결':'받아서 열기'}</button></div>
 </form>;
}

function Progress({id,onOpen,onEnd}:{id:string;onOpen:OpenProject;onEnd:(message:string)=>void}){
 const cache=useQueryClient(),path=root+'clones/'+id,told=useRef(false);
 const job=useQuery({queryKey:[key,'clone',id],queryFn:async()=>RemoteGitClone.parse(await api(path)),refetchInterval:query=>query.state.data&&query.state.data.state!=='running'?false:700,retry:3,refetchOnWindowFocus:false,gcTime:0});
 const cancel=useMutation({mutationFn:async()=>RemoteGitClone.parse(await api(path,undefined,'DELETE')),onSuccess:view=>cache.setQueryData([key,'clone',id],view)});
 const view=job.data,lost=job.error;
 useEffect(()=>{
  if(told.current||(!lost&&(!view||view.state==='running')))return;
  told.current=true;
  void cache.invalidateQueries({queryKey:[key,'repositories']});
  void cache.invalidateQueries({queryKey:[key,'sources'],refetchType:'none'});
  if(view?.state==='done'&&view.project)onOpen(view.project,view.targetProjectId?'프로젝트 저장소를 연결했습니다.'+(view.currentBranch?' 기존 브랜치 '+view.currentBranch+'을(를) 유지했습니다.':''):view.opened==='new'?'저장소를 받아 프로젝트를 만들었습니다.':openedNotice(view.project.name)+(view.currentBranch?' 지금 브랜치는 '+view.currentBranch+'입니다.':''));
  else onEnd(view?.state==='cancelled'?'':view?.error?.message??(lost?messageOf(lost):'저장소를 받지 못했습니다.'));
 },[view,lost,cache,onOpen,onEnd]);
 const percent=view?.percent??null;
 return <>
  {view&&<strong className="remote-git-name">{view.repository}</strong>}
  <progress className="remote-git-progress" aria-label="받기 진행" max={100} {...percent===null?{}:{value:percent}}/>
  <p role="status" className="remote-git-phase">{cancel.isPending?'취소하고 받은 파일을 지우는 중…':(view?phases[view.phase]:'확인하는 중')+(percent===null?'':' '+percent+'%')}</p>
  <p className="session-dialog-note">창을 닫아도 계속 받습니다.</p>
  {cancel.error&&<p className="session-menu-error" role="alert">{messageOf(cancel.error)}</p>}
  <div className="session-dialog-actions"><button type="button" data-first disabled={cancel.isPending||view?.phase==='link'} onClick={()=>cancel.mutate()}>취소</button></div>
 </>;
}
