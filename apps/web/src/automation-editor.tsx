import type {DestinationMetadata} from '@agent-os/contracts/report-route';
import {useEffect,useId,useState,type FormEvent} from 'react';
import {useQuery} from '@tanstack/react-query';
import {automationEventLabels,automationEvents,automationFilterLabels,cronPreview,isMonitorEvent,type AutomationEventName,type AutomationFilterOp,type AutomationPreview} from '@agent-os/contracts/automation';
import {api} from './api.ts';
import {WebhookPanel,type IssuedSecret} from './automation-webhook.tsx';
import {metricLabels,type ActionKind,type Draft,type Metric,type TriggerKind} from './automation-model.ts';

const kindLabels:Record<TriggerKind,string>={event:'사건(훅)',cron:'크론',monitor:'시스템 상태',webhook:'웹훅',email:'새 메일(IMAP)'};
const actionLabels:Record<ActionKind,string>={agent:'에이전트에게 지시',skill:'스킬 실행',command:'셸 명령',webhook:'웹훅 호출',notify:'Discord 알림 보내기'};

function useDebounced<T>(value:T,ms:number){
 const [state,setState]=useState(value);
 useEffect(()=>{const timer=setTimeout(()=>setState(value),ms);return ()=>clearTimeout(timer);},[value,ms]);
 return state;
}
export const formatAt=(iso:string|null|undefined,timeZone?:string)=>{
 if(!iso)return '—';
 try{return new Intl.DateTimeFormat('ko-KR',{month:'short',day:'numeric',weekday:'short',hour:'2-digit',minute:'2-digit',...timeZone?{timeZone}:{}}).format(new Date(iso));}
 catch{return new Intl.DateTimeFormat('ko-KR',{month:'short',day:'numeric',weekday:'short',hour:'2-digit',minute:'2-digit'}).format(new Date(iso));}
};

/** The next runs of a cron expression, asked from the server (the same parser the scheduler uses); the browser's copy answers when the call fails. */
export function CronPreview({expr,timezone,describedBy}:{expr:string;timezone:string;describedBy:string}){
 const wanted=useDebounced({expr:expr.trim(),timezone:timezone.trim()},300);
 const preview=useQuery({
  queryKey:['automation-preview',wanted.expr,wanted.timezone],
  queryFn:async():Promise<AutomationPreview>=>{
   try{return await api<AutomationPreview>('/api/automations/preview',{expr:wanted.expr,timezone:wanted.timezone,count:5});}
   catch{return cronPreview(wanted.expr,wanted.timezone,5);}
  },
  enabled:wanted.expr!=='',retry:false,staleTime:60_000,
 });
 const data=wanted.expr===''?{valid:false,error:'크론 식을 입력하세요.',next:[],timezone:wanted.timezone,expr:''}:preview.data;
 return <div className="automation-wide automation-preview" id={describedBy} aria-live="polite">
  {!data?<p className="muted">다음 실행 시각을 계산하는 중…</p>
   :data.valid?<><strong>다음 5번 실행 ({data.timezone})</strong><ol>{data.next.map(at=><li key={at}>{formatAt(at,data.timezone)}</li>)}</ol></>
   :<p className="error" role="alert">{data.error}</p>}
 </div>;
}

function EmailPanel({draft,onChange}:{draft:Draft;onChange:(patch:Partial<Draft>)=>void}){
 return <>
  <label>IMAP 서버<input required value={draft.mailHost} placeholder="imap.gmail.com" onChange={event=>onChange({mailHost:event.target.value})}/><small>TLS 993 포트만 지원합니다 (Gmail: imap.gmail.com, iCloud: imap.mail.me.com).</small></label>
  <label>사용자 이름<input required autoComplete="off" value={draft.mailUser} onChange={event=>onChange({mailUser:event.target.value})}/></label>
  <label>비밀번호<input type="password" autoComplete="new-password" value={draft.mailPassword} placeholder={draft.mailHasPassword?'설정됨 (바꾸려면 입력)':'없음'} onChange={event=>onChange({mailPassword:event.target.value})}/><small>{draft.mailHasPassword?'비밀번호가 설정되어 있습니다.':'비밀번호가 설정되지 않았습니다.'} 앱 비밀번호를 권장하며, 화면에는 다시 표시되지 않습니다.</small></label>
  <label>폴더<input value={draft.mailFolder} onChange={event=>onChange({mailFolder:event.target.value})}/></label>
  <label>확인 간격 (분, 최소 1)<input type="number" min={1} max={1440} required value={draft.mailInterval} onChange={event=>onChange({mailInterval:event.target.value})}/></label>
  <label>재실행 간격 (초, 선택)<input type="number" min={0} max={604800} value={draft.cooldownSec} onChange={event=>onChange({cooldownSec:event.target.value})}/></label>
  <fieldset className="automation-wide automation-filters"><legend>메일 필터 (채운 항목이 모두 맞을 때만 실행)</legend>
   <label>보낸 사람에 포함<input value={draft.mailFrom} onChange={event=>onChange({mailFrom:event.target.value})}/></label>
   <label>제목에 포함<input value={draft.mailSubject} onChange={event=>onChange({mailSubject:event.target.value})}/></label>
   <label>정규식 (보낸 사람·제목·본문)<input className="mono" value={draft.mailRegex} onChange={event=>onChange({mailRegex:event.target.value})}/></label>
  </fieldset>
 </>;
}

