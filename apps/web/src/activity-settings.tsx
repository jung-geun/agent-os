import {useEffect,useId,useState,type FormEvent,type ReactNode} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {ActivityStatus,activityKindLabels,activityKinds,activityLimits,defaultActivityExclusions,type ActivityKind,type ActivityPermission,type ActivitySettingsPatch} from '@agent-os/contracts/personal-activity';
import {api} from './api.ts';
import {lines} from './activity-model.ts';

/*
 * 활동 → 설정: what is collected (each kind switched on by the owner, all off by default), the permissions macOS needs for window
 * titles (Accessibility) and browser domains (Automation), exclusions, intervals, retention, agent access, the Agent Vault journal,
 * export (JSON/CSV) and deleting every record. Switches save at once; the numbers and lists save with their form.
 */
const kindHelp:Record<ActivityKind,string>={
 apps:'앞에 있는 앱의 이름과 번들 ID. 권한이 필요 없습니다 (lsappinfo).',
 windowTitles:'앞 창의 제목. macOS 손쓸 수 있는 접근성 권한이 필요합니다. 브라우저 창은 개인 브라우징이 아님을 확인할 수 있을 때만 남깁니다 (Chrome 계열은 아래 도메인 항목을 켜야 확인됩니다, Safari는 확인할 수 없어 남기지 않습니다).',
 idle:'마지막 키보드·마우스 입력 이후 시간(어떤 키인지는 읽지 않음). 유휴 시간을 빼고 집중 시간을 계산합니다. 화면 잠금도 유휴로 셉니다.',
 browserDomains:'Chrome·Brave·Edge·Vivaldi 활성 탭의 도메인만 (전체 주소는 남기지 않음). 처음 한 번 macOS가 브라우저 제어(자동화) 허용을 묻습니다. 시크릿 창은 남기지 않습니다.',
};
const permissionLabels:Record<ActivityPermission,string>={granted:'허용됨',needed:'권한 필요',unknown:'아직 확인 전',not_required:'필요 없음'};
const browserNames:Record<string,string>={'com.google.Chrome':'Google Chrome','com.brave.Browser':'Brave','com.microsoft.edgemac':'Microsoft Edge','com.vivaldi.Vivaldi':'Vivaldi','org.chromium.Chromium':'Chromium'};
const message=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

