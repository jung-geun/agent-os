import {useState} from 'react';
import type {NativeSessionSummary} from '@agent-os/contracts/native-agent';
import type {ChatProject} from './agent-chat-projects.tsx';

/** Choosing a project starts its server-validated workspace session; choosing a recent item opens it. */
export function StartPicker({projects,recent,busy,error,onProject,onRecent,onGit}:{projects:ChatProject[];recent:NativeSessionSummary[];busy:boolean;error:string;onProject:(project:ChatProject)=>void;onRecent:(id:string)=>void;onGit:()=>void}){
 const [query,setQuery]=useState('');
 const match=(text:string)=>text.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
 const visibleProjects=projects.filter(project=>match(project.name));
 const visibleRecent=recent.filter(item=>item.parentSessionId===null&&match(item.title)).slice(0,5);
 return <section className="chat-start-picker" aria-label="처음부터 시작하기">
  <details>
   <summary>처음부터 시작하기 <span aria-hidden="true">⌄</span></summary>
   <div className="chat-start-picker-body">
    <label>검색<input type="search" value={query} onChange={event=>setQuery(event.target.value)} placeholder="프로젝트 또는 최근 대화 검색"/></label>
    {visibleProjects.length>0&&<><h3>프로젝트에서 새 대화</h3><ul>{visibleProjects.map(project=><li key={project.id}><button type="button" disabled={busy} onClick={()=>onProject(project)}>{project.name}</button></li>)}</ul></>}
    {visibleRecent.length>0&&<><h3>최근 대화 열기</h3><ul>{visibleRecent.map(item=><li key={item.id}><button type="button" disabled={busy} onClick={()=>onRecent(item.id)}>{item.title}</button></li>)}</ul></>}
    {!visibleProjects.length&&!visibleRecent.length&&<p>일치하는 프로젝트나 최근 대화가 없습니다.</p>}
    <button type="button" disabled={busy} onClick={onGit}>GitHub·GitLab 저장소에서 시작하기</button>
   </div>
  </details>
  {busy&&<p role="status">프로젝트 대화를 준비하는 중…</p>}
  {error&&<p role="alert">{error}</p>}
 </section>;
}
