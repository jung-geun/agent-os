/**
 * "프로바이더 추가": pick a provider, pick one of the account kinds it offers (구독 로그인 / API 키 / CLI 실행 / 로컬, with the kinds its
 * terms rule out shown disabled), enter the credentials, test the connection, save. Every run adds one more account, so a provider
 * can hold several.
 *
 * 구조 참고: OmniRoute (MIT) — https://github.com/diegosouzapw/OmniRoute
 * (Providers → Add Provider → 선택 → 인증 정보 → Test Connection 흐름, 온보딩 마법사의 단계 표시, Qoder 전송 방식별 기능 표,
 * `tos: avoid` 위험 표시). 용어·구성·흐름만 참고했고 코드는 가져오지 않았습니다.
 */
import {useEffect,useMemo,useState,type ComponentType,type FormEvent} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import {ErrorNotice} from './agent-ui.tsx';
import {CliAgentConnect} from './cli-agent-connect.tsx';
import {ClaudeSignIn,ConnectionFlow,SecureLink,withCode,type Flow,type Provider} from './provider-connect-parts.tsx';
import {apiKeyRouteFor,planAccountNote,planAvailability,subscriptionPlans} from './subscription-plans.ts';
import {SecretInput} from './secret-input.tsx';
import {accountKind,availabilityLabels,capabilityLabels,capabilityOrder,cliEngines,defaultOption,featuredProviderIds,localEndpointPresets,providerAccountOptions,providerListed,providerTitle,supportLabels,type AccountKindId,type Capabilities,type CliEngineId,type ProviderAccountOption} from './provider-account-kinds.ts';

export interface CliConnectProps {engine:CliEngineId}
/**
 * Stand-in for the CLI 실행 kind until task 8-A's component exists.
 * `CliConnect` is the CLI-run connection panel from ./cli-agent-connect.tsx (CliRunSlot stays as a static fallback).
 */
export function CliRunSlot({engine}:CliConnectProps){
 const info=cliEngines[engine];
 return <div className="provider-cli-slot" data-cli-engine={engine} role="group" aria-label={info.connectLabel}>
  <p><strong>{info.connectLabel}</strong> <span className="provider-kind-mark" data-mark="placeholder">준비 중</span></p>
  <p className="muted">이 Mac에 설치된 {info.label}에 로그인해 두면, AgentOS가 그 CLI를 실행해 구독으로 답을 받습니다. 연결 기능은 별도로 만들고 있습니다.</p>
  <button type="button" disabled>{info.connectLabel}</button>
 </div>;
}
/** The one place the CLI connect component is plugged in (props: {engine}). */
export const CliConnect:ComponentType<CliConnectProps>=({engine})=><div className="provider-cli-slot is-live" data-cli-engine={engine} role="group" aria-label={cliEngines[engine].connectLabel}><CliAgentConnect engine={engine}/></div>;

interface ConnectRequest {providerId:string;methodId:string;name?:string;config:Record<string,unknown>;secret?:string}
type Phase='form'|'auth'|'test'|'save'|'done';
const steps=['프로바이더','계정 종류','인증 정보','연결 테스트','저장'] as const;

export function CapabilityTable({capabilities,caption}:{capabilities:Capabilities;caption:string}){
 return <table className="provider-caps"><caption>{caption}</caption>
  <thead><tr><th scope="col">기능</th><th scope="col">지원</th><th scope="col">설명</th></tr></thead>
  <tbody>{capabilityOrder.map(id=>{const item=capabilities[id];return <tr key={id}><th scope="row">{capabilityLabels[id]}</th><td data-support={item.support}>{supportLabels[item.support]}</td><td>{item.note}</td></tr>;})}</tbody>
 </table>;
}

