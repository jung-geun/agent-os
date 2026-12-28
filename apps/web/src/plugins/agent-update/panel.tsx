import {useCallback,useEffect,useRef,useState,type ReactNode} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from '../../api.ts';
import {MacButton,MacGroup,MacGroupItem,MacPopupRow,MacRow,MacToggleRow,MacValueRow} from '../../mac-app/index.ts';
import {errorText,when} from '../../format.ts';
import {Markdown} from '../../agent-chat-message.tsx';
import {UpgradeHistory} from '../../agent-upgrade.tsx';
import {upgradeQueryKey} from '../../agent-upgrade-status.ts';
import {updateProgressKey,useUpdateWatch,type UpdateWatch} from '../../update-watch.ts';
import {UpdateProgressCard} from './progress-card.tsx';
import {autoChoice,autoLabels,updateNoticeKey,updateReleasesKey,updateStatusKey,updateSummary,type AutoChoice,type AvailableReleasesView,type KeptReleaseView,type UpdateStatus} from './status.ts';
import './panel.css';

/*
 * 설정 › 업데이트: updating and upgrading AgentOS are ONE screen, shaped by the install method.
 *  - npm / release bundle: version facts and "새 버전 확인" (looking only) · the newest releases with their notes, any of which the
 *    owner may install · the automatic-update setting · the kept releases to go back to (disabled with the reason
 *    when a release cannot read the database as it is) · the install history. Installing and going back start the very
 *    `agentos update apply|rollback --version X --yes` the terminal runs (POST /apply, /rollback), so the two cannot differ.
 *    A running update — whoever started it — is shown with its stages (progress-card.tsx), and while one runs nothing else can be chosen.
 *  - source (git): the release tags (check, apply the reported tag, the automatic switch) and, as "고급 (소스 설치)", the upgrade
 *    pipeline that used to be its own settings entry "AgentOS 업그레이드" (proposals, verification, applying, history, undo).
 *  - container / OS image: how that install is updated.
 */
export {updateStatusKey,updateSummary,type InstalledReleases,type UpdateCheck,type UpdateStatus} from './status.ts';

const outcomeLabels:Record<string,string>={succeeded:'성공',rolled_back:'자동으로 되돌림',failed:'실패',up_to_date:'이미 최신',checked:'시작 대기'};
const autoDescriptions:Record<AutoChoice,string>={
 off:'저절로 내려받거나 적용하지 않습니다. 새 버전을 알려 줄지는 아래 "주기적으로 새 버전 확인"에서 정합니다.',
 download:'새 버전을 내려받아 검증까지만 해 둡니다. 적용은 직접 합니다.',
 apply:'새 버전을 찾으면 묻지 않고 적용합니다(진행 중인 에이전트 작업은 이전 버전에서 끝까지). 헬스 확인에 실패하면 자동으로 되돌립니다.'};
const day=(value:string|null|undefined)=>when(value,{empty:'',keepRaw:false});

function Badge({tone,children}:{tone?:'good'|'warn'|'bad';children:ReactNode}){return <span className="upgrade-state agent-update-badge" data-tone={tone}>{children}</span>;}

function useRefresh(){
 const client=useQueryClient();
 return useCallback(()=>Promise.all([updateStatusKey,updateReleasesKey,updateNoticeKey,updateProgressKey,upgradeQueryKey].map(queryKey=>client.invalidateQueries({queryKey}))),[client]);
}

