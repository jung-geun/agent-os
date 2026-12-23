import {useCallback,useEffect,useRef,useState} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {CliAgentJobResponse,CliAgentList,CliAgentStatus,CliAgentTestResult,cliLoginLabels,type CliAgentId,type CliAgentJob} from '@agent-os/contracts/cli-agents';
import {api} from './api.ts';
import './cli-agent-connect.css';
import {errorText,when,monthDayTime} from './format.ts';

/*
 * "Antigravity CLI로 연결" / "Muse Code CLI로 연결": one CLI-run agent (apps/control/src/cli-agents.ts) step by step —
 * install (the owner clicks; Control runs the vendor's official installer) → sign in in your own terminal → connection test. The
 * installed version is compared with the latest official one, with a manual 업데이트 button and an optional 24 h auto-update.
 * AgentOS never signs in for the CLI and never reads its credentials; it only runs the official binary headless when spawn_agent asks for that engine.
 *
 * Usage: <CliAgentConnect engine="antigravity"/> or <CliAgentConnect engine="muse-code"/>.
 */

export const cliAgentsKey=['cli-agents'] as const;
export const cliAgentsQuery={queryKey:cliAgentsKey,queryFn:async()=>CliAgentList.parse(await api('/api/native-agent/cli-agents')),staleTime:20_000};

const stateLabel:Record<CliAgentJob['state'],string>={running:'진행 중',succeeded:'완료',failed:'실패',cancelled:'취소됨',timeout:'시간 초과'};
const maxLines=500;

/** Install / update job of one CLI: starts it, polls its log every second while it runs, and hands the re-detected status back. */
function useCliJob(engine:CliAgentId,onStatus:(status:CliAgentStatus)=>void){
 const [job,setJob]=useState<CliAgentJob|null>(null);
 const [lines,setLines]=useState<string[]>([]);
 const [error,setError]=useState<string|null>(null);
 const next=useRef(0);
 const apply=useCallback((incoming:CliAgentJob|null,reset:boolean)=>{
  if(!incoming){setJob(null);return;}
  if(reset||incoming.from>next.current){setLines(incoming.lines.slice(-maxLines));}
  else if(incoming.lines.length)setLines(old=>[...old,...incoming.lines].slice(-maxLines));
  next.current=incoming.next;setJob(incoming);
  if(incoming.state!=='running'&&incoming.status)onStatus(incoming.status);
 },[onStatus]);
 // A job already running (or just finished) when the page opens.
 useEffect(()=>{
  let live=true;next.current=0;
  api<unknown>('/api/native-agent/cli-agents/'+engine+'/job?from=0').then(value=>{if(live)apply(CliAgentJobResponse.parse(value).job,true);}).catch(()=>undefined);
  return ()=>{live=false;};
 },[engine,apply]);
 const running=job?.state==='running';
 useEffect(()=>{
  if(!running)return;
  let live=true;
  const timer=setTimeout(()=>{
   api<unknown>('/api/native-agent/cli-agents/'+engine+'/job?from='+next.current).then(value=>{if(live)apply(CliAgentJobResponse.parse(value).job,false);}).catch((reason:unknown)=>{if(live)setError(errorText(reason));});
  },1000);
  return ()=>{live=false;clearTimeout(timer);};
 },[running,job?.next,job?.state,engine,apply]);
 const start=useMutation({retry:false,mutationFn:async(kind:'install'|'update')=>CliAgentJobResponse.parse(await api('/api/native-agent/cli-agents/'+engine+'/'+kind,{})),
  onMutate:()=>setError(null),onSuccess:value=>{next.current=0;apply(value.job,true);},onError:reason=>setError(errorText(reason))});
 const cancel=useMutation({retry:false,mutationFn:async()=>CliAgentJobResponse.parse(await api('/api/native-agent/cli-agents/'+engine+'/job/cancel',{})),
  onSuccess:value=>apply(value.job,false),onError:reason=>setError(errorText(reason))});
 return {job,lines,error,running,start,cancel};
}

