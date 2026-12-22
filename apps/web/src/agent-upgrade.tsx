import {useEffect,useRef,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {UpgradeDetail,type ReleaseWatchStatus,type UpgradeProposal} from '@agent-os/contracts/upgrade';
import {api,ApiError} from './api.ts';
import {updateStatusKey,type UpdateStatus} from './plugins/agent-update/status.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import {ErrorNotice} from './agent-ui.tsx';
import {Markdown} from './agent-chat-message.tsx';
import {openUpgradeWindow,upgradeBusyStates as busyStates,upgradeLabel,upgradeProposerLabels,upgradeStateLabels as stateLabels,upgradeTitle,useUpgradeStatus} from './agent-upgrade-status.ts';
import {UpgradeLiveProgress,UpgradeStepList,useNow} from './upgrade-progress.tsx';
import {buildProgress,downtimeText,formatSeconds,isLiveUpgrade,isUnreachableError,reloadLabels,stepEstimates} from './upgrade-progress.ts';
import './agent-upgrade.css';
import {errorText,when} from './format.ts';

const opLabels={create:'추가',modify:'수정',delete:'삭제'} as const;
const resultLabels:Record<NonNullable<ReleaseWatchStatus['lastResult']>['state'],string>={up_to_date:'최신',applying:'적용 중',manual:'직접 설치 필요',deferred:'미룸',available:'새 릴리스 있음',failed:'확인 실패',no_tags:'태그 없음',skipped:'건너뜀'};
const lines=(item:UpgradeProposal)=>({added:item.files.reduce((sum,file)=>sum+(file.lines_added??0),0),removed:item.files.reduce((sum,file)=>sum+(file.lines_removed??0),0)});

/** The automatic release upgrades: switch, last check and "check now". */
function ReleaseSettings({releases}:{releases:ReleaseWatchStatus|undefined}){
 const cache=useQueryClient(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function send(path:string,body:unknown,method:string){
  setBusy(true);setError('');
  try{await api(path,body,method);await cache.invalidateQueries({queryKey:['upgrade']});}
  catch(reason){setError(errorText(reason));}
  finally{setBusy(false);}
 }
 if(!releases)return null;
 const result=releases.lastResult;
 return <section className="upgrade-releases" aria-label="릴리스 자동 업그레이드">
  <p className="upgrade-releases-line"><strong>자동 업그레이드: {releases.auto?'켜짐':'꺼짐'}</strong> · 마지막 확인 {when(releases.lastCheckAt,{empty:'아직 없음',keepRaw:false})} · 최신 태그 {releases.latestTag??'없음'} · 설치된 버전 {releases.installedVersion??'알 수 없음'}</p>
  {result&&<p className="upgrade-releases-result" data-state={result.state}><span className="upgrade-state">{resultLabels[result.state]}</span> {result.message}</p>}
  <div className="chat-actions upgrade-releases-actions">
   <label className="chat-check"><input type="checkbox" role="switch" checked={releases.auto} disabled={busy} onChange={event=>void send('/api/upgrade/releases',{auto:event.target.checked},'PUT')}/> 안정 버전 태그(vX.Y.Z)를 승인 없이 자동으로 적용</label>
   <button type="button" className="secondary" disabled={busy||releases.checking} onClick={()=>void send('/api/upgrade/releases/check',{},'POST')}>{releases.checking?'확인하는 중…':'지금 확인'}</button>
  </div>
  <p className="muted">{releases.remote?'원격 '+releases.remote+' · ':''}{releases.intervalHours}시간마다 확인{releases.nextCheckAt?' · 다음 확인 '+when(releases.nextCheckAt,{empty:'아직 없음',keepRaw:false}):''}. 의존성·잠금 파일·이미지·새 마이그레이션이 바뀐 릴리스는 자동으로 적용하지 않고 알림으로 알려 드립니다.</p>
  {error&&<p role="alert" className="error">{error}</p>}
 </section>;
}

/**
 * Every proposal and release, newest first, with the newest one waiting for approval highlighted on top. `focus` opens one entry.
 * Used by the upgrade window (from the notification bell) and by 설정 › 업데이트 "고급 (소스 설치)", which shows the release switch
 * itself (releaseSettings=false).
 */
export function UpgradeHistory({focus=null,releaseSettings=true}:{focus?:string|null;releaseSettings?:boolean}){
 const status=useUpgradeStatus(),items=status.data?.items??[],anyBusy=status.data?.busy===true;
 const waiting=items.find(item=>item.state==='pending'),newestSucceeded=items.find(item=>item.state==='succeeded');
 const rest=items.filter(item=>item.id!==waiting?.id);
 // Release-bundle and npm installs have no source proposals (/api/upgrade answers 404 there): their versions come from the update
 // plugin (<home>/update/state.json), and the update window does the checking and applying.
 if(isNotSourceInstall(status.error))return <InstalledHistory/>;
 return <div className="upgrade-history">
  {releaseSettings&&<ReleaseSettings releases={status.data?.releases}/>}
  <UpgradeLiveProgress items={items} unreachable={isUnreachableError(status.error)}/>
  {!anyBusy&&!isUnreachableError(status.error)&&<ErrorNotice error={status.error}/>}
  {waiting&&<section className="upgrade-waiting" aria-labelledby="upgrade-waiting-heading"><h3 id="upgrade-waiting-heading">승인을 기다리는 업그레이드</h3>
   <ul className="upgrade-list"><UpgradeItem key={waiting.id} item={waiting} history={items} highlight revertable={false} anyBusy={anyBusy} initiallyOpen/></ul></section>}
  <section aria-labelledby="upgrade-history-heading"><h3 id="upgrade-history-heading">버전별 업데이트 기록 · {items.length}건</h3>
   {items.length===0&&!status.isPending&&<p className="muted">아직 기록이 없습니다. 에이전트에게 AgentOS를 고치거나 기능을 추가해 달라고 요청하면 제안이 올라오고, 안정 버전 태그가 나오면 자동으로 적용한 기록이 여기에 남습니다.</p>}
   <ul className="upgrade-list">{rest.map(item=><UpgradeItem key={item.id} item={item} history={items} revertable={item.id===newestSucceeded?.id} anyBusy={anyBusy} initiallyOpen={item.id===focus}/>)}</ul>
  </section>
 </div>;
}

/** The upgrade window: a modal over the desktop, opened from the notification bell or the settings panel. */
export function UpgradeWindow({focus,onClose}:{focus:string|null;onClose:()=>void}){
 const dialog=useRef<HTMLDialogElement>(null);
 useEffect(()=>{const node=dialog.current;if(node&&!node.open)node.showModal();return()=>{if(node?.open)node.close();};},[]);
 useEffect(()=>{if(focus)window.requestAnimationFrame(()=>document.getElementById('upgrade-item-'+focus)?.scrollIntoView({block:'start'}));},[focus]);
 return <dialog ref={dialog} className="upgrade-window" aria-labelledby="upgrade-window-title" onClose={onClose} onCancel={event=>{event.preventDefault();onClose();}}>
  <header className="upgrade-window-head"><h2 id="upgrade-window-title">AgentOS 업데이트</h2><button type="button" className="secondary" onClick={onClose}>닫기</button></header>
  <div className="upgrade-window-body"><p className="muted">에이전트의 제안은 여기서 승인할 때만 적용됩니다. 안정 버전 태그는 자동 업그레이드가 켜져 있으면 승인 없이 적용됩니다. 어느 쪽이든 백업한 뒤 적용하고, 타입 검사·빌드·재시작·정상 확인 중 하나라도 실패하면 이전 버전으로 자동 복구합니다. 웹 화면·프로바이더 워커·문서만 바뀐 업그레이드는 AgentOS를 다시 시작하지 않고 반영합니다(반영 방식은 항목마다 표시).</p><UpgradeHistory focus={focus}/></div>
 </dialog>;
}
export default UpgradeWindow;


/** The agent settings panel's entry: the same history, plus a way to open it as a window. */
export function UpgradePanel(){
 const status=useUpgradeStatus(),items=status.data?.items??[];
 const waiting=items.some(item=>item.state==='pending'||busyStates.includes(item.state));
 return <details className="chat-panel upgrade-panel" open={waiting||undefined}>
  <summary>AgentOS 업그레이드{waiting&&' · 확인 필요'}</summary>
  <p className="muted">승인 요청은 오른쪽 위 알림에도 표시됩니다.{status.data?.candidate?' 개발용 복사본: 작업 폴더의 '+status.data.candidate:''} <button type="button" className="chat-link-button" onClick={()=>openUpgradeWindow()}>업데이트 창 열기</button></p>
  <UpgradeHistory/>
 </details>;
}

/** How the upgrade reaches the running AgentOS (restart or not), the expected interruption and why. */
function ReloadNote({item}:{item:UpgradeProposal}){
 if(!item.reload)return <p className="muted upgrade-reload-note">반영 방식: {reloadLabels.restart} · {downtimeText(undefined)}</p>;
 return <div className="upgrade-reload-note" data-mode={item.reload.mode}>
  <p><strong>반영 방식: {reloadLabels[item.reload.mode]}</strong> · {downtimeText(item.reload)}</p>
  {item.reload.reasons.length>0&&<details><summary>이렇게 판단한 이유</summary><ul>{item.reload.reasons.map((reason,index)=><li key={index}>{reason}</li>)}</ul></details>}
 </div>;
}

/** What each step of this upgrade took (or is taking), in the same form as the live progress. */
function UpgradeItemSteps({item,history}:{item:UpgradeProposal;history:readonly UpgradeProposal[]}){
 const busy=busyStates.includes(item.state),now=useNow(busy);
 const view=buildProgress(item,now,{estimates:stepEstimates(history.filter(entry=>entry.id!==item.id),undefined,isLiveUpgrade(item))});
 return <div className="upgrade-item-steps"><UpgradeStepList view={view}/>{view.ended&&<p className="muted">총 {formatSeconds(view.elapsed)}</p>}</div>;
}

function UpgradeItem({item,history,revertable,anyBusy,highlight=false,initiallyOpen=false}:{item:UpgradeProposal;history:readonly UpgradeProposal[];revertable:boolean;anyBusy:boolean;highlight?:boolean;initiallyOpen?:boolean}){
 const cache=useQueryClient(),[open,setOpen]=useState(initiallyOpen||item.state==='pending'),[ask,setAsk]=useState<'approve'|'revert'|null>(null),[acceptMigrations,setAccept]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{if(initiallyOpen)setOpen(true);},[initiallyOpen]);
 const detail=useQuery({queryKey:['upgrade',item.id,item.state],queryFn:async()=>UpgradeDetail.parse(await api('/api/upgrade/'+item.id)),enabled:open&&item.state!=='manual',retry:false,refetchOnWindowFocus:false});
 async function act(action:'approve'|'reject'|'revert'){
  setBusy(true);setError('');
  try{
   await api('/api/upgrade/'+item.id+'/'+action,action==='reject'?{}:{confirm:item.confirm,...action==='approve'&&item.migrations.length?{acceptMigrations:true}:{}});
   setAsk(null);await cache.invalidateQueries({queryKey:['upgrade']});
  }catch(reason){setError(errorText(reason));}
  finally{setBusy(false);}
 }
 const {added,removed}=lines(item),body=item.summary.split('\n').slice(1).join('\n').trim();
 return <li id={'upgrade-item-'+item.id} className="upgrade-item" data-state={item.state} data-highlight={highlight||undefined}>
  <button type="button" className="upgrade-head" aria-expanded={open} onClick={()=>setOpen(!open)}>
   <span className="upgrade-head-line"><span className="upgrade-version">{upgradeLabel(item)}</span><span className="upgrade-state">{stateLabels[item.state]}</span><small>{upgradeProposerLabels[item.proposer]}</small></span>
   <strong>{upgradeTitle(item)}</strong>
   <small>파일 {item.files.length}개 · +{added} −{removed} · {new Date(item.createdAt).toLocaleString('ko-KR')}{item.reload&&<> · <span className="upgrade-reload" data-mode={item.reload.mode}>반영 방식: {reloadLabels[item.reload.mode]}</span></>}</small>
  </button>
  {open&&<div className="upgrade-body">
   {body&&<div className="upgrade-summary"><Markdown text={body}/></div>}
   {item.state!=='manual'&&<ReloadNote item={item}/>}
   {item.result&&<p role="status" className={['uncertain','rolled_back','failed','manual'].includes(item.state)?'error':'muted'}>{item.result.message}{item.result.backup&&<> 백업: <code>{item.result.backup}</code></>}</p>}
   {item.problems&&item.problems.length>0&&<div className="upgrade-problems"><p>자동으로 적용하지 않은 이유:</p><ul>{item.problems.map((problem,index)=><li key={index}><code>{problem.path}</code> — {problem.reason}</li>)}</ul><p>저장소에서 이 태그를 받아 pnpm install, 필요하면 이미지 빌드와 마이그레이션까지 직접 진행하세요(DEPLOYMENT.md 참고).</p></div>}
   {item.steps.length>0&&<UpgradeItemSteps item={item} history={history}/>}
   {item.migrations.length>0&&<p className="error">새 데이터베이스 마이그레이션 {item.migrations.length}개를 포함합니다: {item.migrations.join(', ')}. 문제가 생겨 코드를 되돌려도 마이그레이션은 되돌아가지 않습니다(필요하면 업그레이드 전 백업으로 복원).</p>}
   {item.state==='pending'&&<p className="muted">확인 코드 <code>{item.confirm}</code> · 만료 {new Date(item.expiresAt).toLocaleString('ko-KR')}</p>}
   <ul className="upgrade-files">{item.files.map(file=>{
    const diff=detail.data?.diffs.find(entry=>entry.path===file.path);
    return <li key={file.path}><details><summary><span data-op={file.op}>{opLabels[file.op]}</span> <code>{file.path}</code> <small>{file.lines_added!==null?`+${file.lines_added} −${file.lines_removed}`:'바이너리'}</small></summary>
     {diff?.diff?<pre className="upgrade-diff">{diff.diff}{diff.truncated&&'\n… 이하 생략'}</pre>:<p className="muted">{detail.isFetching?'불러오는 중…':'표시할 수 있는 텍스트 변경이 없습니다.'}</p>}
    </details></li>;})}</ul>
   <ErrorNotice error={detail.error}/>
   {error&&<p role="alert" className="error">{error}</p>}
   {item.state==='pending'&&(ask==='approve'
    ?<div className="upgrade-confirm"><p>{isLiveUpgrade(item)?'AgentOS를 멈추지 않고 반영합니다. 바뀐 소스를 따로 검사'+(item.reload?.mode==='web'?'·빌드':'')+'한 뒤 바꾸고, 실패하면 이전 버전 그대로 둡니다. '+downtimeText(item.reload)+'.':'AgentOS가 백업과 적용, 검사를 위해 잠시 멈췄다가 다시 시작합니다. 진행 중인 에이전트 작업은 안전한 지점에서 정리했다가 다시 시작한 뒤 이어서 합니다. '+downtimeText(item.reload)+'.'}</p>
     <div className="chat-actions"><button type="button" disabled={busy||anyBusy} onClick={()=>void act('approve')}>{busy?'시작하는 중…':'지금 업그레이드'}</button><button type="button" className="secondary" disabled={busy} onClick={()=>setAsk(null)}>취소</button></div></div>
    :<div className="chat-actions"><button type="button" disabled={anyBusy||(item.migrations.length>0&&!acceptMigrations)} onClick={()=>setAsk('approve')}>검토했습니다 · 승인</button><button type="button" className="secondary" disabled={busy} onClick={()=>void act('reject')}>거절</button>
     {item.migrations.length>0&&<label className="chat-check"><input type="checkbox" checked={acceptMigrations} onChange={event=>setAccept(event.target.checked)}/> 마이그레이션은 되돌려지지 않음을 이해합니다</label>}</div>)}
   {item.state==='succeeded'&&revertable&&(ask==='revert'
    ?<div className="upgrade-confirm"><p>{isLiveUpgrade(item)?'이 업그레이드 이전의 파일(웹이면 이전 웹 번들)로 다시 시작 없이 되돌립니다.':'이 업그레이드 이전의 파일로 되돌리고 다시 시작합니다.'} 그 뒤에 소스가 다시 바뀌었다면 거부됩니다.</p>
     <div className="chat-actions"><button type="button" disabled={busy||anyBusy} onClick={()=>void act('revert')}>{busy?'시작하는 중…':'이전 버전으로 되돌리기'}</button><button type="button" className="secondary" disabled={busy} onClick={()=>setAsk(null)}>취소</button></div></div>
    :<div className="chat-actions"><button type="button" className="secondary" disabled={anyBusy} onClick={()=>setAsk('revert')}>이 업그레이드 되돌리기…</button></div>)}
  </div>}
 </li>;
}

const isNotSourceInstall=(error:unknown)=>error instanceof ApiError&&error.status===404;
const outcomeLabels:Record<string,string>={succeeded:'성공',rolled_back:'되돌림',failed:'실패',up_to_date:'이미 최신',checked:'확인만'};
/** Bundle and npm installs: the versions `agentos update` installed, newest first, and the last result. */
function InstalledHistory(){
 const status=useQuery({queryKey:updateStatusKey,queryFn:()=>api<UpdateStatus>('/api/plugins/agent-update/status'),staleTime:15_000});
 const desktop=useWebDesktop(),installed=status.data?.installed,items=installed?.releases??[],last=installed?.last;
 return <div className="upgrade-history">
  <section className="upgrade-releases" aria-label="릴리스 업데이트">
   <p className="upgrade-releases-line"><strong>설치된 버전 {status.data?.last?.current??items[0]?.version??'알 수 없음'}</strong>{status.data?.last?.latest?' · 최신 릴리스 '+status.data.last.latest:''} · 자동 업데이트 {status.data?.settings.auto??'—'}</p>
   {last&&<p className="upgrade-releases-result" data-state={last.outcome==='succeeded'?'succeeded':last.outcome==='failed'||last.outcome==='rolled_back'?'failed':'idle'}><span className="upgrade-state">{outcomeLabels[last.outcome]??last.outcome}</span> {when(last.at,{empty:'',keepRaw:false})} {last.from??'?'} → {last.to??'?'}{last.error?' · '+last.error:''}</p>}
   <div className="chat-actions upgrade-releases-actions"><button type="button" className="secondary" onClick={()=>desktop?desktop.openApp('control-panel','/agent-settings/update'):undefined}>업데이트 창에서 확인·적용</button></div>
  </section>
  {status.error&&<ErrorNotice error={status.error}/>}
  <section aria-labelledby="upgrade-history-heading"><h3 id="upgrade-history-heading">버전별 업데이트 기록 · {items.length}건</h3>
   {items.length===0&&!status.isPending&&<p className="muted">아직 이 설치에서 업데이트한 기록이 없습니다.</p>}
   <ul className="upgrade-list installed-list">{items.map((item,index)=><li key={item.version+item.installedAt} className="upgrade-item"><strong>{item.version}</strong>{index===0?<span className="upgrade-state" data-state="succeeded">지금 버전</span>:null}{installed?.rolledBack[item.version]?<span className="upgrade-state" data-state="failed">되돌림 {installed.rolledBack[item.version]}회</span>:null} <span className="muted">{when(item.installedAt,{empty:'',keepRaw:false})}</span></li>)}</ul>
  </section>
 </div>;
}