function BackupPanel({draft,onChange}:{draft:Draft;onChange:(patch:Partial<Draft>)=>void}){
 return <fieldset className="automation-wide automation-filters"><legend>예약 백업</legend>
  <label>주기<select value={draft.backupFreq} onChange={event=>onChange({backupFreq:event.target.value as Draft['backupFreq']})}><option value="daily">매일</option><option value="weekly">매주</option></select></label>
  {draft.backupFreq==='weekly'&&<label>요일<select value={draft.backupDay} onChange={event=>onChange({backupDay:event.target.value})}>{['일','월','화','수','목','금','토'].map((name,index)=><option key={name} value={String(index)}>{name}요일</option>)}</select></label>}
  <label>시각 (HH:MM)<input required value={draft.backupTime} onChange={event=>onChange({backupTime:event.target.value})}/></label>
  <label>시간대<input required value={draft.timezone} onChange={event=>onChange({timezone:event.target.value})}/></label>
  <label>보관 개수<input type="number" min={1} max={365} required value={draft.backupKeep} onChange={event=>onChange({backupKeep:event.target.value})}/><small>오래된 백업부터 지웁니다 (이 기능이 만든 백업만).</small></label>
  <label className="automation-wide">로컬 백업 폴더<input className="mono" value={draft.backupDir} placeholder="~/AgentOS-Backups" onChange={event=>onChange({backupDir:event.target.value})}/><small>AgentOS 홈과 보관소 밖의 폴더여야 합니다.</small></label>
  <label className="automation-wide">외부 보관 위치 (선택)<input className="mono" value={draft.backupExternal} placeholder="/Volumes/MyDisk/AgentOS 또는 ~/Library/Mobile Documents/com~apple~CloudDocs/AgentOS" onChange={event=>onChange({backupExternal:event.target.value})}/><small>이미 존재하는 폴더만 사용합니다(연결되지 않은 디스크에는 쓰지 않음). 복사 후 sha256으로 검증합니다. 백업에는 기존 백업 정책대로 비밀 파일이 포함될 수 있으니 신뢰하는 위치만 지정하세요.</small></label>
  <p className="automation-wide automation-note">이 설정은 아래 "백업 실행 명령"과 함께 저장됩니다. 켜면 정해진 시각에 백업합니다 (기본은 꺼짐). 백업 중에는 AgentOS가 잠시 작업을 멈춥니다.</p>
 </fieldset>;
}

