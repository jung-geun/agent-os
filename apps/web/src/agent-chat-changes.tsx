import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {z} from 'zod';
import {NativeWorktreeInfo} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';
import {diffLines,gitPath,splitPatch} from './agent-chat-changes-model.ts';
import {RepoWorktree,RepoDiff,RepoCommit,type RepoDiffFile} from './agent-chat-repos-model.ts';
import {FoldText} from './agent-chat-fold-text.tsx';
import {ChangeFiles} from './agent-chat-change-files.tsx';
import './agent-chat-changes.css';

/** A unified diff as coloured lines, read only (the 변경 사항 view and the 저장소 view share it); says so when it was cut. */
export function DiffBlock({text,truncated=false}:{text:string;truncated?:boolean}){
 const {lines,hidden}=diffLines(text);
 return <>
  {lines.length>0&&<FoldText as="pre" className="chat-changes-pre" label="변경 내용" height={420} wide>{lines.map((line,index)=><span key={index} className="chat-diff-line" data-kind={line.kind}>{line.text+'\n'}</span>)}</FoldText>}
  {(hidden>0||truncated)&&<p className="chat-muted chat-changes-note">{hidden>0?'… '+hidden+'줄 더 있음 (화면 상한). ':''}{truncated?'diff가 커서 잘렸습니다.':''}</p>}
 </>;
}

const SessionGit=z.object({kind:z.enum(['git','copy','recorded','none']),cwd:z.string(),tree:RepoWorktree.optional(),diff:RepoDiff.optional(),
 commits:z.array(RepoCommit).optional(),worktrees:z.array(z.object({path:z.string(),branch:z.string().nullable()})).optional(),snapshot:NativeWorktreeInfo.nullable().optional(),removed:z.boolean().optional(),mode:z.string().optional()});