/** What installing or going back does, asked before it starts. Going down needs the owner's word that the database stays as it is. */
function ConfirmSwitch({from,to,down,migrations,pending,blocked,error,onConfirm,onCancel}:{from:string;to:string;down:boolean;migrations:readonly string[];pending:boolean;blocked:string|null;error:unknown;onConfirm:()=>void;onCancel:()=>void}){
 const [understood,setUnderstood]=useState(false);
 return <div className="upgrade-confirm agent-update-confirm" role="group" aria-label={to+(down?' 되돌리기 확인':' 설치 확인')}>
  <p><strong>{from} → {to}</strong> {down?'이전 버전으로 되돌립니다.':'설치합니다.'} 진행 중인 에이전트 작업은 지금 버전에서 끝까지 마무리하고 새 요청부터 {to}(이)가 받습니다(무중단). 무중단 경로를 쓸 수 없으면 서비스가 잠시 멈췄다 다시 시작됩니다.</p>
  {down&&<p><strong>DB 마이그레이션은 되돌리지 않습니다.</strong> {from}이(가) 만든 데이터는 {to}이(가) 읽지 못할 수 있습니다. 전환 전에 DB 스냅샷을 남기고(private/update-backups), {to}이(가) 뜨지 않으면 {from}(으)로 돌아옵니다.</p>}
  {down&&migrations.length>0&&<p className="muted">그대로 두는 마이그레이션 {migrations.length}개(모두 추가형이라 {to}도 읽을 수 있음): {migrations.slice(0,4).join(', ')}{migrations.length>4?' …':''}</p>}
  {!down&&<p className="muted">설치 전 무결성 검사와 새 버전 자체 검사를 하고, 헬스 확인에 실패하면 자동으로 {from}(으)로 되돌립니다. 무중단 전환을 쓸 수 없는 설치에서 에이전트 작업이 진행 중이면 멈추지 않고 미룹니다. 문제가 있으면 아래 "이전 버전으로 되돌리기"로 돌아올 수 있습니다.</p>}
  {error!==null&&error!==undefined&&<p role="alert" className="error">{errorText(error)}</p>}
  {down&&<label className="agent-update-check"><input type="checkbox" checked={understood} onChange={event=>setUnderstood(event.target.checked)}/> DB 마이그레이션은 되돌려지지 않음을 이해합니다</label>}
  {blocked&&!pending&&<p className="agent-update-blocked" role="status">{blocked}</p>}
  <div className="chat-actions"><MacButton disabled={pending||blocked!==null||(down&&!understood)} onClick={onConfirm}>{pending?'시작하는 중…':down?to+'(으)로 되돌리기':to+' 설치'}</MacButton><MacButton role="secondary" disabled={pending} onClick={onCancel}>취소</MacButton></div>
 </div>;
}

/**
 * The install or way back the owner started here, where the progress card has nothing on it: why it did not start, or — answered by a
 * Control that does not tell the progress (an older version during a switch) — that it runs and how it ended.
 */
function OperationNote({status}:{status:UpdateStatus}){
 const operation=status.operation,last=status.installed?.last;
 if(!operation)return null;
 const what=operation.kind==='rollback'?operation.version+'(으)로 되돌리기':operation.version+' 설치';
 if(operation.running)return <p role="status" className="agent-update-operation" data-state="running">{what} 진행 중… 창을 그대로 두어도 됩니다. 새 버전이 뜨면 이 화면이 다시 연결됩니다.</p>;
 if(operation.finished&&last)return <p role="status" className="agent-update-operation" data-state={last.outcome==='succeeded'?'succeeded':'failed'}>{what}: {outcomeLabels[last.outcome]??last.outcome} · {day(last.at)}{last.error?' — '+last.error:''}</p>;
 return <div role="alert" className="agent-update-operation" data-state="failed"><p>{what}을(를) 끝내지 못했습니다. 아무것도 바뀌지 않았으면 다시 시도하세요. 터미널: <code>agentos update status</code></p>{operation.log&&<pre>{operation.log}</pre>}</div>;
}

/** Why nothing can be installed right now, said beside the buttons it switches off; null when it can. */
function blockedReason(watch:UpdateWatch,status:UpdateStatus):string|null{
 if(watch.reconnectingSince!==null)return '업데이트하는 동안 서버가 다시 시작하고 있습니다. 다시 연결되면 고를 수 있습니다.';
 if(watch.view)return watch.view.blocked;
 return status.operation?.running?status.operation.version+(status.operation.kind==='rollback'?'(으)로 되돌리기':' 설치')+'가 진행 중입니다. 끝난 뒤에 고를 수 있습니다.':null;
}

