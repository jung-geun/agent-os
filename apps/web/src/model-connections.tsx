import {geminiTransportName} from '@agent-os/contracts/model-catalog';
import {useEffect,useId,useMemo,useRef,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Link,useSearchParams} from 'react-router';
import type {AgentProfile} from '@agent-os/contracts';
import {api} from './api.ts';
import {ErrorNotice,type AgentDetail} from './agent-ui.tsx';
import {MacWindow} from './mac-app/index.ts';
import {apiKeyRouteFor,needsPayment,paymentReason,resetIn,subscriptionKinds,windowName,type QuotaUsage,type QuotaWindow} from './subscription-plans.ts';
import {ClaudeSignIn,ConnectionFlow,SecureLink,featuredRank,providerDisplayName,verificationLabel,type Provider} from './provider-connect-parts.tsx';
import {AddProviderFlow,type AddRequest} from './provider-add-flow.tsx';
import {connectionBadge,connectionFix,connectionKindOf,providerGuide,type ConnectionCheckResult,type FixAction} from '@agent-os/contracts/model-connection-guide';
import {CheckResultView,FixPanel,StateBadge,activityLine} from './connection-guide-parts.tsx';
import {SecretInput,SecretStatus} from './secret-input.tsx';
import {ResetPassDefaults,ResetPassRow} from './reset-passes.tsx';
import {connectionFamilies,connectionFamilyId,familyTabTarget} from './model-connection-families.ts';
import {ApiAccountUsage} from './api-account-usage.tsx';
import {ProviderReportDisclosure} from './provider-report-disclosure.tsx';
import {GeminiBillingPanel} from './gemini-billing-panel.tsx';
import {OpenAiBillingPanel} from './openai-billing-panel.tsx';
import {AnthropicBillingPanel} from './anthropic-billing-panel.tsx';
import {OllamaCloudReportingPanel} from './ollama-cloud-reporting-panel.tsx';
import {OllamaConnections} from './ollama-connect.tsx';
import './model-connections.css';

