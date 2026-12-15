import {useCallback,useEffect,useRef,useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import type {UpgradeProposal} from '@agent-os/contracts/upgrade';
import {fetchUpgradeStatus,upgradeChangedAt,upgradeQueryKey,upgradeWatch,useUpgradeStatus} from './agent-upgrade-status.ts';
import {assetSignature,buildCheckMs,isLiveUpgrade,buildProgress,busyStates as busyStateList,decidePhase,describeProblem,formatSeconds,healthTimeoutMs,isUnreachableError,lastNews,newsKey,outcomeOf,parseRecord,recordFor,recordKey,reloadCountdownSeconds,serializeRecord,stepLabels,stepStateWords,stuckAfterSeconds,upgradePollMs,type OverlayPhase,type ProgressSource,type ProgressView,type StepView,type UpgradeRecord} from './upgrade-progress.ts';
import './upgrade-progress.css';

type Finished=Extract<OverlayPhase,{kind:'finished'}>&{at:number};
/** What the overlay says besides the steps: Control answers but not readably (`problem`), or no news for a long time (`stuck`). */
export interface OverlayNotice {problem:string|null;stuck:{since:number;source:ProgressSource}|null}

const readRecord=():UpgradeRecord|null=>{try{return parseRecord(window.sessionStorage.getItem(recordKey),Date.now());}catch{return null;}};
const writeRecord=(record:UpgradeRecord|null)=>{try{if(record)window.sessionStorage.setItem(recordKey,serializeRecord(record));else window.sessionStorage.removeItem(recordKey);}catch{/* storage can be blocked; the overlay then simply does not survive a reload */}};
export function reloadPage(){writeRecord(null);window.location.reload();}

/** Control (or the proxy in front of it) answers at all. A 502/503/504 is the proxy speaking for a Control that is down. */
async function controlAnswers(){
 try{
  const response=await fetch('/api/health',{cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(healthTimeoutMs)});
  await response.body?.cancel().catch(()=>undefined);
  return ![502,503,504].includes(response.status);
 }catch{return false;}
}
/** The build this page runs: its content-hashed entry script (null on a dev server). */
const pageBuild=()=>assetSignature([...document.querySelectorAll('script[type="module"][src]')].map(node=>node.outerHTML).join(''));
/** Control serves a different build of the page than the one running here: the new (or restored) version is live. */
async function newBuildServed(){
 const current=pageBuild();
 if(!current)return false;
 try{
  const response=await fetch('/',{cache:'no-store',credentials:'same-origin',headers:{accept:'text/html'},signal:AbortSignal.timeout(4000)});
  if(!response.ok||!(response.headers.get('content-type')??'').includes('text/html')){await response.body?.cancel().catch(()=>undefined);return false;}
  const served=assetSignature(await response.text());
  return served!==null&&served!==current;
 }catch{return false;}
}

/** A clock that ticks every second while `active`, for elapsed times. */
export function useNow(active:boolean){
 const [now,setNow]=useState(()=>Date.now());
 useEffect(()=>{if(!active)return;setNow(Date.now());const id=window.setInterval(()=>setNow(Date.now()),1000);return()=>window.clearInterval(id);},[active]);
 return now;
}

/**
 * Everything the progress overlay needs: which upgrade is running (also one started in another tab, from Discord or by a release),
 * whether Control is restarting, and what to show when it is back. The decision itself is `decidePhase`; this wires it to the
 * status query, sessionStorage, the health endpoint and the clock.
 *
 * While an upgrade is under way the overlay asks Control itself every 1.5 s and never stops because of a failed answer: a dropped
 * connection is the restart (then only the health endpoint is asked until Control answers), any other failure (a rate limit, a lost
 * session, a response this version cannot read) is retried, and meanwhile a new build being served is enough to reload. After 3
 * minutes without news it offers a reload and shows what it knew last.
 */
export function useUpgradeOverlay(enabled=true){
 const cache=useQueryClient(),status=useUpgradeStatus(enabled);
 const [record,setRecord]=useState<UpgradeRecord|null>(()=>typeof window==='undefined'?null:readRecord());
 const [finished,setFinished]=useState<Finished|null>(null);
 const items=status.data?.items;
 /** The latest request failed (the data, if any, is from an earlier one). */
 const failed=status.isError?status.error:null;
 // Control cannot be reached (it is restarting), or this page was loaded during the restart and has only what it remembered.
 const unreachable=isUnreachableError(failed)||(record!==null&&status.data===undefined);
 // Live upgrades (no restart) never block the desktop: they are followed in the upgrade window and announced by a banner.
 const busyItem=items?.some(item=>busyStateList.includes(item.state)&&!isLiveUpgrade(item))===true;
 const now=useNow(enabled&&(record!==null||finished!==null||busyItem));
 const decided=decidePhase({items,unreachable,record,now});
 const phase:OverlayPhase=decided.kind==='running'||decided.kind==='restarting'?decided:finished??decided;
 const saved=useRef('');

 // Remember the running upgrade (and its steps so far) so a reload while Control is down still shows it.
 useEffect(()=>{
  if(!enabled||!items||failed)return;
  const active=items.find(item=>busyStateList.includes(item.state)&&!isLiveUpgrade(item));
  if(active){
   const next=recordFor(active,items,Date.now()),text=serializeRecord(next);
   if(text!==saved.current){saved.current=text;writeRecord(next);setRecord(next);}
   setFinished(null);
  }
 },[enabled,items,failed]);
 // Control reports the end: keep what to show, forget the record so a manual reload does not bring the overlay back.
 useEffect(()=>{
  if(decided.kind==='finished'){saved.current='';writeRecord(null);setRecord(null);setFinished({...decided,at:Date.now()});}
  else if(decided.kind==='idle'&&record&&items&&!unreachable){saved.current='';writeRecord(null);setRecord(null);}
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[decided.kind,items]);

 // Asks Control while the upgrade is under way, whatever the previous answer was.
 const watching=enabled&&(record!==null||busyItem||decided.kind==='restarting');
 useEffect(()=>{
  if(!watching)return;
  upgradeWatch.polling+=1;
  let stopped=false,inflight=false,lastBuildCheck=0;
  const tick=async()=>{
   if(stopped||inflight)return;
   inflight=true;
   try{
    const state=cache.getQueryState(upgradeQueryKey);
    // Down: only the health endpoint (cheap, no login) until Control answers; then the status at once.
    if(state?.status==='error'&&isUnreachableError(state.error)&&!await controlAnswers())return;
    if(stopped)return;
    try{await cache.fetchQuery({queryKey:upgradeQueryKey,queryFn:fetchUpgradeStatus,staleTime:0,retry:false});return;}
    catch(error){if(stopped||isUnreachableError(error))return;}
    // Control answers, but not with a status this page can read. A new build being served means the upgrade got that far.
    if(Date.now()-lastBuildCheck<buildCheckMs)return;
    lastBuildCheck=Date.now();
    if(await newBuildServed()&&!stopped)reloadPage();
   }finally{inflight=false;}
  };
  const id=window.setInterval(()=>void tick(),upgradePollMs);
  void tick();
  return()=>{stopped=true;window.clearInterval(id);upgradeWatch.polling-=1;};
 },[watching,cache]);

 // News: a new step, progress note or state. A page that opens mid-upgrade counts from Control's last step, later from when it heard it.
 const subject=phase.kind==='running'||phase.kind==='restarting'?phase.source:null;
 const key=subject?newsKey(subject):'',lastAt=subject?lastNews(subject).at:null;
 const [news,setNews]=useState<{key:string;at:number}>({key:'',at:0});
 useEffect(()=>{setNews(previous=>previous.key===key?previous:{key,at:key&&previous.key===''?Math.min(Date.now(),lastAt??Date.now()):Date.now()});},[key,lastAt]);
 const stuck=subject&&news.key===key&&now-news.at>stuckAfterSeconds*1000?{since:news.at,source:subject}:null;
 const notice:OverlayNotice={problem:phase.kind==='running'&&failed&&!isUnreachableError(failed)?describeProblem(failed):null,stuck};
 const dismiss=useCallback(()=>setFinished(null),[]);
 return {phase,now,notice,dismiss,reload:reloadPage};
}

function Spinner(){return <span className="upgrade-spinner" aria-hidden="true"/>;}
const stateIcons={done:'✅',failed:'❌',pending:'⏳',skipped:'➖'} as const;
const stateWords={done:'완료',active:'진행 중',pending:'대기',failed:'실패',skipped:'건너뜀'} as const;

function stepTime(step:StepView){
 const tilde=step.estimated?'약 ':'';
 if(step.state==='done'||step.state==='failed')return step.seconds===null?'':tilde+formatSeconds(step.seconds);
 if(step.state==='active'){
  const elapsed=tilde+formatSeconds(step.seconds??0)+' 경과';
  // Past its estimate the step is not "almost done": say it takes longer instead of showing an estimate it already exceeded.
  return elapsed+((step.seconds??0)>step.estimate&&!step.estimated?' · 예상('+formatSeconds(step.estimate)+')보다 오래 걸림':' · 예상 '+formatSeconds(step.estimate));
 }
 if(step.state==='pending')return '예상 '+formatSeconds(step.estimate);
 return '';
}

/** The ordered steps: ✅ done with its duration, a spinner for the current one with its elapsed time, ⏳ pending with its estimate, ❌ failed. */
export function UpgradeStepList({view,showDetail=true}:{view:ProgressView;showDetail?:boolean}){
 return <ol className="upgrade-progress-steps" aria-label="업데이트 단계">
  {view.steps.map(step=><li key={step.name} data-step={step.name} data-state={step.state} aria-current={step.state==='active'?'step':undefined}>
   <span className="upgrade-step-icon">{step.state==='active'?<Spinner/>:<span aria-hidden="true">{stateIcons[step.state]}</span>}</span>
   <span className="upgrade-step-name">{step.label}<span className="upgrade-visually-hidden"> — {stateWords[step.state]}</span></span>
   <span className="upgrade-step-time">{stepTime(step)}</span>
   {showDetail&&step.state==='active'&&step.detail&&<span className="upgrade-step-note">{step.detail}</span>}
   {showDetail&&step.state==='failed'&&step.detail&&<pre className="upgrade-step-detail">{step.detail}</pre>}
  </li>)}
 </ol>;
}

/** Bar, elapsed / estimated total / remaining. */
export function UpgradeProgressMeter({view}:{view:ProgressView}){
 return <div className="upgrade-meter">
  <div className="upgrade-bar" role="progressbar" aria-label="업데이트 진행률" aria-valuemin={0} aria-valuemax={100} aria-valuenow={view.percent}><span style={{width:view.percent+'%'}}/></div>
  <p className="upgrade-meter-line"><strong>{view.percent}%</strong> · 경과 {formatSeconds(view.elapsed)}{!view.ended&&<> · 예상 총 {formatSeconds(view.estimatedTotal)} · 남은 시간 약 {formatSeconds(view.remaining)}</>}</p>
 </div>;
}

const clock=(at:number)=>new Date(at).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
/** "3분 넘게 …": what the overlay knew last, so the owner can tell a stuck upgrade from a slow one. */
function stuckMessage(stuck:NonNullable<OverlayNotice['stuck']>,restarting:boolean){
 const {step,at}=lastNews(stuck.source);
 const last=step?stepLabels[step.name]+' '+stepStateWords[step.state]+(step.detail&&step.state!=='failed'?' ('+step.detail.slice(0,80)+')':''):stuck.source.state==='approved'?'시작하는 중':'진행 중';
 return (restarting?'AgentOS가 3분 넘게 응답하지 않습니다.':'3분 넘게 새 진행 소식이 없습니다.')+' 마지막으로 확인한 상태: '+last+(at!==null?' · '+clock(at):'')+'. 서버 로그를 확인하거나 새로고침해 보세요. 그동안에도 계속 확인합니다.';
}

interface CardProps {phase:Exclude<OverlayPhase,{kind:'idle'}>;now:number;countdown?:number|null;onReload?:()=>void;onDismiss?:()=>void;notice?:OverlayNotice}
/** The progress itself. Used inside the blocking overlay and, without buttons, inside the upgrade window. */
export function UpgradeProgressCard({phase,now,countdown=null,onReload,onDismiss,notice}:CardProps){
 const restarting=phase.kind==='restarting';
 const view=buildProgress(phase.source,now,{estimates:phase.kind==='finished'?undefined:phase.estimates,unreachable:restarting,startedAt:phase.kind==='running'?null:phase.startedAt});
 const label=view.kind==='revert'?'되돌리는 중':'업데이트 중';
 if(phase.kind==='finished'){
  const outcome=outcomeOf(phase.item),failed=view.failed;
  return <section className="upgrade-progress" data-phase="finished" data-tone={outcome.tone} aria-live="polite">
   <h2 id="upgrade-progress-title">{outcome.title}{outcome.tone==='success'&&' · 총 '+formatSeconds(view.elapsed)}</h2>
   {outcome.reload&&<p className="upgrade-progress-note">{countdown===null?'새 버전을 불러옵니다.':countdown+'초 뒤 자동으로 새로고침합니다.'}</p>}
   {!outcome.reload&&phase.item.result&&<p className="upgrade-progress-note" role="status">{phase.item.result.message}</p>}
   {!outcome.reload&&failed&&<p className="upgrade-progress-note">실패한 단계: <strong>{failed.label}</strong></p>}
   {!outcome.reload&&failed?.detail&&<pre className="upgrade-step-detail">{failed.detail}</pre>}
   <UpgradeProgressMeter view={view}/>
   <UpgradeStepList view={view} showDetail={false}/>
   {(onReload||onDismiss)&&<div className="upgrade-progress-actions">{onReload&&<button type="button" onClick={onReload}>{outcome.reload?'지금 새로고침':'새로고침'}</button>}{!outcome.reload&&onDismiss&&<button type="button" className="secondary" onClick={onDismiss}>닫기</button>}</div>}
  </section>;
 }
 const downFrom=phase.kind==='restarting'?Date.parse(phase.source.steps.find(step=>step.name==='stop'&&step.state==='ok')?.at??'')||phase.startedAt:null;
 const downSeconds=downFrom===null?0:Math.max(0,(now-downFrom)/1000),stuck=notice?.stuck??null;
 return <section className="upgrade-progress" data-phase={phase.kind} aria-live="polite">
  <h2 id="upgrade-progress-title">{restarting?'AgentOS 다시 시작 중… '+Math.round(downSeconds)+'초':'AgentOS '+label+(view.current?' · '+view.current.label:'')}</h2>
  <p className="upgrade-progress-note">{restarting?'다시 시작하는 동안 서버에 연결할 수 없습니다. 연결되면 결과를 확인하고 자동으로 새로고침합니다.':isLiveUpgrade(phase.source)?'AgentOS는 멈추지 않습니다. 바뀐 소스를 따로 검사·빌드한 뒤 바꾸고, 실패하면 이전 버전 그대로 둡니다.':'백업하고 적용하는 동안 AgentOS가 잠시 멈췄다가 다시 시작합니다. 이 화면을 닫지 않아도 됩니다.'}</p>
  {notice?.problem&&!stuck&&<p className="upgrade-progress-note upgrade-progress-problem">진행 상황을 새로 받지 못했습니다({notice.problem}). 계속 확인합니다.</p>}
  <UpgradeProgressMeter view={view}/>
  <UpgradeStepList view={view}/>
  {stuck&&<p className="upgrade-progress-note upgrade-progress-warning" role="alert">{stuckMessage(stuck,restarting)}</p>}
  {stuck&&(onReload||onDismiss)&&<div className="upgrade-progress-actions">{onReload&&<button type="button" onClick={onReload}>새로고침</button>}{onDismiss&&<button type="button" className="secondary" onClick={onDismiss}>숨기기</button>}</div>}
 </section>;
}

/** The blocking overlay: a modal dialog while an upgrade runs or Control restarts, and after it with the outcome. */
export function UpgradeOverlayDialog({phase,now,reload,dismiss,notice}:{phase:Exclude<OverlayPhase,{kind:'idle'}>;now:number;reload:()=>void;dismiss:()=>void;notice?:OverlayNotice}){
 const dialog=useRef<HTMLDialogElement>(null);
 const [hidden,setHidden]=useState(false);
 useEffect(()=>{const node=dialog.current;if(node&&!node.open&&!hidden)node.showModal();return()=>{if(node?.open)node.close();};},[hidden]);
 const view=phase.kind==='finished'?outcomeOf(phase.item):null,auto=phase.kind==='finished'&&view?.reload===true;
 const finishedAt=phase.kind==='finished'?(phase as Finished).at:null;
 useEffect(()=>{if(!auto)return;const id=window.setTimeout(reload,Math.max(0,reloadCountdownSeconds*1000-(Date.now()-(finishedAt??Date.now()))));return()=>window.clearTimeout(id);},[auto,finishedAt,reload]);
 const countdown=auto&&finishedAt!==null?Math.min(reloadCountdownSeconds,Math.max(0,Math.ceil((reloadCountdownSeconds*1000-(now-finishedAt))/1000))):null;
 if(hidden)return null;
 return <dialog ref={dialog} className="upgrade-overlay" aria-labelledby="upgrade-progress-title" onCancel={event=>{event.preventDefault();if(phase.kind==='finished')dismiss();}}>
  <UpgradeProgressCard phase={phase} now={now} countdown={countdown} notice={notice} onReload={reload} onDismiss={phase.kind==='finished'?dismiss:()=>setHidden(true)}/>
 </dialog>;
}

/** Mounted once on the desktop; renders nothing unless an upgrade is running, Control is restarting or an outcome is waiting to be seen. */
export function UpgradeProgressOverlay({enabled=true}:{enabled?:boolean}){
 const {phase,now,notice,dismiss,reload}=useUpgradeOverlay(enabled);
 if(!enabled)return null;
 return <>
  <LiveWebUpdateBanner/>
  {phase.kind!=='idle'&&<UpgradeOverlayDialog key={phase.kind==='finished'?'finished':'active'} phase={phase} now={now} notice={notice} reload={reload} dismiss={dismiss}/>}
 </>;
}

/**
 * After a live web upgrade (or its revert) Control serves a new bundle while this page keeps running the old one. The page is not
 * reloaded behind the owner's back (a half-typed message would be lost); a banner offers it. Shown only for an upgrade that finished
 * after this page was loaded, and only once Control really serves a different bundle than the one this page runs.
 */
/** How often, and how many times, a finished live web upgrade checks that Control serves a different bundle than this page runs. */
export const liveCheckMs=3000,liveCheckAttempts=20;
export function useLiveWebUpdate(items:readonly UpgradeProposal[]|undefined){
 const [loadedAt]=useState(()=>Date.now());
 const [ready,setReady]=useState<string|null>(null),[dismissed,setDismissed]=useState<string|null>(null);
 const latest=items?.find(item=>(item.state==='succeeded'||item.state==='reverted')&&item.reload?.mode==='web'&&Date.parse(upgradeChangedAt(item))>=loadedAt-5000)??null;
 const key=latest?latest.id+':'+latest.state:null;
 useEffect(()=>{
  if(!key||key===ready)return;
  // The upgrade reports success only after Control serves the new bundle, but a cache or proxy can lag: ask again for a minute.
  let stopped=false,attempts=0,timer:number|undefined;
  const check=async()=>{
   if(stopped)return;
   if(await newBuildServed()){if(!stopped)setReady(key);return;}
   attempts+=1;
   if(!stopped&&attempts<liveCheckAttempts)timer=window.setTimeout(()=>void check(),liveCheckMs);
  };
  void check();
  return()=>{stopped=true;window.clearTimeout(timer);};
 },[key,ready]);
 return {visible:ready!==null&&ready===key&&dismissed!==key,item:latest,dismiss:()=>setDismissed(key)};
}
function LiveWebUpdateBanner(){
 const status=useUpgradeStatus(),{visible,item,dismiss}=useLiveWebUpdate(status.data?.items);
 if(!visible||!item)return null;
 return <section className="upgrade-live-banner" role="status" aria-live="polite">
  <p><strong>{item.state==='reverted'?'이전 화면 버전으로 되돌렸습니다.':'새 화면 버전이 적용되었습니다.'}</strong> AgentOS는 다시 시작하지 않았습니다. 새로고침하면 새 버전으로 바뀝니다.</p>
  <div className="upgrade-progress-actions"><button type="button" onClick={reloadPage}>지금 새로고침</button><button type="button" className="secondary" onClick={dismiss}>나중에</button></div>
 </section>;
}

/** For the upgrade window: the live progress of the running upgrade, without the overlay's buttons. */
export function UpgradeLiveProgress({items,unreachable}:{items:readonly UpgradeProposal[]|undefined;unreachable:boolean}){
 const active=items?.some(item=>busyStateList.includes(item.state))===true,now=useNow(active);
 const phase=decidePhase({items,unreachable,record:null,now,includeLive:true});
 if(phase.kind!=='running'&&phase.kind!=='restarting')return null;
 return <UpgradeProgressCard phase={phase} now={now}/>;
}