function LiveLog({job,lines}:{job:CliAgentJob;lines:string[]}){
 const ref=useRef<HTMLPreElement>(null);
 useEffect(()=>{const node=ref.current;if(node)node.scrollTop=node.scrollHeight;},[lines.length]);
 return <details className="cli-agent-log" open={job.state==='running'||job.state==='failed'||job.state==='timeout'}>
  <summary>로그 ({stateLabel[job.state]}{job.stage&&job.state==='running'?' · '+job.stage:''})</summary>
  {job.sha256&&<p className="cli-agent-detail">설치 스크립트 SHA-256 <code>{job.sha256}</code> · {job.scriptBytes} 바이트</p>}
  <pre ref={ref} role="log" tabIndex={0} aria-label="설치 로그">{lines.length?lines.join('\n'):'(아직 출력이 없습니다)'}</pre>
 </details>;
}

function Steps({status,jobState,onUpdateSettings,settingsBusy}:{status:CliAgentStatus;jobState:ReturnType<typeof useCliJob>;onUpdateSettings:(autoUpdate:boolean)=>void;settingsBusy:boolean}){
 const {job,lines,error,running,start,cancel}=jobState;
 const installed=status.installed,signedIn=status.login==='logged-in',v=status.versions;
 const busy=start.isPending||cancel.isPending;
 return <ol className="cli-agent-steps">
  <li className={installed?'is-done':'is-current'}>
   <strong>1. 설치 · 업데이트</strong>
   {running&&job
    ?<><p><progress aria-label={job.kind==='install'?'설치 진행':'업데이트 진행'}/> {job.stage}…</p>
      <div className="cli-agent-actions"><button type="button" className="secondary" disabled={cancel.isPending} onClick={()=>cancel.mutate()}>취소</button></div></>
    :installed
     ?<><p>설치됨{v.installed?' · v'+v.installed:status.version?' · '+status.version:''} <code>{status.binaryPath}</code></p>
       <p className="cli-agent-detail">{v.latest===null?(v.latestDetail??'최신 버전 확인 전입니다.'):v.updateAvailable?'새 버전 v'+v.latest+' 이 있습니다.':v.updateAvailable===false?'최신 버전입니다 (v'+v.latest+').':'최신 버전: v'+v.latest}{v.latestCheckedAt?' · 확인 '+when(v.latestCheckedAt,{empty:'',style:monthDayTime,keepRaw:false}):''}</p>
       <div className="cli-agent-actions"><button type="button" disabled={busy||!status.usable} onClick={()=>start.mutate('update')}>업데이트</button></div>
       <p className="cli-agent-detail">{status.official.updateMethod==='command'?'공식 명령 ':'공식 설치 스크립트를 다시 실행합니다: '}<code>{status.official.updateCommand}</code></p>
       <label className="cli-agent-auto"><input type="checkbox" checked={status.autoUpdate.enabled} disabled={settingsBusy} onChange={event=>onUpdateSettings(event.target.checked)}/> 자동 업데이트 (24시간마다 확인, CLI를 쓰지 않을 때만)</label>
       {(status.autoUpdate.lastCheckAt||status.autoUpdate.lastResult)&&<p className="cli-agent-detail">마지막 자동 확인 {when(status.autoUpdate.lastCheckAt,{empty:'',style:monthDayTime,keepRaw:false})} · {status.autoUpdate.lastResult??'-'}</p>}</>
     :<><p>이 컴퓨터에서 <code>{status.binary}</code> 를 찾지 못했습니다.</p>
       <div className="cli-agent-actions"><button type="button" disabled={busy||!status.usable} onClick={()=>start.mutate('install')}>설치</button></div>
       <p className="cli-agent-detail">누르면 이 컴퓨터가 공식 설치 스크립트(<code>{status.official.installerUrl}</code>)를 내려받아 실행합니다. 로그에 SHA-256이 표시됩니다.</p></>}
   {job&&!running&&<p className={'cli-agent-notice'+(job.state==='succeeded'?'':' is-error')} role="status">{job.kind==='install'?'설치':'업데이트'} {stateLabel[job.state]}{job.message?': '+job.message:''}</p>}
   {job&&(running||lines.length>0)&&<LiveLog job={job} lines={lines}/>}
   {error&&<p className="cli-agent-notice is-error" role="alert">{error}</p>}
   <p><a href={status.install.url} target="_blank" rel="noreferrer">공식 설치 안내</a></p>
  </li>
  <li className={!installed?'is-pending':signedIn?'is-done':'is-current'}>
   <strong>2. 로그인</strong>
   <p>로그인은 터미널에서 직접: <code>{status.loginGuide.command}</code> — {status.loginGuide.hint}</p>
   {installed&&<p>상태: <span className={'cli-agent-login is-'+status.login}>{cliLoginLabels[status.login]}</span>{!status.statusConfirmed&&status.login!=='not-installed'?' (공식 상태 명령이 없어 추정한 결과입니다)':''}</p>}
   {installed&&status.loginDetail&&status.login!=='logged-in'&&<p className="cli-agent-detail">{status.loginDetail}</p>}
   {status.id==='antigravity'&&installed&&status.statusConfirmed&&status.login!=='logged-in'&&<p className="cli-agent-detail">이 상태는 AgentOS 서비스가 실행한 <code>agy login --status</code>의 결과입니다. 같은 실행 파일이 터미널에서 로그인됨을 표시하더라도, 서비스에서 그 로그인에 접근할 수 있는지는 별도로 확인해야 합니다.</p>}
   <p><a href={status.loginGuide.url} target="_blank" rel="noreferrer">공식 로그인 안내</a> · AgentOS는 CLI의 로그인 정보(토큰·자격 증명 파일)를 읽거나 쓰지 않습니다.</p>
  </li>
  <li className={installed?'is-current':'is-pending'}>
   <strong>3. 연결 테스트</strong>
   <p>헤드리스 모드로 짧은 프롬프트 하나를 실행해 답이 오는지 확인합니다 (구독·사용량이 조금 쓰일 수 있습니다).</p>
  </li>
 </ol>;
}