function ProviderPicker({providers,value,disabled,onChange}:{providers:Provider[]|undefined;value:string;disabled:boolean;onChange:(id:string)=>void}){
 const [search,setSearch]=useState('');
 const listed=useMemo(()=>(providers??[]).filter(item=>item.chat&&providerListed(item)),[providers]);
 const rank=(id:string)=>{const index=featuredProviderIds.indexOf(id);return index<0?featuredProviderIds.length:index;};
 const featured=featuredProviderIds.flatMap(id=>listed.filter(item=>item.id===id));
 const needle=search.trim().toLowerCase();
 const matches=listed.filter(item=>!needle||[item.id,item.label,providerTitle(item)].some(text=>text.toLowerCase().includes(needle))).sort((a,b)=>rank(a.id)-rank(b.id)||providerTitle(a).localeCompare(providerTitle(b)));
 const selected=listed.find(item=>item.id===value);
 return <div className="provider-picker">
  {Boolean(featured.length)&&<div className="model-tabs provider-chips" role="group" aria-label="자주 쓰는 프로바이더">{featured.map(item=><button key={item.id} type="button" aria-pressed={item.id===value} disabled={disabled} onClick={()=>onChange(item.id)}>{providerTitle(item)}</button>)}</div>}
  <div className="model-grid">
   <label>프로바이더 찾기<input type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="이름으로 찾기 (예: OpenRouter, Ollama)" disabled={disabled}/></label>
   <label>프로바이더 선택<select value={value} disabled={disabled||!providers} onChange={event=>onChange(event.target.value)}>
    <option value="">{providers?`프로바이더 선택 (${matches.length})`:'불러오는 중…'}</option>
    {selected&&!matches.includes(selected)&&<option value={selected.id}>{providerTitle(selected)}</option>}
    {matches.map(item=><option key={item.id} value={item.id}>{providerTitle(item)}</option>)}
   </select></label>
  </div>
 </div>;
}

function KindTabs({options,value,disabled,onChange}:{options:readonly ProviderAccountOption[];value:AccountKindId|undefined;disabled:boolean;onChange:(kind:AccountKindId)=>void}){
 const off=options.filter(item=>item.state==='tos_blocked'||item.state==='unsupported');
 return <>
  <div className="model-tabs provider-kind-tabs" role="tablist" aria-label="계정 종류">{options.map(item=>{
   const usable=item.state==='available'||item.state==='placeholder';
   const mark=item.tos==='avoid'?'약관 위험':item.state==='placeholder'?'준비 중':item.state==='unsupported'?'지원 안 함':'';
   return <button key={item.kind} type="button" role="tab" id={'provider-kind-'+item.kind} aria-selected={item.kind===value} aria-controls="provider-kind-panel" data-state={item.state} disabled={disabled||!usable} title={item.reason} onClick={()=>onChange(item.kind)}>
    {accountKind(item.kind).label}{mark&&<span className="provider-kind-mark" data-mark={item.tos==='avoid'?'tos':item.state}>{mark}</span>}
   </button>;
  })}</div>
  {Boolean(off.length)&&<ul className="provider-kind-off" aria-label="쓸 수 없는 계정 종류">{off.map(item=><li key={item.kind}><strong>{accountKind(item.kind).label}</strong> {item.reason}{item.tos==='avoid'&&<small>약관 위험 종류는 연결할 수 없고 자동 라우팅에서도 제외됩니다.</small>}</li>)}</ul>}
 </>;
}

