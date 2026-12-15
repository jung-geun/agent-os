import {useId,useState,type FormEvent} from 'react';
import {useNavigate} from 'react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ProjectList,projectLimits,type ProjectSummary} from '@agent-os/contracts/projects';
import {api} from './api.ts';
import {MacSearchField,MacSourceList,MacWindow,MacEmptyState} from './mac-app/index.ts';
import {DesktopIcon} from './desktop-icons.tsx';
import {requestChatSession} from './agent-chat-open.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import {ago,runLabel,stateLabel,statusLine,usd} from './projects-model.ts';
import './projects.css';

/*
 * 프로젝트 (docs/orchestrators.md §6.4, step O1): the projects with their state, latest activity and cost (API-equivalent, shown only:
 * owner decision D5), a button that opens each project's orchestrator conversation in the agent chat, pause/resume/archive, and a
 * form to create one. Server: apps/control/src/projects-routes.ts (owner only). The main agent creates and hands work to projects with
 * its project tool; a project's conversation is an ordinary agent chat conversation.
 * Step O5: each card shows and changes the project's Discord text channel (its "<channel>-task" forum is found or made by the bot).
 */
export const projectsKey=['projects'] as const;
const message=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';
const forumProblems={denied:'봇에 채널 관리 권한이 없어 작업 포럼 없음',unsupported:'커뮤니티 서버가 아니라 작업 포럼 없음',deleted:'작업 포럼이 삭제됨'} as const;
/** The Discord place of a project as one line: its channel, and its task forum or why there is none. */
export function discordLine(item:Pick<ProjectSummary,'discord'>):string{
 const link=item.discord;
 if(!link)return '연결 안 됨';
 return '채널 '+link.channelId+' · '+(link.forumId?'작업 포럼 '+link.forumId:link.forumProblem?forumProblems[link.forumProblem]:'작업 포럼 확인 중');
}

