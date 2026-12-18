import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api} from './api.ts';
import {diffLines,SessionChanges,splitPatch,statusLabels} from './agent-chat-changes-model.ts';
import './agent-chat-changes.css';

/**
 * Side panel "변경 사항" (diff): the files this conversation's agents changed (write_file/edit_file, diffed from the checkpoint taken
 * before their first change to what they hold now) and the repository's git diff, as a file list and a unified diff of the chosen
 * file. Read only; the server bounds each diff and the total (apps/control/src/session-changes.ts).
 */
export function ChangesPanel({sessionId,version}:{sessionId:string|null;version:number}){
 const query=useQuery({
  queryKey:['native-agent','changes',sessionId,version],
  queryFn:async()=>SessionChanges.parse(await api('/api/native-agent/sessions/'+encodeURIComponent(sessionId!)+'/changes')),
  enabled:!!sessionId,retry:false,refetchOnWindowFocus:false,
 });
 if(!sessionId)return <p className="chat-muted chat-changes-empty">대화를 열면 이 대화에서 바뀐 파일을 봅니다.</p>;
 if(query.isError)return <p className="chat-changes-error" role="alert">변경 사항을 읽지 못했습니다: {query.error instanceof Error?query.error.message:'알 수 없는 오류'}</p>;
 if(!query.data)return <p className="chat-muted chat-changes-empty">읽는 중…</p>;
 return <ChangesView data={query.data} onRefresh={()=>void query.refetch()} refreshing={query.isFetching}/>;
}

type Tab='agent'|'git';
/** The panel's content for given data (also rendered on its own in tests). */
export function ChangesView({data,onRefresh,refreshing=false,initialTab,initialFile}:{data:SessionChanges;onRefresh?:()=>void;refreshing?:boolean;initialTab?:Tab;initialFile?:string}){
 const [tab,setTab]=useState<Tab>(initialTab??(data.agent.files.length||!data.git.files.length?'agent':'git'));
 const [chosen,setChosen]=useState<string|null>(initialFile??null);
 const gitParts=splitPatch(data.git.patch);
 const items=tab==='agent'
  ?data.agent.files.map(file=>({key:file.path,label:file.display,added:file.added,removed:file.removed,badge:statusLabels[file.status],status:file.status as string,note:file.note??'',text:file.diff,truncated:file.truncated}))
  :data.git.files.map(file=>{const part=gitParts.find(item=>item.path===file.path);return {key:file.path,label:file.path,added:file.added,removed:file.removed,badge:file.binary?'바이너리':'',status:'git',note:part?'':'diff 상한 밖이라 내용이 없습니다',text:part?.text??'',truncated:false};});
 const current=items.find(item=>item.key===chosen)??items[0];
 const {lines,hidden}=diffLines(current?.text??'');
 return <div className="chat-changes">
  <div className="chat-changes-tabs" role="tablist" aria-label="변경 사항 보기">
   <button type="button" role="tab" aria-selected={tab==='agent'} onClick={()=>{setTab('agent');setChosen(null);}}>에이전트가 바꾼 파일 <span className="chat-changes-count">{data.agent.files.length}</span></button>
   <button type="button" role="tab" aria-selected={tab==='git'} onClick={()=>{setTab('git');setChosen(null);}}>git diff <span className="chat-changes-count">{data.git.files.length}</span></button>
   {onRefresh&&<button type="button" className="chat-link-button chat-changes-refresh" disabled={refreshing} onClick={onRefresh}>{refreshing?'읽는 중…':'새로 고침'}</button>}
  </div>
  {tab==='git'&&<p className="chat-muted chat-changes-where">{data.git.repo?<><code>{data.git.repo}</code> · {data.git.label}{data.git.files.length?' · +'+data.git.added+' −'+data.git.removed:''}</>:null}{data.git.error?<span className="chat-changes-error"> {data.git.error}</span>:null}{data.git.truncated?' · diff가 커서 앞부분만':''}</p>}
  {tab==='agent'&&<p className="chat-muted chat-changes-where">write_file·edit_file 기록 기준(바꾸기 전 체크포인트 → 지금 파일). {data.agent.note}</p>}
  {items.length===0?<p className="chat-muted chat-changes-empty">{tab==='agent'?'이 대화에서 에이전트가 바꾼 파일이 없습니다.':'커밋하지 않은 변경이 없습니다.'}</p>:<>
   <ul className="chat-changes-files" aria-label="바뀐 파일">
    {items.map(item=><li key={item.key}>
     <button type="button" aria-current={item===current||undefined} title={item.key} onClick={()=>setChosen(item.key)}>
      <span className="chat-changes-file" data-status={item.status}>{item.label}</span>
      <span className="chat-changes-stat">{item.badge&&<em>{item.badge}</em>}{item.added>0&&<span className="chat-changes-add">+{item.added}</span>}{item.removed>0&&<span className="chat-changes-del">−{item.removed}</span>}</span>
     </button>
    </li>)}
   </ul>
   {current&&<section className="chat-changes-diff" aria-label={current.label+' 변경 내용'}>
    <h3 className="chat-changes-diff-title">{current.label}</h3>
    {current.note&&<p className="chat-muted chat-changes-note">{current.note}</p>}
    {lines.length>0&&<pre className="chat-changes-pre" tabIndex={0}>{lines.map((line,index)=><span key={index} className="chat-diff-line" data-kind={line.kind}>{line.text+'\n'}</span>)}</pre>}
    {(hidden>0||current.truncated)&&<p className="chat-muted chat-changes-note">{hidden>0?'… '+hidden+'줄 더 있음 (화면 상한). ':''}{current.truncated?'diff가 커서 잘렸습니다.':''}</p>}
   </section>}
  </>}
 </div>;
}