function SubscriptionLogin({provider,option,busy,onStart,onClaude}:{provider:Provider;option:ProviderAccountOption;busy:boolean;onStart:(request:ConnectRequest)=>void;onClaude:(label:string,id:string)=>void}){
 const plan=subscriptionPlans.find(item=>item.providerId===provider.id);
 if(!plan)return <div className="model-plan-logins">{option.methods.map((method,index)=><div key={method.id}><button type="button" className={index?'secondary':undefined} disabled={busy} onClick={()=>onStart({providerId:provider.id,methodId:method.id,config:{allowPrivateNetwork:false}})}>{method.label}</button><small>공급자 공식 로그인 화면이나 기기 코드 안내가 이어집니다.</small></div>)}</div>;
 const availability=planAvailability(plan,[provider]);
 const logins=availability.logins.map((login,index)=><div key={login.methodId}>
  <button type="button" className={index||availability.browserSignIn?'secondary':undefined} disabled={busy} onClick={()=>onStart({providerId:plan.providerId,methodId:login.methodId,name:login.connectionName??plan.label,config:{allowPrivateNetwork:false}})}>{login.label}</button>
  <small>{withCode(login.hint)}</small>
 </div>);
 return <div className="provider-kind-form">
  <p>{plan.summary}</p>
  {availability.reason?<p role="status" className="muted">{availability.reason}</p>:<div className="model-plan-logins">
   {plan.browserSignIn&&availability.browserSignIn&&<ClaudeSignIn label={plan.browserSignIn.label} hint={plan.browserSignIn.hint} busy={busy} onConnected={onClaude}/>}
   {plan.fallback&&Boolean(logins.length)?<details className="model-plan-fallback"><summary>{plan.fallback.summary}</summary><ol>{plan.fallback.steps.map(step=><li key={step}>{withCode(step)}</li>)}</ol>{logins}</details>:logins}
  </div>}
  <details className="model-plan-steps"><summary>로그인 방법 보기</summary><ol>{plan.steps.map(step=><li key={step}>{withCode(step)}</li>)}</ol><p className="muted">{planAccountNote}</p></details>
 </div>;
}

function ApiKeyLogin({provider,option,busy,onStart}:{provider:Provider;option:ProviderAccountOption;busy:boolean;onStart:(request:ConnectRequest)=>void}){
 const route=apiKeyRouteFor(provider.id);
 const [methodId,setMethodId]=useState(option.methods.length===1?option.methods[0]!.id:''),[key,setKey]=useState(''),[name,setName]=useState('');
 function submit(event:FormEvent){event.preventDefault();if(busy||!methodId||!key)return;const connectionName=name.trim()||route?.connectionName;const secret=key;setKey('');onStart({providerId:provider.id,methodId,...(connectionName?{name:connectionName}:{}),config:{allowPrivateNetwork:false},secret});}
 return <div className="provider-kind-form">
  {route&&<>
   <p className="model-plan-why" role="note"><strong>구독 계정 로그인은 지원하지 않습니다.</strong> {route.why}</p>
   <p>{route.summary}</p>
   <details className="model-plan-steps"><summary>키 만드는 방법 보기</summary><ol>{route.steps.map(step=><li key={step}>{withCode(step)}</li>)}</ol><p><SecureLink url={route.keyUrl} label={route.keyLabel}/></p></details>
  </>}
  <form className="model-form provider-connect" onSubmit={submit} autoComplete="off">
   <div className="model-grid">
    {option.methods.length>1&&<label>키 종류<select required value={methodId} disabled={busy} onChange={event=>setMethodId(event.target.value)}><option value="">키 종류 선택</option>{option.methods.map(method=><option key={method.id} value={method.id}>{method.label}</option>)}</select></label>}
    <div className="secret-field"><label htmlFor={'api-key-'+provider.id}>API 키</label><SecretInput id={'api-key-'+provider.id} label="API 키" value={key} required disabled={busy} onChange={setKey}/><small>{route?route.keyHint+' ':''}한 번만 전송하고 다시 표시하지 않습니다. 참조를 고르면 키 대신 참조만 저장합니다.</small></div>
    <label>연결 이름 (선택)<input value={name} maxLength={200} disabled={busy} placeholder={route?.connectionName??providerTitle(provider)+' API 키'} onChange={event=>setName(event.target.value)}/><small>같은 프로바이더에 키를 여러 개 연결할 때 구분하는 이름입니다.</small></label>
   </div>
   <button type="submit" disabled={busy||!methodId||!key}>API 키로 연결</button>
  </form>
 </div>;
}