function PackageUpdate({status,unanswered}:{status:UpdateStatus;unanswered:boolean}){
 const follow=useUpdateWatch({idleMs:5_000}),view=follow.view,blocked=blockedReason(follow,status);
 const refresh=useRefresh();
 const check=useMutation({mutationFn:()=>api('/api/plugins/agent-update/check',{}),onSettled:refresh});
 const apply=useMutation({mutationFn:(version:string)=>api('/api/plugins/agent-update/apply',{version}),onSettled:refresh});
 const rollback=useMutation({mutationFn:(version:string)=>api('/api/plugins/agent-update/rollback',{version,acknowledge:true}),onSettled:refresh});
 const save=useMutation({mutationFn:(change:Record<string,unknown>)=>api('/api/plugins/agent-update/settings',change,'PUT'),onSettled:refresh});
 const releases=useQuery({queryKey:updateReleasesKey,queryFn:()=>api<AvailableReleasesView>('/api/plugins/agent-update/releases?limit=8'),staleTime:5*60_000,retry:false,refetchOnWindowFocus:false});
 const [ask,setAsk]=useState<{from:'list'|'kept';version:string}|null>(null);
 const kept=status.kept,keptItems=kept?.items??[],others=keptItems.filter(item=>!item.current);
 const current=kept?.current??status.last?.current??status.installed?.releases[0]?.version??null;
 const github=status.last?.source==='github'||keptItems.some(item=>item.current&&item.bundle)||releases.data?.source==='github';
 const auto=autoChoice(status.settings.auto),periodic=status.settings.periodicCheck!==false,keep=status.settings.keepReleases??kept?.keep??2,watch=status.settings.watchMinutes??10;
 const busy=blocked!==null||apply.isPending||rollback.isPending;
 // What the operation left is told by the card, unless the card knows of nothing as recent.
 const told=Boolean(view?.update&&(view.update.state==='running'||!status.operation||Date.parse(view.update.finishedAt??view.update.startedAt??'')>=Date.parse(status.operation.startedAt)));
 const running=view?.running??null,apart=running!==null&&current!==null&&running!==current&&view?.update?.state!=='running';
 // The lists were read before the update: read them again when it has ended.
 const state=view?.update?.state,sawRunning=useRef(false);
 useEffect(()=>{if(state==='running')sawRunning.current=true;else if(state&&sawRunning.current){sawRunning.current=false;void refresh();}},[state,refresh]);
 const keptOf=(version:string):KeptReleaseView|undefined=>keptItems.find(item=>item.version===version);
 const open=(from:'list'|'kept',version:string)=>{apply.reset();rollback.reset();setAsk({from,version});};
 const start=(version:string,down:boolean)=>(down&&keptOf(version)?rollback:apply).mutate(version,{onSuccess:()=>setAsk(null)});
 const watchOptions=[...new Set([0,5,10,20,30,60,watch])].sort((a,b)=>a-b).map(value=>({value:String(value),label:value?value+'분':'안 함'}));
 const installed=status.installed,history=installed?.releases??[],last=installed?.last;
 return <>
  <UpdateProgressCard watch={follow}/>
  {unanswered&&follow.reconnectingSince===null&&<p role="status" className="muted">서버에 다시 연결하는 중…</p>}
  {!told&&<OperationNote status={status}/>}
  {check.error&&<p role="alert">{errorText(check.error)}</p>}
  {save.error&&<p role="alert">{errorText(save.error)}</p>}
  <MacGroup title="상태" footer={updateSummary(status)}>
   <MacValueRow label="설치 방식">{github?'릴리스 번들 (GitHub 릴리스)':'npm 패키지'}</MacValueRow>
   <MacValueRow label="현재 버전">{running??current??'알 수 없음'}</MacValueRow>
   {apart&&<MacValueRow label="설치된 버전">{current} · 다시 시작하면 적용됩니다</MacValueRow>}
   <MacValueRow label={github?'최신 릴리스':'레지스트리 최신'}>{status.last?.latest??'확인 전'}</MacValueRow>
   <MacValueRow label="채널">{github?'GitHub 릴리스 (안정 버전)':status.settings.channel}</MacValueRow>
   <MacValueRow label="마지막 확인 · 확인 주기">{when(status.last?.at,{empty:'아직 없음',keepRaw:false})} · {periodic||auto!=='off'?(status.intervalHours??(github?1:24))+'시간마다':'주기 확인 꺼짐'}</MacValueRow>
   <MacRow label="새 버전 확인" description="확인만 합니다. 설치는 아래 목록에서 버전을 골라 직접 합니다.">
    <MacButton role="secondary" disabled={check.isPending||status.checking} onClick={()=>check.mutate()}>{check.isPending||status.checking?'확인 중…':'새 버전 확인'}</MacButton>
   </MacRow>
  </MacGroup>

  <MacGroup title="버전 골라 설치" actions={<MacButton small role="secondary" disabled={releases.isFetching} onClick={()=>void releases.refetch()}>{releases.isFetching?'불러오는 중…':'목록 새로 고침'}</MacButton>}
   footer={releases.data?(releases.data.source==='github'?'GitHub '+releases.data.from:'npm '+releases.data.from)+'의 최근 릴리스 '+releases.data.items.length+'개 · 터미널: agentos update list · agentos update apply --version X':undefined}>
   {blocked&&<MacGroupItem><p className="agent-update-blocked" id="agent-update-blocked-list">{blocked}</p></MacGroupItem>}
   {releases.isPending&&<MacGroupItem><p role="status" className="muted">릴리스 목록을 불러오는 중…</p></MacGroupItem>}
   {releases.error&&<MacGroupItem><p role="alert" className="error">{errorText(releases.error)}</p></MacGroupItem>}
   {releases.data?.items.length===0&&<MacGroupItem><p className="muted">표시할 릴리스가 없습니다.</p></MacGroupItem>}
   {releases.data?.items.map((item,index)=>{
    const entry=keptOf(item.version),refused=!item.newer&&entry?.compat&&!entry.compat.ok?entry.compat.reason:null,asking=ask?.from==='list'&&ask.version===item.version;
    return <MacGroupItem key={item.version} className="agent-update-release">
     <div className="agent-update-release-head">
      <strong className="agent-update-version">{item.version}</strong>
      {item.current&&<Badge tone="good">지금 버전</Badge>}
      {item.newer&&<Badge tone="warn">새 버전</Badge>}
      {item.kept?<Badge>로컬 보관</Badge>:item.installable&&!item.current?<Badge>다운로드 필요</Badge>:null}
      {item.prerelease&&<Badge>사전 릴리스</Badge>}
      {item.rolledBack>0&&<Badge tone="bad">되돌림 {item.rolledBack}회</Badge>}
      {!item.installable&&<Badge>이 플랫폼용 번들 없음</Badge>}
      {item.publishedAt&&<span className="muted agent-update-when">{day(item.publishedAt)}</span>}
      {!item.current&&item.installable&&<span className="agent-update-release-action">
       <MacButton small={!(item.newer&&index===0)} role={item.newer&&index===0?'primary':'secondary'} disabled={busy||Boolean(refused)} title={blocked??undefined} aria-describedby={blocked?'agent-update-blocked-list':undefined} aria-label={item.version+(item.newer?' 설치':' 이 버전으로 내리기')} onClick={()=>open('list',item.version)}>{item.newer?'설치…':'이 버전으로 내리기…'}</MacButton>
      </span>}
     </div>
     {refused&&<p className="error agent-update-reason">이 버전으로 내릴 수 없습니다: {refused}</p>}
     {item.notes?<details className="agent-update-notes"><summary>변경 내용</summary><Markdown text={item.notes}/></details>:<p className="muted agent-update-reason">릴리스 노트가 없습니다.</p>}
     {asking&&current&&<ConfirmSwitch from={current} to={item.version} down={!item.newer} migrations={entry?.compat?.migrations??[]} pending={apply.isPending||rollback.isPending} blocked={blocked} error={apply.error??rollback.error} onConfirm={()=>start(item.version,!item.newer)} onCancel={()=>setAsk(null)}/>}
    </MacGroupItem>;})}
  </MacGroup>

  <MacGroup title="자동 업데이트" footer="새로 설치하면 꺼져 있습니다. 꺼져 있어도 새 버전 확인과 설치는 이 화면과 agentos update 로 언제든 할 수 있습니다.">
   <MacPopupRow label="자동 업데이트" description={autoDescriptions[auto]} value={auto} disabled={save.isPending} onChange={value=>save.mutate({auto:value,periodicCheck:periodic})} options={(['off','download','apply'] as const).map(value=>({value,label:autoLabels[value]}))}/>
   {!github&&<MacPopupRow label="채널" description="stable은 npm dist-tag latest, beta는 beta를 따릅니다." value={status.settings.channel==='beta'?'beta':'stable'} disabled={save.isPending} onChange={value=>save.mutate({channel:value})} options={[{value:'stable',label:'stable'},{value:'beta',label:'beta'}]}/>}
   <MacToggleRow label="주기적으로 새 버전 확인" description={'새 버전이 나오면 알림으로 한 번 알립니다('+(status.intervalHours??(github?1:24))+'시간마다). 끄더라도 TUI 시작 설정과 "새 버전 확인" 버튼은 그대로 동작합니다.'} checked={periodic||auto!=='off'} disabled={save.isPending||auto!=='off'} onChange={value=>save.mutate({periodicCheck:value})}/>
   <MacToggleRow label="TUI를 열 때 자동 업데이트" description="새 버전이 있으면 묻지 않고 적용합니다. 진행 중인 작업을 끊어야 하면 미룹니다." checked={status.settings.onTui!==false} disabled={save.isPending} onChange={value=>save.mutate({onTui:value})}/>
   <MacPopupRow label="보관할 릴리스 수" description="되돌리기용으로 남겨 두는 버전 수(지금 버전과 마지막 정상 버전을 보관. 종료 중인 세대는 종료될 때까지 유지). 다음 업데이트부터 적용됩니다." value={String(keep)} disabled={save.isPending} onChange={value=>save.mutate({keepReleases:Number(value)})} options={[2,3,4,5,6,8,10,keep].filter((value,index,all)=>all.indexOf(value)===index).sort((a,b)=>a-b).map(value=>({value:String(value),label:value+'개'}))}/>
   <MacPopupRow label="업데이트 뒤 지켜보는 시간" description="이 시간 동안 에이전트 실행 실패를 지켜보고, 알림에 되돌리기 안내를 함께 보여 줍니다." value={String(watch)} disabled={save.isPending} onChange={value=>save.mutate({watchMinutes:Number(value)})} options={watchOptions}/>
  </MacGroup>

  <MacGroup title="이전 버전으로 되돌리기" footer={'로컬 보관 릴리스(목표 '+keep+'개)로 내려받지 않고 돌아갑니다. 더 오래된 버전은 위 목록에서 내려받아 설치하세요. DB 호환성은 설치 전에 검사합니다. 터미널: agentos update rollback [--version X]'}>
   {blocked&&others.length>0&&<MacGroupItem><p className="agent-update-blocked" id="agent-update-blocked-kept">{blocked}</p></MacGroupItem>}
   {others.length===0&&<MacGroupItem><p className="muted">보관된 이전 릴리스가 없습니다. 로컬에 없으면 위 릴리스 목록에서 내려받을 수 있습니다.</p></MacGroupItem>}
   {others.map(item=>{
    const ok=!item.compat||item.compat.ok,asking=ask?.from==='kept'&&ask.version===item.version;
    return <MacGroupItem key={item.version} className="agent-update-release">
     <div className="agent-update-release-head">
      <strong className="agent-update-version">{item.version}</strong>
      <Badge>로컬 보관</Badge>
      {item.previous&&<Badge>마지막 정상 버전</Badge>}
      {item.rolledBack>0&&<Badge tone="bad">되돌림 {item.rolledBack}회</Badge>}
      {!ok&&<Badge tone="bad">되돌리기 불가</Badge>}
      {item.installedAt&&<span className="muted agent-update-when">설치 {day(item.installedAt)}</span>}
      <span className="agent-update-release-action"><MacButton small role="secondary" disabled={busy||!ok} title={blocked??undefined} aria-describedby={blocked?'agent-update-blocked-kept':undefined} aria-label={item.version+'(으)로 되돌리기'} onClick={()=>open('kept',item.version)}>되돌리기…</MacButton></span>
     </div>
     {!ok&&<p className="error agent-update-reason">되돌릴 수 없습니다: {item.compat?.reason} — 이 버전은 지금 DB를 읽지 못할 수 있습니다. 다른 중간 버전을 고르고 먼저 정상 동작을 확인하세요.</p>}
     {asking&&current&&<ConfirmSwitch from={current} to={item.version} down migrations={item.compat?.migrations??[]} pending={rollback.isPending} blocked={blocked} error={rollback.error} onConfirm={()=>start(item.version,true)} onCancel={()=>setAsk(null)}/>}
    </MacGroupItem>;})}
  </MacGroup>

  <MacGroup title={'설치 기록 · '+history.length+'건'}>
   {last&&<MacGroupItem><p className="agent-update-last"><Badge tone={last.outcome==='succeeded'?'good':last.outcome==='failed'||last.outcome==='rolled_back'?'bad':undefined}>{outcomeLabels[last.outcome]??last.outcome}</Badge> 마지막 결과 · {day(last.at)} · {last.from??'?'} → {last.to??'?'}{last.error?' — '+last.error:''}</p></MacGroupItem>}
   {history.length===0&&<MacGroupItem><p className="muted">아직 이 설치에서 업데이트한 기록이 없습니다.</p></MacGroupItem>}
   {history.length>0&&<MacGroupItem><ul className="agent-update-history">{history.map(item=><li key={item.version+item.installedAt}><strong className="agent-update-version">{item.version}</strong>{item.version===current&&<Badge tone="good">지금 버전</Badge>}{installed?.rolledBack[item.version]?<Badge tone="bad">되돌림 {installed.rolledBack[item.version]}회</Badge>:null}<span className="muted agent-update-when">{day(item.installedAt)}</span></li>)}</ul></MacGroupItem>}
  </MacGroup>
 </>;
}