const gitUrl=(id:string)=>'/api/native-agent/sessions/'+encodeURIComponent(id)+'/git';
export function useSessionGit(id:string|null,watch=false){
 return useQuery({queryKey:['native-agent','session-git',id],queryFn:async()=>SessionGit.parse(await api(gitUrl(id!))),enabled:!!id,retry:false,staleTime:10_000,refetchInterval:watch?10_000:false,refetchIntervalInBackground:false});
}
/** A saved patch can end before the stat: keep files with missing contents, without inventing line counts. */
export function recordedFiles(snapshot:NativeWorktreeInfo){
 const parts=splitPatch(snapshot.patch??''),files:RepoDiffFile[]=parts.map(({path,text},index)=>{
  const lines=text.split('\n'),cut=snapshot.truncated&&index===parts.length-1,binary=lines.some(line=>line.startsWith('Binary files ')||line==='GIT binary patch');
  const start=lines.findIndex(line=>line.startsWith('@@')),body=start<0?[]:lines.slice(start);
  return {path,status:lines.some(l=>l.startsWith('new file mode'))?'added':lines.some(l=>l.startsWith('deleted file mode'))?'deleted':lines.some(l=>l.startsWith('rename to'))?'renamed':'modified',
   added:cut||binary?null:body.filter(l=>l.startsWith('+')).length,removed:cut||binary?null:body.filter(l=>l.startsWith('-')).length,binary};
 });
 const paths=new Set(files.map(file=>file.path));
 for(const line of (snapshot.stat??'').split('\n')){
  const raw=/^\s*(.+?)\s+\|\s+(?:\d+|Bin\b)/.exec(line)?.[1];
  const path=raw&&gitPath(raw).replace(/\{[^{}]* => ([^{}]*)\}/g,'$1').replace(/^.* => /,'');
  if(path&&!paths.has(path)&&!files.some(file=>path.startsWith('...')&&file.path.endsWith(path.slice(3))))files.push({path,status:'changed',added:null,removed:null,binary:line.includes('| Bin ')});
 }
 return {parts,files};
}
export function ChangesPanel({sessionId,working=false}:{sessionId:string|null;working?:boolean}){
 const query=useSessionGit(sessionId,working),data=query.data,snap=data?.snapshot,recorded=snap?recordedFiles(snap):null;
 const key='agentos.chat.changes.file.'+sessionId;
 const [chosen,setChosen]=useState(()=>{try{return sessionStorage.getItem(key);}catch{return null;}});
 const files=data?.diff?.files??recorded?.files??[],current=files.find(file=>file.path===chosen)??files[0];
 const patch=useQuery({queryKey:['native-agent','session-git-patch',sessionId,current?.path],enabled:!!current&&!!data?.diff,retry:false,staleTime:10_000,refetchInterval:working?10_000:false,refetchIntervalInBackground:false,
  queryFn:async()=>SessionGit.parse(await api(gitUrl(sessionId!)+'?path='+encodeURIComponent(current!.path)))});
 if(!sessionId)return <p className="chat-muted">대화를 열면 작업 폴더의 변경 사항을 봅니다.</p>;
 if(query.isError)return <p className="chat-repo-error" role="alert">작업 폴더를 읽지 못했습니다: {query.error.message}</p>;
 if(!data)return <p className="chat-muted">읽는 중…</p>;
 const copy=data.kind==='copy'||data.mode==='copy'||snap?.mode==='copy',tree=data.tree,count=snap?.files??files.length,head=data.commits?.[0],commits=data.commits??snap?.commits??[];
 const selected=patch.data?.diff?.patch??recorded?.parts.find(part=>part.path===current?.path);
 return <div className="chat-repo-panel chat-session-changes">
  <section className="chat-repo-card" aria-label="작업 폴더 상태">
   <div className="chat-repo-card-title"><strong>{copy?'git 저장소가 아닙니다 — 복사본의 원본과 비교':data.kind==='none'?'git 저장소가 아닙니다':data.kind==='recorded'?'워크트리의 마지막 기록':'커밋되지 않은 변경만'}</strong><small title={data.cwd}>{data.cwd}</small></div>
   {data.kind==='recorded'&&<small className="chat-muted">{data.removed?'워크트리 제거됨':'작업 폴더 없음'} · 마지막으로 기록된 변경 사항</small>}
   {tree&&<p className="chat-repo-chips">{tree.branch&&!copy&&<span className="chat-repo-chip" data-kind="branch">{tree.branch}</span>}{tree.ahead!==null&&<span title={tree.compare?.label} className="chat-repo-chip" data-kind="ahead">↑{tree.ahead}</span>}{tree.behind!==null&&<span title={tree.compare?.label} className="chat-repo-chip" data-kind="behind">↓{tree.behind}</span>}</p>}
   {head&&!copy&&<p className="chat-muted chat-repo-note">HEAD <code>{head.sha.slice(0,7)}</code> · {head.subject}</p>}
  </section>
  <section className="chat-repo-block" aria-label="변경 파일"><div className="chat-repo-block-head"><h3 className="chat-side-sub">변경 파일 <span className="chat-repo-total">{count}{data.diff?.truncated?'+':''}</span></h3>
   <button type="button" className="chat-link-button" disabled={query.isFetching||patch.isFetching} onClick={()=>{void query.refetch();if(current&&data.diff)void patch.refetch();}}>새로 고침</button></div>
   {files.length?<ChangeFiles files={files} current={current?.path} grouped onPick={path=>{setChosen(path);try{sessionStorage.setItem(key,path);}catch{/* private browsing */}}}/>:<p className="chat-muted chat-repo-note">{data.kind==='git'?'커밋하지 않은 변경이 없습니다.':'표시할 파일 기록이 없습니다.'}</p>}
   {(data.diff?.truncated||snap?.truncated)&&<p className="chat-muted chat-repo-note">변경 사항이 많아 앞부분만 표시합니다.</p>}
  </section>
  {current&&<section className="chat-changes-diff" aria-label={current.path+' 변경 내용'}><h3 className="chat-changes-diff-title">{current.path}</h3>{selected?.text?<DiffBlock text={selected.text} truncated={!!snap?.truncated||('truncated' in selected&&selected.truncated===true)}/>:<p className="chat-muted chat-repo-note">{patch.isError?'diff를 읽지 못했습니다.':patch.isFetching?'읽는 중…':current.binary?'바이너리 파일입니다.':'기록된 diff가 없습니다.'}</p>}</section>}
  {commits.length>0&&!copy&&<details className="chat-repo-block"><summary>최근 커밋 · {commits.length}</summary><ol className="chat-repo-commits">{commits.map(item=><li key={item.sha}><code>{item.sha.slice(0,7)}</code><span className="chat-repo-commit-subject">{item.subject}</span></li>)}</ol></details>}
  {!!data.worktrees?.length&&!copy&&<details className="chat-repo-block"><summary>워크트리 · {data.worktrees.length}</summary><ul>{data.worktrees.map(item=><li key={item.path}>{item.branch} · <code>{item.path}</code></li>)}</ul></details>}
 </div>;
}
