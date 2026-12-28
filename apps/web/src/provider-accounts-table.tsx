import {gatedModels,isOpenAIChatGPT,modelAccessAction,modelAccessQuotaNotice,modelAccessState,modelAccessText} from '@agent-os/contracts/openai-model-access';
import {Fragment,useId,useState} from 'react';
import {geminiTransportName} from '@agent-os/contracts/model-catalog';
import {connectionBadge,connectionFix,connectionKindOf,kindLabels,providerGuide,type ConnectionCheckResult,type ConnectionKindId,type FixAction} from '@agent-os/contracts/model-connection-guide';
import {needsPayment,subscriptionKinds} from './subscription-plans.ts';
import {ClaudeSignIn,SecureLink,verificationLabel,type Provider} from './provider-connect-parts.tsx';
import {CheckResultView,FixPanel,StateBadge,activityLine} from './connection-guide-parts.tsx';
import {SecretStatus} from './secret-input.tsx';
import {ResetPassRow} from './reset-passes.tsx';
import {QuotaRow,localTime,quotaMeters} from './provider-quota.tsx';
import {quotaReading} from '@agent-os/contracts/stored-quota';
import {UsageDetail,accountUsage,costText,usageText,type UsageReading} from './provider-token-usage.tsx';
import {AccountFirstRow} from './account-first.tsx';
import type {ModelConnection} from './model-connections.tsx';

/*
 * Each account is a compact heading and its quota windows. Open 상세 for usage charts, last checks and connection actions.
 * Under an account of a provider with several sign-ins stands 먼저 쓰기 (account-first.tsx), always in sight.
 * What needs attention (a broken connection, a failed test, a sign-in under way) shows in a line under the account without opening it.
 */
export type ConnectionAction='connect'|'discover'|'disconnect'|'inspect'|'usage';
const clockKst=(iso:string)=>new Date(iso).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'});
/** What is wrong with a connection, line by line: the quarantine and every isolated issue (at most 6). */
export function connectionProblems(connection:Pick<ModelConnection,'health'|'issues'>):string[]{
 const lines:string[]=[];
 if(connection.health?.state==='reauthentication_required')lines.push(connection.health.reason);
 else if(connection.health?.until)lines.push((connection.health.models?'모델 '+connection.health.models.slice(0,3).join(', ')+' 잠시 제외':'다른 계정·모델로 잠시 대신 처리')+' ('+clockKst(connection.health.until)+'까지): '+connection.health.reason);
 for(const issue of connection.issues??[])lines.push((issue.modelId?issue.modelId+': ':'')+issue.message);
 return lines.slice(0,6);
}
/** A subscription connection draws on the account's plan limits; an API key is billed per use; a local endpoint (no-auth) is the owner's own server. */
export function connectionKind(connection:ModelConnection,providers:readonly Provider[]|undefined):ConnectionKindId{
 const methodKind=connection.methodId.startsWith('import-')?undefined:providers?.find(item=>item.id===connection.providerId)?.authMethods.find(method=>method.id===connection.methodId)?.kind;
 // Shared with chats, Discord and `agentos connect` (model-connection-guide.ts); a method kind outside the three is "other".
 if(connection.providerId==='ollama')return 'local';
 const kind=connectionKindOf({methodId:connection.methodId,methodKind,plan:connection.plan});
 return methodKind&&!subscriptionKinds.includes(methodKind)&&methodKind!=='api_key'&&connection.methodId!=='no-auth'&&!connection.plan?'other':kind;
}
/** Who the provider says the account belongs to and its plan, without guessing from the connection's own name. */
function accountSummary(connection:ModelConnection,kind:ConnectionKindId):{who?:string;plan?:string;note?:string}{
 const plan=connection.plan,usagePlan=connection.account?.usage?.plan;
 const planName=plan?.known?plan.name+(plan.detail?' '+plan.detail:''):usagePlan?usagePlan.charAt(0).toUpperCase()+usagePlan.slice(1)+' 요금제':undefined;
 const who=[plan?.email,plan?.organization].filter(Boolean).join(' · ');
 const organization=connection.account?.state==='ok'&&connection.account.organizationId;
 return {...who?{who}:organization?{who:'조직 '+organization.slice(0,8)}:{},...planName?{plan:planName}:{},
  ...!planName&&kind==='subscription'?{note:'요금제 알 수 없음'}:{}};
}
/** The newest sign of life: a request, a quota reading or an account check. */
function lastChecked(connection:ModelConnection):string|null{
 const times=[connection.account?.checkedAt,connection.account?.usage?.checkedAt,connection.antigravityUsage?.checkedAt,connection.activity?.lastOkAt,connection.activity?.lastFailure?.at,connection.verifiedAt].flatMap(value=>value&&Number.isFinite(Date.parse(value))?[Date.parse(value)]:[]);
 return times.length?localTime(Math.max(...times)):null;
}
function QuotaCell({connection,kind,busy,details=false,onCheck}:{connection:ModelConnection;kind:ConnectionKindId;busy:boolean;details?:boolean;onCheck:()=>void}){
 const cli=connection.providerId==='antigravity-cli',usage=connection.account?.usage,now=Date.now();
 const readable=cli||kind==='subscription'&&(['anthropic','openai'].includes(connection.providerId)||Boolean(usage));
 const {meters,lines}=quotaMeters(connection,now),read=cli?connection.antigravityUsage:usage;
 const reading=cli?quotaReading({stored:{problem:connection.antigravityUsage?.reason??null},checkedAt:read?.checkedAt??null},now):null;
 if(!readable)return details?<small>{kind==='local'?'로컬 서버 · 공급자 한도 없음':kind==='api'?'API 키는 남은 한도를 알려 주지 않습니다':'이 프로바이더는 한도 조회를 지원하지 않습니다'}</small>:null;
 return <div className="provider-quota">
  {!details&&meters.map((meter,index)=><QuotaRow key={index} meter={meter} now={now} stale={reading?.state==='stale'}/>)}
  {details&&lines.map((line,index)=><small key={index}>{line}</small>)}
  {details&&usage?.status&&usage.status!=='allowed'&&<small role="status">{usage.status==='rejected'?'한도에 도달했습니다.':'한도에 가까워졌습니다.'}</small>}
  {details&&connection.quotaDelay&&<small>갱신 지연 · 재시도 예정 ({clockKst(connection.quotaDelay.at)}: {connection.quotaDelay.reason})</small>}
  {details&&<div className="provider-quota-foot"><button type="button" className="link" disabled={busy} onClick={onCheck} title={connection.providerId==='anthropic'?'Claude 사용량 조회로 현재 한도를 읽습니다 (안 되면 최소 요청 1회)':'프로바이더에서 현재 한도를 읽습니다'}>{read?'새로고침':'사용량 확인'}</button>{read&&<small>{localTime(read.checkedAt)} 기준{cli&&' · 모델 응답 시험과 별개'}</small>}</div>}
 </div>;
}

