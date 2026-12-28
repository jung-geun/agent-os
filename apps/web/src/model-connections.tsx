import type {ModelAccess} from '@agent-os/contracts/openai-model-access';
import {useEffect,useId,useMemo,useRef,useState,type FormEvent,type KeyboardEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Link,useSearchParams} from 'react-router';
import type {AgentProfile} from '@agent-os/contracts';
import {connectionBadge,type ConnectionBadge,type ConnectionCheckResult} from '@agent-os/contracts/model-connection-guide';
import {api} from './api.ts';
import {ErrorNotice,type AgentDetail} from './agent-ui.tsx';
import {MacWindow} from './mac-app/index.ts';
import {apiKeyRouteFor,needsPayment,paymentReason,type QuotaUsage} from './subscription-plans.ts';
import {ConnectionFlow,featuredRank,providerDisplayName,verificationLabel,type Provider} from './provider-connect-parts.tsx';
import {AddProviderFlow,type AddRequest} from './provider-add-flow.tsx';
import {StateBadge} from './connection-guide-parts.tsx';
import {SecretInput} from './secret-input.tsx';
import {ResetPassDefaults} from './reset-passes.tsx';
import {FirstHint,FirstOrphans} from './account-first.tsx';
import {quotaControlKey} from './quota-control-query.ts';
import {WindowOpenSection} from './window-open.tsx';
import {connectionFamilies,connectionFamilyId,splitFamilies,tileColumns,tileTarget,type ConnectionFamily} from './model-connection-families.ts';
import {accountKind,connectRoute,optionUsable,providerAccountOptions,type AccountKindId} from './provider-account-kinds.ts';
import {AccountsTable,connectionKind,connectionProblems,type ConnectionAction} from './provider-accounts-table.tsx';
import {ProviderLogo} from './provider-logos.tsx';
import {antigravitySharedQuotaFamilies,antigravitySharedQuotaLabel,antigravitySharedWindows} from '@agent-os/contracts/antigravity-gemini';
import {ProviderSharedQuota,QuotaFill,tightestQuota} from './provider-quota.tsx';
import {useUsageReading} from './provider-token-usage.tsx';
import {ProviderReportDisclosure} from './provider-report-disclosure.tsx';
import {GeminiBillingPanel} from './gemini-billing-panel.tsx';
import {OpenAiBillingPanel} from './openai-billing-panel.tsx';
import {AnthropicBillingPanel} from './anthropic-billing-panel.tsx';
import {OllamaCloudReportingPanel} from './ollama-cloud-reporting-panel.tsx';
import {OllamaConnections} from './ollama-connect.tsx';
import './model-connections.css';