function SourceUpdate({status}:{status:UpdateStatus}){
 const refresh=useRefresh(),watch=status.releases??null;
 const check=useMutation({mutationFn:()=>api('/api/plugins/agent-update/check',{}),onSettled:refresh});
 const apply=useMutation({mutationFn:()=>api('/api/plugins/agent-update/apply',{}),onSettled:refresh});
 const save=useMutation({mutationFn:(auto:boolean)=>api('/api/upgrade/releases',{auto},'PUT'),onSettled:refresh});
 const [ask,setAsk]=useState(false);
 const waiting=watch?.lastResult?.state==='available'?watch.lastResult.tag:null;
 return <>
  {check.error&&<p role="alert">{errorText(check.error)}</p>}
  {save.error&&<p role="alert">{errorText(save.error)}</p>}
  <MacGroup title="상태" footer={updateSummary(status)}>
   <MacValueRow label="설치 방식">소스(git)</MacValueRow>
   {watch&&<MacValueRow label="현재 버전">{watch.installedVersion??'알 수 없음'}</MacValueRow>}
   {watch&&<MacValueRow label="최신 릴리스 태그">{watch.latestTag??'없음'}</MacValueRow>}
   {watch&&<MacValueRow label="채널">안정 버전 태그 (vX.Y.Z){watch.remote?' · '+watch.remote:''}</MacValueRow>}
   {watch&&<MacValueRow label="마지막 확인 · 확인 주기">{when(watch.lastCheckAt,{empty:'아직 없음',keepRaw:false})} · {watch.intervalHours}시간마다</MacValueRow>}
   {status.applies&&<MacRow label="새 버전 확인" description={watch?.auto?'자동 적용이 켜져 있어, 확인해서 새 태그가 있으면 바로 적용합니다.':'확인만 합니다. 새 태그가 있으면 아래에서 직접 적용합니다.'}>
    <MacButton role="secondary" disabled={check.isPending||status.checking} onClick={()=>check.mutate()}>{check.isPending||status.checking?'확인 중…':'새 버전 확인'}</MacButton>
   </MacRow>}
   {status.applies&&waiting&&<MacRow label={waiting+' 적용'} description="업그레이드 실행기로 적용합니다: 백업 → 적용 → 타입 검사·빌드 → 재시작 → 정상 확인, 실패하면 이전 버전으로 자동 복구. 의존성·마이그레이션이 바뀐 릴리스는 직접 설치가 필요하다고 알려 줍니다.">
    <MacButton disabled={apply.isPending||status.checking} onClick={()=>{apply.reset();setAsk(true);}}>지금 적용…</MacButton>
   </MacRow>}
   {ask&&waiting&&<MacGroupItem><div className="upgrade-confirm agent-update-confirm" role="group" aria-label={waiting+' 적용 확인'}>
    <p><strong>{watch?.installedVersion??'지금 버전'} → {waiting}</strong> 적용합니다. AgentOS가 잠시 다시 시작될 수 있고, 진행 상황은 아래 "고급 (소스 설치)"와 업그레이드 진행 창에 보입니다.</p>
    {apply.error&&<p role="alert" className="error">{errorText(apply.error)}</p>}
    <div className="chat-actions"><MacButton disabled={apply.isPending} onClick={()=>apply.mutate(undefined,{onSuccess:()=>setAsk(false)})}>{apply.isPending?'시작하는 중…':waiting+' 적용'}</MacButton><MacButton role="secondary" disabled={apply.isPending} onClick={()=>setAsk(false)}>취소</MacButton></div>
   </div></MacGroupItem>}
  </MacGroup>
  {watch&&status.applies&&<MacGroup title="자동 업데이트" footer="새로 설치하면 꺼져 있습니다. 꺼져 있어도 새 태그를 주기적으로 확인해 한 번 알리고, 적용은 위에서 직접 합니다.">
   <MacToggleRow label="새 릴리스 태그 자동 적용" description="켜면 안정 버전 태그(vX.Y.Z)를 승인 없이 적용합니다. 의존성·잠금 파일·이미지·새 마이그레이션이 바뀐 릴리스는 자동으로 적용하지 않고 알립니다." checked={watch.auto} disabled={save.isPending} onChange={value=>save.mutate(value)}/>
  </MacGroup>}
  <MacGroup title="고급 (소스 설치)" footer="에이전트의 제안은 여기서 승인할 때만 적용됩니다. 어느 쪽이든 백업한 뒤 적용하고, 검사·빌드·재시작·정상 확인 중 하나라도 실패하면 이전 버전으로 자동 복구합니다.">
   <MacGroupItem className="agent-update-advanced"><p className="muted">업그레이드 제안·검증·적용, 버전별 기록과 되돌리기입니다(예전의 "AgentOS 업그레이드" 화면).</p><UpgradeHistory releaseSettings={false}/></MacGroupItem>
  </MacGroup>
 </>;
}