function LocalEndpointForm({provider,option,busy,onStart}:{provider:Provider;option:ProviderAccountOption;busy:boolean;onStart:(request:ConnectRequest)=>void}){
 const preset=localEndpointPresets[provider.id];
 const [baseUrl,setBaseUrl]=useState(preset?.baseUrl??''),[name,setName]=useState(''),[allowPrivate,setAllowPrivate]=useState(true),[error,setError]=useState('');
 function submit(event:FormEvent){
  event.preventDefault();if(busy)return;setError('');
  let url:URL;try{url=new URL(baseUrl.trim());}catch{setError('http:// 또는 https:// 로 시작하는 주소를 입력하세요.');return;}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password){setError('계정 정보가 없는 http(s) 주소만 쓸 수 있습니다.');return;}
  const method=option.methods[0];if(!method)return;
  onStart({providerId:provider.id,methodId:method.id,name:name.trim()||providerTitle(provider)+' (로컬)',config:{providerConfig:{baseUrl:url.href.replace(/\/$/,''),models:[]},allowPrivateNetwork:allowPrivate}});
 }
 return <form className="model-form provider-connect provider-kind-form" onSubmit={submit} autoComplete="off">
  <ErrorNotice error={error}/>
  <div className="model-grid">
   <label>서버 주소 (OpenAI 호환 base URL)<input type="url" value={baseUrl} required disabled={busy} spellCheck={false} placeholder="http://127.0.0.1:11434" onChange={event=>setBaseUrl(event.target.value)}/>{preset&&<small>{preset.hint}</small>}</label>
   <label>연결 이름 (선택)<input value={name} maxLength={200} disabled={busy} placeholder={providerTitle(provider)+' (로컬)'} onChange={event=>setName(event.target.value)}/></label>
  </div>
  <label className="model-check"><input type="checkbox" checked={allowPrivate} disabled={busy} onChange={event=>setAllowPrivate(event.target.checked)}/>이 주소의 로컬 / 사설망 접근 허용 (이 Mac이나 내 네트워크의 서버면 켜 두세요)</label>
  <button type="submit" disabled={busy||!baseUrl.trim()}>로컬 서버 연결</button>
  <p className="muted">인증 없이 연결합니다. 모델 목록은 다음 단계의 연결 테스트에서 서버에 물어 확인합니다. MLX 같은 다른 OpenAI 호환 서버는 아래 고급 설정의 custom 프로바이더로 연결하세요.</p>
 </form>;
}

function ConnectionTest({connection,busy,onBusy,onPassed,onRemoved}:{connection:{id:string;label:string};busy:boolean;onBusy:(value:boolean)=>void;onPassed:()=>void;onRemoved:()=>void}){
 const [result,setResult]=useState<{ok:true;models:number}|{ok:false;error:string}>();
 async function test(){onBusy(true);setResult(undefined);try{const answer=await api<{items:unknown[]}>('/api/model-connections/'+connection.id+'/discover',{});setResult({ok:true,models:answer.items.length});}catch(reason){setResult({ok:false,error:reason instanceof Error?reason.message:'연결 테스트에 실패했습니다.'});}finally{onBusy(false);}}
 async function remove(){onBusy(true);try{await api('/api/model-connections/'+connection.id+'/disconnect',{});onRemoved();}catch(reason){setResult({ok:false,error:reason instanceof Error?reason.message:'연결을 해제하지 못했습니다.'});}finally{onBusy(false);}}
 return <div className="provider-test" role="group" aria-label="연결 테스트">
  <p>공급자가 인증을 받아들여 <strong>{connection.label}</strong> 연결이 만들어졌습니다. 모델 목록을 물어 실제로 쓸 수 있는지 확인하세요. 추론은 실행하지 않습니다.</p>
  {result&&(result.ok?<p role="status">연결 테스트 통과: 모델 {result.models}개를 확인했습니다.</p>:<ErrorNotice error={'연결 테스트 실패: '+result.error}/>)}
  <div className="agent-inline">
   <button type="button" disabled={busy} onClick={()=>void test()}>{result?'다시 테스트':'연결 테스트'}</button>
   <button type="button" className="secondary" disabled={busy} onClick={onPassed}>{result?.ok?'다음: 저장':'테스트 없이 저장'}</button>
   {result&&!result.ok&&<button type="button" className="secondary" disabled={busy} onClick={()=>void remove()}>이 연결 해제</button>}
  </div>
 </div>;
}