type ProjectFilter='all'|'active'|'paused'|'archived';
const filterLabels:Record<ProjectFilter,string>={all:'모든 프로젝트',active:'활성',paused:'일시정지',archived:'보관됨'};
const filterIcons={all:'projects',active:'refresh',paused:'stop',archived:'folder'} as const;
export function ProjectsPage(){
 const list=useQuery({queryKey:projectsKey,queryFn:async()=>ProjectList.parse(await api('/api/projects')),refetchInterval:15_000});
 const [creating,setCreating]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');
 const [filter,setFilter]=useState<ProjectFilter>('all'),[search,setSearch]=useState('');
 const data=list.data,needle=search.trim().toLocaleLowerCase();
 const matches=(item:ProjectSummary)=>!needle||[item.name,item.slug,item.workDir].some(value=>value?.toLocaleLowerCase().includes(needle));
 const count=(state:ProjectFilter)=>data?state==='all'?data.items.length:data.items.filter(item=>item.state===state).length:undefined;
 const shown=data?.items.filter(item=>(filter==='all'?item.state!=='archived':item.state===filter)&&matches(item))??[],archived=filter==='all'?data?.items.filter(item=>item.state==='archived'&&matches(item))??[]:[];
 const sidebar=<MacSourceList selected={filter} onSelect={key=>setFilter(key as ProjectFilter)} groups={[{id:'projects',title:'보기',items:(Object.keys(filterLabels) as ProjectFilter[]).map(key=>({id:key,label:filterLabels[key],icon:<DesktopIcon name={filterIcons[key]} size={16}/>,badge:count(key)}))}]}/>;
 const toolbar=<><MacSearchField label="프로젝트 검색" placeholder="이름·slug·폴더 검색" value={search} onChange={setSearch}/><button type="button" onClick={()=>setCreating(value=>!value)} aria-expanded={creating}>{creating?'만들기 닫기':'새 프로젝트'}</button></>;
 return <MacWindow title="프로젝트" subtitle={filter==='all'?undefined:filterLabels[filter]} toolbar={toolbar} sidebar={sidebar} sidebarLabel="프로젝트 보기"><div className="projects">
  <p className="projects-intro">프로젝트마다 상주하는 태스크 오케스트레이터가 목표를 이끌고 작업자(하위 에이전트)에게 일을 나눠 줍니다. 메인 대화에서 "프로젝트에 맡겨줘"라고 하면 메인 에이전트가 하달하고, 결과는 그 대화로 돌아옵니다. 비용은 API 환산 금액으로 표시만 합니다.</p>
  {data&&<p className="projects-settings muted">{data.settings.enabled?'새 일 받는 중':'꺼짐 (projects.enabled)'} · 작업자 최대 {data.settings.maxWorkers}개 · 오케스트레이터 {data.settings.tier} 등급 · 메인 대화 {data.settings.mainTier==='heavy'?'heavy 등급':'기본 모델'}</p>}
  {notice&&<p role="status" className="projects-notice">{notice}</p>}
  {error&&<p role="alert" className="error">{error}</p>}
  {creating&&<CreateForm onDone={name=>{setCreating(false);setError('');setNotice('프로젝트 "'+name+'"를 만들었습니다.');}} onError={value=>{setNotice('');setError(value);}}/>}
  {list.error?<p role="alert" className="error">{message(list.error)}</p>:!data?<p role="status">불러오는 중…</p>
   :!data.items.length?<p className="empty">아직 프로젝트가 없습니다. 오래 이어질 일을 "새 프로젝트"로 만들거나 메인 대화에서 에이전트에게 만들어 달라고 하세요.</p>
   :!shown.length&&!archived.length?<MacEmptyState icon="projects" title={needle?'"'+search.trim()+'"와 맞는 프로젝트가 없습니다':filterLabels[filter]+' 프로젝트가 없습니다'}>{needle?'검색어를 바꾸거나 지워 보세요.':'왼쪽에서 다른 보기를 고르세요.'}</MacEmptyState>
   :<>
    {shown.length>0&&<ul className="projects-list" aria-label="프로젝트 목록">{shown.map(item=><ProjectCard key={item.id} item={item} onNotice={value=>{setError('');setNotice(value);}} onError={value=>{setNotice('');setError(value);}}/>)}</ul>}
    {archived.length>0&&<details className="projects-archived"><summary>보관된 프로젝트 {archived.length}개</summary><ul className="projects-list">{archived.map(item=><ProjectCard key={item.id} item={item} onNotice={setNotice} onError={setError}/>)}</ul></details>}
   </>}
 </div></MacWindow>;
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
   <div><dt>Discord</dt><dd>{discordLine(item)}</dd></div>
  </dl>
  {item.state!=='archived'&&<DiscordLink item={item} onNotice={onNotice} onError={onError}/>}
  <div className="projects-actions">
   <button type="button" onClick={open}>대화 열기</button>
   {item.state==='active'&&<button type="button" className="secondary" disabled={busy} onClick={()=>void change('paused','"'+item.name+'"를 일시정지했습니다.')}>일시정지</button>}
   {item.state!=='active'&&<button type="button" className="secondary" disabled={busy} onClick={()=>void change('active','"'+item.name+'"를 다시 시작했습니다.')}>다시 시작</button>}
   {item.state!=='archived'&&<button type="button" className="danger" disabled={busy} onClick={()=>{if(window.confirm('"'+item.name+'" 프로젝트를 보관할까요? 대화 기록과 작업 폴더는 그대로 남고, 진행 중인 실행은 멈춥니다.'))void change('archived','"'+item.name+'"를 보관했습니다.');}}>보관</button>}
  </div>
 </li>;
}