export function AgentUpdatePanel(){
 const query=useQuery({queryKey:updateStatusKey,queryFn:()=>api<UpdateStatus>('/api/plugins/agent-update/status'),staleTime:15_000,
  // While an install runs (Control may be replaced under this window) or a check is out, follow it closely whatever the last answer was.
  refetchInterval:state=>state.state.data?.operation?.running||state.state.data?.checking?2000:30_000});
 const status=query.data;
 return <section className="agent-update-panel mac-pane" aria-labelledby="agent-update-heading">
  <h2 id="agent-update-heading">AgentOS 업데이트</h2>
  {query.isPending&&<p role="status">불러오는 중…</p>}
  {query.error&&(!status?<p role="alert">{errorText(query.error)}</p>:!status.applies||status.installMethod==='source'?<p role="status" className="muted">서버에 다시 연결하는 중…</p>:null)}
  {status&&(status.installMethod==='source'?<SourceUpdate status={status}/>
   :status.applies?<PackageUpdate status={status} unanswered={query.isError}/>
   :<MacGroup title="상태" footer={status.guidance}><MacValueRow label="설치 방식">{status.installMethod==='container'?'Docker 이미지':status.installMethod==='os'?'AgentOS OS 이미지':status.installMethod}</MacValueRow></MacGroup>)}
 </section>;
}
