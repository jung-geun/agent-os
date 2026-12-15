import {useId,useState,type FormEvent} from 'react';
import {useNavigate} from 'react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ProjectList,projectLimits,type ProjectSummary} from '@agent-os/contracts/projects';
import {api} from './api.ts';
import {Shell} from './shell.tsx';
import {requestChatSession} from './agent-chat-open.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import {ago,runLabel,stateLabel,statusLine,usd} from './projects-model.ts';
import './projects.css';

/*
 * 프로젝트 (docs/orchestrators.md §6.4, step O1): the projects with their state, latest activity and cost (API-equivalent, shown only:
 * owner decision D5), a button that opens each project's orchestrator conversation in the agent chat, pause/resume/archive, and a
 * form to create one. Server: apps/control/src/projects-routes.ts (owner only). The main agent creates and hands work to projects with
 * its project tool; a project's conversation is an ordinary agent chat conversation.
 */
export const projectsKey=['projects'] as const;
const message=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

export function ProjectsPage(){
 const list=useQuery({queryKey:projectsKey,queryFn:async()=>ProjectList.parse(await api('/api/projects')),refetchInterval:15_000});
 const [creating,setCreating]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');
 const data=list.data,shown=data?.items.filter(item=>item.state!=='archived')??[],archived=data?.items.filter(item=>item.state==='archived')??[];
 return <Shell title="프로젝트" actions={<button type="button" onClick={()=>setCreating(value=>!value)} aria-expanded={creating}>{creating?'만들기 닫기':'새 프로젝트'}</button>}><div className="projects">
  <p className="projects-intro">프로젝트마다 상주하는 태스크 오케스트레이터가 목표를 이끌고 작업자(하위 에이전트)에게 일을 나눠 줍니다. 메인 대화에서 "프로젝트에 맡겨줘"라고 하면 메인 에이전트가 하달하고, 결과는 그 대화로 돌아옵니다. 비용은 API 환산 금액으로 표시만 합니다.</p>
  {data&&<p className="projects-settings muted">{data.settings.enabled?'새 일 받는 중':'꺼짐 (projects.enabled)'} · 작업자 최대 {data.settings.maxWorkers}개 · 오케스트레이터 {data.settings.tier} 등급 · 메인 대화 {data.settings.mainTier==='heavy'?'heavy 등급':'기본 모델'}</p>}
  {notice&&<p role="status" className="projects-notice">{notice}</p>}
  {error&&<p role="alert" className="error">{error}</p>}
  {creating&&<CreateForm onDone={name=>{setCreating(false);setError('');setNotice('프로젝트 "'+name+'"를 만들었습니다.');}} onError={value=>{setNotice('');setError(value);}}/>}
  {list.error?<p role="alert" className="error">{message(list.error)}</p>:!data?<p role="status">불러오는 중…</p>
   :!data.items.length?<p className="empty">아직 프로젝트가 없습니다. 오래 이어질 일을 "새 프로젝트"로 만들거나 메인 대화에서 에이전트에게 만들어 달라고 하세요.</p>
   :<>
    <ul className="projects-list" aria-label="프로젝트 목록">{shown.map(item=><ProjectCard key={item.id} item={item} onNotice={value=>{setError('');setNotice(value);}} onError={value=>{setNotice('');setError(value);}}/>)}</ul>
    {archived.length>0&&<details className="projects-archived"><summary>보관된 프로젝트 {archived.length}개</summary><ul className="projects-list">{archived.map(item=><ProjectCard key={item.id} item={item} onNotice={setNotice} onError={setError}/>)}</ul></details>}
   </>}
 </div></Shell>;
}