export interface ConnectionPlan {name:string;known:boolean;detail?:string;accountId?:string;email?:string;organization?:string}
export interface ConnectionAccount {state:'ok'|'rejected'|'expired'|'unreachable';checkedAt:string;organizationId?:string;usage?:QuotaUsage}
export {verificationLabel};
export type ModelSpec=NonNullable<AgentProfile['modelSpec']>;
/** Something Control left out of a connection instead of failing the list: an unreadable file, a model row that does not fit. */
export interface ConnectionIssue {code:string;message:string;modelId?:string}
/** Set while a recent request found the connection (or `models` on it) broken: runs use other accounts or models until `until`. */
export interface ConnectionHealth {state:'quarantined';code:string;reason:string;since:string;until:string;models?:string[]}
export interface ModelConnection {antigravityUsage?:{available:boolean;lines:string[];reason?:string;checkedAt:string};id:string;providerId:string;label:string;methodId:string;status:'configured'|'disconnected';verification:'unverified'|'discovered'|'inference_succeeded';createdAt:string;verifiedAt?:string;plan?:ConnectionPlan;account?:ConnectionAccount;/** The SecretRef kind the stored key points to (env/file/keychain/op); absent for a literal key. */secretRef?:string;models:ModelSpec[];health?:ConnectionHealth;issues?:ConnectionIssue[];/** The last request that worked and the last that failed (any failure, quota and billing too); in memory since Control started. */activity?:{lastOkAt?:string;lastFailure?:{at:string;code:string;reason:string}};/** The last quota reading failed for a passing reason; the reading shown is the last good one and is read again later. */quotaDelay?:{at:string;reason:string}}
const clockKst=(iso:string)=>new Date(iso).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'});
/** What is wrong with a connection, line by line, for its card: the quarantine and every isolated issue (at most 6). */
export function connectionProblems(connection:Pick<ModelConnection,'health'|'issues'>):string[]{
 const lines:string[]=[];
 if(connection.health)lines.push((connection.health.models?'모델 '+connection.health.models.slice(0,3).join(', ')+' 잠시 제외':'다른 계정·모델로 잠시 대신 처리')+' ('+clockKst(connection.health.until)+'까지): '+connection.health.reason);
 for(const issue of connection.issues??[])lines.push((issue.modelId?issue.modelId+': ':'')+issue.message);
 return lines.slice(0,6);
}
function CredentialImportForm({providers,connections,disabled,onBusy}:{providers:Provider[];connections:ModelConnection[];disabled:boolean;onBusy:(value:boolean)=>void}) {
 const cache=useQueryClient(),records=useRef<Record<string,unknown>>({}),generation=useRef(0);
 const [format,setFormat]=useState('openclaw-auth-profiles'),[providerId,setProviderId]=useState(''),[profileId,setProfileId]=useState(''),[profiles,setProfiles]=useState<string[]>([]),[connectionId,setConnectionId]=useState(''),[label,setLabel]=useState(''),[endpoint,setEndpoint]=useState(''),[allowPrivate,setAllowPrivate]=useState(false),[reading,setReading]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 useEffect(()=>()=>{generation.current++;records.current={};},[]);
 function clear(){generation.current++;records.current={};setProfiles([]);setProfileId('');setNotice('');}
 async function load(file?:File){
  clear();setError('');if(!file)return;
  if(file.size>256*1024){setError('인증 파일은 256 KiB 이하여야 합니다. 선택한 프로필만 포함한 공식 JSON을 사용하세요.');return;}
  const version=generation.current;setReading(true);
  try{
   const document:unknown=JSON.parse(await file.text());
   if(!document||typeof document!=='object'||Array.isArray(document))throw new Error();
   const root=document as Record<string,unknown>;
   const source=format==='openclaw-auth-profiles'&&typeof root.version==='number'?root.profiles:format==='pi-auth'?root:undefined;
   if(!source||typeof source!=='object'||Array.isArray(source)||Object.keys(source).length>256)throw new Error();
   const selected:Record<string,unknown>=Object.create(null);
   for(const [id,record] of Object.entries(source)){if(!record||typeof record!=='object'||Array.isArray(record))continue;const value=record as Record<string,unknown>;if((format==='pi-auth'?id:value.provider)===providerId&&['api_key','oauth','token'].includes(String(value.type)))selected[id]=record;}
   if(!Object.keys(selected).length)throw new Error();
   if(version!==generation.current)return;records.current=selected;setProfiles(Object.keys(selected));setProfileId(Object.keys(selected)[0]!);
  }catch{if(version===generation.current)setError('선택한 공급자의 인라인 프로필을 찾지 못했습니다. OpenClaw auth-profiles 또는 Pi auth.json 형식을 확인하세요. Claude/Codex native 파일과 SecretRef는 지원하지 않습니다.');}
  finally{if(version===generation.current)setReading(false);}
 }
 async function submit(event:FormEvent){
  event.preventDefault();if(disabled||reading||!Object.hasOwn(records.current,profileId))return;
  const record=records.current[profileId];clear();onBusy(true);setError('');
  try{await api('/api/model-connections/import',{format,providerId,profileId,record,...(connectionId?{connectionId}:{}),...(label.trim()?{label:label.trim()}:{}),...(endpoint.trim()?{localEndpoint:endpoint.trim(),allowPrivateNetwork:allowPrivate}:{})});await cache.invalidateQueries({queryKey:['model-connections']});setNotice('선택한 인증을 중앙 연결에 저장했습니다. 아직 사용 미검증이며 실제 모델 목록 확인과 추론은 별도입니다.');}
  catch(reason){setError(reason instanceof Error?reason.message:'인증 가져오기에 실패했습니다. 파일을 다시 선택하세요.');}
  finally{onBusy(false);}
 }
 const local=['ollama','lmstudio','vllm','sglang','llama-cpp'].includes(providerId);
 return <form id="credential-import" className="model-form" onSubmit={submit} autoComplete="off"><h3>소유자 인증 파일에서 선택한 프로필 가져오기</h3><p>파일은 브라우저에서 읽고 선택한 공급자·프로필 한 개만 전송합니다. 원본 인증 파일, 키체인 경로, 명령과 SecretRef는 실행하지 않습니다. 비밀값은 중앙에만 저장되고 Pi sandbox에 복사되지 않습니다. 구독과 API 과금 경로를 서로 바꾸지 않습니다.</p><ErrorNotice error={error}/>{notice&&<p role="status">{notice}</p>}<fieldset disabled={disabled||reading}><legend>가져올 인증 선택</legend><div className="model-grid"><label>인증 파일 형식<select value={format} onChange={event=>{clear();setFormat(event.target.value);}}><option value="openclaw-auth-profiles">OpenClaw auth-profiles.json</option><option value="pi-auth">Pi auth.json</option></select></label><label>정확한 공급자<select required value={providerId} onChange={event=>{clear();setProviderId(event.target.value);setConnectionId('');setEndpoint('');}}><option value="">공급자 선택</option>{providers.filter(item=>item.chat).map(item=><option key={item.id} value={item.id}>{item.label} · {item.id}</option>)}</select></label><label>저장 대상<select value={connectionId} onChange={event=>setConnectionId(event.target.value)}><option value="">새 중앙 연결</option>{connections.filter(item=>item.providerId===providerId&&item.methodId.startsWith('import-')).map(item=><option key={item.id} value={item.id}>{item.label} · 인증 교체 / 다시 연결</option>)}</select></label><label>연결 이름 (선택)<input value={label} maxLength={200} onChange={event=>setLabel(event.target.value)}/></label></div><label>공식 JSON 파일<input type="file" accept=".json,application/json" disabled={!providerId} onChange={event=>{const file=event.currentTarget.files?.[0];event.currentTarget.value='';void load(file);}}/></label><label>이 파일의 선택한 프로필<select required value={profileId} onChange={event=>setProfileId(event.target.value)}><option value="">파일을 먼저 선택하세요</option>{profiles.map(id=><option key={id} value={id}>{id}</option>)}</select></label>{local&&<><label>로컬 endpoint (선택)<input type="url" value={endpoint} onChange={event=>setEndpoint(event.target.value)} placeholder="http://127.0.0.1:11434"/></label><label className="model-check"><input type="checkbox" checked={allowPrivate} onChange={event=>setAllowPrivate(event.target.checked)}/>이 endpoint의 로컬 / 사설망 접근 허용</label></>}<button type="submit" disabled={!profileId}>{reading?'파일 확인 중…':'선택한 인증을 중앙에 가져오기'}</button><button type="button" className="secondary" disabled={!profiles.length} onClick={clear}>읽은 인증 지우기</button></fieldset><p className="muted">새 OAuth 인증은 공식 공급자 SDK로 갱신합니다. 만료됐지만 갱신 가능한 OAuth는 사용 미검증으로 저장하며, 갱신 불가·native 전용 인증은 명시적으로 실패합니다. 실제 계정 파일을 소유자가 제공해야 하며 가져오기는 추론을 실행하지 않습니다.</p></form>;
}
/** A subscription connection draws on the account's plan limits; an API key is billed per use; a local endpoint (no-auth) is the owner's own server. */
function connectionKind(connection:ModelConnection,providers:Provider[]|undefined):'subscription'|'api'|'local'|'other'{
 const methodKind=connection.methodId.startsWith('import-')?undefined:providers?.find(item=>item.id===connection.providerId)?.authMethods.find(method=>method.id===connection.methodId)?.kind;
 // Shared with chats, Discord and `agentos connect` (model-connection-guide.ts); a method kind outside the three is "other".
 if(connection.providerId==='ollama')return 'local';
 const kind=connectionKindOf({methodId:connection.methodId,methodKind,plan:connection.plan});
 return methodKind&&!subscriptionKinds.includes(methodKind)&&methodKind!=='api_key'&&connection.methodId!=='no-auth'&&!connection.plan?'other':kind;
}
/** Who the provider says the credential belongs to, without guessing from the connection's own name. */
function accountSummary(connection:ModelConnection,kind:string):{primary:string;secondary?:string}{
 const plan=connection.plan;
 const planName=plan?.known?plan.name+(plan.detail?' '+plan.detail:''):undefined;
 const who=plan?.email??plan?.organization,extra=[planName,plan?.email&&plan.organization].filter(Boolean).join(' · ');
 if(who)return {primary:who,...(extra?{secondary:extra}:{})};
 if(planName)return {primary:planName};
 const usagePlan=connection.account?.usage?.plan;
 if(usagePlan)return {primary:usagePlan.charAt(0).toUpperCase()+usagePlan.slice(1)+' 요금제'};
 if(connection.account?.state==='ok'&&connection.account.organizationId)return {primary:'조직 '+connection.account.organizationId.slice(0,8),secondary:'이메일·요금제는 이 인증으로 확인할 수 없습니다'};
 return kind==='api'?{primary:'API 키',secondary:'API 키로는 계정 정보를 조회하지 않습니다'}:{primary:'계정 확인 불가',...(plan?{secondary:'이 인증 정보에는 계정·요금제가 들어 있지 않습니다'}:{})};
}
function QuotaBar({name,window,now}:{name:string;window:QuotaWindow;now:number}){
 const used=Math.min(100,Math.max(0,window.usedPercent)),left=Math.round((100-used)*10)/10;
 return <div className="provider-quota-row">
  <span>{name}</span>
  <div className="provider-quota-bar" role="meter" aria-label={name+' 사용량'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used} aria-valuetext={left+'% 남음'} data-level={used>=90?'high':used>=70?'mid':'low'}><span style={{width:used+'%'}}/></div>
  <span><strong>{left}% 남음</strong>{window.resetsAt&&<small>{window.resetsAt*1000<=now?'초기화 시각 지남':resetIn(window.resetsAt,now)+' 후 초기화'}</small>}</span>
 </div>;
}
function ConnectionQuota({connection,kind,busy,onCheck}:{connection:ModelConnection;kind:string;busy:boolean;onCheck:()=>void}){
 if(connection.providerId==='antigravity-cli'){
  const usage=connection.antigravityUsage;
  return <div className="provider-quota">
   {usage?.available?<ul>{usage.lines.map((line,index)=><li key={index}>{line}</li>)}</ul>:<p className="muted provider-quota-note">{usage?'조회 불가: '+(usage.reason??'알 수 없음'):'아직 사용량을 확인하지 않았습니다.'}</p>}
   <div className="provider-quota-foot">{usage&&<small>{new Date(usage.checkedAt).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})} 기준</small>}<button type="button" className="secondary" disabled={busy||connection.status!=='configured'} onClick={onCheck}>{usage?'새로고침':'사용량 확인'}</button></div>
  </div>;
 }
 if(kind==='api'){const billing=providerGuide(connection.providerId)?.apiKey?.billingUrl;return <><ApiAccountUsage connectionId={connection.id}/>{billing&&<SecureLink url={billing} label="결제·크레딧 페이지"/>}</>;}
 if(kind==='local')return <p className="muted provider-quota-note">로컬 서버라 공급자 한도가 없습니다.</p>;
 // Claude and ChatGPT sign-ins report quota windows; other subscriptions have no quota endpoint AgentOS can read.
 if(kind!=='subscription'||!['anthropic','openai'].includes(connection.providerId))return <p className="muted provider-quota-note">이 프로바이더는 남은 한도 조회를 지원하지 않습니다.</p>;
 const usage=connection.account?.usage,now=Date.now();
 return <div className="provider-quota">
  {usage&&(usage.fiveHour||usage.sevenDay)?<>{usage.fiveHour&&<QuotaBar name={windowName(usage.fiveHour,'5시간')} window={usage.fiveHour} now={now}/>}{usage.sevenDay&&<QuotaBar name={windowName(usage.sevenDay,'7일')} window={usage.sevenDay} now={now}/>}</>:<p className="muted provider-quota-note">아직 사용량을 확인하지 않았습니다.</p>}
  {usage?.status&&usage.status!=='allowed'&&<p role="status">{usage.status==='rejected'?'한도에 도달했습니다.':'한도에 가까워졌습니다.'}</p>}
  {connection.quotaDelay&&<p className="muted provider-quota-note">갱신 지연 · 재시도 예정 ({clockKst(connection.quotaDelay.at)}: {connection.quotaDelay.reason})</p>}
  <div className="provider-quota-foot">{usage&&<small>{new Date(usage.checkedAt).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})} 기준</small>}<button type="button" className="secondary" disabled={busy||connection.status!=='configured'} onClick={onCheck} title={connection.providerId==='anthropic'?'Claude 사용량 조회로 현재 한도를 읽습니다 (안 되면 최소 요청 1회)':'프로바이더에서 현재 한도를 읽습니다'}>{usage?'새로고침':'사용량 확인'}</button></div>
 </div>;
}
function ConnectionCard({connection,providers,sameAccount,busy,onAction,onRename,onImport,onNotice,onAddSubscription,onCheck}:{connection:ModelConnection;providers:Provider[]|undefined;sameAccount:number;busy:boolean;onAction:(connection:ModelConnection,action:'connect'|'discover'|'disconnect'|'inspect'|'usage')=>void;onRename:(name:string)=>Promise<void>;onImport:()=>void;onNotice:(text:string)=>void;onAddSubscription:(providerId:string)=>void;onCheck:(connection:ModelConnection,inference:boolean)=>Promise<ConnectionCheckResult|undefined>}){
 const [signingIn,setSigningIn]=useState(false),[renaming,setRenaming]=useState<string>(),[check,setCheck]=useState<ConnectionCheckResult>();
 const kind=connectionKind(connection,providers),account=accountSummary(connection,kind),configured=connection.status==='configured';
 const catalogProvider=providers?.find(item=>item.id===connection.providerId),providerName=catalogProvider?providerDisplayName(catalogProvider):connection.providerId;
 const problems=connectionProblems(connection);
 const badge=connectionBadge(connection,kind);
 const state={tone:badge==='ok'?'ok':badge==='off'||badge==='unknown'?'off':'warn'};
 // The newest problem decides the fix shown on the card: the quarantine, else a failure newer than the last success, else a refused sign-in.
 const failure=connection.activity?.lastFailure,okAt=connection.activity?.lastOkAt;
 const fixCode=!configured?undefined:connection.health?.code??(failure&&(!okAt||Date.parse(failure.at)>Date.parse(okAt))&&connectionFix(failure.code,{kind}).badge!=='error'?failure.code:undefined)??(connection.account?.state==='rejected'||connection.account?.state==='expired'?'provider_reauthentication_required':undefined);
 const last=activityLine(connection.activity,kind);
 // Only a Claude subscription can be signed in again here; signing in over an API key would move its agents onto subscription billing.
 const claude=connection.providerId==='anthropic'&&kind!=='api';
 async function runCheck(inference:boolean){setCheck(undefined);const result=await onCheck(connection,inference);if(result)setCheck(result);}
 /** A fix button: sign in again (Claude in place, others through the provider's flow), a new key, the model list, the check, or a subscription to add. */
 function fix(action:FixAction){
  if(action==='relogin'||action==='new_key'){if(claude&&action==='relogin')setSigningIn(true);else if(connection.methodId.startsWith('import-'))onImport();else onAction(connection,'connect');}
  else if(action==='refresh_models')onAction(connection,'discover');
  else if(action==='add_subscription')onAddSubscription(connection.providerId);
  else if(action==='test'||action==='retry'||action==='check_server')void runCheck(true);
 }
 return <li className="provider-card" data-state={state.tone}>
  <div className="provider-card-head">
   <div><h4>{providerName}</h4>{connection.label!==providerName&&<small>{connection.label}</small>}</div>
   <div className="provider-badges"><span className="provider-badge">{geminiTransportName(connection.providerId)??(kind==='api'?'API 키':kind==='subscription'?'구독':kind==='local'?'로컬':'기타 인증')}</span>{configured&&connection.providerId==='antigravity-cli'&&badge==='unknown'?<span className="provider-badge">모델 응답 미검증</span>:<StateBadge badge={!configured&&connection.issues?.length?'error':badge}/>}</div>
  </div>
  <dl className="provider-facts">
   <div><dt>계정</dt><dd>{account.primary}{account.secondary&&<small>{account.secondary}</small>}</dd></div>
   {configured&&connection.secretRef&&<div><dt>인증 키</dt><dd><SecretStatus set refKind={connection.secretRef}/><small>키 대신 참조를 저장했습니다. 값은 쓸 때마다 서버가 읽습니다.</small></dd></div>}
   <div><dt>{kind==='api'?'사용량·비용':'남은 한도'}</dt><dd><ConnectionQuota connection={connection} kind={kind} busy={busy} onCheck={()=>onAction(connection,'usage')}/></dd></div>
   {configured&&connection.providerId==='antigravity-cli'&&connection.antigravityUsage?.available&&<div><dt>최근 한도 조회</dt><dd>성공 · 모델 응답 시험과 별개</dd></div>}
   {configured&&kind==='subscription'&&<ResetPassRow connectionId={connection.id} checkedAt={connection.account?.usage?.checkedAt} disabled={busy}/>}
  </dl>
  {sameAccount>1&&<p className="muted">같은 계정의 연결이 {sameAccount}개 있습니다.</p>}
  {last&&<p className="muted provider-activity">{last}</p>}
  {configured&&kind==='api'&&needsPayment(connection)&&<p className="provider-activity" role="status"><strong>결제 필요</strong> — 마지막 요청이 크레딧 부족으로 실패했습니다. 충전한 뒤 "연결 시험"이 성공할 때까지 하위 에이전트 자동 선택·대체 후보에서 뺍니다.</p>}
  {Boolean(problems.length)&&<ul className="provider-problems" role="status" aria-label="연결 문제">{problems.map((line,index)=><li key={index}>{line}</li>)}</ul>}
  {fixCode&&!check&&!signingIn&&<FixPanel code={fixCode} providerId={connection.providerId} kind={kind} busy={busy} onAction={fix}/>}
  {check&&<CheckResultView result={check} providerId={connection.providerId} kind={kind} busy={busy} onAction={fix}/>}
  {signingIn?<ClaudeSignIn label="Claude 로그인" hint="" connectionId={connection.id} autoStart busy={busy} onCancel={()=>setSigningIn(false)} onConnected={label=>{setSigningIn(false);onNotice('Claude 구독을 연결했습니다: '+label);}}/>:<div className="agent-inline provider-actions">
   {claude?<button type="button" disabled={busy} onClick={()=>setSigningIn(true)}>{connection.plan?.known?'다시 로그인':'Claude 계정으로 로그인'}</button>:connection.methodId.startsWith('import-')?<button type="button" disabled={busy} onClick={onImport}>인증 파일로 다시 연결</button>:<button type="button" disabled={busy} onClick={()=>onAction(connection,'connect')}>다시 연결</button>}
   <button type="button" className="secondary" disabled={busy||!configured} onClick={()=>void runCheck(true)} title="모델 목록을 묻고 짧은 질문 하나를 보내 실제로 답이 오는지 확인합니다">연결 시험</button>
   <button type="button" className="secondary" disabled={busy||!configured} onClick={()=>onAction(connection,'disconnect')}>연결 해제</button>
  </div>}
  <details className="provider-more"><summary>상세 · 모델 {connection.models.length}개</summary>
   <p className="muted">{[connection.providerId,connection.methodId,configured?verificationLabel(connection.verification):'연결 해제됨'].join(' · ')}{claude&&!connection.plan?.known&&' · 계정으로 로그인하면 연결 id는 유지한 채 이메일·요금제가 표시됩니다.'}</p>
   <div className="agent-inline">
    <button type="button" className="secondary" disabled={busy||!configured} onClick={()=>onAction(connection,'discover')}>모델 목록 갱신</button>
    {claude&&<button type="button" className="secondary" disabled={busy||!configured} onClick={()=>onAction(connection,'inspect')}>계정 다시 확인</button>}
    <button type="button" className="secondary" disabled={busy} onClick={()=>setRenaming(connection.label)}>이름 바꾸기</button>
   </div>
   {renaming!==undefined&&<form className="agent-inline" onSubmit={event=>{event.preventDefault();void onRename(renaming).then(()=>setRenaming(undefined));}}><label>연결 이름<input value={renaming} maxLength={200} required onChange={event=>setRenaming(event.target.value)}/></label><button type="submit" disabled={busy||!renaming.trim()}>저장</button><button type="button" className="secondary" onClick={()=>setRenaming(undefined)}>취소</button></form>}
   {Boolean(connection.models.length)&&<ul className="provider-models">{connection.models.map(model=><li key={model.id}>{model.name} <code>{model.id}</code> <small>context {model.contextWindow.toLocaleString()}</small></li>)}</ul>}
  </details>
 </li>;
}
interface EnvironmentDraft {id:string;name:string;value:string}
interface ConnectRequest {providerId:string;methodId:string;name?:string;config:Record<string,unknown>;secret?:string}
/** Picks a provider and one of its sign-in methods. The plain form takes an API key; the advanced one adds cloud and local settings. */
function ProviderConnectForm({providers,advanced,busy,starting,onStart,initialProviderId}:{providers:Provider[]|undefined;advanced:boolean;busy:boolean;starting:boolean;onStart:(request:ConnectRequest)=>Promise<void>;initialProviderId?:string}){
 const [search,setSearch]=useState(''),[providerId,setProviderId]=useState(''),[methodId,setMethodId]=useState(''),[name,setName]=useState(''),[apiKey,setApiKey]=useState(''),[environment,setEnvironment]=useState<EnvironmentDraft[]>([]),[serviceAccount,setServiceAccount]=useState(''),[providerConfig,setProviderConfig]=useState(''),[allowPrivateNetwork,setAllowPrivateNetwork]=useState(false),[error,setError]=useState('');
 const methodMatches=(method:{kind?:string})=>advanced||method.kind==='api_key';
 const provider=providers?.find(item=>item.id===providerId);
 const choices=provider?.authMethods.filter(methodMatches)??[];
 const list=(providers?.filter(item=>item.chat&&item.authMethods.some(methodMatches)&&(!search||[item.id,item.label,providerDisplayName(item)].some(value=>value.toLowerCase().includes(search.toLowerCase()))))??[]).sort((a,b)=>featuredRank(a.id)-featuredRank(b.id));
 const keyMethod=choices.find(method=>method.id===methodId)?.kind==='api_key',route=apiKeyRouteFor(providerId);
 // Opened from a subscription card ("API 키로 연결"): start on that provider and its only API key method.
 useEffect(()=>{if(!initialProviderId||providerId)return;const next=providers?.find(item=>item.id===initialProviderId);if(!next)return;const options=next.authMethods.filter(methodMatches);setProviderId(next.id);setMethodId(options.length===1?options[0]!.id:'');},[initialProviderId,providers]);
 function clearSecrets(){setApiKey('');setEnvironment(current=>current.map(item=>({...item,value:''})));setServiceAccount('');setProviderConfig('');}
 async function submit(event:FormEvent){
  event.preventDefault();if(busy)return;setError('');
  const secret=!advanced&&keyMethod?apiKey:undefined;
  try{
   const object=(text:string,label:string)=>{let value:unknown;try{value=JSON.parse(text);}catch{throw new Error(label+' JSON 형식을 확인하세요. 보안을 위해 입력 내용은 오류에 표시하지 않습니다.');}if(!value||typeof value!=='object'||Array.isArray(value))throw new Error(label+'은 JSON 객체여야 합니다.');return value;};
   const env:Record<string,string>={};for(const item of environment){if(!item.name.trim())throw new Error('환경 변수 이름을 입력하세요.');if(Object.hasOwn(env,item.name.trim()))throw new Error('환경 변수 이름이 중복됩니다.');env[item.name.trim()]=item.value;}
   const config={...(environment.length?{environment:env}:{}),...(serviceAccount.trim()?{serviceAccount:object(serviceAccount,'서비스 계정')}:{}),...(providerConfig.trim()?{providerConfig:object(providerConfig,'공급자 설정')}:{}),allowPrivateNetwork};
   const connectionName=name.trim()||(!advanced&&route?route.connectionName:'');
   await onStart({providerId,methodId,...(connectionName?{name:connectionName}:{}),config,...(secret!==undefined?{secret}:{})});
  }catch(reason){setError(reason instanceof Error?reason.message:'연결을 시작하지 못했습니다.');}
  finally{clearSecrets();}
 }
 return <form className="model-form provider-connect" onSubmit={event=>void submit(event)} autoComplete="off">
  <ErrorNotice error={error}/>
  <div className="model-grid">
   <label>프로바이더<input type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="이름으로 찾기 (예: OpenAI, Gemini)" disabled={busy} aria-label="프로바이더 검색"/>
    <select value={providerId} required disabled={busy||!providers} aria-label="프로바이더 선택" onChange={event=>{const next=providers?.find(item=>item.id===event.target.value);const options=next?.authMethods.filter(methodMatches)??[];setProviderId(event.target.value);setMethodId(options.length===1?options[0]!.id:'');clearSecrets();setEnvironment([]);}}>
     <option value="">{providers?`프로바이더 선택 (${list.length})`:'불러오는 중…'}</option>
     {provider&&!list.some(item=>item.id===provider.id)&&<option value={provider.id}>{providerDisplayName(provider)}</option>}
     {list.map(item=><option key={item.id} value={item.id}>{providerDisplayName(item)}</option>)}
    </select>
   </label>
   {(advanced||choices.length>1)&&<label>인증 방식<select value={methodId} required disabled={busy||!provider} onChange={event=>setMethodId(event.target.value)}><option value="">인증 방식 선택</option>{choices.map(method=><option key={method.id} value={method.id}>{method.label}{advanced&&method.kind?' · '+method.kind:''}</option>)}</select></label>}
   {!advanced&&keyMethod&&<div className="secret-field"><label htmlFor="model-connect-api-key">API 키</label><SecretInput id="model-connect-api-key" label="API 키" value={apiKey} required disabled={busy} onChange={setApiKey}/><small>{route?route.keyHint+' ':''}한 번만 전송하고 다시 표시하지 않습니다. 참조를 고르면 키 대신 참조만 저장합니다.</small></div>}
   {advanced&&<label>연결 이름 (선택)<input value={name} maxLength={100} onChange={event=>setName(event.target.value)} disabled={busy}/></label>}
  </div>
  {advanced&&<fieldset disabled={busy}><legend>이 연결에만 적용되는 설정</legend>
   {environment.map(item=><div className="model-environment" key={item.id}><label>환경 변수 이름<input required value={item.name} onChange={event=>setEnvironment(current=>current.map(row=>row.id===item.id?{...row,name:event.target.value}:row))} autoComplete="off" spellCheck={false}/></label><label>값<input type="password" required value={item.value} onChange={event=>setEnvironment(current=>current.map(row=>row.id===item.id?{...row,value:event.target.value}:row))} autoComplete="off"/></label><button type="button" onClick={()=>setEnvironment(current=>current.filter(row=>row.id!==item.id))}>제거</button></div>)}
   <button type="button" className="secondary" onClick={()=>setEnvironment(current=>[...current,{id:crypto.randomUUID(),name:'',value:''}])}>환경 변수 추가</button>
   <label>서비스 계정 JSON<textarea className="model-secret" value={serviceAccount} onChange={event=>setServiceAccount(event.target.value)} rows={4} autoComplete="off" spellCheck={false}/></label>
   <label>서비스 계정 JSON 파일<input type="file" accept="application/json,.json" onChange={event=>{const file=event.currentTarget.files?.[0];event.currentTarget.value='';if(file){if(file.size>262144){setError('서비스 계정 파일은 256 KiB 이하여야 합니다.');return;}void file.text().then(setServiceAccount).catch(()=>setError('파일을 읽지 못했습니다.'));}}}/></label>
   <label>공급자 설정 JSON (endpoint / baseUrl 포함)<textarea className="model-secret" value={providerConfig} onChange={event=>setProviderConfig(event.target.value)} rows={4} autoComplete="off" spellCheck={false}/></label>
   <label className="model-check"><input type="checkbox" checked={allowPrivateNetwork} onChange={event=>setAllowPrivateNetwork(event.target.checked)}/>로컬 / 사설망 endpoint 접근 허용 (선택한 endpoint를 신뢰할 때만)</label>
  </fieldset>}
  <button className="provider-auth-submit" type="submit" disabled={busy||!providerId||!methodId}>{starting?'연결 중…':advanced?'인증 시작':'연결'}</button>
 </form>;
}
export function ModelConnectionsSettings() {
 const cache=useQueryClient();const catalog=useQuery({queryKey:['model-providers'],queryFn:()=>api<{version:string;items:Provider[]}>('/api/model-providers')});
 // Control checks stored Claude tokens in the background after the first list; look again a few times until it has answered.
 const connections=useQuery({queryKey:['model-connections'],queryFn:()=>api<{items:ModelConnection[]}>('/api/model-connections'),refetchInterval:query=>query.state.dataUpdateCount<6&&query.state.data?.items.some(item=>item.status==='configured'&&item.providerId==='anthropic'&&!item.account)?2000:false});
 const flowPanel=useRef<HTMLDivElement>(null),advancedPanel=useRef<HTMLDetailsElement>(null);
 const [flowSecret,setFlowSecret]=useState<string>(),[flowId,setFlowId]=useState(''),[flowPending,setFlowPending]=useState(false),[requestBusy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [params]=useSearchParams();
 const [addRequest,setAddRequest]=useState<AddRequest>(),addPanel=useRef<HTMLHeadingElement>(null);
 const [selectedFamily,setSelectedFamily]=useState<string>();
 const [visited,setVisited]=useState<ReadonlySet<string>>(()=>new Set());
 const tabPrefix=useId(),tabRefs=useRef(new Map<string,HTMLButtonElement>());
 const requestedProvider=params.get('provider')??undefined;
 const initialKind=params.get('mode')==='api'?'api_key':params.get('mode')==='subscription'?'subscription':params.get('mode')==='local'?'local':undefined;
 const families=useMemo(()=>connectionFamilies(catalog.data?.items??[],connections.data?.items??[]),[catalog.data,connections.data]);
 const wantedFamily=selectedFamily??(requestedProvider?connectionFamilyId(requestedProvider):undefined);
 // Keep the first-time wizard mounted after its first account is saved, until the owner picks a family.
 const firstTime=useRef(false);
 if(connections.isSuccess&&connections.data.items.length===0&&!selectedFamily&&!requestedProvider)firstTime.current=true;
 const generalAdd=firstTime.current&&!selectedFamily&&!requestedProvider;
 const activeFamily=families.find(family=>family.id===wantedFamily)??families.find(family=>family.connections.length)??families[0];
 useEffect(()=>{const id=activeFamily?.id;if(id)setVisited(current=>current.has(id)?current:new Set(current).add(id));},[activeFamily?.id]);
 useEffect(()=>{if(flowId)requestAnimationFrame(()=>flowPanel.current?.scrollIntoView({behavior:'smooth',block:'nearest'}));},[flowId]);
 const busy=requestBusy||flowPending;
 async function run(operation:()=>Promise<unknown>){setBusy(true);setError('');setNotice('');try{await operation();await cache.invalidateQueries({queryKey:['model-connections']});}catch(reason){setError(reason instanceof Error?reason.message:'프로바이더 연결 실패');}finally{setBusy(false);}}
 async function startFlow(request:ConnectRequest){
  if(busy)return;
  await run(async()=>{const result=await api<{flowId:string}>('/api/model-connections',{providerId:request.providerId,methodId:request.methodId,...(request.name?{name:request.name}:{}),config:request.config});setFlowSecret(request.secret);setFlowPending(true);setFlowId(result.flowId);});
 }
 async function connectionAction(connection:ModelConnection,action:'connect'|'discover'|'disconnect'|'inspect'|'usage'){if(busy)return;await run(async()=>{const result=await api<{flowId?:string}>('/api/model-connections/'+connection.id+'/'+action,action==='connect'?{providerId:connection.providerId,methodId:connection.methodId}:{});if(result.flowId){setFlowPending(true);setFlowId(result.flowId);}else if(action==='discover')setNotice('모델 목록을 갱신했습니다.');else if(action==='disconnect')setNotice('연결을 해제했습니다.');});}
 const flowDone=()=>{setFlowPending(false);setFlowSecret(undefined);void cache.invalidateQueries({queryKey:['model-connections']});};
 async function checkConnection(connection:ModelConnection,inference:boolean):Promise<ConnectionCheckResult|undefined>{
  if(busy)return undefined;
  let result:ConnectionCheckResult|undefined;
  await run(async()=>{result=await api<ConnectionCheckResult>('/api/model-connections/'+connection.id+'/check',{inference});});
  return result;
 }
 const addSubscription=(providerId:string)=>{setSelectedFamily(connectionFamilyId(providerId));setAddRequest(current=>({providerId,kind:'subscription',nonce:(current?.nonce??0)+1}));requestAnimationFrame(()=>addPanel.current?.scrollIntoView({behavior:'smooth',block:'start'}));};
 const openAdvanced=()=>{if(advancedPanel.current){advancedPanel.current.open=true;requestAnimationFrame(()=>document.getElementById('credential-import')?.scrollIntoView({behavior:'smooth'}));}};
 const items=connections.data?.items??[],configured=items.filter(item=>item.status==='configured');
 const card=(connection:ModelConnection)=>{const organization=connection.account?.organizationId;return <ConnectionCard key={connection.id} connection={connection} providers={catalog.data?.items} busy={busy} sameAccount={organization?configured.filter(item=>item.account?.organizationId===organization).length:0} onAction={(target,action)=>void connectionAction(target,action)} onRename={name=>run(()=>api('/api/model-connections/'+connection.id+'/rename',{name}))} onImport={openAdvanced} onNotice={setNotice} onAddSubscription={addSubscription} onCheck={checkConnection}/>;};
 return <section id="model-connections" className="providers" aria-labelledby="connections-heading">
  <h2 id="connections-heading">AI 프로바이더</h2>
  <p className="muted">에이전트가 쓸 AI 모델 계정을 연결하는 곳입니다. 처음이라면 원하는 프로바이더 탭을 고른 뒤 <strong>계정 추가</strong>에서 ① 연결 방식 → ② 프로바이더 → ③ 안내대로 로그인·키 입력 → ④ 연결 시험 → ⑤ 기본 모델 지정 순서로 따라 하세요. 프로바이더마다 계정을 여러 개 연결할 수 있습니다. 터미널에서는 <code>agentos connect</code>, 전체 점검은 <code>agentos connect --check</code>.</p>
  <ErrorNotice error={error||catalog.error||connections.error}/>{notice&&<p role="status" className="provider-notice">{notice}</p>}
  {Boolean(families.length)&&<div className="model-tabs provider-family-tabs" role="tablist" aria-label="AI 프로바이더 계열">
   {families.map((family,index)=>{
    const selected=!generalAdd&&family===activeFamily,id=tabPrefix+'-'+index;
    return <button key={family.id} ref={node=>{if(node)tabRefs.current.set(family.id,node);else tabRefs.current.delete(family.id);}} type="button" role="tab" id={id+'-tab'} aria-controls={id+'-panel'} aria-label={`${family.label}, 등록된 계정 ${family.connections.length}개`} aria-selected={selected} tabIndex={selected||(generalAdd&&index===0)?0:-1} onClick={()=>setSelectedFamily(family.id)} onKeyDown={event=>{
     const target=familyTabTarget(event.key,index,families.length);
     if(target===undefined)return;
     event.preventDefault();
     const next=families[target]!;setSelectedFamily(next.id);tabRefs.current.get(next.id)?.focus();
    }}>{family.label} <span className="provider-family-count" aria-hidden="true">{family.connections.length}</span></button>;
   })}
  </div>}
  {!activeFamily&&((connections.isPending||catalog.isPending)?<p role="status">프로바이더 확인 중…</p>:<p className="muted provider-empty">표시할 프로바이더가 없습니다.</p>)}
  {families.map((family,index)=>{
   const selected=!generalAdd&&family===activeFamily,id=tabPrefix+'-'+index;
   const connected=family.connections.filter(item=>item.status==='configured'),disconnected=family.connections.filter(item=>item.status==='disconnected');
   const initialProvider=family.providers.find(provider=>provider.id===requestedProvider)??family.providers.find(provider=>provider.id===family.id)??family.providers[0];
   return <section key={family.id} role="tabpanel" id={id+'-panel'} aria-labelledby={id+'-tab'} tabIndex={0} hidden={!selected&&!(generalAdd&&family===activeFamily&&family.connections.length>0)}>
    {(selected||visited.has(family.id)||(generalAdd&&family===activeFamily&&family.connections.length>0))&&<>
     <h3>연결된 계정</h3>
     {connections.isPending?<p role="status">연결 확인 중…</p>:connected.length?<ul className="provider-list">{connected.map(card)}</ul>:<p className="muted provider-empty">{family.label}에 연결된 계정이 없습니다.</p>}
     {Boolean(disconnected.length)&&<details className="provider-disconnected"><summary>해제된 연결 {disconnected.length}개</summary><ul className="provider-list">{disconnected.map(card)}</ul></details>}
     {selected&&family.id==='google'&&<ProviderReportDisclosure title="Gemini BigQuery 비용 보고"><GeminiBillingPanel/></ProviderReportDisclosure>}
     {selected&&family.id==='openai'&&<ProviderReportDisclosure title="OpenAI 조직·프로젝트 사용량 보고"><OpenAiBillingPanel/></ProviderReportDisclosure>}
     {selected&&(family.id==='ollama'||family.id==='ollama-cloud')&&<ProviderReportDisclosure title="Ollama Cloud 사용량·크레딧"><OllamaCloudReportingPanel/></ProviderReportDisclosure>}
     {selected&&(family.id==='ollama'||family.id==='ollama-cloud')&&<OllamaConnections initialKind={family.id==='ollama-cloud'?'cloud':'local'} connections={family.connections} disabled={busy} onChanged={()=>void cache.invalidateQueries({queryKey:['model-connections']})} onNotice={setNotice}/>}
     {selected&&family.id==='anthropic'&&<ProviderReportDisclosure title="Anthropic 조직 사용량·비용 보고"><AnthropicBillingPanel/></ProviderReportDisclosure>}
     {!generalAdd&&<><h3 ref={selected?addPanel:undefined}>{family.label} 계정 추가</h3>
     {family.providers.length?<AddProviderFlow providers={family.providers} disabled={busy} initialProviderId={initialProvider?.id} initialKind={!requestedProvider||initialProvider?.id===requestedProvider?initialKind:undefined} request={addRequest?.providerId&&connectionFamilyId(addRequest.providerId)===family.id?addRequest:undefined} onNotice={setNotice}/>:<p className="muted">현재 카탈로그에 추가할 수 있는 프로바이더가 없습니다.</p>}</>}
    </>}
   </section>;
  })}
  {generalAdd&&<AddProviderFlow providers={catalog.data?.items} disabled={busy} initialKind={initialKind} onNotice={setNotice}/>}
  <ResetPassDefaults disabled={busy}/>
  {flowId&&<div ref={flowPanel}><ConnectionFlow key={flowId} id={flowId} initialSecret={flowSecret} onComplete={flowDone}/></div>}
  <details ref={advancedPanel} className="provider-advanced"><summary>고급: 클라우드·로컬 프로바이더, 인증 파일 가져오기</summary>
   <h3>클라우드 · 로컬 프로바이더</h3>
   <p className="muted">Bedrock, Vertex, custom처럼 환경 변수·서비스 계정·endpoint가 필요한 프로바이더입니다. Ollama·LM Studio 같은 로컬 서버는 선택한 프로바이더의 계정 추가에서 로컬 연결이 더 간단합니다. 비밀값은 저장 후 다시 표시하지 않습니다.</p>
   <ProviderConnectForm key={activeFamily?.id} providers={activeFamily?.providers} initialProviderId={activeFamily?.providers[0]?.id} advanced busy={busy} starting={requestBusy} onStart={startFlow}/>
   <CredentialImportForm providers={catalog.data?.items??[]} connections={items} disabled={busy} onBusy={setBusy}/>
  </details>
 </section>;
}

export interface ModelChoice {authMode:'api_key'|'subscription'|'connection';model:string;provider:string;modelConnectionId?:string}
interface LegacyModel {id:string;model_id:string;provider:string;state:string}
export function ModelChoiceFields({value,onChange,disabled=false}:{harness:string;value:ModelChoice;onChange:(value:ModelChoice)=>void;disabled?:boolean;allowSetup?:boolean}) {
 const models=useQuery({queryKey:['models'],queryFn:()=>api<{items:LegacyModel[]}>('/api/models')});const connections=useQuery({queryKey:['model-connections'],queryFn:()=>api<{items:ModelConnection[]}>('/api/model-connections')});const connection=connections.data?.items.find(item=>item.id===value.modelConnectionId&&item.status==='configured');const available=models.data?.items.filter(item=>item.state==='available')??[];
 return <><label>인증 / 과금 방식<select value={value.authMode} disabled={disabled} onChange={event=>onChange({authMode:event.target.value as ModelChoice['authMode'],model:'',provider:''})}><option value="connection">중앙 공급자 연결 · API / 지원 구독</option><option value="api_key">기존 API 키 연결 · API 사용량 과금</option></select></label><ErrorNotice error={value.authMode==='connection'?connections.error:models.error}/>
 {value.authMode==='connection'?<><label>저장된 중앙 공급자 연결<select required value={value.modelConnectionId??''} disabled={disabled||connections.isPending} onChange={event=>{const next=connections.data?.items.find(item=>item.id===event.target.value);onChange({...value,model:'',provider:next?.providerId??'',modelConnectionId:next?.id});}}><option value="">연결 선택</option>{connections.data?.items.filter(item=>item.status==='configured').map(item=><option key={item.id} value={item.id}>{item.label} · {needsPayment(item)?'결제 필요':verificationLabel(item.verification)}</option>)}</select></label><label>연결의 실제 모델<select required value={value.model} disabled={disabled||!connection} onChange={event=>onChange({...value,model:event.target.value})}><option value="">모델 선택</option>{connection?.models.map(model=>{const blocked=needsPayment(connection)&&model.id!==value.model;return <option value={model.id} key={model.id} disabled={blocked} title={blocked?paymentReason:undefined}>{model.name} · {model.id}{blocked?' — 결제 필요':''}</option>;})}</select></label>{connection&&!connection.models.length&&<p>연결에 사용 가능한 모델 목록이 없습니다. <Link to="/model-connections">모델 연결 설정에서 실제 모델 목록을 확인하세요.</Link></p>}</>:<label>API 모델 / 공급자<select required value={value.provider+'\n'+value.model} disabled={disabled||models.isPending} onChange={event=>{const [provider='',model='']=event.target.value.split('\n');onChange({...value,provider,model});}}><option value={value.model?'':'\n'}>모델을 선택하세요</option>{value.model&&!available.some(item=>item.provider===value.provider&&item.model_id===value.model)&&<option value={value.provider+'\n'+value.model} disabled>{value.provider} · {value.model} (현재 목록에서 사용 불가)</option>}{available.map(item=><option key={item.id} value={item.provider+'\n'+item.model_id}>{item.provider} · {item.model_id}</option>)}</select></label>}
 <p className="agent-form-note"><Link to="/model-connections">중앙 인증과 실제 모델 목록 관리</Link> · 구독은 지원 공급자의 중앙 인증만 사용하며 API 키로 자동 전환하지 않습니다. 목록 확인은 실제 추론 성공을 뜻하지 않습니다.</p></>;
}


export function AgentModelSettings({agent}:{agent:AgentDetail}) {
 const cache=useQueryClient();const [choice,setChoice]=useState<ModelChoice>({authMode:agent.profile.authMode,model:agent.profile.model??'',provider:agent.profile.provider,modelConnectionId:agent.profile.modelConnectionId}),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 useEffect(()=>{setChoice({authMode:agent.profile.authMode,model:agent.profile.model??'',provider:agent.profile.provider,modelConnectionId:agent.profile.modelConnectionId});},[agent.profile]);
 if(agent.harness!=='pi')return <><h2>기존 native 모델 / 인증 기록</h2><p>{agent.harness} · {agent.profile.provider} · {agent.profile.model??'모델 미선택'} · V{agent.profile_version}</p><p>프로필과 대화는 보존되지만 native Claude / Codex 실행은 더 이상 시작하지 않습니다. <Link to="/model-connections">모델 연결</Link>에서 중앙 공급자 인증을 연결해 두면 메인 에이전트가 새 Pi 서브 에이전트를 만들 때 사용할 수 있습니다. 기존 세션과 인증 파일을 Pi로 변환하거나 sandbox마다 복사하지 않습니다.</p></>;
 async function save(event:FormEvent){event.preventDefault();if(choice.authMode==='subscription'||!choice.model){setError('중앙 연결과 실제 모델을 선택하세요.');return;}setBusy(true);setError('');setNotice('');try{const profile=agent.profile;const result=await api<{profileVersion:number}>('/api/agents/'+agent.id+'/bindings',{expectedProfileVersion:agent.profile_version,bindings:[...profile.tools,...profile.skills,...profile.prompts],profile:{authMode:choice.authMode,model:choice.model,provider:choice.provider,...(choice.authMode==='connection'?{modelConnectionId:choice.modelConnectionId}:{})}});await cache.invalidateQueries({queryKey:['agent',agent.id]});await cache.invalidateQueries({queryKey:['agents']});setNotice('새 프로필 V'+result.profileVersion+' 생성 완료. 기존 세션은 변경되지 않습니다.');}catch(reason){setError(reason instanceof Error?reason.message:'모델 설정 저장 실패');}finally{setBusy(false);}}
 return <><h2>모델 / 인증 · 과금</h2><p>현재 {agent.profile.authMode==='connection'?'중앙 공급자 연결 · 공급자별 과금':'API 사용량 과금'} · {agent.profile.provider} · {agent.profile.model??'모델 미선택'} · V{agent.profile_version}</p><ErrorNotice error={error}/>{notice&&<p role="status">{notice}</p>}<form className="model-form" onSubmit={save}><ModelChoiceFields harness="pi" value={choice} onChange={setChoice} disabled={busy}/><p className="agent-form-note">설정 변경은 새 불변 프로필을 발행하며 실행 중 작업과 기존 세션의 모델·과금 경로는 그대로 유지됩니다. 중앙 연결 해제는 해당 연결의 실행 권한을 취소합니다.</p><button type="submit" disabled={busy}>인증 / 과금 방식을 새 프로필로 저장</button></form></>;
}

/** The same connection screen as the control panel's, as its own app so it can be found in the launcher. */
export function ModelConnectionsPage(){return <MacWindow title="AI 프로바이더"><ModelConnectionsSettings/></MacWindow>;}