function SaveStep({connection,busy,onBusy,onSaved}:{connection:{id:string;label:string};busy:boolean;onBusy:(value:boolean)=>void;onSaved:(label:string)=>void}){
 const [name,setName]=useState(connection.label),[error,setError]=useState('');
 async function submit(event:FormEvent){
  event.preventDefault();const next=name.trim();if(!next||busy)return;setError('');
  if(next===connection.label){onSaved(next);return;}
  onBusy(true);try{await api('/api/model-connections/'+connection.id+'/rename',{name:next});onSaved(next);}catch(reason){setError(reason instanceof Error?reason.message:'이름을 저장하지 못했습니다.');}finally{onBusy(false);}
 }
 return <form className="model-form provider-save" onSubmit={event=>void submit(event)}>
  <ErrorNotice error={error}/>
  <label>연결 이름<input value={name} required maxLength={200} disabled={busy} onChange={event=>setName(event.target.value)}/><small>연결된 계정 목록과 에이전트 모델 선택에 이 이름으로 표시됩니다.</small></label>
  <button type="submit" disabled={busy||!name.trim()}>저장</button>
 </form>;
}

function Steps({current,done}:{current:number;done:boolean}){
 return <ol className="provider-steps" aria-label="진행 단계">{steps.map((step,index)=><li key={step} data-step={done||index<current?'done':index===current?'current':'next'} aria-current={!done&&index===current?'step':undefined}>{step}</li>)}</ol>;
}