export interface ConnectionPlan {name:string;known:boolean;detail?:string;accountId?:string;email?:string;organization?:string}
export interface ConnectionAccount {state:'ok'|'rejected'|'expired'|'unreachable';checkedAt:string;organizationId?:string;usage?:QuotaUsage}
export {connectionProblems,verificationLabel};
export type ModelSpec=NonNullable<AgentProfile['modelSpec']>;
/** Something Control left out of a connection instead of failing the list: an unreadable file, a model row that does not fit. */
export interface ConnectionIssue {code:string;message:string;modelId?:string}
/** Set while a recent request found the connection (or `models` on it) broken: runs use other accounts or models until `until`. */
export interface ConnectionHealth {state:'quarantined'|'reauthentication_required';code:string;reason:string;since:string;until?:string;models?:string[]}
export interface ModelConnection {modelAccess?:Record<string,ModelAccess>;antigravityUsage?:{available:boolean;lines:string[];reason?:string;checkedAt:string};id:string;providerId:string;label:string;methodId:string;status:'configured'|'disconnected';verification:'unverified'|'discovered'|'inference_succeeded';createdAt:string;verifiedAt?:string;plan?:ConnectionPlan;account?:ConnectionAccount;/** The SecretRef kind the stored key points to (env/file/keychain/op); absent for a literal key. */secretRef?:string;models:ModelSpec[];health?:ConnectionHealth;issues?:ConnectionIssue[];/** The last request that worked and the last that failed (any failure, quota and billing too); in memory since Control started. */activity?:{lastOkAt?:string;lastFailure?:{at:string;code:string;reason:string}};/** The last quota reading failed for a passing reason; the reading shown is the last good one and is read again later. */quotaDelay?:{at:string;reason:string}}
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
/** The providers' own usage and billing reports, asked for by hand; apart from what AgentOS recorded. */
function ProviderReports({familyId}:{familyId:string}){
 if(familyId==='google')return <ProviderReportDisclosure title="Gemini BigQuery 비용 보고"><GeminiBillingPanel/></ProviderReportDisclosure>;
 if(familyId==='openai')return <ProviderReportDisclosure title="OpenAI 조직·프로젝트 사용량 보고"><OpenAiBillingPanel/></ProviderReportDisclosure>;
 if(familyId==='anthropic')return <ProviderReportDisclosure title="Anthropic 조직 사용량·비용 보고"><AnthropicBillingPanel/></ProviderReportDisclosure>;
 if(familyId==='ollama'||familyId==='ollama-cloud')return <ProviderReportDisclosure title="Ollama Cloud 사용량·크레딧"><OllamaCloudReportingPanel/></ProviderReportDisclosure>;
 return null;
}
type Family=ConnectionFamily<Provider,ModelConnection>;
/** Arrow keys, Home and End over a grid of tiles: moves the focus by the columns laid out now and returns the new tile's index. */
function moveFocus(event:KeyboardEvent<HTMLButtonElement>,index:number):number|undefined{
 const tiles=[...event.currentTarget.parentElement!.children] as HTMLButtonElement[],target=tileTarget(event.key,index,tiles.length,tileColumns(tiles));
 if(target==null)return undefined;
 event.preventDefault();tiles[target]!.focus();
 return target;
}
const badgeOrder:readonly ConnectionBadge[]=['auth','error','quota','model','unknown','ok','off'];
/** A registered provider: accounts, the state that needs attention most, and the least quota left. */
function TileFacts({id,family,providers}:{id:string;family:Family;providers:readonly Provider[]|undefined}){
 if(!family.connections.length)return <span className="provider-tile-facts" id={id}>{antigravitySharedQuotaLabel}</span>;
 const kinds=family.connections.map(connection=>connectionKind(connection,providers)),badges=family.connections.map((connection,index)=>connectionBadge(connection,kinds[index]));
 const worst=badgeOrder.find(badge=>badges.includes(badge))??'unknown',same=badges.filter(badge=>badge===worst).length,quota=tightestQuota(family.connections,Date.now());
 return <span className="provider-tile-facts" id={id}>
  <span className="provider-tile-line"><span>계정 {family.connections.length}개</span><span><StateBadge badge={worst}/>{same<badges.length&&<small> {same}/{badges.length}</small>}</span></span>
  {quota?<><span className="provider-tile-line"><small>{quota.name}</small><strong>{quota.left}% 남음</strong></span><QuotaFill left={quota.left}/></>
   :<small>{kinds.every(kind=>kind==='local')?'로컬 · 한도 없음':'남은 한도 알 수 없음'}</small>}
 </span>;
}
function RegisteredTiles({families,selected,prefix,providers,onSelect}:{families:readonly Family[];selected:string|undefined;prefix:string;providers:readonly Provider[]|undefined;onSelect:(id:string)=>void}){
 return <div className="provider-tiles" role="tablist" aria-label="등록된 프로바이더">{families.map((family,index)=>{
  const active=family.id===selected,id=prefix+'-'+family.id;
  return <button key={family.id} type="button" role="tab" className="provider-tile" id={id+'-tab'} aria-controls={id+'-panel'} aria-label={`${family.label}, 등록된 계정 ${family.connections.length}개`} aria-describedby={id+'-facts'} aria-selected={active} tabIndex={active?0:-1} onClick={()=>onSelect(family.id)} onKeyDown={event=>{const target=moveFocus(event,index);if(target!=null)onSelect(families[target]!.id);}}>
   <span className="provider-tile-head"><ProviderLogo id={family.id} label={family.label}/><strong>{family.label}</strong></span>
   <TileFacts id={id+'-facts'} family={family} providers={providers}/>
  </button>;
 })}</div>;
}
const routeWords=(family:Family)=>[...new Set(family.providers.flatMap(provider=>connectRoute(provider)==='advanced'?['고급 설정']:providerAccountOptions(provider).filter(optionUsable).map(option=>accountKind(option.kind).label)))].join(' · ');
/** 프로바이더 추가: every provider AgentOS can connect that has no account yet, by name. */
function AddTiles({families,value,pending,onChoose}:{families:readonly Family[];value:string|undefined;pending:boolean;onChoose:(id:string)=>void}){
 const [search,setSearch]=useState(''),[focused,setFocused]=useState<string>();
 const needle=search.trim().toLowerCase();
 const shown=families.filter(family=>!needle||[family.id,family.label,...family.providers.flatMap(provider=>[provider.id,provider.label])].some(text=>text.toLowerCase().includes(needle)));
 const entry=shown.find(family=>family.id===focused)??shown.find(family=>family.id===value)??shown[0];
 return <>
  <label className="provider-search">프로바이더 검색<input type="search" value={search} placeholder="이름으로 찾기 (예: OpenRouter, Ollama)" onChange={event=>setSearch(event.target.value)}/></label>
  {shown.length?<div className="provider-tiles is-add" role="group" aria-label="추가할 프로바이더">{shown.map((family,index)=><button key={family.id} type="button" className="provider-tile" aria-pressed={family.id===value} aria-label={family.label+' 추가'} title={family.label} tabIndex={family===entry?0:-1} onFocus={()=>setFocused(family.id)} onClick={()=>onChoose(family.id)} onKeyDown={event=>void moveFocus(event,index)}>
   <span className="provider-tile-head"><ProviderLogo id={family.id} label={family.label}/><strong>{family.label}</strong></span><small>{routeWords(family)}</small>
  </button>)}</div>:<p className="muted" role="status">{pending?'프로바이더 확인 중…':needle?'"'+search.trim()+'"에 맞는 프로바이더가 없습니다.':'더 추가할 프로바이더가 없습니다.'}</p>}
 </>;
}

