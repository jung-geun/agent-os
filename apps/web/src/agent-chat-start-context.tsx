import {useEffect,useId,useRef,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {RemoteProjectDialog,type ChatProject} from './agent-chat-projects.tsx';
import {AddSshConnectionDialog,sshConnectionsQuery} from './ssh-connections.tsx';

const recentKey='agentos.chat.start.recent-projects',recentLimit=5;
function recentProjects():string[]{
 try{const value:unknown=JSON.parse(localStorage.getItem(recentKey)??'[]');return Array.isArray(value)?value.filter((id):id is string=>typeof id==='string').slice(0,recentLimit):[];}catch{return [];}
}
export function rememberStartProject(id:string){
 try{localStorage.setItem(recentKey,JSON.stringify([id,...recentProjects().filter(other=>other!==id)].slice(0,recentLimit)));}catch{/* Private browsing. */}
}

export function StartContext({projects,project,onProject,location,onLocation,locked}:{projects:readonly ChatProject[]|undefined;project:ChatProject|null;onProject:(project:ChatProject|null)=>void;location:string;onLocation:(location:string)=>void;locked:boolean}){
 const cache=useQueryClient(),id=useId(),picker=useRef<HTMLDialogElement>(null);
 const [dialog,setDialog]=useState<'project'|'git'|'ssh'|null>(null),[search,setSearch]=useState('');
 const ssh=useQuery({...sshConnectionsQuery,refetchOnWindowFocus:false});
 useEffect(()=>{
  if(dialog!=='project')return;
  const node=picker.current;node?.showModal();return ()=>node?.close();
 },[dialog]);
 const pick=(next:ChatProject|null)=>{onProject(next);setDialog(null);};
 const query=search.trim().toLocaleLowerCase(),all=(projects??[]).filter(item=>item.name.toLocaleLowerCase().includes(query));
 const recent=query?[]:recentProjects().flatMap(key=>all.filter(item=>item.id===key));
 const options=(items:readonly ChatProject[])=><ul>{items.map(item=><li key={item.id}><button type="button" aria-pressed={item.id===project?.id} onClick={()=>pick(item)}>{item.name}</button></li>)}</ul>;
 const hosts=ssh.data?.items??[];
 return <div className="chat-start-context">
  {projects&&<button type="button" className="chat-start-context-project" aria-haspopup="dialog" disabled={locked} onClick={()=>{setSearch('');setDialog('project');}}>프로젝트 · {project?.name??'처음부터 시작하기'}</button>}
  <label>실행 위치 <select value={location} disabled={locked} onChange={event=>{const next=event.target.value;if(next===':add')setDialog('ssh');else onLocation(next);}}>
   {project&&<option value="">프로젝트 기본 위치</option>}
   <option value="local">이 컴퓨터</option>
   {location&&location!=='local'&&!hosts.some(item=>item.alias===location)&&<option disabled value={location}>{location} (사용할 수 없음)</option>}
   {hosts.map(item=>{
    const available=!ssh.data?.problem&&item.enabled&&item.dev?.usable&&item.dev.sandboxFull;
    return <option key={item.alias} value={item.alias} disabled={!available}>{item.name}{available?'':!item.enabled?' (꺼짐)':' (샌드박스 설정 필요)'}</option>;
   })}
   <option value=":add">＋ 연결 추가</option>
  </select></label>
  {ssh.isError||ssh.data?.problem?<small role="status">SSH 연결 목록을 불러오지 못했습니다. <button type="button" className="chat-link-button" onClick={()=>void ssh.refetch()}>다시 조회</button></small>:null}
  {dialog==='project'&&<dialog ref={picker} className="session-dialog chat-project-dialog chat-start-project-dialog" aria-labelledby={id} onCancel={event=>{event.preventDefault();setDialog(null);}}>
   <header><strong id={id}>프로젝트 선택</strong><button type="button" aria-label="닫기" onClick={()=>setDialog(null)}>×</button></header>
   <div className="session-dialog-body">
    <label>프로젝트 검색<input autoFocus type="search" value={search} onChange={event=>setSearch(event.target.value)}/></label>
    <div className="chat-start-project-actions"><button type="button" onClick={()=>pick(null)}>처음부터 시작하기</button><button type="button" onClick={()=>setDialog('git')}>Git 저장소</button></div>
    {recent.length>0&&<section aria-label="최근 프로젝트"><h3>최근 프로젝트</h3>{options(recent)}</section>}
    <section aria-label="기존 프로젝트"><h3>기존 프로젝트</h3>{all.length?options(all.filter(item=>!recent.includes(item))):<p>일치하는 프로젝트가 없습니다.</p>}</section>
   </div>
  </dialog>}
  {dialog==='git'&&<RemoteProjectDialog onClose={()=>setDialog('project')} onOpen={next=>{pick(next);void cache.invalidateQueries({queryKey:['native-agent','sessions']});void cache.invalidateQueries({queryKey:['projects']});}}/>}
  {dialog==='ssh'&&<AddSshConnectionDialog onClose={()=>setDialog(null)} onChanged={()=>{for(const queryKey of [['ssh-connections'],['dev-hosts'],['ssh-hosts'],['ssh-operations']])void cache.invalidateQueries({queryKey});}}/>}
 </div>;
}