/** Links the project to a Discord text channel (its id), a new private channel the bot makes, or unlinks it. */
function DiscordLink({item,onNotice,onError}:{item:ProjectSummary;onNotice:(text:string)=>void;onError:(text:string)=>void}){
 const cache=useQueryClient(),[busy,setBusy]=useState(false),[channel,setChannel]=useState(''),id=useId();
 const send=async(value:string)=>{
  setBusy(true);
  try{const result=await api<{message:string}>('/api/projects/'+item.id+'/discord',{channel:value});onNotice(result.message);setChannel('');await cache.invalidateQueries({queryKey:projectsKey});}
  catch(error){onError(message(error));}finally{setBusy(false);}
 };
 return <details className="projects-discord">
  <summary>Discord 채널 {item.discord?'바꾸기':'연결'}</summary>
  <p className="muted">채널의 메시지는 이 프로젝트 대화로 가고, 작업자·하달은 같은 카테고리의 "채널이름-task" 포럼 게시물로 기록됩니다(없으면 봇이 같은 권한으로 만듭니다).</p>
  <div className="projects-actions">
   <label htmlFor={id}>채널 ID<input id={id} value={channel} inputMode="numeric" pattern="[0-9]{5,25}" onChange={event=>setChannel(event.target.value.trim())} placeholder="예: 1234567890"/></label>
   <button type="button" disabled={busy||!/^\d{5,25}$/.test(channel)} onClick={()=>void send(channel)}>연결</button>
   <button type="button" className="secondary" disabled={busy} onClick={()=>void send('new')}>새 비공개 채널 만들기</button>
   {item.discord&&<button type="button" className="danger" disabled={busy} onClick={()=>void send('none')}>연결 해제</button>}
  </div>
 </details>;
}

function CreateForm({onDone,onError}:{onDone:(name:string)=>void;onError:(text:string)=>void}){
 const cache=useQueryClient(),[busy,setBusy]=useState(false),base=useId();
 const [name,setName]=useState(''),[slug,setSlug]=useState(''),[workDir,setWorkDir]=useState(''),[charter,setCharter]=useState(''),[discord,setDiscord]=useState('');
 const submit=async(event:FormEvent)=>{
  event.preventDefault();setBusy(true);
  try{
   const made=await api<{discordError?:string}>('/api/projects',{name:name.trim(),workDir:workDir.trim(),...slug.trim()?{slug:slug.trim()}:{},...charter.trim()?{charter}:{},...discord.trim()?{discordChannel:discord.trim()}:{}});
   await cache.invalidateQueries({queryKey:projectsKey});onDone(name.trim());
   if(made?.discordError)onError('프로젝트는 만들었지만 Discord 채널은 연결하지 못했습니다: '+made.discordError);
  }catch(error){onError(message(error));}finally{setBusy(false);}
 };
 return <form className="projects-create" onSubmit={event=>void submit(event)} aria-label="새 프로젝트">
  <div className="projects-create-grid">
   <label htmlFor={base+'name'}>이름<input id={base+'name'} value={name} maxLength={projectLimits.nameMax} required onChange={event=>setName(event.target.value)} placeholder="예: 결제 모듈 개편"/></label>
   <label htmlFor={base+'slug'}>slug (선택)<input id={base+'slug'} value={slug} maxLength={40} pattern="[a-z0-9][a-z0-9\-]{1,38}[a-z0-9]" onChange={event=>setSlug(event.target.value)} placeholder="비우면 이름에서 만듭니다"/></label>
   <label htmlFor={base+'dir'} className="projects-create-wide">작업 폴더 (절대 경로)<input id={base+'dir'} value={workDir} required onChange={event=>setWorkDir(event.target.value)} placeholder="/Users/me/code/my-project"/></label>
   <label htmlFor={base+'discord'}>Discord 채널 (선택)<input id={base+'discord'} value={discord} pattern="[0-9]{5,25}|new" onChange={event=>setDiscord(event.target.value)} placeholder="채널 ID 또는 new"/></label>
   <label htmlFor={base+'charter'} className="projects-create-wide">헌장 (선택: 목표·범위·완료 기준·하지 말 것)<textarea id={base+'charter'} rows={4} value={charter} maxLength={projectLimits.charterMax} onChange={event=>setCharter(event.target.value)}/></label>
  </div>
  <div className="projects-actions"><button type="submit" disabled={busy||!name.trim()||!workDir.trim()}>{busy?'만드는 중…':'만들기'}</button></div>
 </form>;
}