export function AutomationEditor({destinations,draft,setDraft,busy,problem,origin,pending,onCancelDeferred,onIssued,onCancel,onSave}:{destinations?:DestinationMetadata[]|undefined;draft:Draft;setDraft:(draft:Draft)=>void;busy:boolean;problem:string;origin:string;pending:{at:string;reason:string}|undefined;onCancelDeferred:()=>void;onIssued:(issued:IssuedSecret)=>void;onCancel:()=>void;onSave:(event:FormEvent)=>void}){
 const id=useId(),change=(patch:Partial<Draft>)=>setDraft({...draft,...patch});
 const events=automationEvents.filter(name=>!isMonitorEvent(name));
 const patchFilter=(index:number,patch:Partial<Draft['filters'][number]>)=>change({filters:draft.filters.map((item,at)=>at===index?{...item,...patch}:item)});
 const title=draft.id?'자동화 수정':draft.kind==='cron'?'새 크론 작업':draft.kind==='monitor'?'새 시스템 상태 훅':draft.kind==='webhook'?'새 웹훅':draft.kind==='email'?'새 메일 트리거':'새 훅';
 return <section className="automation-editor" aria-labelledby={id}>
  <h2 id={id}>{title}</h2>
  {pending&&<div className="automation-notice"><p role="status">재시도 예약: {new Date(pending.at).toLocaleString('ko-KR')} · {pending.reason} 저장하면 예약을 취소합니다.</p><button type="button" className="secondary" disabled={busy} onClick={onCancelDeferred}>재시도 취소</button></div>}
  <form onSubmit={onSave} noValidate><fieldset disabled={busy} className="automation-fields">
   <legend className="automation-sr">{title}</legend>
   <label className="automation-wide">이름<input required maxLength={120} value={draft.name} onChange={event=>change({name:event.target.value})}/></label>
   <label>조건 종류
    <select value={draft.kind} disabled={draft.original?.createdBy==='builtin'} onChange={event=>change({kind:event.target.value as TriggerKind})}>{(Object.keys(kindLabels) as TriggerKind[]).map(kind=><option key={kind} value={kind}>{kindLabels[kind]}</option>)}</select>
   </label>

   {draft.kind==='cron'&&draft.original?.builtin==='backup'&&<BackupPanel draft={draft} onChange={change}/>}
   {draft.kind==='email'&&<EmailPanel draft={draft} onChange={change}/>}
   {draft.kind==='cron'&&draft.original?.builtin!=='backup'&&<>
    <label>크론 식<input required className="mono" value={draft.expr} aria-describedby={id+'-preview'} onChange={event=>change({expr:event.target.value})}/><small>분 시 일 월 요일 · 예: <code>*/15 * * * *</code>, <code>0 9 * * MON-FRI</code>, <code>@daily</code>, <code>@every 2h</code></small></label>
    <label>시간대<input required value={draft.timezone} onChange={event=>change({timezone:event.target.value})}/></label>
    <label>놓친 실행<select value={draft.missed} onChange={event=>change({missed:event.target.value as Draft['missed']})}><option value="skip">건너뜀</option><option value="run_once">켜지면 1회 실행</option></select></label>
    <CronPreview expr={draft.expr} timezone={draft.timezone} describedBy={id+'-preview'}/>
   </>}

   {draft.kind==='webhook'&&<WebhookPanel draft={draft} origin={origin} onIssued={onIssued} onChange={change}/>}
   {draft.kind==='event'&&<label>사건<select value={draft.event} onChange={event=>change({event:event.target.value as AutomationEventName})}>{events.map(name=><option key={name} value={name}>{automationEventLabels[name]}</option>)}</select></label>}
   {(draft.kind==='event'||draft.kind==='webhook')&&<>
    <label>재실행 간격 (초, 선택)<input type="number" min={0} max={604800} value={draft.cooldownSec} onChange={event=>change({cooldownSec:event.target.value})}/></label>
    <fieldset className="automation-wide automation-filters"><legend>필터 (모두 맞을 때만 실행){draft.kind==='webhook'?' · 필드 예: body.action':''}</legend>
     {draft.filters.map((filter,index)=><div key={index} className="automation-filter">
      <label>필드<input value={filter.field} placeholder="state" onChange={event=>patchFilter(index,{field:event.target.value})}/></label>
      <label>비교<select value={filter.op} onChange={event=>patchFilter(index,{op:event.target.value as AutomationFilterOp})}>{(Object.keys(automationFilterLabels) as AutomationFilterOp[]).map(op=><option key={op} value={op}>{automationFilterLabels[op]}</option>)}</select></label>
      <label>값<input value={filter.value} onChange={event=>patchFilter(index,{value:event.target.value})}/></label>
      <button type="button" className="secondary" onClick={()=>change({filters:draft.filters.filter((_item,at)=>at!==index)})}>필터 삭제</button>
     </div>)}
     {draft.filters.length<10&&<button type="button" className="secondary" onClick={()=>change({filters:[...draft.filters,{field:'',op:'eq',value:''}]})}>필터 추가</button>}
    </fieldset>
   </>}

   {draft.kind==='monitor'&&<>
    <label>항목<select value={draft.metric} onChange={event=>change({metric:event.target.value as Metric,compare:event.target.value==='disk_free'?'lt':draft.compare})}>{(Object.keys(metricLabels) as Metric[]).map(metric=><option key={metric} value={metric}>{metricLabels[metric]}</option>)}</select></label>
    <label>비교<select value={draft.compare} onChange={event=>change({compare:event.target.value as Draft['compare']})}><option value="gt">초과</option><option value="lt">미만</option></select></label>
    <label>기준값 (%)<input type="number" min={0} max={100} required value={draft.threshold} onChange={event=>change({threshold:event.target.value})}/></label>
    <label>지속 시간 (분)<input type="number" min={0} max={1440} step="any" value={draft.durationMin} onChange={event=>change({durationMin:event.target.value})}/><small>이 시간 동안 계속 조건이 맞을 때만 실행합니다. 비우면 바로 실행합니다.</small></label>
    <label>재실행 간격 (초, 선택)<input type="number" min={0} max={604800} value={draft.cooldownSec} onChange={event=>change({cooldownSec:event.target.value})}/></label>
   </>}

   <label>작업 종류<select value={draft.action} onChange={event=>{const action=event.target.value as ActionKind;change({action,timeoutSec:action==='webhook'?'30':action==='command'?'120':draft.timeoutSec});}}>{(Object.keys(actionLabels) as ActionKind[]).map(kind=><option key={kind} value={kind}>{actionLabels[kind]}</option>)}</select></label>

   {(draft.action==='agent'||draft.action==='skill')&&<>
    <label>대화<select value={draft.sessionMode} onChange={event=>change({sessionMode:event.target.value as Draft['sessionMode']})}><option value="dedicated">자동화 전용 대화 (계속 이어짐)</option><option value="new">매번 새 대화</option><option value="fixed">지정한 대화</option></select></label>
    {draft.sessionMode!=='fixed'&&<label className="automation-check automation-wide"><input type="checkbox" checked={draft.retryAfterQuotaReset} onChange={event=>change({retryAfterQuotaReset:event.target.checked})}/>한도가 초기화되면 다시 실행</label>}
    {draft.sessionMode==='fixed'&&<label>대화 ID<input className="mono" required value={draft.sessionId} onChange={event=>change({sessionId:event.target.value})}/></label>}
   </>}
   {draft.action==='agent'&&<label className="automation-wide">에이전트 지시<textarea required maxLength={8000} rows={4} value={draft.prompt} onChange={event=>change({prompt:event.target.value})}/><small>{'{{event.data.필드}}'}, {'{{event.type}}'}, {'{{now}}'}로 사건 정보를 넣을 수 있습니다.</small></label>}
   {draft.action==='skill'&&<>
    <label>스킬 이름<input required className="mono" maxLength={120} value={draft.skill} onChange={event=>change({skill:event.target.value})}/></label>
    <label className="automation-wide">작업<textarea required maxLength={8000} rows={3} value={draft.task} onChange={event=>change({task:event.target.value})}/></label>
   </>}
   {draft.action==='command'&&<>
    <label className="automation-wide">명령 (bash)<input required className="mono" maxLength={4000} value={draft.command} onChange={event=>change({command:event.target.value})}/><small>사건 정보는 환경 변수 <code>AGENTOS_EVENT</code>(JSON)로 전달됩니다.</small></label>
    <label>작업 폴더 (선택)<input className="mono" value={draft.cwd} placeholder="홈 폴더" onChange={event=>change({cwd:event.target.value})}/></label>
    <label>제한 시간 (초)<input type="number" min={1} max={1800} required value={draft.timeoutSec} onChange={event=>change({timeoutSec:event.target.value})}/></label>
    <label className="automation-check automation-wide"><input type="checkbox" checked={draft.retryOnFailure} onChange={event=>change({retryOnFailure:event.target.checked})}/>일시적 실패 시 읽기 전용 명령만 재시도</label>
   </>}
   {draft.action==='webhook'&&<>
    <label className="automation-wide">주소 (URL)<input required type="url" className="mono" maxLength={2000} value={draft.url} placeholder="https://" onChange={event=>change({url:event.target.value})}/></label>
    <label>방식<select value={draft.method} onChange={event=>change({method:event.target.value as Draft['method']})}><option value="POST">POST</option><option value="PUT">PUT</option></select></label>
    <label>제한 시간 (초)<input type="number" min={1} max={120} required value={draft.timeoutSec} onChange={event=>change({timeoutSec:event.target.value})}/></label>
   </>}
   {draft.action==='notify'&&<label className="automation-wide">알림 내용<textarea required maxLength={1800} rows={3} value={draft.message} onChange={event=>change({message:event.target.value})}/></label>}
   {(draft.action==='command'||draft.action==='webhook')&&<p className="automation-wide automation-note">에이전트가 만든 명령 자동화는 꺼진 채로 만들어집니다. 소유자가 내용을 확인하고 직접 켜야 실행됩니다.</p>}

   <label>Discord 알림<select value={draft.notify} onChange={event=>change({notify:event.target.value as Draft['notify']})}><option value="off">보내지 않음</option><option value="always">항상</option><option value="failure">실패했을 때만</option><option value="success">성공했을 때만</option></select></label>
   {draft.notify!=='off'&&draft.kind==='event'&&draft.event==='discord.message'&&<label>알림 받을 곳<select value={draft.notifyTarget} onChange={event=>change({notifyTarget:event.target.value as Draft['notifyTarget']})}><option value="dm">허용된 사용자 DM</option><option value="origin">메시지가 온 채널</option></select></label>}
   <label className="automation-wide">콘텐츠 전달 목적지<select value={draft.forwardTo} onChange={event=>setDraft({...draft,forwardTo:event.target.value})}>
    <option value="">기존 보고 설정 사용</option>
    {draft.forwardTo&&!destinations?.some(item=>item.destination===draft.forwardTo)&&<option value={draft.forwardTo}>{draft.forwardTo} (현재 목록에 없음)</option>}
    {destinations?.map(item=><option key={item.destination} value={item.destination}>{item.label}</option>)}
   </select><small>최종 결과 텍스트만 전달합니다. 승인 카드는 보내지 않으며, 실패해도 관리자 DM이나 호출 채널로 보내지 않습니다.</small></label>
   {(draft.action==='agent'||draft.action==='skill'||draft.contextSource)&&<label className="automation-wide">채널 컨텍스트 읽기 허용<input className="mono" maxLength={80} value={draft.contextSource} placeholder="예: discord:채널ID · 비우면 읽기 금지" onChange={event=>setDraft({...draft,contextSource:event.target.value})}/><small>지정한 채널의 최근 텍스트만 읽습니다. 발송 및 승인 권한은 별도입니다.</small></label>}
   {!draft.forwardTo&&!draft.contextSource&&<label className="automation-wide">보고 경로<input className="mono" maxLength={100} value={draft.report} placeholder="비우면 프로젝트 경로 또는 관리자 DM · 예: discord:<서버 ID>/<채널 ID>" onChange={event=>change({report:event.target.value})}/></label>}
   {!draft.forwardTo&&!draft.contextSource&&draft.report.trim()&&draft.report.trim()!=='dm'&&<p className="automation-wide automation-note">결과 알림과 이 자동화 실행의 답·중간 응답·질문 카드가 이 곳으로만 갑니다(DM으로 가지 않음). 저장할 때 봇이 그 서버·채널에 접근할 수 있는지 확인하고, 실행 때 보낼 수 없으면 관리자 DM으로 이유와 함께 보냅니다. 그 채널 사람들이 실행 권한을 얻지는 않습니다.</p>}
   <label>겹칠 때<select value={draft.overlap} onChange={event=>change({overlap:event.target.value as Draft['overlap']})}><option value="skip">이전 실행 중이면 건너뜀</option><option value="queue">끝난 뒤 이어서 실행</option></select></label>
   {draft.kind==='email'&&<p className="automation-wide automation-note">메일 트리거는 만들 때 항상 꺼진 채 저장됩니다. 비밀번호와 내용을 확인한 뒤 목록에서 직접 켜세요. 켠 시점 이후에 도착한 메일부터 처리합니다. 메일 내용은 신뢰할 수 없는 데이터로 에이전트에 전달되며, 읽음 표시는 바뀌지 않습니다. 실제 Gmail·iCloud 서버 동작은 아직 확인하지 못했습니다.</p>}
   {draft.kind!=='email'&&<label className="automation-check automation-wide"><input type="checkbox" checked={draft.enabled} onChange={event=>change({enabled:event.target.checked})}/>저장하면 바로 켜기</label>}
   {problem&&<p className="error automation-wide" role="alert">{problem}</p>}
   <div className="actions automation-wide"><button type="submit">{busy?'저장 중…':'저장'}</button><button type="button" className="secondary" onClick={onCancel}>취소</button></div>
  </fieldset></form>
 </section>;
}