const modeKinds=new Map<string,AccountKindId>([['api','api_key'],['subscription','subscription'],['local','local']]);
export function ModelConnectionsSettings() {
 const cache=useQueryClient();const catalog=useQuery({queryKey:['model-providers'],queryFn:()=>api<{version:string;items:Provider[]}>('/api/model-providers')});
 // Control checks stored Claude tokens in the background after the first list; look again a few times until it has answered.
 const connections=useQuery({queryKey:['model-connections'],queryFn:()=>api<{items:ModelConnection[]}>('/api/model-connections'),refetchInterval:query=>{
  const items=query.state.data?.items??[];
  if(query.state.dataUpdateCount<6&&items.some(item=>item.status==='configured'&&item.providerId==='anthropic'&&!item.account))return 2000;
  // Only re-read the saved snapshot; Control's leader owns the actual CLI refresh.
  return items.some(item=>item.status==='configured'&&item.providerId==='antigravity-cli')?60_000:false;
 }});
 const day=useUsageReading('24h'),week=useUsageReading('7d');
 const flowPanel=useRef<HTMLDivElement>(null),advancedPanel=useRef<HTMLDetailsElement>(null),addPanel=useRef<HTMLHeadingElement>(null);
 const [flowSecret,setFlowSecret]=useState<string>(),[flowId,setFlowId]=useState(''),[flowPending,setFlowPending]=useState(false),[requestBusy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [params]=useSearchParams(),tabPrefix=useId();
 const [addRequest,setAddRequest]=useState<AddRequest>(),[selected,setSelected]=useState<string>(),[adding,setAdding]=useState<string>();
 // A provider's panel stays mounted once opened: a check result or an open row is still there when the owner comes back to it.
 const [visited,setVisited]=useState<ReadonlySet<string>>(()=>new Set());
 const requestedProvider=params.get('provider')??undefined,requestedMode=params.get('mode')??'',initialKind=modeKinds.get(requestedMode);
 const families=useMemo(()=>connectionFamilies(catalog.data?.items??[],connections.data?.items??[]),[catalog.data,connections.data]);
 const sharedUsage=connections.data?.items.find(item=>item.status==='configured'&&item.providerId==='antigravity-cli')?.antigravityUsage;
 const hasShared=antigravitySharedWindows(sharedUsage).length>0;
 const {registered,addable}=useMemo(()=>{
  const lists=splitFamilies(families);
  if(!hasShared)return lists;
  for(const {key,name} of antigravitySharedQuotaFamilies){
   if(!lists.registered.some(family=>family.id===key))lists.registered.push(families.find(family=>family.id===key)??{id:key,label:name,providers:[],connections:[]});
  }
  // Keep empty providers in the add picker as well: the shared quota is not a connection.
  return lists;
 },[families,hasShared]);
 const supported=useMemo(()=>catalog.data?.items.filter(connectRoute),[catalog.data]);
 const configured=useMemo(()=>(connections.data?.items??[]).filter(item=>item.status==='configured'),[connections.data]);
 const requested=requestedProvider?families.find(family=>family.id===connectionFamilyId(requestedProvider)):undefined;
 const ready=catalog.isSuccess&&connections.isSuccess;
 // The add panel is kept by family, not by "registered or not": the provider moves to the top as soon as its account is saved, while
 // the wizard still has the connection test and the default model to go.
 useEffect(()=>{if(!ready||!requested)return;setSelected(requested.id);if(initialKind||!requested.connections.length)setAdding(requested.id);},[ready,requestedProvider,requestedMode]);
 // Without any account the whole wizard opens, and stays until the owner picks a provider.
 const firstTime=useRef(false);
 if(ready&&!configured.length&&!requested&&!flowPending)firstTime.current=true;
 const generalAdd=firstTime.current&&!adding&&!registered.some(family=>family.id===selected);
 const active=registered.find(family=>family.id===selected)??registered.find(family=>family.id===adding)??registered[0];
 const addFamily=families.find(family=>family.id===adding);
 useEffect(()=>{const id=active?.id;if(id)setVisited(current=>current.has(id)?current:new Set(current).add(id));},[active?.id]);
 // 먼저 쓰기 and 미리 열기 are about these accounts and their quota: read again when an account comes or goes (run() does after an action).
 const accountIds=configured.map(item=>item.id).sort().join(' ');
 useEffect(()=>{if(accountIds)void cache.invalidateQueries({queryKey:quotaControlKey});},[cache,accountIds]);
 useEffect(()=>{if(flowId)requestAnimationFrame(()=>flowPanel.current?.scrollIntoView({behavior:'smooth',block:'nearest'}));},[flowId]);
 const busy=requestBusy||flowPending;
 async function run(operation:()=>Promise<unknown>){setBusy(true);setError('');setNotice('');try{await operation();await cache.invalidateQueries({queryKey:['model-connections']});void cache.invalidateQueries({queryKey:quotaControlKey});}catch(reason){setError(reason instanceof Error?reason.message:'프로바이더 연결 실패');}finally{setBusy(false);}}
 async function startFlow(request:ConnectRequest){
  if(busy)return;
  await run(async()=>{const result=await api<{flowId:string}>('/api/model-connections',{providerId:request.providerId,methodId:request.methodId,...(request.name?{name:request.name}:{}),config:request.config});setFlowSecret(request.secret);setFlowPending(true);setFlowId(result.flowId);});
 }
 async function connectionAction(connection:ModelConnection,action:ConnectionAction){if(busy)return;await run(async()=>{const result=await api<{flowId?:string}>('/api/model-connections/'+connection.id+'/'+action,action==='connect'?{providerId:connection.providerId,methodId:connection.methodId}:{});if(result.flowId){setFlowPending(true);setFlowId(result.flowId);}else if(action==='discover')setNotice('모델 목록을 갱신했습니다.');else if(action==='disconnect')setNotice('연결을 해제했습니다.');});}
 const flowDone=()=>{setFlowPending(false);setFlowSecret(undefined);void cache.invalidateQueries({queryKey:['model-connections']});};
 async function checkConnection(connection:ModelConnection,inference:boolean):Promise<ConnectionCheckResult|undefined>{
  if(busy)return undefined;
  let result:ConnectionCheckResult|undefined;
  await run(async()=>{result=await api<ConnectionCheckResult>('/api/model-connections/'+connection.id+'/check',{inference});});
  return result;
 }
 function openAdd(familyId:string,request?:Omit<AddRequest,'nonce'>){
  setAdding(familyId);setAddRequest(current=>request?{...request,nonce:(current?.nonce??0)+1}:undefined);
  requestAnimationFrame(()=>{addPanel.current?.focus({preventScroll:true});addPanel.current?.scrollIntoView({behavior:'smooth',block:'start'});});
 }
 const openAdvanced=()=>{if(advancedPanel.current){advancedPanel.current.open=true;requestAnimationFrame(()=>document.getElementById('credential-import')?.scrollIntoView({behavior:'smooth'}));}};
 const actions={busy,onAction:(target:ModelConnection,action:ConnectionAction)=>void connectionAction(target,action),onRename:(target:ModelConnection,name:string)=>run(()=>api('/api/model-connections/'+target.id+'/rename',{name})),onImport:openAdvanced,onNotice:setNotice,onAddSubscription:(providerId:string)=>openAdd(connectionFamilyId(providerId),{providerId,kind:'subscription'}),onCheck:checkConnection,onModelAccess:(target:ModelConnection,modelId:string)=>run(async()=>{const result=await api<{message:string}>('/api/model-connections/'+target.id+'/model-access',{modelId});setNotice(result.message);void cache.invalidateQueries({queryKey:['native-agent','connections']});})};
 const ollamaPanel=(family:Family)=>(family.id==='ollama'||family.id==='ollama-cloud')&&<OllamaConnections initialKind={family.id==='ollama-cloud'?'cloud':'local'} connections={family.connections} disabled={busy} onChanged={()=>void cache.invalidateQueries({queryKey:['model-connections']})} onNotice={setNotice}/>;
 const addProvider=addFamily&&(addFamily.providers.find(provider=>provider.id===requestedProvider)??addFamily.providers.find(provider=>provider.id===addFamily.id)??addFamily.providers[0]);
 return <section id="model-connections" className="providers" aria-labelledby="connections-heading">
  <h2 id="connections-heading">AI 프로바이더</h2>
  <p className="muted">연결한 계정의 상태·남은 한도·사용량을 보고, 아래에서 프로바이더를 추가합니다. 터미널에서는 <code>agentos connect</code>, 전체 점검은 <code>agentos connect --check</code>.</p>
  <ErrorNotice error={error||catalog.error||connections.error}/>{notice&&<p role="status" className="provider-notice">{notice}</p>}
  <h3>등록된 프로바이더</h3>
  {registered.length?<RegisteredTiles families={registered} selected={active?.id} prefix={tabPrefix} providers={catalog.data?.items} onSelect={setSelected}/>
   :<p className="muted provider-empty" role="status">{connections.isPending?'연결 확인 중…':connections.isError?'연결 목록을 읽지 못했습니다.':'아직 연결한 프로바이더가 없습니다.'}</p>}
  {connections.isSuccess&&<FirstOrphans connectionIds={configured.map(item=>item.id)}/>}
  {registered.map(family=>{
   const shown=family===active,id=tabPrefix+'-'+family.id;
   return <section key={family.id} className="provider-panel" role="tabpanel" id={id+'-panel'} aria-labelledby={id+'-tab'} tabIndex={0} hidden={!shown}>
    {(shown||visited.has(family.id))&&<>
     <div className="provider-panel-head"><h4>{family.label} 계정</h4>{family.providers.length>0&&<button type="button" className="secondary" disabled={busy} onClick={()=>openAdd(family.id)}>계정 추가</button>}</div>
     {family.connections.length>0&&<AccountsTable label={family.label} connections={family.connections} providers={catalog.data?.items} day={day} week={week} {...actions}/>}
     {hasShared&&antigravitySharedQuotaFamilies.some(({key})=>key===family.id)&&<ProviderSharedQuota usage={sharedUsage}/>}
     <FirstHint connectionIds={family.connections.map(item=>item.id)}/>
     {shown&&<ProviderReports familyId={family.id}/>}
     {shown&&ollamaPanel(family)}
    </>}
   </section>;
  })}
  {flowId&&<div ref={flowPanel}><ConnectionFlow key={flowId} id={flowId} initialSecret={flowSecret} onComplete={flowDone}/></div>}
  <WindowOpenSection/>
  <ResetPassDefaults disabled={busy}/>
  <section className="provider-add-section" aria-labelledby={tabPrefix+'-add'}>
   <h3 id={tabPrefix+'-add'}>프로바이더 추가</h3>
   {generalAdd&&<AddProviderFlow providers={supported} disabled={busy} initialKind={initialKind} onNotice={setNotice}/>}
   {addFamily&&addProvider&&<div className="provider-add-panel" role="region" aria-label={addFamily.label+' 계정 추가'}>
    <div className="provider-panel-head"><h4 ref={addPanel} tabIndex={-1}>{addFamily.label} 계정 추가</h4><button type="button" className="secondary" onClick={()=>{setAdding(undefined);setAddRequest(undefined);}}>닫기</button></div>
    {connectRoute(addProvider)==='advanced'?<><p className="muted">환경 변수·서비스 계정·endpoint가 필요한 프로바이더라 고급 양식으로 연결합니다. 비밀값은 저장 후 다시 표시하지 않습니다.</p><ProviderConnectForm key={addProvider.id} providers={[addProvider]} initialProviderId={addProvider.id} advanced busy={busy} starting={requestBusy} onStart={startFlow}/></>
     :<AddProviderFlow key={addFamily.id} providers={addFamily.providers} disabled={busy} initialProviderId={addProvider.id} initialKind={requested===addFamily?initialKind:undefined} request={addRequest?.providerId&&connectionFamilyId(addRequest.providerId)===addFamily.id?addRequest:undefined} onNotice={setNotice}/>}
    {!addFamily.connections.length&&ollamaPanel(addFamily)}
    {!addFamily.connections.length&&<ProviderReports familyId={addFamily.id}/>}
   </div>}
   <AddTiles families={addable} value={adding} pending={!ready&&!catalog.isError&&!connections.isError} onChoose={openAdd}/>
  </section>
  <details ref={advancedPanel} className="provider-advanced"><summary>고급: 클라우드·로컬 프로바이더, 인증 파일 가져오기</summary>
   <h3>클라우드 · 로컬 프로바이더</h3>
   <p className="muted">Bedrock, Vertex, custom처럼 환경 변수·서비스 계정·endpoint가 필요한 프로바이더입니다. Ollama·LM Studio 같은 로컬 서버는 위의 프로바이더 추가가 더 간단합니다. 비밀값은 저장 후 다시 표시하지 않습니다.</p>
   <ProviderConnectForm providers={supported} advanced busy={busy} starting={requestBusy} onStart={startFlow}/>
   <CredentialImportForm providers={supported??[]} connections={configured} disabled={busy} onBusy={setBusy}/>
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
