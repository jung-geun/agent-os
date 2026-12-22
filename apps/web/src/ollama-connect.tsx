import {useId,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {
 OLLAMA_CLOUD_URL,OLLAMA_LOCAL_URL,isOllamaProvider,normalizeOllamaUrl,ollamaAddressWords,ollamaBillingWords,ollamaFirstCallTimeoutMs,ollamaKindOf,ollamaSize,ollamaTiers,
 type OllamaConnectionStatus,type OllamaKind,type OllamaProbeModel,type OllamaProbeResult,type OllamaTier,
} from '@agent-os/contracts/ollama';
import type {ConnectionCheckResult} from '@agent-os/contracts/model-connection-guide';
import {api,noAutoRetry} from './api.ts';
import {SecretInput} from './secret-input.tsx';
import './ollama-connect.css';

/*
 * 설정 › AI 프로바이더 › Ollama (docs/ollama.md): the two kinds of Ollama connection and what each connected server has.
 *
 *  연결 추가   "Ollama Cloud" (an API key) or "Ollama (로컬/서버)" (an address, default this computer, and an optional Bearer token
 *             for a proxy). "연결 확인" reads the server without storing anything (reachable, version, how many models, or why
 *             not, in words); "연결" stores it. The key or token is sent once and never shown again.
 *  연결된 서버  version, models with context, tool calling, vision and thinking, what each costs, models that left the server, and
 *             the owner's explicit choices: a model in a tier (Ollama models are never an automatic choice), and the local model
 *             AgentOS's small background requests try first (off until chosen).
 * Control answers all of it (apps/control/src/ollama-connections.ts), owner only.
 */
interface Connection {id:string;providerId:string;label:string;status:string}
const message=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const clock=(iso:string)=>new Date(iso).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const tokens=(value:number)=>value>=1000?Math.round(value/1000).toLocaleString('en-US')+'K':String(value);
const statusKey=(id:string)=>['ollama-status',id] as const;
const tierWords:Record<OllamaTier,string>={light:'light',standard:'standard',heavy:'heavy',frontier:'frontier'};

function Capability({label,value}:{label:string;value:boolean|null}){
 return <span className={'ollama-cap '+(value===true?'yes':value===false?'no':'unknown')} title={label+(value===true?' 지원':value===false?' 미지원':' 지원 여부를 서버가 알려 주지 않음')}>{label} {value===true?'✓':value===false?'✗':'?'}</span>;
}
function ModelFacts({model,loaded}:{model:OllamaProbeModel;loaded?:boolean|undefined}){
 const facts=[model.contextWindow?'컨텍스트 '+tokens(model.contextWindow):'컨텍스트 알 수 없음',model.parameterSize,model.quantization,ollamaSize(model.sizeBytes)].filter(Boolean);
 return <>
  <span className="ollama-model-name"><strong>{model.name}</strong>{model.cloud&&<em className="ollama-tag">클라우드 실행</em>}{loaded===true&&<em className="ollama-tag on">메모리에 올라와 있음</em>}</span>
  <small className="ollama-model-facts">{facts.join(' · ')}</small>
  {!model.embeddingOnly&&<span className="ollama-caps"><Capability label="도구" value={model.tools}/><Capability label="비전" value={model.vision}/><Capability label="사고" value={model.thinking}/></span>}
  <small className="ollama-model-cost">{ollamaBillingWords[model.billing]}</small>
  {model.warnings.map(text=><small key={text} className="ollama-warning" role="note">⚠ {text}</small>)}
 </>;
}
/** What a probe found: reachable, version, model count — or why not and what to do. */
export function OllamaProbeView({result}:{result:OllamaProbeResult}){
 return <div className={'ollama-probe '+(result.ok?'ok':'failed')} role="status" data-ollama-probe={result.ok?'ok':result.failure?.code??'failed'}>
  <p><strong>{result.ok?'연결됨':result.reachable?'서버에는 닿았지만 쓸 수 없습니다':'연결 실패'}</strong> · {result.url}{result.version&&<> · Ollama {result.version}</>}{result.reachable&&<> · 모델 {result.modelCount}개</>}{result.ms!==undefined&&<> · {result.ms}ms</>}</p>
  {result.failure&&<p className="ollama-failure"><span>{result.failure.message}</span> <span className="ollama-hint">{result.failure.hint}</span></p>}
  {result.models.length>0&&<ul className="ollama-models compact">{result.models.slice(0,40).map(model=><li key={model.id}><ModelFacts model={model} loaded={result.loaded?.includes(model.id)}/></li>)}</ul>}
  {result.models.length>40&&<small className="muted">외 {result.models.length-40}개</small>}
 </div>;
}

function OllamaCard({connection,disabled,onChanged,onNotice}:{connection:Connection;disabled:boolean;onChanged:()=>void;onNotice:(text:string)=>void}){
 const cache=useQueryClient(),selectId=useId();
 const status=useQuery({queryKey:statusKey(connection.id),queryFn:()=>api<OllamaConnectionStatus&{discoverError?:string}>('/api/model-connections/'+connection.id+'/ollama'),...noAutoRetry});
 const [busy,setBusy]=useState(''),[error,setError]=useState(''),[test,setTest]=useState<{model:string;result?:ConnectionCheckResult}>();
 const kind=ollamaKindOf(connection.providerId)??'local',data=status.data,locked=disabled||!!busy;
 const run=async(what:string,job:()=>Promise<void>)=>{if(busy)return;setBusy(what);setError('');try{await job();}catch(reason){setError(message(reason));}finally{setBusy('');}};
 const refresh=()=>run('refresh',async()=>{
  const next=await api<OllamaConnectionStatus&{discoverError?:string}>('/api/model-connections/'+connection.id+'/ollama/refresh',{});
  cache.setQueryData(statusKey(connection.id),next);onChanged();
  onNotice(next.ok?connection.label+': 모델 '+next.modelCount+'개를 다시 읽었습니다.'+(next.discoverError?' (에이전트용 모델 목록 갱신 실패: '+next.discoverError+')':''):connection.label+': '+(next.failure?.message??'서버를 읽지 못했습니다.'));
 });
 const assign=(model:string,tier:OllamaTier,on:boolean)=>run('assign',async()=>{
  if(on&&!window.confirm(model+'을(를) '+tierWords[tier]+' 등급의 후보에 넣을까요?\n\nOllama 모델은 자동으로 선택되지 않습니다. 넣으면 이 등급의 작업이 이 모델로도 갈 수 있습니다.'))return;
  await api('/api/model-connections/'+connection.id+'/ollama/assign',{model,tier,on});
  await cache.invalidateQueries({queryKey:statusKey(connection.id)});await cache.invalidateQueries({queryKey:['model-tier-settings']});
  onNotice(on?model+'을(를) '+tierWords[tier]+' 등급 후보에 넣었습니다.':model+'을(를) '+tierWords[tier]+' 등급 후보에서 뺐습니다.');
 });
 const background=(model:string)=>run('background',async()=>{
  if(model&&!window.confirm('백그라운드 작업(스킬 정리·메모리 정리 같은 AgentOS의 작은 요청)에 '+model+'을(를) 먼저 쓸까요?\n\n이 모델이 실패하거나 답이 비면 평소 쓰던 소형 모델이 이어받습니다.'))return;
  await api('/api/model-connections/'+connection.id+'/ollama/background',{model:model||null});
  await cache.invalidateQueries({queryKey:statusKey(connection.id)});
  onNotice(model?'백그라운드 작업에 '+model+'을(를) 먼저 씁니다.':'백그라운드 작업에 로컬 모델을 쓰지 않습니다.');
 });
 const talk=(model:string)=>run('test',async()=>{
  setTest({model});
  setTest({model,result:await api<ConnectionCheckResult>('/api/model-connections/'+connection.id+'/check',{inference:true,model})});
  onChanged();
 });
 const chat=data?.models.filter(model=>!model.embeddingOnly)??[];
 return <li className="ollama-card" data-ollama-connection={connection.id} data-ollama-kind={kind}>
  <div className="ollama-card-head">
   <div><strong>{connection.label}</strong><small>{kind==='cloud'?'Ollama Cloud · '+OLLAMA_CLOUD_URL:'Ollama 서버 · '+(data?.url??'주소 확인 중')}</small></div>
   <button type="button" className="secondary" disabled={locked||status.isPending} onClick={()=>void refresh()}>{busy==='refresh'?'읽는 중…':'새로고침'}</button>
  </div>
  {status.isPending&&<p role="status" className="muted">서버 확인 중…</p>}
  {status.error&&<p className="error" role="alert">{message(status.error)}</p>}
  {data&&<>
   <p className={'ollama-state '+(data.ok?'ok':'failed')} data-ollama-state={data.ok?'ok':data.failure?.code??'failed'}>
    <strong>{data.ok?'연결됨':data.reachable?'주의':'연결 안 됨'}</strong>{data.version&&<> · Ollama {data.version}</>}{data.reachable&&<> · 모델 {data.modelCount}개</>} · {clock(data.checkedAt)} 확인{data.cached&&' (5분 캐시)'}</p>
   {data.failure&&<p className="ollama-failure" role="alert"><span>{data.failure.message}</span> <span className="ollama-hint">{data.failure.hint}</span></p>}
   {data.missing.length>0&&<p className="ollama-missing" role="note" data-ollama-missing>서버에서 사라진 모델: {data.missing.map(item=>item.id).join(', ')} — 이 모델을 쓰도록 지정한 곳이 있으면 다른 모델로 바꾸거나 서버에서 다시 받으세요(<code>ollama pull</code>).</p>}
   {data.unlisted.length>0&&<p className="ollama-unlisted" role="note">서버에 새로 생긴 모델 {data.unlisted.length}개({data.unlisted.slice(0,4).join(', ')}{data.unlisted.length>4&&' …'}) — <strong>새로고침</strong>을 누르면 에이전트가 고를 수 있습니다.</p>}
   {chat.length>0&&<ul className="ollama-models">{data.models.map(model=>{
    const tiers=data.assigned[model.id]??[],listed=!data.unlisted.includes(model.id);
    return <li key={model.id} data-ollama-model={model.id}>
     <ModelFacts model={model} loaded={data.loaded?data.loaded.includes(model.id):undefined}/>
     {!model.embeddingOnly&&<div className="ollama-model-actions">
      <fieldset className="ollama-tiers" disabled={locked||!listed}><legend>등급에 직접 지정</legend>{ollamaTiers.map(tier=><label key={tier}><input type="checkbox" checked={tiers.includes(tier)} onChange={event=>void assign(model.id,tier,event.target.checked)}/>{tierWords[tier]}</label>)}</fieldset>
      <button type="button" className="secondary" disabled={locked||!listed} onClick={()=>void talk(model.id)} title="짧은 대화 한 번으로 실제 응답을 확인합니다">{busy==='test'&&test?.model===model.id?'시험 중…':'대화 시험'}</button>
     </div>}
     {test?.model===model.id&&!test.result&&<small className="ollama-loading" role="status" data-ollama-loading>{kind==='local'&&data.loaded&&!data.loaded.includes(model.id)?'모델 로딩 중 — 메모리에 올라와 있지 않아 첫 응답까지 오래 걸릴 수 있습니다':'응답을 기다리는 중'} (최대 {Math.round(ollamaFirstCallTimeoutMs/60_000)}분).</small>}
     {test?.model===model.id&&test.result&&<small className={'ollama-test '+(test.result.ok?'ok':'failed')} role="status" data-ollama-test={test.result.ok?'ok':'failed'}>{test.result.ok?'응답 확인'+(test.result.ms!==undefined?' ('+(test.result.ms/1000).toFixed(1)+'초)':''):'시험 실패: '+(test.result.message??test.result.code??'알 수 없는 오류')}</small>}
    </li>;
   })}</ul>}
   {kind==='local'&&chat.length>0&&<label className="ollama-background" htmlFor={selectId}><span>백그라운드 작업에 로컬 모델 사용</span>
    <select id={selectId} value={data.backgroundModel??''} disabled={locked} onChange={event=>void background(event.target.value)}>
     <option value="">꺼짐 (기본)</option>
     {chat.filter(model=>!data.unlisted.includes(model.id)).map(model=><option key={model.id} value={model.id}>{model.name}</option>)}
    </select>
    <small className="muted">켜면 AgentOS의 작은 백그라운드 요청이 이 모델을 먼저 씁니다. 실패하면 평소 모델이 이어받습니다.</small></label>}
  </>}
  {error&&<p className="error" role="alert">{error}</p>}
 </li>;
}

function OllamaAdd({initialKind,disabled,onChanged,onNotice}:{initialKind:OllamaKind;disabled:boolean;onChanged:()=>void;onNotice:(text:string)=>void}){
 const id=useId();
 const [kind,setKind]=useState<OllamaKind>(initialKind),[url,setUrl]=useState(OLLAMA_LOCAL_URL),[key,setKey]=useState(''),[token,setToken]=useState(''),[name,setName]=useState('');
 const [busy,setBusy]=useState<''|'probe'|'connect'>(''),[error,setError]=useState(''),[result,setResult]=useState<OllamaProbeResult>();
 const parsed=kind==='local'?normalizeOllamaUrl(url):undefined,secret=kind==='cloud'?key:token;
 const body=()=>({kind,...kind==='local'?{url}:{},...secret.trim()?{token:secret.trim()}:{}});
 const reset=()=>{setResult(undefined);setError('');};
 const ready=kind==='cloud'?!!key.trim():!!parsed?.ok;
 async function probe(){
  if(busy||!ready)return;setBusy('probe');reset();
  try{setResult(await api<OllamaProbeResult>('/api/model-connections/ollama/probe',body()));}catch(reason){setError(message(reason));}finally{setBusy('');}
 }
 async function connect(event:FormEvent){
  event.preventDefault();if(busy||!ready)return;setBusy('connect');reset();
  try{
   const done=await api<{connection:{label:string};probe:OllamaProbeResult;models:number;warnings:string[]}>('/api/model-connections/ollama',{...body(),...name.trim()?{name:name.trim()}:{}});
   setKey('');setToken('');setName('');setResult(done.probe);onChanged();
   onNotice(done.connection.label+' 연결됨 — 모델 '+done.models+'개.'+(done.warnings.length?' '+done.warnings.join(' '):'')+' Ollama 모델은 자동 선택되지 않습니다: 아래 카드에서 등급에 직접 지정하거나 에이전트의 모델로 고르세요.');
  }catch(reason){setError(message(reason));}finally{setBusy('');}
 }
 return <form className="ollama-add" onSubmit={event=>void connect(event)} data-ollama-add>
  <div className="ollama-kinds" role="radiogroup" aria-label="Ollama 연결 종류">
   <label><input type="radio" name={id+'-kind'} checked={kind==='local'} disabled={disabled||!!busy} onChange={()=>{setKind('local');reset();}}/><span><strong>Ollama (로컬/서버)</strong><small>이 컴퓨터나 LAN의 Ollama 서버 · 무료</small></span></label>
   <label><input type="radio" name={id+'-kind'} checked={kind==='cloud'} disabled={disabled||!!busy} onChange={()=>{setKind('cloud');reset();}}/><span><strong>Ollama Cloud</strong><small>ollama.com의 호스팅 모델 · API 키</small></span></label>
  </div>
  {kind==='local'?<>
   <label className="ollama-field" htmlFor={id+'-url'}><span>서버 주소</span>
    <input id={id+'-url'} type="text" inputMode="url" value={url} maxLength={2048} spellCheck={false} autoComplete="off" disabled={disabled||!!busy} placeholder={OLLAMA_LOCAL_URL} onChange={event=>{setUrl(event.target.value);reset();}}/>
    {parsed&&!parsed.ok?<small className="ollama-warning" role="alert">{parsed.message}</small>
     :<small className="muted">{parsed?.ok?parsed.url+(parsed.literal?' · '+ollamaAddressWords[parsed.literal]:' · 이름은 연결할 때 주소를 확인합니다'):''} — 다른 컴퓨터의 서버는 <code>http://192.168.0.20:11434</code>처럼 입력하세요. 링크 로컬·클라우드 메타데이터 주소는 연결할 수 없습니다.</small>}
   </label>
   <div className="ollama-field"><span>Bearer 토큰 (선택)</span>
    <SecretInput id={id+'-token'} label="Ollama 서버 Bearer 토큰" value={token} onChange={value=>{setToken(value);reset();}} disabled={disabled||!!busy} maxLength={8192} placeholder="프록시가 요구할 때만"/>
    <small className="muted">Ollama 자체에는 인증이 없습니다. 앞에 인증 프록시를 둔 경우에만 입력하세요.</small></div>
  </>:<div className="ollama-field"><span>API 키</span>
   <SecretInput id={id+'-key'} label="Ollama Cloud API 키" value={key} onChange={value=>{setKey(value);reset();}} disabled={disabled||!!busy} required maxLength={8192} placeholder="ollama.com › Settings › Keys"/>
   <small className="muted">키는 이 컴퓨터의 비밀 파일에만 저장되고 다시 표시되지 않습니다. 주소는 {OLLAMA_CLOUD_URL}로 고정입니다.</small></div>}
  <label className="ollama-field" htmlFor={id+'-name'}><span>이름 (선택)</span>
   <input id={id+'-name'} type="text" value={name} maxLength={200} disabled={disabled||!!busy} placeholder={kind==='cloud'?'Ollama Cloud':'Ollama (로컬)'} onChange={event=>setName(event.target.value)}/></label>
  <div className="ollama-actions">
   <button type="button" className="secondary" disabled={disabled||!!busy||!ready} onClick={()=>void probe()}>{busy==='probe'?'확인 중…':'연결 확인'}</button>
   <button type="submit" disabled={disabled||!!busy||!ready}>{busy==='connect'?'연결 중…':'연결'}</button>
  </div>
  {error&&<p className="error" role="alert" data-ollama-error>{error}</p>}
  {result&&<OllamaProbeView result={result}/>}
 </form>;
}

/** The Ollama section of 설정 › AI 프로바이더: the connected servers and the form that adds one. */
export function OllamaConnections({connections,initialKind='local',disabled=false,onChanged,onNotice}:{initialKind?:OllamaKind;connections:readonly Connection[];disabled?:boolean;onChanged:()=>void;onNotice:(text:string)=>void}){
 const own=connections.filter(item=>isOllamaProvider(item.providerId)&&item.status==='configured');
 return <section className="ollama-panel" data-ollama-panel aria-label="Ollama 연결">
  <h3>Ollama</h3>
  <p className="muted">Ollama Cloud(API 키)나 이 컴퓨터·LAN의 Ollama 서버를 연결합니다. Ollama 모델은 <strong>자동 선택 대상이 아닙니다</strong> — 에이전트의 모델로 직접 고르거나 아래에서 등급에 직접 지정했을 때만 쓰입니다. 터미널: <code>agentos model ollama</code></p>
  {own.length>0&&<ul className="ollama-list">{own.map(connection=><OllamaCard key={connection.id} connection={connection} disabled={disabled} onChanged={onChanged} onNotice={onNotice}/>)}</ul>}
  <details className="ollama-add-box" open={!own.length}><summary>Ollama 연결 추가</summary>
   <OllamaAdd initialKind={initialKind} disabled={disabled} onChanged={onChanged} onNotice={onNotice}/></details>
 </section>;
}