export function ActivitySettingsPanel({status}:{status:ActivityStatus}){
 const cache=useQueryClient(),id=useId(),settings=status.settings;
 const [busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const save=async(key:string,patch:ActivitySettingsPatch,done:string)=>{
  setBusy(key);setError('');setNotice('');
  try{cache.setQueryData(['activity','status'],ActivityStatus.parse(await api('/api/activity/settings',patch,'PUT')));setNotice(done);await cache.invalidateQueries({queryKey:['activity','summary']});return true;}
  catch(reason){setError(message(reason));return false;}finally{setBusy('');}
 };
 const collector=status.collector;
 return <div className="activity-settings">
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status" className="activity-notice">{notice}</p>}
  <section aria-labelledby={id+'-collect'}>
   <h2 id={id+'-collect'}>수집 항목</h2>
   <p className="muted">모두 꺼진 채로 시작합니다. 켠 항목만 {settings.intervalSec}초마다 읽어 이 Mac의 AgentOS 데이터베이스에 저장하며, 다른 곳으로 보내지 않습니다.{!collector.supported&&' 이 컴퓨터에는 아직 수집기가 없어 켜도 기록되지 않습니다.'}</p>
   <Switch className="activity-master" label="활동 기록" checked={settings.enabled} disabled={!!busy} onChange={on=>save('enabled',{enabled:on},on?'활동 기록을 켰습니다.':'활동 기록을 껐습니다. 이미 저장된 기록은 남아 있습니다.')}>활동 기록 {settings.enabled?'켜짐':'꺼짐'}</Switch>
   {settings.enabled&&!settings.collect.apps&&!settings.collect.idle&&<p className="activity-banner">아래에서 ‘앱 사용 시간’이나 ‘유휴·집중 시간’을 켜야 기록이 시작됩니다.</p>}
   <ul className="activity-kinds">{activityKinds.map(kind=>{
    const needsApps=(kind==='windowTitles'||kind==='browserDomains')&&!settings.collect.apps;
    return <li key={kind} data-on={settings.collect[kind]}>
     <Switch label={activityKindLabels[kind]+' 수집'} checked={settings.collect[kind]} disabled={!!busy||(needsApps&&!settings.collect[kind])} onChange={on=>save(kind,{collect:{[kind]:on} as ActivitySettingsPatch['collect']},activityKindLabels[kind]+' 수집을 '+(on?'켰습니다.':'껐습니다.'))}>{activityKindLabels[kind]}</Switch>
     <p className="muted">{kindHelp[kind]}{needsApps&&' ‘앱 사용 시간’을 먼저 켜세요.'}</p>
     {kind==='windowTitles'&&settings.collect.windowTitles&&<Permission state={collector.accessibility} program={collector.program} kind="accessibility"/>}
     {kind==='browserDomains'&&settings.collect.browserDomains&&<BrowserPermissions automation={collector.automation}/>}
    </li>;
   })}</ul>
   {collector.state==='running'&&<p className="muted">마지막 수집: {collector.lastSampleAt?new Date(collector.lastSampleAt).toLocaleTimeString('ko-KR'):'아직 없음'}{collector.lastError&&<span className="error"> · 오류: {collector.lastError}</span>}</p>}
  </section>
  <TimingForm status={status} busy={busy} save={save}/>
  <ExclusionsForm status={status} busy={busy} save={save}/>
  <section aria-labelledby={id+'-agent'}>
   <h2 id={id+'-agent'}>에이전트와 일지</h2>
   <label className="activity-field">에이전트 접근
    <select value={settings.agentAccess} disabled={!!busy} onChange={event=>void save('agent',{agentAccess:event.target.value as 'off'|'summary'},event.target.value==='summary'?'에이전트가 활동 요약을 읽을 수 있습니다.':'에이전트가 활동 기록을 읽지 못합니다.')}>
     <option value="off">끔 — 에이전트는 읽지 못함 (기본)</option>
     <option value="summary">요약만 — 앱별 시간·집중 시간·상위 도메인</option>
    </select>
   </label>
   <p className="muted">요약만 허용하면 메인 에이전트가 <code>activity</code> 도구로 오늘·어제·이번 주 요약을 읽습니다. 창 제목과 원본 기록은 에이전트와 Discord·Telegram·Slack으로 나가지 않으며, 채널에서는 소유자나 관리자가 물었을 때만 요약을 답합니다.</p>
   <Switch label="하루 요약을 Agent Vault 일지에 남기기" checked={settings.vaultJournal} disabled={!!busy} onChange={on=>save('journal',{vaultJournal:on},on?'하루 요약을 Agent Vault 일지에 남깁니다.':'하루 요약 일지를 끕니다.')}>하루 요약을 Agent Vault 일지에 남기기</Switch>
   <p className="muted">하루 한 번 전날의 앱별 시간과 집중 시간(창 제목·도메인 제외)을 일지로 남깁니다. 일지는 에이전트의 기억 검색에 보입니다.</p>
  </section>
  <DataSection status={status}/>
 </div>;
}

/** A switch that follows the click while the change is saved, then the server's answer. */
function Switch({label,checked,disabled,onChange,className,children}:{label:string;checked:boolean;disabled:boolean;onChange:(on:boolean)=>Promise<boolean>;className?:string;children:ReactNode}){
 const [pending,setPending]=useState<boolean|null>(null);
 useEffect(()=>{setPending(null);},[checked]);
 return <label className={'activity-switch'+(className?' '+className:'')}><input type="checkbox" role="switch" aria-label={label} checked={pending??checked} disabled={disabled} onChange={event=>{const on=event.target.checked;setPending(on);void onChange(on).then(ok=>{if(!ok)setPending(null);});}}/><span>{children}</span></label>;
}

function Permission({state,program,kind}:{state:ActivityPermission;program:string;kind:'accessibility'}){
 return <div className={'activity-permission is-'+state}>
  <span className="badge">손쓸 수 있는 접근성: {permissionLabels[state]}</span>
  {kind==='accessibility'&&state!=='granted'&&<p>창 제목을 읽으려면 <strong>시스템 설정 → 개인정보 보호 및 보안 → 손쓸 수 있는 접근성</strong>에서 AgentOS를 실행하는 프로그램을 허용하세요: <code>{program}</code> (목록에 없으면 + 버튼으로 추가). 허용 전에는 앱 이름과 시간만 기록됩니다.</p>}
 </div>;
}
function BrowserPermissions({automation}:{automation:Record<string,ActivityPermission>}){
 const entries=Object.entries(automation);
 return <div className="activity-permission">
  {entries.length?entries.map(([bundle,state])=><span key={bundle} className={'badge is-'+state}>{browserNames[bundle]??bundle}: {permissionLabels[state]}</span>):<span className="badge">Chrome 계열 브라우저를 앞에 띄우면 확인합니다</span>}
  {entries.some(([,state])=>state==='needed')&&<p>브라우저 제어가 거부되었습니다. <strong>시스템 설정 → 개인정보 보호 및 보안 → 자동화</strong>에서 AgentOS를 실행하는 프로그램 아래의 브라우저를 켜세요. 거부된 동안에는 10분마다 한 번만 다시 확인합니다.</p>}
 </div>;
}

type Save=(key:string,patch:ActivitySettingsPatch,done:string)=>Promise<boolean>;
function TimingForm({status,busy,save}:{status:ActivityStatus;busy:string;save:Save}){
 const id=useId(),s=status.settings;
 const [values,setValues]=useState({intervalSec:s.intervalSec,idleThresholdSec:s.idleThresholdSec,focusMinMinutes:s.focusMinMinutes,retentionDays:s.retentionDays});
 useEffect(()=>{setValues({intervalSec:s.intervalSec,idleThresholdSec:s.idleThresholdSec,focusMinMinutes:s.focusMinMinutes,retentionDays:s.retentionDays});},[s.intervalSec,s.idleThresholdSec,s.focusMinMinutes,s.retentionDays]);
 const field=(key:keyof typeof values,label:string,min:number,max:number,unit:string,help:string)=><label className="activity-field" key={key}>{label} <small>({min}~{max}{unit})</small>
  <input type="number" min={min} max={max} value={values[key]} onChange={event=>setValues(current=>({...current,[key]:Number(event.target.value)}))}/>
  <small>{help}</small>
 </label>;
 const submit=(event:FormEvent)=>{event.preventDefault();void save('timing',values,'시간 설정을 저장했습니다.');};
 return <form className="activity-form" onSubmit={submit} aria-labelledby={id}>
  <h2 id={id}>시간과 보관</h2>
  <div className="activity-grid">
   {field('intervalSec','수집 간격',activityLimits.minIntervalSec,activityLimits.maxIntervalSec,'초','짧을수록 정확하고 조금 더 자주 확인합니다.')}
   {field('idleThresholdSec','유휴 기준',activityLimits.minIdleSec,activityLimits.maxIdleSec,'초','이 시간 동안 입력이 없으면 유휴로 봅니다.')}
   {field('focusMinMinutes','집중으로 볼 최소 시간',activityLimits.minFocusMinutes,activityLimits.maxFocusMinutes,'분','유휴 없이 이만큼 이어서 쓰면 집중 구간입니다.')}
   {field('retentionDays','보관 기간',activityLimits.minRetentionDays,activityLimits.maxRetentionDays,'일','지난 기록은 매시간 지웁니다. 줄이면 바로 정리합니다.')}
  </div>
  <div className="cell-actions"><button type="submit" disabled={!!busy}>{busy==='timing'?'저장 중…':'저장'}</button></div>
 </form>;
}

function ExclusionsForm({status,busy,save}:{status:ActivityStatus;busy:string;save:Save}){
 const id=useId(),exclude=status.settings.exclude;
 const [apps,setApps]=useState(exclude.apps.join('\n')),[domains,setDomains]=useState(exclude.domains.join('\n')),[titles,setTitles]=useState(exclude.titles.join('\n'));
 const [privateOff,setPrivateOff]=useState(!status.settings.excludePrivateBrowsing);
 useEffect(()=>{setApps(exclude.apps.join('\n'));setDomains(exclude.domains.join('\n'));setTitles(exclude.titles.join('\n'));},[exclude]);
 useEffect(()=>{setPrivateOff(!status.settings.excludePrivateBrowsing);},[status.settings.excludePrivateBrowsing]);
 const submit=(event:FormEvent)=>{event.preventDefault();void save('exclude',{exclude:{apps:lines(apps),domains:lines(domains),titles:lines(titles)},excludePrivateBrowsing:!privateOff},'제외 목록을 저장했습니다. 앞으로의 기록부터 적용됩니다.');};
 const reset=()=>{setApps(defaultActivityExclusions.apps.join('\n'));setDomains(defaultActivityExclusions.domains.join('\n'));setTitles(defaultActivityExclusions.titles.join('\n'));setPrivateOff(false);};
 return <form className="activity-form" onSubmit={submit} aria-labelledby={id}>
  <h2 id={id}>제외 목록</h2>
  <p className="muted">한 줄에 하나씩. <code>*</code>는 아무 글자, 대소문자는 구분하지 않습니다. 제외한 앱은 아무것도 남기지 않고, 제외한 도메인은 도메인과 창 제목을, 제외한 제목은 제목만 남기지 않습니다. 기본값: 비밀번호 관리자, 은행, 개인 브라우징.</p>
  <div className="activity-grid">
   <label className="activity-field">앱 (이름 또는 번들 ID)<textarea rows={7} value={apps} onChange={event=>setApps(event.target.value)} spellCheck={false}/></label>
   <label className="activity-field">도메인 (하위 도메인 포함)<textarea rows={7} value={domains} onChange={event=>setDomains(event.target.value)} spellCheck={false}/></label>
   <label className="activity-field">창 제목 패턴<textarea rows={7} value={titles} onChange={event=>setTitles(event.target.value)} spellCheck={false}/></label>
  </div>
  <label className="activity-check"><input type="checkbox" checked={privateOff} onChange={event=>setPrivateOff(event.target.checked)}/><span>개인 브라우징 확인 없이 브라우저 창 제목·도메인 남기기 <small>(권장하지 않음: 시크릿·개인 정보 보호 창도 기록될 수 있습니다)</small></span></label>
  <div className="cell-actions"><button type="submit" disabled={!!busy}>{busy==='exclude'?'저장 중…':'제외 목록 저장'}</button><button type="button" className="secondary" onClick={reset}>기본값으로</button></div>
 </form>;
}

function DataSection({status}:{status:ActivityStatus}){
 const cache=useQueryClient(),id=useId();
 const [busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const download=async(format:'json'|'csv')=>{
  setBusy(format);setError('');setNotice('');
  try{
   const response=await fetch('/api/activity/export?format='+format,{credentials:'same-origin'});
   if(!response.ok)throw new Error('내보내지 못했습니다 ('+response.status+').');
   const name=/filename="([^"]+)"/.exec(response.headers.get('content-disposition')??'')?.[1]??'agentos-activity.'+format;
   const url=URL.createObjectURL(await response.blob()),link=document.createElement('a');
   link.href=url;link.download=name;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),10_000);
   setNotice(name+' 파일로 내보냈습니다.');
  }catch(reason){setError(message(reason));}finally{setBusy('');}
 };
 const clear=async()=>{
  if(!window.confirm('저장된 활동 기록 '+status.storage.spans.toLocaleString('ko-KR')+'개를 모두 지울까요? 되돌릴 수 없습니다. (설정과 집중 기록은 남습니다)'))return;
  setBusy('clear');setError('');setNotice('');
  try{const result=await api<{deleted:number}>('/api/activity/data',undefined,'DELETE');setNotice('활동 기록 '+result.deleted.toLocaleString('ko-KR')+'개를 지웠습니다.');await cache.invalidateQueries({queryKey:['activity']});}
  catch(reason){setError(message(reason));}finally{setBusy('');}
 };
 return <section aria-labelledby={id}>
  <h2 id={id}>저장된 기록</h2>
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status" className="activity-notice">{notice}</p>}
  <p>{status.storage.spans?<>구간 {status.storage.spans.toLocaleString('ko-KR')}개, 가장 오래된 기록 {new Date(status.storage.oldest!).toLocaleDateString('ko-KR')}. </>:'저장된 기록이 없습니다. '}<span className="muted">위치: {status.storage.location}</span></p>
  <div className="cell-actions">
   <button type="button" className="secondary" disabled={!!busy||!status.storage.spans} onClick={()=>void download('json')}>{busy==='json'?'내보내는 중…':'JSON 내보내기'}</button>
   <button type="button" className="secondary" disabled={!!busy||!status.storage.spans} onClick={()=>void download('csv')}>{busy==='csv'?'내보내는 중…':'CSV 내보내기'}</button>
   <button type="button" className="danger" disabled={!!busy||!status.storage.spans} onClick={()=>void clear()}>{busy==='clear'?'지우는 중…':'모든 기록 지우기'}</button>
  </div>
 </section>;
}