export interface AccountRowActions {
 busy:boolean;
 onAction:(connection:ModelConnection,action:ConnectionAction)=>void;
 onRename:(connection:ModelConnection,name:string)=>Promise<void>;
 onImport:()=>void;
 onNotice:(text:string)=>void;
 onAddSubscription:(providerId:string)=>void;
 onModelAccess?:(connection:ModelConnection,modelId:string)=>Promise<void>;
 onCheck:(connection:ModelConnection,inference:boolean)=>Promise<ConnectionCheckResult|undefined>;
}
const columns=1;
function AccountRow({connection,providers,sameAccount,day,week,busy,onAction,onRename,onImport,onNotice,onAddSubscription,onCheck,onModelAccess}:AccountRowActions&{connection:ModelConnection;providers:readonly Provider[]|undefined;sameAccount:number;day:UsageReading;week:UsageReading}){
 const [open,setOpen]=useState(false),[signingIn,setSigningIn]=useState(false),[renaming,setRenaming]=useState<string|null>(null),[check,setCheck]=useState<ConnectionCheckResult|null>(null);
 const detailId=useId(),kind=connectionKind(connection,providers),account=accountSummary(connection,kind);
 const problems=connectionProblems(connection),badge=connectionBadge(connection,kind);
 // The newest problem decides the fix shown: the quarantine, else a failure newer than the last success, else a refused sign-in.
 const failure=connection.activity?.lastFailure,okAt=connection.activity?.lastOkAt;
 const failed=failure&&(!okAt||Date.parse(failure.at)>Date.parse(okAt))&&connectionFix(failure.code,{kind}).badge!=='error'?failure.code:null;
 const fixCode=connection.health?.code??failed??(connection.account?.state==='rejected'||connection.account?.state==='expired'?'provider_reauthentication_required':null);
 const last=activityLine(connection.activity,kind),checkedAt=lastChecked(connection),unpaid=kind==='api'&&needsPayment(connection);
 // Only a Claude subscription can be signed in again here; signing in over an API key would move its agents onto subscription billing.
 const claude=connection.providerId==='anthropic'&&kind!=='api',imported=connection.methodId.startsWith('import-');
 const billing=kind==='api'?providerGuide(connection.providerId)?.apiKey?.billingUrl:null;
 const dayUsage=accountUsage(day,connection.id),weekUsage=accountUsage(week,connection.id);
 async function runCheck(){setCheck(null);const result=await onCheck(connection,true);if(result)setCheck(result);}
 const reconnect=()=>claude?setSigningIn(true):imported?onImport():onAction(connection,'connect');
 /** A fix button: sign in again (Claude in place, others through the provider's flow), a new key, the model list, the check, or a subscription to add. */
 function fix(action:FixAction){
  if(action==='relogin'||action==='new_key'){if(claude&&action==='relogin')setSigningIn(true);else if(imported)onImport();else onAction(connection,'connect');}
  else if(action==='refresh_models')onAction(connection,'discover');
  else if(action==='add_subscription')onAddSubscription(connection.providerId);
  else if(action==='test'||action==='retry'||action==='check_server')void runCheck();
 }
 const attention=signingIn||check||unpaid||problems.length>0||fixCode;
 const cli=connection.providerId==='antigravity-cli',agy=connection.antigravityUsage;
 const readNote=cli?quotaReading({stored:{problem:agy?.reason??null},checkedAt:agy?.checkedAt??null},Date.now()):null;
 const usageNote=kind==='api'?(dayUsage.state==='ok'?usageText(dayUsage)+' 토큰':dayUsage.state==='none'?'사용량 없음':usageText(dayUsage)):kind==='local'?'한도 없음':readNote?.state==='stale'?'오래된 기록':readNote?.state==='failed'?'조회 불가':!quotaMeters(connection).meters.length?'한도 확인 전':null;
 return <Fragment>
  <tr className="account-row" data-connection={connection.id} data-open={open||undefined}>
   <td><div className="account-line">
    <strong className="account-name" title={[connection.label,account.who,account.plan??account.note,checkedAt,last,readNote?.text].filter(Boolean).join(' · ')}>{connection.label}</strong>
    {(account.plan||account.note)&&<small className="account-plan" title={account.plan??account.note}>{account.plan??account.note}</small>}
    <span className="provider-badge" title={geminiTransportName(connection.providerId)??kindLabels[kind]}>{geminiTransportName(connection.providerId)??kindLabels[kind]}</span>
    {cli&&badge==='unknown'?<span className="provider-state" data-tone="off" title="모델 응답 미검증">미검증</span>:<StateBadge badge={badge}/>}
    {usageNote&&<small className="account-inline-note" title={readNote?.text??(kind==='api'?'최근 24시간 · '+costText(kind,dayUsage):undefined)}>{usageNote}</small>}
    <button type="button" className="secondary account-expand" aria-expanded={open} aria-controls={open?detailId:undefined} aria-label={connection.label+' 상세'} onClick={()=>setOpen(!open)}>상세 <span aria-hidden="true">{open?'▴':'▾'}</span></button>
   </div>
   {quotaMeters(connection).meters.length>0&&<QuotaCell connection={connection} kind={kind} busy={busy} onCheck={()=>onAction(connection,'usage')}/>}
   </td>
  </tr>
  <AccountFirstRow connectionId={connection.id} name={connection.label} columns={columns}/>
  {attention&&<tr className="account-extra" data-extra="attention"><td colSpan={columns}><div className="account-attention">
   {unpaid&&<p role="status"><strong>결제 필요</strong> — 마지막 요청이 크레딧 부족으로 실패했습니다. 충전한 뒤 "연결 시험"이 성공할 때까지 하위 에이전트 자동 선택·대체 후보에서 뺍니다.</p>}
   {problems.length>0&&<ul className="provider-problems" role="status" aria-label="연결 문제">{problems.map((line,index)=><li key={index}>{line}</li>)}</ul>}
   {fixCode&&!check&&!signingIn&&<details className="account-fix"><summary>해결 방법 보기: {connectionFix(fixCode,{kind}).title}</summary><FixPanel code={fixCode} providerId={connection.providerId} kind={kind} busy={busy} onAction={fix}/></details>}
   {check&&<CheckResultView result={check} providerId={connection.providerId} kind={kind} busy={busy} onAction={fix}/>}
   {signingIn&&<ClaudeSignIn label="Claude 로그인" hint="" connectionId={connection.id} autoStart busy={busy} onCancel={()=>setSigningIn(false)} onConnected={label=>{setSigningIn(false);onNotice('Claude 구독을 연결했습니다: '+label);}}/>}
  </div></td></tr>}
  {open&&<tr className="account-extra" data-extra="detail" id={detailId}><td colSpan={columns}><div className="account-detail">
   <div className="account-actions">
    <button type="button" className="secondary" disabled={busy} onClick={()=>void runCheck()} title="모델 목록과 짧은 답변을 시험합니다">연결 시험</button>
    <button type="button" className="secondary" disabled={busy||signingIn} onClick={reconnect}>{claude?connection.plan?.known?'다시 로그인':'Claude 계정으로 로그인':imported?'인증 파일로 다시 연결':'다시 연결'}</button>
    <button type="button" className="secondary" disabled={busy} onClick={()=>onAction(connection,'discover')}>모델 목록 갱신</button>
    {claude&&<button type="button" className="secondary" disabled={busy} onClick={()=>onAction(connection,'inspect')}>계정 다시 확인</button>}
    <button type="button" className="secondary" disabled={busy} onClick={()=>setRenaming(connection.label)}>이름 바꾸기</button>
    <button type="button" className="danger" disabled={busy} onClick={()=>onAction(connection,'disconnect')}>연결 해제</button>
    {billing&&<SecureLink url={billing} label="결제·크레딧 페이지"/>}
   </div>
   {connection.status==='configured'&&isOpenAIChatGPT(connection)&&gatedModels.map(gated=><div key={gated.id} className="account-model-access">
    <p>{modelAccessText(connection,gated.id)}</p>
    {modelAccessState(connection,gated.id).state==='unknown'&&onModelAccess&&<><p>{modelAccessQuotaNotice}</p><button type="button" className="secondary" disabled={busy} onClick={()=>void onModelAccess(connection,gated.id)}>{modelAccessAction}</button></>}
   </div>)}
   {renaming!==null&&<form className="agent-inline" onSubmit={event=>{event.preventDefault();void onRename(connection,renaming).then(()=>setRenaming(null));}}><label>연결 이름<input value={renaming} maxLength={200} required onChange={event=>setRenaming(event.target.value)}/></label><button type="submit" disabled={busy||!renaming.trim()}>저장</button><button type="button" className="secondary" onClick={()=>setRenaming(null)}>취소</button></form>}
   <div className="account-reading-details"><small>{[account.who,account.plan??account.note,checkedAt?'마지막 확인 '+checkedAt:'마지막 확인 기록 없음',last,readNote?.text].filter(Boolean).join(' · ')}</small>
    <QuotaCell connection={connection} kind={kind} details busy={busy} onCheck={()=>onAction(connection,'usage')}/></div>
   <UsageDetail day={dayUsage} week={weekUsage} kind={kind}/>
   <dl className="provider-facts">
    <div><dt>연결 정보</dt><dd>{[connection.providerId,connection.methodId,verificationLabel(connection.verification)].join(' · ')}{claude&&!connection.plan?.known&&<small>계정으로 로그인하면 연결 id는 유지한 채 이메일·요금제가 표시됩니다.</small>}{sameAccount>1&&<small>같은 계정의 연결이 {sameAccount}개 있습니다.</small>}</dd></div>
    {connection.secretRef&&<div><dt>인증 키</dt><dd><SecretStatus set refKind={connection.secretRef}/><small>키 대신 참조를 저장했습니다. 값은 쓸 때마다 서버가 읽습니다.</small></dd></div>}
    {kind==='subscription'&&<ResetPassRow connectionId={connection.id} checkedAt={connection.account?.usage?.checkedAt} disabled={busy}/>}
    <div><dt>모델</dt><dd>{connection.models.length?<details><summary>모델 {connection.models.length}개 보기</summary><ul className="provider-models">{connection.models.map(model=><li key={model.id}>{model.name} <code>{model.id}</code> <small>context {model.contextWindow.toLocaleString()}</small></li>)}</ul></details>:'목록 없음 — "모델 목록 갱신"으로 읽습니다.'}</dd></div>
   </dl>
  </div></td></tr>}
 </Fragment>;
}
export function AccountsTable({label,connections,day,week,...row}:AccountRowActions&{label:string;connections:readonly ModelConnection[];providers:readonly Provider[]|undefined;day:UsageReading;week:UsageReading}){
 const sameAccount=(connection:ModelConnection)=>{const id=connection.account?.organizationId;return id?connections.filter(item=>item.account?.organizationId===id).length:0;};
 return <><table className="account-table"><caption className="visually-hidden">{label}에 연결된 계정</caption>
  <tbody>{connections.map(connection=><AccountRow key={connection.id} connection={connection} sameAccount={sameAccount(connection)} day={day} week={week} {...row}/>)}</tbody>
 </table>
 <p className="muted account-note">토큰과 추정 비용은 <strong>이 AgentOS가 기록한 요청 기준</strong>입니다. 프로바이더의 청구액·크레딧 잔액이 아닙니다.</p></>;
}
