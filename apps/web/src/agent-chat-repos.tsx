import {useCallback,useContext,useEffect,useId,useState,useSyncExternalStore,type KeyboardEvent} from 'react';
import {QueryClientContext,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import {ChangeFiles} from './agent-chat-change-files.tsx';
import {DiffBlock} from './agent-chat-changes.tsx';
import {relativeTime} from './agent-chat-model.ts';
import {FoldChevron} from './agent-chat-sidebar-icons.tsx';
import {agentWorktree,avatarLetter,avatarTone,dirtyCount,findTree,readRepoState,Repo,repoFoldedRefreshMs,repoGroups,RepoDiff,RepoList,RepoLog,repoQueryKey,repoRefreshMs,repoStateKey,repoTotal,treeSummary,worktreeName,type RepoSectionState,type RepoTree,type RepoWorktree} from './agent-chat-repos-model.ts';
import './agent-chat-repos.css';

/*
 * 저장소: git in the chat (owner, 2026-12-20: "채팅창의 사이드바에서는 git 을 추적할 수 있는 기능을 추가해").
 *  - RepoSection: the sidebar's foldable section under the session list — computers, their repositories (letter avatar, name, branch,
 *    ↑ ahead in green, ↓ behind in red, a dot for uncommitted work) and each repository's worktrees (⑂, a link to the sub-agent's session).
 *  - RepoPanel: the side panel's 저장소 view of the row that was pressed — changed files with +/−, one file's diff, recent commits.
 * Everything is read only; the server never fetches, so ↓ is behind what the last fetch saw.
 */

const fetchRepos=async(refresh=false)=>RepoList.parse(await api('/api/native-agent/git/repos'+(refresh?'?refresh=1':'')));
/** The list, asked again every 30 s while this browser tab shows (react-query pauses the interval for a hidden tab). */
export function useRepos(intervalMs:number=repoRefreshMs){
 return useQuery({queryKey:repoQueryKey,queryFn:()=>fetchRepos(),retry:false,refetchOnWindowFocus:false,refetchInterval:intervalMs,refetchIntervalInBackground:false,staleTime:5_000});
}
/** The list as the sidebar last read it, without asking for it (sub-agent cards read their worktree's ↓ and ● from it); undefined outside a query client. */
export function useRepoSnapshot():RepoList|undefined{
 const client=useContext(QueryClientContext);
 const subscribe=useCallback((notify:()=>void)=>client?client.getQueryCache().subscribe(event=>{if(event.query.queryKey[1]==='git'&&event.query.queryKey[2]==='repos')notify();}):()=>undefined,[client]);
 return useSyncExternalStore(subscribe,()=>client?.getQueryData<RepoList>(repoQueryKey),()=>undefined);
}
/** The live state of the worktree AgentOS made for a sub-agent (commits behind its original, uncommitted files), when the list has it. */
export function useAgentWorktree(sessionId:string,dir?:string):RepoWorktree|null{
 return agentWorktree(useRepoSnapshot(),sessionId,dir);
}

function useSectionState(){
 const [state,setState]=useState<RepoSectionState>(()=>{try{return readRepoState(localStorage.getItem(repoStateKey));}catch{return readRepoState(null);}});
 const update=(change:(before:RepoSectionState)=>RepoSectionState)=>setState(before=>{const next=change(before);try{localStorage.setItem(repoStateKey,JSON.stringify(next));}catch{/* private mode: kept for this view */}return next;});
 return {state,toggle:()=>update(before=>({...before,open:!before.open})),
  /** Open (true), fold (false) or flip (undefined) a repository's worktrees. */
  fold:(id:string,open?:boolean)=>update(before=>{const folded=new Set(before.folded),want=open??folded.has(id);if(want)folded.delete(id);else folded.add(id);return {...before,folded:[...folded]};})};
}

/** A git branch glyph on the 16px grid of the session rows' symbols (a worktree is a branch checked out beside the repository). */
export function BranchIcon({size=14}:{size?:number}){
 return <svg className="chat-repo-branch-icon" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><circle cx="4.5" cy="3.5" r="1.7"/><circle cx="4.5" cy="12.5" r="1.7"/><circle cx="11.5" cy="5.5" r="1.7"/><path d="M4.5 5.2v5.600M11.5 7.2c0 3.200-7 1.800-7 3.600"/></svg>;
}
function RefreshIcon(){return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M13.200 8a5.200 5.200 0 1 1-1.600-3.750M13.400 2.600v2.900h-2.900"/></svg>;}
function RobotIcon(){return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d="M8 2v2.500M4.500 4.500h7a2 2 0 0 1 2 2V12a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2V6.500a2 2 0 0 1 2-2z"/><circle cx="6" cy="9" r="1.200" fill="currentColor" stroke="none"/><circle cx="10" cy="9" r="1.200" fill="currentColor" stroke="none"/></svg>;}

/** ↑N (green: commits ahead), ↓N (red: behind) and a dot for uncommitted work, at a row's right end. */
export function TreeMarks({tree}:{tree:RepoTree}){
 const dirty=dirtyCount(tree);
 return <span className="chat-repo-marks">
  {tree.ahead?<span className="chat-repo-ahead" role="img" aria-label={tree.ahead+'커밋 앞섬'}>↑{tree.ahead}</span>:null}
  {tree.behind?<span className="chat-repo-behind" role="img" aria-label={tree.behind+'커밋 뒤처짐'}>↓{tree.behind}</span>:null}
  {dirty?<i className="chat-repo-dirty" role="img" aria-label={'커밋하지 않은 변경 '+dirty+'개'}/>:null}
  {tree.error||'missing' in tree&&tree.missing?<span className="chat-repo-warn" role="img" aria-label={tree.error??'폴더가 없습니다'}>!</span>:null}
 </span>;
}
export function RepoAvatar({name}:{name:string}){
 return <span className="chat-repo-avatar" data-tone={avatarTone(name)} aria-hidden="true">{avatarLetter(name)}</span>;
}

/**
 * The sidebar section. Hidden while there is no repository at all. One line per repository in the session rows' shape: the left slot
 * holds the chevron that folds its worktrees, the marks stand at the right end. A worktree row is indented under its repository;
 * one that AgentOS made for a sub-agent carries a small button that opens that sub-agent's session.
 */
export function RepoSection({selectedId,onPick,onOpenSession}:{selectedId:string|null;onPick:(id:string)=>void;onOpenSession:(sessionId:string)=>void}){
 const {state,toggle,fold}=useSectionState(),base=useId(),cache=useQueryClient();
 const query=useRepos(state.open?repoRefreshMs:repoFoldedRefreshMs),[refreshing,setRefreshing]=useState(false);
 const groups=repoGroups(query.data),total=repoTotal(query.data);
 if(!total)return null;
 const refresh=async()=>{
  setRefreshing(true);
  try{cache.setQueryData(repoQueryKey,await fetchRepos(true));void cache.invalidateQueries({queryKey:['native-agent','git','detail']});}
  catch{void query.refetch();}
  finally{setRefreshing(false);}
 };
 const keys=(id:string,open:boolean)=>(event:KeyboardEvent<HTMLDivElement>)=>{
  if((event.target as HTMLElement).closest('.chat-repo-agent'))return;
  if(event.key==='ArrowRight'&&!open){event.preventDefault();fold(id,true);}
  else if(event.key==='ArrowLeft'&&open){event.preventDefault();fold(id,false);}
 };
 const busy=refreshing||query.isFetching;
 return <section className="chat-repos" aria-label="저장소" data-open={state.open}>
  <header className="chat-repos-head">
   <button type="button" className="chat-repos-toggle" aria-expanded={state.open} aria-controls={state.open?base+'-body':undefined} onClick={toggle}><FoldChevron/><span>저장소</span><span className="chat-repos-count" aria-label={total+'개'}>{total}</span></button>
   <button type="button" className="chat-repos-refresh" data-busy={busy||undefined} disabled={refreshing} aria-label="저장소 상태 새로 고침" title="새로 고침 · 30초마다 자동으로 다시 읽습니다 (원격에서 가져오지는 않습니다)" onClick={()=>void refresh()}><RefreshIcon/></button>
  </header>
  {state.open&&<div id={base+'-body'} className="chat-repos-body">
   {groups.map(group=><div key={group.host.id} className="chat-repo-group" role="group" aria-labelledby={base+'-host-'+group.host.id}>
    <h3 id={base+'-host-'+group.host.id} className="chat-repo-host" title={group.host.kind==='local'?'AgentOS가 도는 이 컴퓨터':'개발 컴퓨터 '+group.host.id}>
     <span>{group.host.label}</span>
     {!group.host.online&&<small title={group.host.error}>연결 안 됨</small>}
     {group.host.online&&group.host.loading&&!group.repos.length&&<small>읽는 중…</small>}
    </h3>
    {group.repos.length>0&&<ul className="chat-repo-list">
     {group.repos.map(repo=>{
      const open=!state.folded.includes(repo.id),trees=repo.worktrees,listId=base+'-trees-'+repo.id,summary=treeSummary(repo);
      return <li key={repo.id}>
       <div className="chat-repo-row" data-fold={trees.length?'true':undefined} onKeyDown={trees.length?keys(repo.id,open):undefined}>
        {trees.length>0&&<button type="button" className="chat-repo-fold" aria-expanded={open} aria-controls={open?listId:undefined} aria-label={`${repo.name}의 워크트리 ${trees.length}개 ${open?'접기':'펼치기'}`} title={`워크트리 ${open?'접기':'펼치기'} (←/→)`} onClick={()=>fold(repo.id)}><FoldChevron/></button>}
        <button type="button" className="chat-repo-main" aria-current={repo.id===selectedId} title={[repo.name,repo.path,summary].filter(Boolean).join(' · ')} onClick={()=>onPick(repo.id)}>
         <span className="chat-repo-lead"/>
         <RepoAvatar name={repo.name}/>
         <span className="chat-repo-name">{repo.name}</span>
         <span className="chat-repo-branch" data-detached={repo.detached||undefined}>{repo.git?repo.branch??'':'폴더 · git 아님'}</span>
         <TreeMarks tree={repo}/>
        </button>
       </div>
       {open&&trees.length>0&&<ul id={listId} className="chat-repo-trees" aria-label={repo.name+'의 워크트리'}>
        {trees.map(tree=>{
         const name=worktreeName(tree),agent=tree.agent;
         return <li key={tree.id}><div className="chat-repo-row" data-tree="true" data-agent={agent?.sessionId?'true':undefined}>
          <button type="button" className="chat-repo-main" aria-current={tree.id===selectedId} title={[name,tree.path,treeSummary(tree)].filter(Boolean).join(' · ')} onClick={()=>onPick(tree.id)}>
           <BranchIcon/>
           <span className="chat-repo-name">{name}</span>
           <span className="chat-repo-branch">{tree.copy?'복사본':tree.branch??''}</span>
           <TreeMarks tree={tree}/>
          </button>
          {agent?.sessionId&&<button type="button" className="chat-repo-agent" aria-label={'하위 에이전트 세션 열기: '+name} title={'이 워크트리에서 일한 하위 에이전트의 세션 열기'} onClick={()=>onOpenSession(agent.sessionId!)}><RobotIcon/></button>}
         </div></li>;
        })}
        {repo.worktreesTruncated&&<li className="chat-repo-more">워크트리가 더 있습니다</li>}
       </ul>}
      </li>;
     })}
    </ul>}
   </div>)}
   {query.data?.truncated&&<p className="chat-repo-more">저장소가 더 있습니다 (앞의 것만 표시)</p>}
  </div>}
 </section>;
}

type Mode='working'|'compare';
const detailKey=(kind:string,...rest:unknown[])=>['native-agent','git','detail',kind,...rest] as const;
const repoUrl=(id:string,what:'diff'|'log',params:Record<string,string|undefined>)=>{
 const query=new URLSearchParams(Object.entries(params).filter((entry):entry is [string,string]=>typeof entry[1]==='string'&&entry[1]!=='')).toString();
 return '/api/native-agent/git/repos/'+encodeURIComponent(id)+'/'+what+(query?'?'+query:'');
};

/**
 * The side panel's 저장소 view: the tree that was pressed in the sidebar. Where it is and how it stands, then what changed — the
 * working tree against HEAD (작업 중 변경) or everything against the base it is compared with (its upstream, the original's branch,
 * the commit a sub-agent started from) — one file's diff, and the newest commits. Nothing here changes the repository.
 */
export function RepoPanel({targetId,nowMs,onPick,onOpenSession}:{targetId:string|null;nowMs:number;onPick:(id:string)=>void;onOpenSession:(sessionId:string)=>void}){
 // The same list the sidebar reads (one request for both); while this view shows it is kept fresh even with the section folded.
 const query=useRepos(),list=query.data,found=findTree(list,targetId);
 if(!list)return <p className="chat-muted chat-repo-empty" role={query.isError?'alert':undefined}>{query.isError?'저장소 상태를 읽지 못했습니다: '+(query.error instanceof Error?query.error.message:'알 수 없는 오류'):'저장소 목록을 읽는 중…'}</p>;
 if(!repoTotal(list))return <p className="chat-muted chat-repo-empty">추적할 git 저장소가 없습니다. 작업 폴더나 프로젝트 폴더가 git 저장소이거나, 하위 에이전트가 워크트리에서 일하면 여기에 나옵니다.</p>;
 if(!targetId)return <p className="chat-muted chat-repo-empty">왼쪽 목록의 저장소 구역에서 저장소나 워크트리를 고르면 변경 파일과 최근 커밋을 봅니다.</p>;
 if(!found)return <p className="chat-muted chat-repo-empty">이 저장소는 지금 목록에 없습니다 (폴더가 지워졌거나 워크트리가 제거됨). 왼쪽 저장소 구역에서 다시 고르세요.</p>;
 return <RepoDetail key={found.tree.id} tree={found.tree} repo={found.repo} hostLabel={found.host?.label??found.repo.host} nowMs={nowMs} onPick={onPick} onOpenSession={onOpenSession}/>;
}

function RepoDetail({tree,repo,hostLabel,nowMs,onPick,onOpenSession}:{tree:RepoTree;repo:Repo;hostLabel:string;nowMs:number;onPick:(id:string)=>void;onOpenSession:(sessionId:string)=>void}){
 const isRepo=tree.id===repo.id,worktree=isRepo?null:tree as RepoWorktree,readable=!(isRepo&&!repo.git)&&!worktree?.missing;
 const compare=tree.compare;
 // A sub-agent's worktree or copy is read against where it started (its work is committed when it ends); a repository against HEAD.
 const [mode,setMode]=useState<Mode>(worktree&&compare&&(worktree.agent||worktree.copy)?'compare':'working'),[chosen,setChosen]=useState<string|null>(null);
 const base=mode==='compare'?compare?.ref:undefined;
 // The list changed (a commit, an edit): the detail is read again with it.
 const version=[tree.head,tree.ahead,tree.behind,tree.dirty,tree.untracked].join(':');
 const diff=useQuery({queryKey:detailKey('diff',tree.id,base??'',version),queryFn:async()=>RepoDiff.parse(await api(repoUrl(tree.id,'diff',{base}))),enabled:readable,retry:false,refetchOnWindowFocus:false,placeholderData:previous=>previous});
 const log=useQuery({queryKey:detailKey('log',tree.id,base??'',version),queryFn:async()=>RepoLog.parse(await api(repoUrl(tree.id,'log',{base}))),enabled:readable,retry:false,refetchOnWindowFocus:false,placeholderData:previous=>previous});
 const files=diff.data?.files??[],current=files.find(file=>file.path===chosen)??files[0];
 const patch=useQuery({queryKey:detailKey('patch',tree.id,base??'',current?.path??'',version),queryFn:async()=>RepoDiff.parse(await api(repoUrl(tree.id,'diff',{base,path:current!.path}))),enabled:readable&&!!current,retry:false,refetchOnWindowFocus:false});
 useEffect(()=>setChosen(null),[mode]);
 const dirty=dirtyCount(tree),name=worktree?worktreeName(worktree):repo.name,commits=log.data?.commits??[];
 const reading=diff.isFetching||log.isFetching||patch.isFetching;
 return <div className="chat-repo-panel">
  <section className="chat-repo-card" aria-label="저장소 상태">
   <div className="chat-repo-card-head">
    {worktree?<span className="chat-repo-card-icon"><BranchIcon size={16}/></span>:<RepoAvatar name={repo.name}/>}
    <div className="chat-repo-card-title"><strong>{name}</strong><small title={tree.path}>{hostLabel} · {tree.path}</small></div>
   </div>
   <p className="chat-repo-chips">
    {tree.branch&&<span className="chat-repo-chip" data-kind="branch" title={tree.detached?'분리된 HEAD (브랜치 없이 커밋을 직접 체크아웃)':'현재 브랜치'}><BranchIcon size={12}/>{tree.branch}</span>}
    {worktree?.copy&&<span className="chat-repo-chip" title="git 저장소가 아닌 폴더의 복사본입니다. 복사 시점과 비교합니다.">복사본</span>}
    {isRepo&&!repo.git&&<span className="chat-repo-chip" title="이 폴더는 git 저장소가 아닙니다. 하위 에이전트가 일하는 복사본만 추적합니다.">git 저장소 아님</span>}
    {tree.ahead!==null&&tree.ahead>0&&<span className="chat-repo-chip" data-kind="ahead" title={(compare?.label??'기준')+'보다 앞선 커밋'}>↑{tree.ahead} 앞섬</span>}
    {tree.behind!==null&&tree.behind>0&&<span className="chat-repo-chip" data-kind="behind" title={(compare?.label??'기준')+'보다 뒤처진 커밋'}>↓{tree.behind} 뒤처짐</span>}
    {dirty?<span className="chat-repo-chip" data-kind="dirty" title={`추적 중인 파일 ${tree.dirty??0}개 변경 · 새 파일 ${tree.untracked??0}개`}><i className="chat-repo-dirty" aria-hidden="true"/>미커밋 {dirty}</span>:null}
    {dirty===0&&readable&&<span className="chat-repo-chip" title="커밋하지 않은 변경이 없습니다">깨끗함</span>}
    {worktree?.missing&&<span className="chat-repo-chip" data-kind="behind">폴더 없음</span>}
   </p>
   {tree.upstream&&<p className="chat-muted chat-repo-note">원격 추적 <code>{tree.upstream}</code> 기준 · 마지막으로 가져온(fetch) 상태와 비교합니다. AgentOS는 원격에서 가져오지 않습니다.</p>}
   {!tree.upstream&&tree.against&&compare&&<p className="chat-muted chat-repo-note">{tree.against==='base'?(worktree?.copy?'복사한 시점':'갈라져 나온 커밋 '+compare.ref.slice(0,7))+'과 비교합니다.':<>원본 작업 트리의 <code>{compare.label}</code>와 비교합니다.</>}</p>}
   {tree.error&&<p className="chat-repo-error" role="status">{tree.error}</p>}
   {isRepo&&repo.lastCommit&&<p className="chat-muted chat-repo-note" title={repo.lastCommit.sha}>마지막 커밋 · {repo.lastCommit.subject} · {relativeTime(repo.lastCommit.at,nowMs)}</p>}
   {worktree?.agent&&<p className="chat-repo-note">{worktree.agent.sessionId
    ?<button type="button" className="chat-link-button" onClick={()=>onOpenSession(worktree.agent!.sessionId!)}>하위 에이전트 세션 열기 ›</button>
    :<span className="chat-muted">이 워크트리에서 일한 하위 세션은 지워졌습니다.</span>}{!isRepo&&<> <button type="button" className="chat-link-button" onClick={()=>onPick(repo.id)}>{repo.name} 보기</button></>}</p>}
   {worktree&&!worktree.agent&&<p className="chat-repo-note"><button type="button" className="chat-link-button" onClick={()=>onPick(repo.id)}>{repo.name} 보기</button></p>}
  </section>

  {readable&&<section className="chat-repo-block" aria-label="변경 파일">
   <div className="chat-repo-block-head">
    <h3 className="chat-side-sub">변경 파일{diff.data&&<><span className="chat-repo-total">{files.length}{diff.data.truncated?'+':''}</span>{files.length>0&&<span className="chat-repo-sum"><span className="chat-repo-plus">+{diff.data.added}</span><span className="chat-repo-minus">−{diff.data.removed}</span></span>}</>}</h3>
    <button type="button" className="chat-link-button" disabled={reading} onClick={()=>{void diff.refetch();void log.refetch();void patch.refetch();}}>{reading?'읽는 중…':'새로 고침'}</button>
   </div>
   {compare&&<div className="chat-repo-modes" role="group" aria-label="비교 기준">
    <button type="button" aria-pressed={mode==='working'} title="커밋하지 않은 변경 (작업 트리와 HEAD 비교)" onClick={()=>setMode('working')}>작업 중 변경</button>
    <button type="button" aria-pressed={mode==='compare'} title={'커밋한 것과 안 한 것 모두 ('+compare.label+'과 갈라진 뒤의 변경)'} onClick={()=>setMode('compare')}>{compare.label} 대비</button>
   </div>}
   {diff.isError&&<p className="chat-repo-error" role="alert">변경 파일을 읽지 못했습니다: {diff.error instanceof Error?diff.error.message:'알 수 없는 오류'}</p>}
   {!diff.data&&!diff.isError&&<p className="chat-muted chat-repo-note">읽는 중…</p>}
   {diff.data&&files.length===0&&<p className="chat-muted chat-repo-note">{mode==='working'?'커밋하지 않은 변경이 없습니다.':compare?.label+'과 다른 점이 없습니다.'}</p>}
   {files.length>0&&<>
    <ChangeFiles files={files} current={current?.path} onPick={setChosen}/>
    {diff.data?.truncated&&<p className="chat-muted chat-repo-note">파일이 많아 앞의 {files.length}개만 표시합니다.</p>}
    {current&&<section className="chat-changes-diff" aria-label={current.path+' 변경 내용'}>
     <h3 className="chat-changes-diff-title">{current.path}</h3>
     {patch.isError&&<p className="chat-repo-error" role="alert">diff를 읽지 못했습니다: {patch.error instanceof Error?patch.error.message:'알 수 없는 오류'}</p>}
     {!patch.data&&!patch.isError&&<p className="chat-muted chat-repo-note">읽는 중…</p>}
     {patch.data?.patch&&(patch.data.patch.text?<DiffBlock text={patch.data.patch.text} truncated={patch.data.patch.truncated}/>:<p className="chat-muted chat-repo-note">{current.binary?'바이너리 파일이라 내용을 보이지 않습니다.':'보일 내용이 없습니다.'}</p>)}
    </section>}
   </>}
  </section>}

  {readable&&<section className="chat-repo-block" aria-label="최근 커밋">
   <div className="chat-repo-block-head"><h3 className="chat-side-sub">{mode==='compare'&&compare?compare.label+' 이후 커밋':'최근 커밋'}{log.data&&<span className="chat-repo-total">{commits.length}</span>}</h3></div>
   {log.isError&&<p className="chat-repo-error" role="alert">커밋을 읽지 못했습니다: {log.error instanceof Error?log.error.message:'알 수 없는 오류'}</p>}
   {log.data&&commits.length===0&&<p className="chat-muted chat-repo-note">{mode==='compare'?'기준 이후에 한 커밋이 없습니다.':'커밋이 없습니다.'}</p>}
   {commits.length>0&&<ol className="chat-repo-commits">
    {commits.map(commit=><li key={commit.sha} data-unpushed={commit.unpushed||undefined} title={commit.sha+' · '+commit.author}>
     <code>{commit.sha.slice(0,7)}</code>
     <span className="chat-repo-commit-subject">{commit.subject}</span>
     {commit.unpushed&&<span className="chat-repo-ahead" role="img" aria-label="원격에 아직 없는 커밋" title="원격 추적 브랜치에 아직 없는 커밋">↑</span>}
     <time dateTime={commit.at}>{relativeTime(commit.at,nowMs)}</time>
    </li>)}
   </ol>}
  </section>}

  {isRepo&&repo.worktrees.length>0&&<section className="chat-repo-block" aria-label="워크트리">
   <div className="chat-repo-block-head"><h3 className="chat-side-sub">워크트리<span className="chat-repo-total">{repo.worktrees.length}</span></h3></div>
   <ul className="chat-repo-tree-list">
    {repo.worktrees.map(item=><li key={item.id}>
     <button type="button" className="chat-repo-tree-item" title={[item.path,treeSummary(item)].filter(Boolean).join(' · ')} onClick={()=>onPick(item.id)}>
      <BranchIcon/><span className="chat-repo-name">{worktreeName(item)}</span><span className="chat-repo-branch">{item.copy?'복사본':item.branch??''}</span><TreeMarks tree={item}/>
     </button>
    </li>)}
   </ul>
  </section>}
 </div>;
}