export function AddProviderFlow({providers,disabled,initialProviderId,initialKind,onNotice}:{providers:Provider[]|undefined;disabled:boolean;initialProviderId?:string;initialKind?:AccountKindId;onNotice:(text:string)=>void}){
 const cache=useQueryClient();
 const [providerId,setProviderId]=useState(''),[kind,setKind]=useState<AccountKindId>(),[phase,setPhase]=useState<Phase>('form'),[flowId,setFlowId]=useState(''),[secret,setSecret]=useState<string>(),[flowFailed,setFlowFailed]=useState(false);
 const [created,setCreated]=useState<{id:string;label:string}>(),[working,setWorking]=useState(false),[error,setError]=useState(''),[round,setRound]=useState(0);
 const provider=providers?.find(item=>item.id===providerId);
 const options=useMemo(()=>provider?providerAccountOptions(provider):[],[provider]);
 const option=options.find(item=>item.kind===kind);
 const busy=disabled||working;
 function choose(id:string,preferred?:AccountKindId){
  const next=providers?.find(item=>item.id===id);setProviderId(id);setError('');
  const list=next?providerAccountOptions(next):[];
  const wanted=list.find(item=>item.kind===preferred&&(item.state==='available'||item.state==='placeholder'));
  setKind((wanted??defaultOption(list))?.kind);
 }
 // Opened with ?provider=…&mode=api (a link from elsewhere): start on that provider and kind.
 useEffect(()=>{if(initialProviderId&&!providerId&&providers?.some(item=>item.id===initialProviderId))choose(initialProviderId,initialKind);},[providers,initialProviderId]);
 function restart(keepProvider:boolean){setPhase('form');setFlowId('');setSecret(undefined);setFlowFailed(false);setCreated(undefined);setError('');setRound(value=>value+1);if(!keepProvider){setProviderId('');setKind(undefined);}}
 async function start(request:ConnectRequest){
  if(busy)return;setWorking(true);setError('');
  try{const result=await api<{flowId:string}>('/api/model-connections',{providerId:request.providerId,methodId:request.methodId,...(request.name?{name:request.name}:{}),config:request.config});setSecret(request.secret);setFlowFailed(false);setFlowId(result.flowId);setPhase('auth');}
  catch(reason){setError(reason instanceof Error?reason.message:'연결을 시작하지 못했습니다.');}
  finally{setWorking(false);}
 }
 function flowEnded(flow:Flow){
  setSecret(undefined);
  if(flow.state==='succeeded'&&flow.connectionId){setCreated({id:flow.connectionId,label:flow.connection?.label??providerTitle(provider??{id:providerId,label:providerId})});setFlowId('');setPhase('test');}
  else setFlowFailed(true);
 }
 const connected=(label:string,id:string)=>{setCreated({id,label});setPhase('test');void cache.invalidateQueries({queryKey:['model-connections']});};
 const saved=(label:string)=>{setCreated(current=>current&&{...current,label});setPhase('done');onNotice('연결을 저장했습니다: '+label);void cache.invalidateQueries({queryKey:['model-connections']});};
 const current=!provider?0:phase==='form'||phase==='auth'?2:phase==='test'?3:4;
 const locked=phase!=='form'&&phase!=='done';
 const info=kind?accountKind(kind):undefined;
 return <div className="provider-add" aria-label="프로바이더 추가">
  <Steps current={current} done={phase==='done'}/>
  <ErrorNotice error={error}/>
  <ProviderPicker providers={providers} value={providerId} disabled={busy||locked} onChange={id=>id?choose(id):restart(false)}/>
  {provider&&<>
   <KindTabs options={options} value={kind} disabled={busy||locked} onChange={setKind}/>
   {option&&info&&<section className="provider-kind-panel" id="provider-kind-panel" role="tabpanel" aria-labelledby={'provider-kind-'+option.kind}>
    <div className="provider-kind-head">
     <div className="provider-kind-about"><p>{info.summary}</p><p className="muted">과금: {info.billing} · {availabilityLabels[option.state==='placeholder'?'placeholder':info.availability]}</p>{info.limits&&<p className="muted provider-kind-limits">{info.limits}</p>}</div>
     <div className="provider-kind-caps"><CapabilityTable capabilities={option.capabilities} caption={providerTitle(provider)+' · '+info.label+'로 연결할 때'}/></div>
    </div>
    {phase==='form'&&<div key={round+option.kind}>
     {option.kind==='subscription'&&<SubscriptionLogin provider={provider} option={option} busy={busy} onStart={request=>void start(request)} onClaude={connected}/>}
     {option.kind==='api_key'&&<ApiKeyLogin provider={provider} option={option} busy={busy} onStart={request=>void start(request)}/>}
     {option.kind==='local'&&<LocalEndpointForm provider={provider} option={option} busy={busy} onStart={request=>void start(request)}/>}
     {option.kind==='cli'&&option.cliEngine&&<CliConnect engine={option.cliEngine}/>}
    </div>}
   </section>}
  </>}
  {phase==='auth'&&flowId&&<div className="provider-add-auth"><ConnectionFlow key={flowId} id={flowId} initialSecret={secret} onComplete={flowEnded}/>{flowFailed&&<button type="button" className="secondary" onClick={()=>restart(true)}>인증 정보 다시 입력</button>}</div>}
  {phase==='test'&&created&&<ConnectionTest connection={created} busy={busy} onBusy={setWorking} onPassed={()=>setPhase('save')} onRemoved={()=>{onNotice('연결을 해제했습니다: '+created.label);void cache.invalidateQueries({queryKey:['model-connections']});restart(true);}}/>}
  {phase==='save'&&created&&<SaveStep connection={created} busy={busy} onBusy={setWorking} onSaved={saved}/>}
  {phase==='done'&&created&&<div className="provider-done" role="status"><p><strong>{created.label}</strong> 연결을 저장했습니다. 위의 연결된 계정 목록에 표시됩니다.</p><div className="agent-inline"><button type="button" onClick={()=>restart(true)}>같은 프로바이더에 계정 하나 더 추가</button><button type="button" className="secondary" onClick={()=>restart(false)}>다른 프로바이더 추가</button></div></div>}
 </div>;
}