/** The CLI model a whole task runs on (`--model`); one task can name another (spawn_agent engine + model). Empty: the CLI's own default. */
function ModelChoice({status,busy,onSave}:{status:CliAgentStatus;busy:boolean;onSave:(model:string|null)=>void}){
 const saved=status.settings.model??'',[model,setModel]=useState(saved);
 return <form className="cli-agent-model" onSubmit={event=>{event.preventDefault();onSave(model.trim()||null);}}>
  <label>작업을 통째로 맡길 때 쓸 모델<input value={model} maxLength={120} pattern="[A-Za-z0-9._:\/\-]+" placeholder="비우면 CLI 기본 모델" onChange={event=>setModel(event.target.value)}/></label>
  <button type="submit" className="secondary" disabled={busy||model.trim()===saved}>모델 저장</button>
  <p className="cli-agent-detail">맡긴 작업은 CLI가 자체 도구로 합니다. 그 안에서는 AgentOS의 확인 카드와 권한 모드가 적용되지 않습니다.{status.id==='antigravity'?' 계획만 받으려면 채팅의 /neon을 쓰세요.':''}</p>
 </form>;
}

/** Install → "로그인은 터미널에서 직접" → 연결 테스트, with version/update management, for one CLI agent. */
export function CliAgentConnect({engine}:{engine:CliAgentId}){
 const client=useQueryClient();
 const list=useQuery(cliAgentsQuery);
 const status=list.data?.items.find(item=>item.id===engine);
 const put=useCallback((value:CliAgentStatus)=>client.setQueryData(cliAgentsKey,(old:CliAgentList|undefined)=>old?{items:old.items.map(item=>item.id===engine?value:item)}:old),[client,engine]);
 const jobState=useCliJob(engine,put);
 const refresh=useMutation({retry:false,mutationFn:async()=>{
  const all=CliAgentList.parse(await api('/api/native-agent/cli-agents?refresh=1'));
  client.setQueryData(cliAgentsKey,all);
  const mine=all.items.find(item=>item.id===engine);
  // Latest official version (only meaningful once installed).
  return mine?.installed?CliAgentStatus.parse(await api('/api/native-agent/cli-agents/'+engine+'/latest?refresh=1',{})):mine;
 },onSuccess:value=>{if(value)put(value);}});
 const settings=useMutation({retry:false,mutationFn:async(change:Partial<CliAgentStatus['settings']>)=>CliAgentStatus.parse(await api('/api/native-agent/cli-agents/'+engine,{...status!.settings,...change},'PUT')),onSuccess:put});
 const test=useMutation({retry:false,mutationFn:async()=>CliAgentTestResult.parse(await api('/api/native-agent/cli-agents/'+engine+'/test',{})),
  onSuccess:result=>put(result.status)});
 // Once per page: the latest official version of an installed CLI (cached on the server for an hour).
 const checked=useRef(false);
 const installedNow=status?.installed===true;
 useEffect(()=>{
  if(!installedNow||checked.current)return;
  checked.current=true;
  api<unknown>('/api/native-agent/cli-agents/'+engine+'/latest',{}).then(value=>put(CliAgentStatus.parse(value))).catch(()=>undefined);
 },[installedNow,engine,put]);
 if(list.isPending)return <section className="cli-agent-connect" aria-busy="true"><p>CLI 상태를 확인하는 중…</p></section>;
 if(list.isError||!status)return <section className="cli-agent-connect"><p className="cli-agent-notice is-error" role="alert">{list.isError?errorText(list.error):'알 수 없는 CLI입니다.'}</p></section>;
 const busy=refresh.isPending||test.isPending||jobState.running;
 const badge=jobState.running?{tone:'busy',text:jobState.job?.kind==='update'?'업데이트 중':'설치 중'}
  :!status.installed?{tone:'not-installed',text:'설치 안 됨'}
  :status.versions.updateAvailable?{tone:'update',text:'업데이트 있음'+(status.versions.latest?' (v'+status.versions.latest+')':'')}
  :{tone:'installed',text:'설치됨'+(status.versions.installed?' v'+status.versions.installed:'')};
 return <section className="cli-agent-connect" aria-label={status.label+' 연결'}>
  <header className="cli-agent-head">
   <h3>{status.label}</h3>
   <span className={'cli-agent-badge is-'+badge.tone}>{badge.text}</span>
   {status.installed&&<span className={'cli-agent-login is-'+status.login}>{cliLoginLabels[status.login]}</span>}
  </header>
  <p className="cli-agent-intro">모델 공급자가 아니라 <strong>CLI 실행 에이전트</strong>입니다: 하위 작업을 공식 CLI에 통째로 맡기고 그 답을 받습니다. CLI는 자체 모델과 자체 도구를 씁니다. <a href={status.headlessDocsUrl} target="_blank" rel="noreferrer">헤드리스 모드 문서</a> · <a href={status.docsUrl} target="_blank" rel="noreferrer">공식 문서</a></p>
  {!status.usable&&status.usableDetail&&<p className="cli-agent-notice is-error">{status.usableDetail}</p>}
  <Steps status={status} jobState={jobState} onUpdateSettings={autoUpdate=>settings.mutate({autoUpdate})} settingsBusy={settings.isPending}/>
  {status.installed&&<ModelChoice key={status.settings.model??''} status={status} busy={settings.isPending} onSave={model=>settings.mutate({model})}/>}
  <div className="cli-agent-actions">
   <button type="button" className="secondary" disabled={busy} onClick={()=>refresh.mutate()}>{refresh.isPending?'확인 중…':'다시 확인'}</button>
   <button type="button" disabled={busy||!status.installed||!status.usable} onClick={()=>test.mutate()}>{test.isPending?'테스트 중…':'연결 테스트'}</button>
  </div>
  <p className="cli-agent-detail">마지막 확인 {when(status.checkedAt,{empty:'',style:monthDayTime,keepRaw:false})}</p>
  {refresh.isError&&<p className="cli-agent-notice is-error" role="alert">{errorText(refresh.error)}</p>}
  {settings.isError&&<p className="cli-agent-notice is-error" role="alert">{errorText(settings.error)}</p>}
  {test.isError&&<p className="cli-agent-notice is-error" role="alert">{errorText(test.error)}</p>}
  {test.data&&<p className={'cli-agent-notice'+(test.data.ok?'':' is-error')} role="status">{test.data.message}{test.data.run?' ('+Math.round(test.data.run.durationMs/100)/10+'초)':''}</p>}
 </section>;
}