function ProjectCard({item,onNotice,onError}:{item:ProjectSummary;onNotice:(text:string)=>void;onError:(text:string)=>void}){
 const cache=useQueryClient(),desktop=useWebDesktop(),navigate=useNavigate(),[busy,setBusy]=useState(false),title=useId();
 const open=()=>{requestChatSession(item.sessionId);if(desktop)desktop.openApp('task-console');else void navigate('/task-console');};
 const change=async(state:'active'|'paused'|'archived',done:string)=>{
  setBusy(true);
  try{await api('/api/projects/'+item.id+'/state',{state});onNotice(done);await cache.invalidateQueries({queryKey:projectsKey});}
  catch(error){onError(message(error));}finally{setBusy(false);}
 };
 const status=statusLine(item.statusMd);
 return <li className={'projects-card is-'+item.state} aria-labelledby={title}>
  <div className="projects-card-head">
   <h2 id={title}>{item.name}</h2>
   <span className={'badge projects-state is-'+item.state}>{stateLabel(item)}</span>
  </div>
  <p className="projects-slug muted"><code>{item.slug}</code> · <span className="projects-path">{item.workDir}</span></p>
  <p className="projects-status">{status||<span className="muted">아직 상태 보고가 없습니다.</span>}</p>
  <dl className="projects-facts">
   <div><dt>최근 활동</dt><dd>{ago(item.lastActivityAt)} · {runLabel(item.runState)}</dd></div>
   <div><dt>하달·작업자</dt><dd>하달 {item.openAssignments}건 진행 · 작업자 {item.activeWorkers}/{item.maxWorkers}</dd></div>
   <div><dt>비용 (API 환산)</dt><dd>오늘 {usd(item.cost.todayUsd)} · 이번 달 {usd(item.cost.monthUsd)} · 누계 {usd(item.cost.totalUsd)}</dd></div>
  </dl>
  <div className="projects-actions">
   <button type="button" onClick={open}>대화 열기</button>
   {item.state==='active'&&<button type="button" className="secondary" disabled={busy} onClick={()=>void change('paused','"'+item.name+'"를 일시정지했습니다.')}>일시정지</button>}
   {item.state!=='active'&&<button type="button" className="secondary" disabled={busy} onClick={()=>void change('active','"'+item.name+'"를 다시 시작했습니다.')}>다시 시작</button>}
   {item.state!=='archived'&&<button type="button" className="danger" disabled={busy} onClick={()=>{if(window.confirm('"'+item.name+'" 프로젝트를 보관할까요? 대화 기록과 작업 폴더는 그대로 남고, 진행 중인 실행은 멈춥니다.'))void change('archived','"'+item.name+'"를 보관했습니다.');}}>보관</button>}
  </div>
 </li>;
}

function CreateForm({onDone,onError}:{onDone:(name:string)=>void;onError:(text:string)=>void}){
 const cache=useQueryClient(),[busy,setBusy]=useState(false),base=useId();
 const [name,setName]=useState(''),[slug,setSlug]=useState(''),[workDir,setWorkDir]=useState(''),[charter,setCharter]=useState('');
 const submit=async(event:FormEvent)=>{
  event.preventDefault();setBusy(true);
  try{
   await api('/api/projects',{name:name.trim(),workDir:workDir.trim(),...slug.trim()?{slug:slug.trim()}:{},...charter.trim()?{charter}:{}});
   await cache.invalidateQueries({queryKey:projectsKey});onDone(name.trim());
  }catch(error){onError(message(error));}finally{setBusy(false);}
 };
 return <form className="projects-create" onSubmit={event=>void submit(event)} aria-label="새 프로젝트">
  <div className="projects-create-grid">
   <label htmlFor={base+'name'}>이름<input id={base+'name'} value={name} maxLength={projectLimits.nameMax} required onChange={event=>setName(event.target.value)} placeholder="예: 결제 모듈 개편"/></label>
   <label htmlFor={base+'slug'}>slug (선택)<input id={base+'slug'} value={slug} maxLength={40} pattern="[a-z0-9][a-z0-9\-]{1,38}[a-z0-9]" onChange={event=>setSlug(event.target.value)} placeholder="비우면 이름에서 만듭니다"/></label>
   <label htmlFor={base+'dir'} className="projects-create-wide">작업 폴더 (절대 경로)<input id={base+'dir'} value={workDir} required onChange={event=>setWorkDir(event.target.value)} placeholder="/Users/me/code/my-project"/></label>
   <label htmlFor={base+'charter'} className="projects-create-wide">헌장 (선택: 목표·범위·완료 기준·하지 말 것)<textarea id={base+'charter'} rows={4} value={charter} maxLength={projectLimits.charterMax} onChange={event=>setCharter(event.target.value)}/></label>
  </div>
  <div className="projects-actions"><button type="submit" disabled={busy||!name.trim()||!workDir.trim()}>{busy?'만드는 중…':'만들기'}</button></div>
 </form>;
}
