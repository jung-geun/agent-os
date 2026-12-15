import {useEffect,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import {LegacyConnections,useLegacyCount} from './remote-agents-legacy.tsx';
import './remote-agents.css';

/*
 * 원격 에이전트: OpenClaw · Hermes Agent · AgentOS installations on registered SSH servers (apps/control/src/remote-agents.ts).
 * Server cards (detected kind, version, service, loopback port), the install wizard (server → kind → exact command preview → owner approval →
 * step log), management buttons, logs/config/status views, a conversation window per agent, "모델 연결…" (one API-key model connection of this
 * Mac → the agent; subscriptions are shown disabled with the reason; the key is only a placeholder in the preview), and agent-proposed plans.
 * Everything goes over SSH; no port is opened on the server.
 */

type Kind='openclaw'|'hermes'|'agentos';
type Service='active'|'inactive'|'failed'|'activating'|'absent'|'unknown';
interface Detected {kind:Kind;installed:boolean;version:string|null;bin:string|null;service:Service;serviceUnit:string|null;config:string|null;home:string|null;port:number|null;portNote:string|null}
interface Detection {checkedAt:string;ok:boolean;error:string|null;os:string|null;arch:string|null;user:string|null;systemd:boolean|null;agents:Record<Kind,Detected>}
interface Session {id:string;title:string;updatedAt:string}
interface AgentView {id:string;hostId:string;alias:string;kind:Kind;label:string;source:'detected'|'installed'|'attached';createdAt:string;detected:Detected;sessions:Session[];busy:string|null;queued?:string[]}
interface HostView {id:string;alias:string;label:string;target:string;fingerprint:string;auth:string;detection:Detection|null;busy:string|null;busyKinds?:Kind[];agents:AgentView[]}
type Action='install'|'update'|'uninstall'|'model';
interface ModelTarget {connectionId:string;providerId:string;providerLabel:string;label:string;methodId:string;model:string;remoteProvider:string;envVar:string|null}
interface ModelCandidate {id:string;label:string;providerId:string;providerLabel:string;methodId:string;status:string;class:'api_key'|'subscription'|'imported_login'|'other';eligible:boolean;reason:string|null;models:string[];support:Record<Kind,{ok:boolean;reason:string|null}>}
interface ModelConnections {items:ModelCandidate[];error:string|null}
interface PlanSummary {id:string;hostId:string;alias:string;target:string;kind:Kind;kindLabel:string;action:Action;options:{service:boolean;purge:boolean};model?:ModelTarget|null;hash:string;origin:{kind:'owner';id:string}|{kind:'agent';actor:string;requester:string};reason:string|null;state:string;createdAt:string;expiresAt:string;error:string|null}
interface PlanDetail extends PlanSummary {steps:{id:string;label:string;shell:string;script:string;timeoutMs:number;stdin:string|null;note:string|null}[];purgeConfirm:string|null;warnings:string[]}
interface JobStep {id:string;label:string;state:'pending'|'running'|'ok'|'failed'|'skipped'|'cancelled';startedAt:string|null;endedAt:string|null;exitCode:number|null;note?:string}
interface Job {id:string;planId:string;hostId:string;alias:string;kind:Kind;action:Action;state:'queued'|'running'|'succeeded'|'failed'|'cancelled';queuedBehind?:string|null;steps:JobStep[];failedStep:string|null;error:string|null;startedAt:string;endedAt:string|null;log:string[];logStart:number;logTotal:number}
interface KindInfo {label:string;docs:string[];serviceDefault:boolean;logs:string[]}
interface Overview {hosts:HostView[];orphaned:AgentView[];plans:PlanSummary[];jobs:Job[];legacy:{items:unknown[];error:string|null};kinds:Record<Kind,KindInfo>;agentosInstall:{method:string;sourceDir:string;sourceRoot:string};modelConnections?:ModelConnections}
interface CommandResult {ok:boolean;exitCode:number|null;output:string;truncated:boolean}
interface SendRun {id:string;agentId:string;alias:string;kind:Kind;state:'running'|'succeeded'|'failed'|'cancelled';partial:string;text:string;sessionId:string|null;error:string|null;startedAt:string;endedAt:string|null;elapsedMs:number}

const root='/api/remote-agents';
const overviewKey=['remote-agents'];
const kinds:readonly Kind[]=['openclaw','hermes','agentos'];
const kindNames:Record<Kind,string>={openclaw:'OpenClaw',hermes:'Hermes Agent',agentos:'AgentOS'};
const actionNames:Record<Action,string>={install:'설치',update:'업데이트',uninstall:'제거',model:'모델 연결'};
const serviceNames:Record<Service,string>={active:'실행 중',inactive:'정지',failed:'실패',activating:'시작 중',absent:'서비스 없음',unknown:'알 수 없음'};
const stepNames:Record<JobStep['state'],string>={pending:'대기',running:'진행 중',ok:'완료',failed:'실패',skipped:'건너뜀',cancelled:'취소'};
const messageOf=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const when=(value:string|null|undefined)=>value?new Date(value).toLocaleString('ko-KR'):'-';
const queryOptions={retry:false as const,refetchOnWindowFocus:false as const};

function useOverview(){
 return useQuery({queryKey:overviewKey,queryFn:()=>api<Overview>(root),...queryOptions,refetchInterval:query=>query.state.data&&(query.state.data.jobs.some(job=>job.state==='running'||job.state==='queued')||query.state.data.hosts.some(host=>host.busy))?5000:30000});
}

function JobProgress({jobId,onClose}:{jobId:string;onClose:()=>void}){
 const cache=useQueryClient();
 const [job,setJob]=useState<Job|null>(null),[lines,setLines]=useState<string[]>([]),[error,setError]=useState(''),[cancelling,setCancelling]=useState(false);
 const count=useRef(0),logBox=useRef<HTMLPreElement>(null);
 useEffect(()=>{
  let stopped=false,timer=0;count.current=0;setLines([]);
  async function poll(){
   try{
    const next=await api<Job>(root+'/jobs/'+encodeURIComponent(jobId)+'?after='+count.current);
    if(stopped)return;
    count.current=next.logTotal;setJob(next);if(next.log.length)setLines(current=>[...current,...next.log].slice(-3000));setError('');
    if(next.state==='running'||next.state==='queued')timer=window.setTimeout(()=>void poll(),1500);else void cache.invalidateQueries({queryKey:overviewKey});
   }catch(reason){if(!stopped){setError(messageOf(reason));timer=window.setTimeout(()=>void poll(),5000);}}
  }
  void poll();
  return()=>{stopped=true;window.clearTimeout(timer);};
 },[jobId,cache]);
 useEffect(()=>{const box=logBox.current;if(box)box.scrollTop=box.scrollHeight;},[lines]);
 async function cancel(){setCancelling(true);try{await api(root+'/jobs/'+encodeURIComponent(jobId)+'/cancel',{});}catch(reason){setError(messageOf(reason));}finally{setCancelling(false);}}
 return <section className="remote-job" aria-label="원격 작업 진행">
  <div className="remote-row"><h3>{job?kindNames[job.kind]+' '+actionNames[job.action]+' · '+job.alias:'작업 불러오는 중…'}</h3><span className="remote-badge" data-state={job?.state??'running'}>{job?{queued:'대기 중',running:'진행 중',succeeded:'완료',failed:'실패',cancelled:'취소됨'}[job.state]:'…'}</span></div>
  {job?.state==='queued'&&<p className="remote-note" role="status">⏳ 앞 작업이 끝나면 승인 순서대로 자동 실행합니다{job.queuedBehind?' · 앞 작업: '+job.queuedBehind:''}. 실행 직전에 계획을 다시 확인합니다.</p>}
  {job&&<ol className="remote-steps">{job.steps.map(step=><li key={step.id} data-state={step.state}><strong>{step.label}</strong><span>{stepNames[step.state]}{step.exitCode!==null&&step.state!=='ok'?' · 종료 코드 '+step.exitCode:''}</span>{step.note&&<small>{step.note}</small>}</li>)}</ol>}
  {job?.error&&<p className="error" role="alert">멈춘 곳: <strong>{job.steps.find(step=>step.id===job.failedStep)?.label??job.failedStep}</strong> · {job.error}</p>}
  {error&&<p className="error" role="alert">진행 상황 조회 실패: {error}</p>}
  <pre ref={logBox} className="remote-log" aria-label="단계별 로그" tabIndex={0}>{lines.join('\n')||'로그를 기다리는 중…'}</pre>
  <div className="external-actions">{(job?.state==='running'||job?.state==='queued')&&<button type="button" className="secondary" disabled={cancelling} onClick={()=>void cancel()}>{cancelling?'취소 요청 중…':job.state==='queued'?'대기 취소 (아직 실행 전)':'작업 취소 (진행 중 단계의 원격 효과는 불확실)'}</button>}<button type="button" className="secondary" onClick={onClose}>닫기</button></div>
 </section>;
}

function PlanReview({plan,onClose,onStarted}:{plan:PlanDetail;onClose:()=>void;onStarted:(jobId:string)=>void}){
 const cache=useQueryClient();
 const [approved,setApproved]=useState(false),[confirm,setConfirm]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const purgeReady=!plan.purgeConfirm||confirm===plan.purgeConfirm;
 async function approve(){
  if(!approved||!purgeReady)return;setBusy(true);setError('');
  try{const job=await api<Job>(root+'/plans/'+encodeURIComponent(plan.id)+'/approve',{hash:plan.hash,...plan.purgeConfirm?{confirm}:{}});await cache.invalidateQueries({queryKey:overviewKey});onStarted(job.id);}
  catch(reason){setError(messageOf(reason));await cache.invalidateQueries({queryKey:overviewKey});}finally{setBusy(false);}
 }
 async function reject(){setBusy(true);try{await api(root+'/plans/'+encodeURIComponent(plan.id)+'/reject',{});await cache.invalidateQueries({queryKey:overviewKey});onClose();}catch(reason){setError(messageOf(reason));}finally{setBusy(false);}}
 return <section className="remote-plan" aria-label="실행할 명령 미리보기">
  <h3>{plan.kindLabel} {actionNames[plan.action]} · {plan.alias} <small>({plan.target})</small></h3>
  {plan.model&&<p className="remote-model-summary">이 Mac의 <strong>{plan.model.label}</strong> ({plan.model.providerLabel} API 키) → {plan.kindLabel} · 모델 <code>{plan.model.model}</code></p>}
  {plan.origin.kind==='agent'&&<p className="remote-note">에이전트가 제안한 작업입니다 · 요청자: {plan.origin.requester}{plan.reason&&<> · 이유(에이전트 작성, 그대로 믿지 마세요): {plan.reason}</>}</p>}
  <ul className="remote-warnings">{plan.warnings.map(item=><li key={item}>{item}</li>)}</ul>
  <ol className="remote-plan-steps">{plan.steps.map(step=><li key={step.id}><details><summary><strong>{step.label}</strong> <small>{step.shell} · 최대 {Math.round(step.timeoutMs/60000)}분{step.stdin==='source-tar'?' · 표준입력: 소스 tar':''}</small></summary>{step.stdin&&step.stdin!=='source-tar'&&<p className="remote-stdin">표준입력: <code>{step.stdin}</code></p>}<pre className="remote-script">{step.script}</pre></details>{step.note&&<small className="remote-note">{step.note}</small>}</li>)}</ol>
  <p className="muted">지문 <code>{plan.hash.slice(0,16)}…</code> · 만료 {when(plan.expiresAt)} · 승인하면 서버 등록·명령이 바뀌지 않았는지 다시 확인한 뒤 위 순서대로 실행합니다. 대화형 입력은 받지 않습니다.</p>
  {plan.purgeConfirm&&<label className="remote-field">데이터까지 지우려면 서버 별칭 <code>{plan.purgeConfirm}</code>을 입력하세요<input value={confirm} onChange={event=>setConfirm(event.target.value)} autoComplete="off" spellCheck={false}/></label>}
  <label className="external-check"><input type="checkbox" checked={approved} onChange={event=>setApproved(event.target.checked)}/>위 명령을 확인했고 이 서버에서 실행하는 것을 승인합니다.</label>
  {error&&<p className="error" role="alert">{error}</p>}
  <div className="external-actions"><button type="button" disabled={busy||!approved||!purgeReady} onClick={()=>void approve()}>{busy?'처리 중…':'승인하고 실행'}</button>{plan.origin.kind==='agent'?<button type="button" className="secondary" disabled={busy} onClick={()=>void reject()}>제안 거절</button>:null}<button type="button" className="secondary" disabled={busy} onClick={onClose}>닫기</button></div>
 </section>;
}

function InstallWizard({overview,preset,onClose,onPlan}:{overview:Overview;preset:{hostId?:string;kind?:Kind};onClose:()=>void;onPlan:(plan:PlanDetail)=>void}){
 const [hostId,setHostId]=useState(preset.hostId??overview.hosts[0]?.id??''),[kind,setKind]=useState<Kind>(preset.kind??'openclaw');
 const [service,setService]=useState(overview.kinds[preset.kind??'openclaw']?.serviceDefault??true),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{setService(overview.kinds[kind]?.serviceDefault??true);},[kind,overview.kinds]);
 const host=overview.hosts.find(item=>item.id===hostId),already=host?.detection?.agents[kind]?.installed;
 async function preview(event:FormEvent){
  event.preventDefault();if(!hostId)return;setBusy(true);setError('');
  try{onPlan(await api<PlanDetail>(root+'/plans',{hostId,kind,action:'install',options:{service,purge:false}}));}catch(reason){setError(messageOf(reason));}finally{setBusy(false);}
 }
 if(!overview.hosts.length)return <section className="remote-plan"><h3>설치하기</h3><p>먼저 <strong>SSH 서버</strong> 탭에서 서버를 등록하세요. 원격 에이전트는 등록된 SSH 서버 위에만 설치합니다.</p><button type="button" className="secondary" onClick={onClose}>닫기</button></section>;
 return <form className="remote-plan" onSubmit={event=>void preview(event)} aria-label="원격 에이전트 설치">
  <h3>설치하기</h3>
  <ol className="remote-wizard">
   <li><label className="remote-field">1. 서버<select value={hostId} onChange={event=>setHostId(event.target.value)}>{overview.hosts.map(item=><option key={item.id} value={item.id}>{item.alias} · {item.target}</option>)}</select></label></li>
   <li><fieldset className="remote-kinds"><legend>2. 종류</legend>{kinds.map(value=><label key={value} className="remote-kind" data-selected={kind===value}><input type="radio" name="remote-kind" value={value} checked={kind===value} onChange={()=>setKind(value)}/><strong>{kindNames[value]}</strong><small>{value==='openclaw'?'공식 install.sh (npm 전역)':value==='hermes'?'공식 install.sh (--non-interactive)':overview.agentosInstall.method==='source-tar'?'이 AgentOS의 소스를 보내 install-linux.sh':'npm 패키지'}</small></label>)}</fieldset></li>
   <li><label className="external-check"><input type="checkbox" checked={service} onChange={event=>setService(event.target.checked)}/>백그라운드 서비스도 등록 (systemd 사용자 서비스){kind==='openclaw'&&' — 온보딩(모델 인증) 전이면 실패할 수 있어 기본은 꺼짐'}</label></li>
  </ol>
  {already&&<p className="remote-note">이 서버에는 이미 {kindNames[kind]} {host?.detection?.agents[kind]?.version??''}이(가) 감지되었습니다. 업데이트는 에이전트 카드에서 하세요.</p>}
  <p className="muted">3. 다음 화면에서 실행할 명령을 모두 확인한 뒤 4. 승인하면 단계별 로그가 표시됩니다. 참고: {overview.kinds[kind]?.docs.filter(doc=>doc.startsWith('http')).slice(0,2).map(doc=><a key={doc} href={doc} target="_blank" rel="noreferrer">{doc.replace(/^https:\/\//,'')}</a>).reduce<ReactNode[]>((all,item,index)=>index?[...all,' · ',item]:[item],[])}</p>
  {error&&<p className="error" role="alert">{error}</p>}
  <div className="external-actions"><button type="submit" disabled={busy||!hostId}>{busy?'만드는 중…':'명령 미리보기'}</button><button type="button" className="secondary" onClick={onClose}>취소</button></div>
 </form>;
}

function OutputView({title,result,onClose}:{title:string;result:CommandResult;onClose:()=>void}){
 return <div className="remote-output"><div className="remote-row"><strong>{title}</strong><span className="muted">{result.ok?'':'종료 코드 '+String(result.exitCode)}{result.truncated?' · 잘림':''}</span><button type="button" className="secondary" onClick={onClose}>닫기</button></div><pre className="remote-log" tabIndex={0}>{result.output||'(출력 없음)'}</pre></div>;
}

interface ChatItem {id:string;question:string;run:SendRun|null;error:string|null}
function AgentChat({agent}:{agent:AgentView}){
 const cache=useQueryClient();
 const [session,setSession]=useState<string>(agent.sessions[0]?.id??''),[draft,setDraft]=useState(''),[items,setItems]=useState<ChatItem[]>([]),[busy,setBusy]=useState(false);
 const timers=useRef(new Set<number>());
 useEffect(()=>()=>{for(const timer of timers.current)window.clearTimeout(timer);},[]);
 const running=items.find(item=>item.run?.state==='running');
 function update(id:string,patch:Partial<ChatItem>){setItems(current=>current.map(item=>item.id===id?{...item,...patch}:item));}
 function poll(id:string,runId:string){
  const timer=window.setTimeout(async()=>{timers.current.delete(timer);
   try{const run=await api<SendRun>(root+'/runs/'+encodeURIComponent(runId));update(id,{run});if(run.state==='running')poll(id,runId);else{if(run.sessionId)setSession(run.sessionId);void cache.invalidateQueries({queryKey:overviewKey});}}
   catch(reason){update(id,{error:messageOf(reason)});}
  },1200);timers.current.add(timer);
 }
 async function send(event:FormEvent){
  event.preventDefault();const message=draft.trim();if(!message||running||busy)return;setBusy(true);
  const id=crypto.randomUUID();setItems(current=>[...current,{id,question:message,run:null,error:null}]);setDraft('');
  try{const run=await api<SendRun>(root+'/'+encodeURIComponent(agent.id)+'/send',{message,...session?{sessionId:session}:{}});update(id,{run});poll(id,run.id);}
  catch(reason){update(id,{error:messageOf(reason)});}finally{setBusy(false);}
 }
 async function cancel(){if(!running?.run)return;try{await api(root+'/runs/'+encodeURIComponent(running.run.id)+'/cancel',{});}catch(reason){update(running.id,{error:messageOf(reason)});}}
 return <div className="remote-chat" aria-label={agent.label+'에 명령 보내기'}>
  <label className="remote-field">대화<select value={session} disabled={Boolean(running)} onChange={event=>{setSession(event.target.value);setItems([]);}}><option value="">새 대화</option>{agent.sessions.map(item=><option key={item.id} value={item.id}>{item.title||item.id} · {when(item.updatedAt)}</option>)}{session&&!agent.sessions.some(item=>item.id===session)&&<option value={session}>{session}</option>}</select></label>
  <ol className="remote-chat-log" aria-live="polite">
   {items.map(item=><li key={item.id}><p className="remote-chat-q">{item.question}</p>
    {item.error?<p className="error">{item.error}</p>:!item.run?<p className="muted">보내는 중…</p>:item.run.state==='running'?<div className="remote-chat-a" data-state="running"><small>응답 기다리는 중 · {Math.round(item.run.elapsedMs/1000)}초</small>{item.run.partial&&<p>{item.run.partial}</p>}</div>
     :<div className="remote-chat-a" data-state={item.run.state}><small>{item.run.state==='succeeded'?'완료':item.run.state==='cancelled'?'취소됨':'실패'} · {Math.round(item.run.elapsedMs/1000)}초{item.run.sessionId?' · 대화 '+item.run.sessionId:''}</small>{item.run.error&&<p className="error">{item.run.error}</p>}<p>{item.run.text||'(빈 응답)'}</p></div>}
   </li>)}
  </ol>
  <form className="remote-chat-form" onSubmit={event=>void send(event)}>
   <label className="remote-field">{kindNames[agent.kind]}에게 보낼 작업<textarea rows={3} maxLength={32000} value={draft} onChange={event=>setDraft(event.target.value)} placeholder="예: 저장소의 실패한 테스트를 찾아 원인을 정리해 줘"/></label>
   <p className="muted">SSH로 {agent.kind==='openclaw'?'openclaw agent':agent.kind==='hermes'?'hermes chat --oneshot':'agentos chat'}에 전달합니다. 원격 에이전트의 도구 실행과 모델 사용료가 생길 수 있습니다.</p>
   <div className="external-actions"><button type="submit" disabled={!draft.trim()||Boolean(running)||busy}>보내기</button>{running&&<button type="button" className="secondary" onClick={()=>void cancel()}>응답 기다리기 취소</button>}</div>
  </form>
 </div>;
}

const classNames:Record<ModelCandidate['class'],string>={api_key:'API 키',subscription:'구독 로그인',imported_login:'가져온 로그인',other:'기타'};
/** "모델 연결…": pick one API-key connection of this Mac (others are listed disabled with the reason) and a model, then preview the plan. */
function ModelConnect({agent,models,onPlan,onClose}:{agent:AgentView;models:ModelConnections|undefined;onPlan:(plan:PlanDetail)=>void;onClose:()=>void}){
 const items=models?.items??[];
 const usable=(item:ModelCandidate)=>item.eligible&&item.support[agent.kind].ok;
 const [connectionId,setConnectionId]=useState(items.find(usable)?.id??''),[model,setModel]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const chosen=items.find(item=>item.id===connectionId);
 const firstModel=chosen?.models[0]??'';
 useEffect(()=>{setModel(firstModel);},[connectionId,firstModel]);
 async function preview(event:FormEvent){
  event.preventDefault();if(!chosen)return;setBusy(true);setError('');
  try{onPlan(await api<PlanDetail>(root+'/plans',{hostId:agent.hostId,kind:agent.kind,action:'model',connectionId:chosen.id,...model.trim()?{model:model.trim()}:{}}));}catch(reason){setError(messageOf(reason));}finally{setBusy(false);}
 }
 return <form className="remote-model" onSubmit={event=>void preview(event)} aria-label={agent.label+'에 모델 연결'}>
  <div className="remote-row"><strong>모델 연결 · {kindNames[agent.kind]}</strong><button type="button" className="secondary" onClick={onClose}>닫기</button></div>
  <p className="muted">이 Mac의 API 키 연결 하나를 이 에이전트에 넣습니다. 키는 승인한 뒤 실행할 때만 읽어 SSH 표준입력으로 보냅니다. 구독 로그인은 옮기지 않습니다(이 Mac의 로그인이 풀릴 수 있음).</p>
  {models?.error&&<p className="error" role="alert">{models.error}</p>}
  {items.length===0?<p className="muted">이 Mac에 모델 연결이 없습니다. 모델 탭에서 API 키 연결을 먼저 추가하세요.</p>
   :<fieldset className="remote-model-list"><legend>이 Mac의 모델 연결</legend>{items.map(item=>{const ok=usable(item),why=item.eligible?item.support[agent.kind].reason:item.reason;return <label key={item.id} className="remote-model-option" data-disabled={!ok} data-selected={connectionId===item.id}>
    <input type="radio" name={'remote-model-'+agent.id} value={item.id} checked={connectionId===item.id} disabled={!ok} onChange={()=>setConnectionId(item.id)}/>
    <span><strong>{item.label}</strong> <small>{item.providerLabel} · {classNames[item.class]}</small>{!ok&&why&&<small className="remote-model-why">{why}</small>}</span>
   </label>;})}</fieldset>}
  {chosen&&<label className="remote-field">모델{chosen.models.length?<select value={model} onChange={event=>setModel(event.target.value)}>{chosen.models.map(id=><option key={id} value={id}>{id}</option>)}</select>:<input value={model} onChange={event=>setModel(event.target.value)} placeholder="모델 id" autoComplete="off" spellCheck={false}/>}</label>}
  {error&&<p className="error" role="alert">{error}</p>}
  <div className="external-actions"><button type="submit" disabled={busy||!chosen||!usable(chosen)}>{busy?'만드는 중…':'명령 미리보기'}</button></div>
 </form>;
}

/** AgentOS `service`: the systemd user unit's journal (agentos.service), where a supervisor that never starts Control says why. */
const logLabel=(name:string)=>name==='service'?'service (systemd 저널)':name;
type Panel={kind:'status'|'logs'|'config';title:string;result:CommandResult}|{kind:'chat'}|{kind:'model'}|null;
function AgentCard({agent,info,models,onPlan}:{agent:AgentView;info:KindInfo|undefined;models?:ModelConnections|undefined;onPlan:(plan:PlanDetail)=>void}){
 const cache=useQueryClient();
 const [panel,setPanel]=useState<Panel>(null),[busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[lines,setLines]=useState(200),[logName,setLogName]=useState(info?.logs[0]??''),[purge,setPurge]=useState(false),[removing,setRemoving]=useState(false);
 const d=agent.detected;
 async function run<T>(label:string,work:()=>Promise<T>){setBusy(label);setError('');setNotice('');try{return await work();}catch(reason){setError(messageOf(reason));return undefined;}finally{setBusy('');}}
 const show=async(kind:'status'|'logs'|'config')=>{const path=kind==='logs'?'/logs?'+new URLSearchParams({lines:String(lines),...logName?{name:logName}:{}}):'/'+kind;const result=await run(kind,()=>api<CommandResult&{name?:string}>(root+'/'+encodeURIComponent(agent.id)+path));if(result){setPanel({kind,title:kind==='status'?'상태':kind==='logs'?'로그 '+(result.name??'')+' · 최근 '+lines+'줄':'설정 (비밀값 가림)',result});if(kind==='status')void cache.invalidateQueries({queryKey:overviewKey});}};
 const manage=async(action:'start'|'stop'|'restart')=>{const result=await run(action,()=>api<CommandResult&{action:string}>(root+'/'+encodeURIComponent(agent.id)+'/action',{action}));if(result){setNotice((action==='start'?'시작':action==='stop'?'정지':'재시작')+(result.ok?' 완료':' 실패 (종료 코드 '+String(result.exitCode)+')'));setPanel({kind:'status',title:action+' 결과',result});void cache.invalidateQueries({queryKey:overviewKey});}};
 const plan=async(action:'update'|'uninstall')=>{const result=await run(action,()=>api<PlanDetail>(root+'/plans',{hostId:agent.hostId,kind:agent.kind,action,options:{purge:action==='uninstall'&&purge}}));if(result){setRemoving(false);onPlan(result);}};
 const forget=async()=>{const result=await run('forget',()=>api<{note:string}>(root+'/'+encodeURIComponent(agent.id),{},'DELETE'));if(result)void cache.invalidateQueries({queryKey:overviewKey});};
 const locked=Boolean(busy)||Boolean(agent.busy);
 return <article className="remote-agent" data-kind={agent.kind}>
  <header className="remote-row"><h4>{kindNames[agent.kind]}</h4><span className="remote-badge" data-service={d.installed?d.service:'missing'}>{d.installed?serviceNames[d.service]:'설치 안 됨'}</span></header>
  <dl className="ragent-facts">
   <div><dt>버전</dt><dd>{d.version??'-'}</dd></div>
   <div><dt>포트</dt><dd>{d.port?d.port:'-'}{d.port&&<small>{d.portNote}</small>}</dd></div>
   <div><dt>설정</dt><dd><code>{d.config??d.home??'-'}</code></dd></div>
   <div><dt>등록</dt><dd>{agent.source==='installed'?'AgentOS가 설치':agent.source==='detected'?'감지됨':'추가함'}</dd></div>
  </dl>
  {agent.busy&&<p className="remote-note">작업 중: {agent.busy}{agent.queued?.length?' · 대기 '+agent.queued.length+'개: '+agent.queued.join(', '):''}</p>}
  {error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  <div className="external-actions remote-buttons">
   <button type="button" disabled={!d.installed} onClick={()=>setPanel(panel?.kind==='chat'?null:{kind:'chat'})} aria-pressed={panel?.kind==='chat'}>명령 보내기</button>
   <button type="button" className="secondary" disabled={locked} onClick={()=>void show('status')}>{busy==='status'?'확인 중…':'상태'}</button>
   <button type="button" className="secondary" disabled={locked||!d.installed} onClick={()=>void manage('start')}>{busy==='start'?'…':'시작'}</button>
   <button type="button" className="secondary" disabled={locked||!d.installed} onClick={()=>void manage('stop')}>{busy==='stop'?'…':'정지'}</button>
   <button type="button" className="secondary" disabled={locked||!d.installed} onClick={()=>void manage('restart')}>{busy==='restart'?'…':'재시작'}</button>
   <button type="button" className="secondary" disabled={locked||!d.installed} onClick={()=>setPanel(panel?.kind==='model'?null:{kind:'model'})} aria-pressed={panel?.kind==='model'}>모델 연결…</button>
  </div>
  <details className="remote-more"><summary>로그 · 설정 · 업데이트 · 제거</summary>
   <div className="remote-inline">
    <label className="remote-field">로그{(info?.logs.length??0)>1&&<select value={logName} onChange={event=>setLogName(event.target.value)}>{info?.logs.map(name=><option key={name} value={name}>{logLabel(name)}</option>)}</select>}</label>
    <label className="remote-field">줄 수<select value={lines} onChange={event=>setLines(Number(event.target.value))}>{[50,200,500,1000].map(value=><option key={value} value={value}>{value}</option>)}</select></label>
    <button type="button" className="secondary" disabled={locked} onClick={()=>void show('logs')}>{busy==='logs'?'읽는 중…':'로그 보기'}</button>
    <button type="button" className="secondary" disabled={locked} onClick={()=>void show('config')}>{busy==='config'?'읽는 중…':'설정 보기'}</button>
   </div>
   <div className="external-actions"><button type="button" className="secondary" disabled={locked||!d.installed} onClick={()=>void plan('update')}>업데이트…</button><button type="button" className="secondary" disabled={locked||!d.installed} onClick={()=>setRemoving(value=>!value)}>제거…</button><button type="button" className="secondary" disabled={locked} onClick={()=>void forget()}>목록에서 빼기</button></div>
   {removing&&<div className="external-removal"><p>서비스를 멈추고 프로그램을 제거합니다. 기본으로 <strong>데이터 폴더는 남깁니다.</strong></p><label className="external-check"><input type="checkbox" checked={purge} onChange={event=>setPurge(event.target.checked)}/>데이터 폴더까지 삭제 (승인할 때 서버 별칭을 입력해야 함)</label><button type="button" disabled={locked} onClick={()=>void plan('uninstall')}>제거 명령 미리보기</button></div>}
  </details>
  {panel?.kind==='chat'?<AgentChat agent={agent}/>:panel?.kind==='model'?<ModelConnect agent={agent} models={models} onClose={()=>setPanel(null)} onPlan={next=>{setPanel(null);onPlan(next);}}/>:panel&&<OutputView title={panel.title} result={panel.result} onClose={()=>setPanel(null)}/>}
 </article>;
}

function HostCard({host,overview,onInstall,onPlan}:{host:HostView;overview:Overview;onInstall:(hostId:string,kind?:Kind)=>void;onPlan:(plan:PlanDetail)=>void}){
 const cache=useQueryClient();const [busy,setBusy]=useState(false),[error,setError]=useState('');
 async function detect(){setBusy(true);setError('');try{await api(root+'/hosts/'+encodeURIComponent(host.id)+'/detect',{});await cache.invalidateQueries({queryKey:overviewKey});}catch(reason){setError(messageOf(reason));}finally{setBusy(false);}}
 const detection=host.detection,missing=kinds.filter(kind=>!host.agents.some(agent=>agent.kind===kind));
 return <section className="remote-host" aria-label={'서버 '+host.alias}>
  <header className="remote-row"><div className="remote-host-title"><h3>{host.alias}</h3><span className="muted">{host.label!==host.alias?host.label+' · ':''}{host.target}</span></div><button type="button" className="secondary" disabled={busy||Boolean(host.busy)} onClick={()=>void detect()}>{busy?'감지 중…':detection?'다시 감지':'감지'}</button></header>
  <p className="muted remote-host-meta">{detection?<>마지막 감지 {when(detection.checkedAt)}{detection.os&&<> · {detection.os} {detection.arch} · 사용자 {detection.user}{detection.systemd===false?' · systemd 사용자 서비스 없음':''}</>}</>:'아직 감지하지 않았습니다. 감지는 읽기 전용 명령만 실행합니다.'}{host.busy&&<> · 작업 중: {host.busy}</>}</p>
  {detection&&!detection.ok&&<p className="error" role="alert">감지 실패: {detection.error}</p>}
  {error&&<p className="error" role="alert">{error}</p>}
  {host.agents.length>0?<div className="remote-agents-grid">{host.agents.map(agent=><AgentCard key={agent.id} agent={agent} info={overview.kinds[agent.kind]} models={overview.modelConnections} onPlan={onPlan}/>)}</div>:detection?.ok&&<p className="muted">이 서버에서 OpenClaw · Hermes · AgentOS를 찾지 못했습니다.</p>}
  {missing.length>0&&<div className="external-actions">{missing.map(kind=><button key={kind} type="button" className="secondary" disabled={Boolean(host.busyKinds?.includes(kind))} onClick={()=>onInstall(host.id,kind)}>{kindNames[kind]} 설치…</button>)}</div>}
 </section>;
}

export function RemoteAgentsPanel(){
 const overview=useOverview(),cache=useQueryClient(),legacyCount=useLegacyCount();
 const [wizard,setWizard]=useState<{hostId?:string;kind?:Kind}|null>(null),[plan,setPlan]=useState<PlanDetail|null>(null),[jobId,setJobId]=useState<string|null>(null),[planError,setPlanError]=useState('');
 const data=overview.data;
 async function openPlan(id:string){setPlanError('');try{setPlan(await api<PlanDetail>(root+'/plans/'+encodeURIComponent(id)));setWizard(null);setJobId(null);}catch(reason){setPlanError(messageOf(reason));void cache.invalidateQueries({queryKey:overviewKey});}}
 const pendingAgentPlans=data?.plans.filter(item=>item.origin.kind==='agent')??[];
 const running=data?.jobs.filter(job=>job.state==='running'||job.state==='queued')??[];
 return <div className="remote-agents">
  <div className="remote-row remote-intro"><p className="muted">등록된 SSH 서버에 있는 OpenClaw · Hermes Agent · AgentOS를 감지·설치·관리하고 작업을 보냅니다. 모든 접근은 SSH로만 하며 원격 포트를 열지 않습니다.</p><button type="button" onClick={()=>{setWizard({});setPlan(null);setJobId(null);}}>설치하기</button></div>
  {overview.error&&<p className="error" role="alert">원격 에이전트 목록을 불러오지 못했습니다: {messageOf(overview.error)}</p>}
  {pendingAgentPlans.length>0&&<section className="remote-pending" aria-labelledby="remote-pending-heading"><h3 id="remote-pending-heading">승인 대기 {pendingAgentPlans.length}개</h3><ul>{pendingAgentPlans.map(item=><li key={item.id}><span><strong>{item.kindLabel} {actionNames[item.action]}</strong> · {item.alias}{item.options.purge?' · 데이터 삭제 포함':''}<small>요청자: {item.origin.kind==='agent'?item.origin.requester:''} · 만료 {when(item.expiresAt)}</small></span><button type="button" onClick={()=>void openPlan(item.id)}>명령 확인</button></li>)}</ul></section>}
  {planError&&<p className="error" role="alert">{planError}</p>}
  {running.length>0&&!jobId&&<p className="remote-note">진행 중인 작업: {running.map(job=><button key={job.id} type="button" className="remote-link" onClick={()=>{setJobId(job.id);setPlan(null);setWizard(null);}}>{kindNames[job.kind]} {actionNames[job.action]} · {job.alias}{job.state==='queued'?' (대기 중)':''}</button>)}</p>}
  {wizard&&data&&<InstallWizard overview={data} preset={wizard} onClose={()=>setWizard(null)} onPlan={next=>{setPlan(next);setWizard(null);}}/>}
  {plan&&<PlanReview key={plan.id} plan={plan} onClose={()=>setPlan(null)} onStarted={id=>{setPlan(null);setJobId(id);}}/>}
  {jobId&&<JobProgress key={jobId} jobId={jobId} onClose={()=>setJobId(null)}/>}
  {overview.isPending?<p role="status">원격 에이전트 확인 중…</p>:data&&!data.hosts.length?<div className="remote-empty"><p><strong>등록된 SSH 서버가 없습니다.</strong></p><p className="muted">SSH 서버 탭에서 서버를 등록하고 호스트 키를 확인하면, 여기서 감지하고 설치할 수 있습니다.</p></div>
   :data?.hosts.map(host=><HostCard key={host.id} host={host} overview={data} onInstall={(hostId,kind)=>{setWizard({hostId,...kind?{kind}:{}});setPlan(null);setJobId(null);}} onPlan={next=>{setPlan(next);setJobId(null);setWizard(null);}}/>)}
  {data&&data.orphaned.length>0&&<p className="remote-note">SSH 서버 등록이 제거된 원격 에이전트 {data.orphaned.length}개: {data.orphaned.map(item=>item.label).join(', ')}. SSH 서버를 다시 등록하거나 목록에서 빼세요.</p>}
  {data&&data.jobs.some(job=>job.state!=='running'&&job.state!=='queued')&&<details className="agent-fold"><summary>최근 작업 {data.jobs.filter(job=>job.state!=='running'&&job.state!=='queued').length}개</summary><ul className="agent-mini-list">{data.jobs.filter(job=>job.state!=='running'&&job.state!=='queued').map(job=><li key={job.id}><strong>{kindNames[job.kind]} {actionNames[job.action]}</strong><span>{job.alias}</span><span className="remote-badge" data-state={job.state}>{job.state==='succeeded'?'완료':job.state==='failed'?'실패':'취소'}</span><small>{when(job.startedAt)}</small><button type="button" className="secondary" onClick={()=>{setJobId(job.id);setPlan(null);setWizard(null);}}>로그</button></li>)}</ul></details>}
  {(legacyCount>0||(data?.legacy.items.length??0)>0)&&<details className="agent-fold"><summary>직접 주소 연결 (구형) {legacyCount||data?.legacy.items.length}개</summary><LegacyConnections/></details>}
 </div>;
}
