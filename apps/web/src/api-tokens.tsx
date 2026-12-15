import {Fragment,useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {apiTokenLimits,type ApiExposure,type ApiRouterStatus,type ApiTokenUsage,type ApiTokenCreated,type ApiTokenList,type ApiTokenScope,type ApiTokenView} from '@agent-os/contracts/api-tokens';
import {api} from './api.ts';
import './api-tokens.css';

/*
 * 제어판 → API 토큰 (apps/control/src/api-tokens.ts, openai-compat-routes.ts, llm-router.ts): the owner issues scoped tokens for the
 * OpenAI- and Anthropic-compatible API (/v1/chat/completions, /v1/messages, /v1/models), sees each token's scope, expiry, last use and
 * usage, edits its allowed models and limits, revokes it, chooses which networks may call the API, watches the LLM router (candidate
 * connections with their weight and cooling, aliases) and copies ready-made examples. A new token is shown exactly once.
 */
export const apiTokensQuery=queryOptions({queryKey:['api-tokens'],queryFn:()=>api<ApiTokenList>('/api/api-tokens')});
export const apiTokenUsageQuery=queryOptions({queryKey:['api-tokens','usage'],queryFn:()=>api<ApiTokenUsage>('/api/api-tokens/usage'),refetchInterval:60_000});
export const apiRouterQuery=queryOptions({queryKey:['api-tokens','router'],queryFn:()=>api<ApiRouterStatus>('/api/api-tokens/router'),refetchInterval:15_000});
/** "a, b\nc" → ['a','b','c']; empty → null (every model). */
const modelList=(text:string)=>{const items=text.split(/[\s,]+/).map(item=>item.trim()).filter(Boolean);return items.length?[...new Set(items)]:null;};
const blockLabel:Record<string,string>={cooling:'요청 한도 초과 → 쉼',quarantined:'연결 문제 → 잠시 제외',manual:'가중치 0',exhausted:'한도 소진',expired:'기간 끝남',reserve:'대기'};
const count=(value:number)=>value.toLocaleString('ko-KR');
const when=(value:string|null)=>{if(!value)return '—';const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'short'});};
const failure=(error:unknown,fallback:string)=>error instanceof Error?error.message:fallback;
export const scopeLabel:Record<ApiTokenScope,string>={agent:'에이전트 실행',models:'API 키 모델',both:'에이전트 + 모델'};
/** Short labels for the narrow table column; the full label is the cell's title. */
const scopeShort:Record<ApiTokenScope,string>={agent:'에이전트',models:'모델',both:'모두'};
const stateLabel:Record<ApiTokenView['state'],string>={active:'사용 중',expired:'만료',revoked:'폐기됨'};
const viaLabel={local:'이 Mac',tailnet:'tailnet',external:'외부 프록시'} as const;
const expiryChoices=[{value:'7',label:'7일'},{value:'30',label:'30일'},{value:'90',label:'90일'},{value:'365',label:'1년'},{value:'never',label:'만료 없음'}] as const;

function useAction(){
 const cache=useQueryClient();
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 async function run<T>(work:()=>Promise<T>,message?:(value:T)=>string):Promise<T|undefined>{
  if(busy)return;
  setBusy(true);setError('');setNotice('');
  try{const value=await work();if(message)setNotice(message(value));await cache.invalidateQueries({queryKey:['api-tokens']});return value;}
  catch(caught){setError(failure(caught,'요청을 처리하지 못했습니다.'));return;}
  finally{setBusy(false);}
 }
 return {busy,error,notice,run};
}
function Messages({error,notice}:{error:string;notice:string}){
 return <>{error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}</>;
}
function Copy({text,label}:{text:string;label:string}){
 const [state,setState]=useState('');
 const copy=async()=>{try{await navigator.clipboard.writeText(text);setState('복사했습니다.');}catch{setState('복사하지 못했습니다. 직접 선택해서 복사하세요.');}};
 return <span className="api-token-copy"><button type="button" className="secondary" onClick={()=>void copy()} aria-label={label}>복사</button>{state&&<small role="status">{state}</small>}</span>;
}

/** The new token, once. Closing this box is the last chance to copy it. */
function Issued({created,onClose}:{created:ApiTokenCreated;onClose:()=>void}){
 return <div className="api-token-issued" role="region" aria-labelledby="api-token-issued-heading">
  <h4 id="api-token-issued-heading">새 토큰: {created.item.name}</h4>
  <p><strong>지금 한 번만 보여 줍니다.</strong> 이 창을 닫으면 다시 볼 수 없으니 안전한 곳(비밀 관리자, CI 비밀 변수)에 복사해 두세요.</p>
  <div className="api-token-secret"><code>{created.token}</code><Copy text={created.token} label="새 API 토큰 복사"/></div>
  <button type="button" onClick={onClose}>복사했습니다, 닫기</button>
 </div>;
}

function Create({onCreated}:{onCreated:(created:ApiTokenCreated)=>void}){
 const {busy,error,notice,run}=useAction();
 const [name,setName]=useState(''),[scope,setScope]=useState<ApiTokenScope>('agent'),[expiry,setExpiry]=useState<string>('90'),[rate,setRate]=useState(String(apiTokenLimits.defaultPerMinute));
 const [models,setModels]=useState(''),[daily,setDaily]=useState('');
 async function submit(event:FormEvent){
  event.preventDefault();
  const raw=scope!=='agent';
  const created=await run(()=>api<ApiTokenCreated>('/api/api-tokens',{name:name.trim(),scope,expiresInDays:expiry==='never'?null:Number(expiry),rateLimitPerMinute:Number(rate),
   ...raw&&modelList(models)?{allowedModels:modelList(models)}:{},...raw&&daily.trim()?{dailyTokenLimit:Number(daily)}:{}}));
  if(created){setName('');setModels('');setDaily('');onCreated(created);}
 }
 return <form className="api-token-form" onSubmit={event=>void submit(event)}>
  <Messages error={error} notice={notice}/>
  <label>이름<input required maxLength={80} value={name} onChange={event=>setName(event.target.value)} placeholder="예: VS Code, GitHub Actions"/></label>
  <fieldset className="api-token-fieldset"><legend>범위</legend>
   <label className="api-token-check"><input type="radio" name="api-token-scope" checked={scope==='agent'} onChange={()=>setScope('agent')}/><span>에이전트 실행 — model <code>agentos</code>: 도구를 쓰는 내 에이전트가 일하고 최종 답만 돌려줍니다.</span></label>
   <label className="api-token-check"><input type="radio" name="api-token-scope" checked={scope==='models'} onChange={()=>setScope('models')}/><span>API 키 모델 — API 키로 연결한 모델을 직접 호출합니다 (구독 로그인 모델은 제외).</span></label>
   <label className="api-token-check"><input type="radio" name="api-token-scope" checked={scope==='both'} onChange={()=>setScope('both')}/><span>둘 다</span></label>
  </fieldset>
  <div className="api-token-row">
   <label>만료<select value={expiry} onChange={event=>setExpiry(event.target.value)}>{expiryChoices.map(choice=><option key={choice.value} value={choice.value}>{choice.label}</option>)}</select></label>
   <label>분당 요청 한도<input type="number" min={1} max={apiTokenLimits.maxPerMinute} required value={rate} onChange={event=>setRate(event.target.value)}/></label>
   {scope!=='agent'&&<label>일일 토큰 한도 (선택)<input type="number" min={1} max={apiTokenLimits.maxDailyTokens} value={daily} placeholder="없음" onChange={event=>setDaily(event.target.value)}/></label>}
  </div>
  {scope!=='agent'&&<label>허용 모델 (선택, 쉼표·줄바꿈으로 구분, * 사용 가능)<textarea rows={2} value={models} placeholder="비우면 API 키 모델 전부 · 예: claude-sonnet, claude-*, openai/gpt-*" onChange={event=>setModels(event.target.value)}/></label>}
  <div><button type="submit" disabled={busy||!name.trim()}>{busy?'발급 중…':'토큰 발급'}</button></div>
 </form>;
}

/** The owner changes a token's name, request rate, allowed models and daily token limit (PATCH /api/api-tokens/:id). */
function EditToken({item,onDone}:{item:ApiTokenView;onDone:()=>void}){
 const {busy,error,notice,run}=useAction();
 const [name,setName]=useState(item.name),[rate,setRate]=useState(String(item.rateLimitPerMinute)),[models,setModels]=useState((item.allowedModels??[]).join(', ')),[daily,setDaily]=useState(item.dailyTokenLimit?String(item.dailyTokenLimit):'');
 async function submit(event:FormEvent){
  event.preventDefault();
  const saved=await run(()=>api<{item:ApiTokenView}>('/api/api-tokens/'+encodeURIComponent(item.id),{name:name.trim(),rateLimitPerMinute:Number(rate),allowedModels:modelList(models),dailyTokenLimit:daily.trim()?Number(daily):null},'PATCH'),()=>'"'+name.trim()+'" 토큰을 바꿨습니다. 바로 적용됩니다.');
  if(saved)onDone();
 }
 return <form className="api-token-form api-token-edit" onSubmit={event=>void submit(event)} aria-label={item.name+' 토큰 편집'}>
  <Messages error={error} notice={notice}/>
  <div className="api-token-row">
   <label>이름<input required maxLength={80} value={name} onChange={event=>setName(event.target.value)}/></label>
   <label>분당 요청 한도<input type="number" min={1} max={apiTokenLimits.maxPerMinute} required value={rate} onChange={event=>setRate(event.target.value)}/></label>
   <label>일일 토큰 한도<input type="number" min={1} max={apiTokenLimits.maxDailyTokens} value={daily} placeholder="없음" onChange={event=>setDaily(event.target.value)}/></label>
  </div>
  <label>허용 모델 (비우면 전부)<textarea rows={2} value={models} placeholder="예: claude-sonnet, claude-*, openai/gpt-*" onChange={event=>setModels(event.target.value)}/></label>
  <div className="api-token-row"><button type="submit" disabled={busy||!name.trim()}>{busy?'저장 중…':'저장'}</button><button type="button" className="secondary" onClick={onDone}>닫기</button></div>
 </form>;
}

function Tokens({items}:{items:ApiTokenView[]}){
 const {busy,error,notice,run}=useAction();
 const [editing,setEditing]=useState<string|null>(null);
 const usage=useQuery(apiTokenUsageQuery),used=new Map((usage.data?.items??[]).map(item=>[item.id,item]));
 const revoke=async(item:ApiTokenView)=>{
  if(!window.confirm('"'+item.name+'" 토큰을 폐기합니다. 이 토큰을 쓰는 프로그램은 바로 401을 받습니다. 계속할까요?'))return;
  await run(()=>api('/api/api-tokens/'+encodeURIComponent(item.id),undefined,'DELETE'),()=>'"'+item.name+'" 토큰을 폐기했습니다.');
 };
 return <>
  <Messages error={error} notice={notice}/>
  {!items.length?<p className="empty">발급한 토큰이 없습니다.</p>:
   <div className="table-scroll"><table className="table-stack table-stack-early"><caption>API 토큰</caption>
    <thead><tr><th scope="col">이름 · 토큰</th><th scope="col">범위</th><th scope="col">상태</th><th scope="col">만료</th><th scope="col">마지막 사용</th><th scope="col">최근 7일</th><th scope="col">한도 · 허용 모델</th><th scope="col">관리</th></tr></thead>
    <tbody>{items.map(item=><Fragment key={item.id}><tr data-state={item.state}>
     <td className="cell-wide"><span className="cell-title">{item.name}</span><small><code>{item.prefix}_…</code> · 발급 {when(item.createdAt)}</small></td>
     <td data-label="범위" className="api-token-scope" title={scopeLabel[item.scope]}>{scopeShort[item.scope]}</td>
     <td data-label="상태"><span className="api-token-state" data-state={item.state}>{stateLabel[item.state]}</span>{item.revokedAt&&<small> {when(item.revokedAt)}</small>}</td>
     <td className="nowrap" data-label="만료">{item.expiresAt?when(item.expiresAt):'없음'}</td>
     <td className="nowrap" data-label="마지막 사용">{when(item.lastUsedAt)}{item.lastUsedVia&&<small> · {viaLabel[item.lastUsedVia]}</small>}</td>
     <td data-label="최근 7일"><span className="nowrap">{usage.isPending?'…':used.has(item.id)?<>요청 {count(used.get(item.id)!.requests)}회<small> · 토큰 {count(used.get(item.id)!.tokens)}</small></>:'—'}</span>
      {item.counters&&<small className="api-token-counters" title={Object.entries(item.counters.providers).map(([provider,value])=>provider+': 요청 '+count(value.requests)+' · 입력 '+count(value.input)+' · 출력 '+count(value.output)).join('\n')}>직접 호출 누적: 입력 {count(item.counters.input)} · 출력 {count(item.counters.output)} · 오늘 {count(item.counters.today.tokens)} 토큰 · 공급자 {Object.keys(item.counters.providers).join(', ')||'—'}</small>}</td>
     <td data-label="한도 · 허용 모델"><span className="nowrap">분당 {item.rateLimitPerMinute}{item.dailyTokenLimit?<> · 일 {count(item.dailyTokenLimit)} 토큰</>:null}</span>
      {item.scope!=='agent'&&<small className="api-token-models">{item.allowedModels?.length?'모델: '+item.allowedModels.join(', '):'모델: 전부'}</small>}</td>
     <td data-label="관리">{item.state==='active'?<span className="api-token-actions"><button type="button" className="secondary" disabled={busy} onClick={()=>setEditing(editing===item.id?null:item.id)} aria-expanded={editing===item.id} aria-label={item.name+' 토큰 편집'}>편집</button><button type="button" className="danger" disabled={busy} onClick={()=>void revoke(item)} aria-label={item.name+' 토큰 폐기'}>폐기</button></span>:'—'}</td>
    </tr>
    {editing===item.id&&<tr className="api-token-edit-row"><td colSpan={8}><EditToken item={item} onDone={()=>setEditing(null)}/></td></tr>}
    </Fragment>)}</tbody></table></div>}
 </>;
}

function Exposure({exposure}:{exposure:ApiExposure}){
 const {busy,error,notice,run}=useAction();
 const save=async(next:ApiExposure)=>{
  if(next.allowExternal&&!exposure.allowExternal&&!window.confirm('이 Mac과 tailnet 밖(LAN 프록시, 공개 도메인의 Caddy, Cloudflare Tunnel, Tailscale Funnel)에서 온 API 요청도 받습니다.\n\n토큰만 있으면 인터넷 어디서든 에이전트(파일·명령·브라우저 도구 포함)를 실행할 수 있게 됩니다. 범위가 좁고 만료가 있는 토큰만 쓰세요.\n\n계속할까요?'))return;
  await run(()=>api<{exposure:ApiExposure}>('/api/api-tokens/exposure',{...next,confirm:true},'PUT'),()=>'접속 허용 범위를 저장했습니다. 바로 적용됩니다.');
 };
 return <section className="api-token-section" aria-labelledby="api-token-exposure-heading">
  <h3 id="api-token-exposure-heading">어디서 호출할 수 있나</h3>
  <p>이 Mac에서 직접(127.0.0.1) 보내는 요청은 항상 받습니다. 원격 접속(제어판 → 원격 접속)의 Tailscale Serve를 거친 요청은 기본으로 받고, 그 밖의 프록시를 거친 요청은 켜야만 받습니다.</p>
  <Messages error={error} notice={notice}/>
  <label className="api-token-check"><input type="checkbox" disabled={busy} checked={exposure.allowTailnet} onChange={event=>void save({...exposure,allowTailnet:event.target.checked})}/><span>tailnet(Tailscale Serve)에서 온 요청 허용</span></label>
  <label className="api-token-check"><input type="checkbox" disabled={busy} checked={exposure.allowExternal} onChange={event=>void save({...exposure,allowExternal:event.target.checked})}/><span>그 밖의 프록시(LAN·공개 인터넷)에서 온 요청 허용</span></label>
  {exposure.allowExternal&&<p className="api-token-warning">외부 요청이 켜져 있습니다. 공개 Caddy는 요청 본문을 1 MB로 제한하므로 큰 이미지는 보내지 못할 수 있습니다.</p>}
 </section>;
}

/** The LLM router: which API-key connections serve which models, with weight, cooling and aliases (owner only). */
function Router(){
 const status=useQuery(apiRouterQuery);
 const {busy,error,notice,run}=useAction();
 const [alias,setAlias]=useState(''),[target,setTarget]=useState('');
 const saveWeight=async(connectionId:string,value:string)=>{
  const weight=value.trim()===''?null:Number(value);
  if(weight!==null&&(!Number.isFinite(weight)||weight<0||weight>10))return;
  await run(()=>api('/api/api-tokens/router',{weights:{[connectionId]:weight}},'PUT'),()=>'라우터 가중치를 저장했습니다.');
 };
 const saveAlias=async(event:FormEvent)=>{
  event.preventDefault();
  const done=await run(()=>api('/api/api-tokens/router',{aliases:{[alias.trim()]:target.trim()}},'PUT'),()=>'별칭 "'+alias.trim()+'"을(를) 저장했습니다.');
  if(done){setAlias('');setTarget('');}
 };
 const removeAlias=(name:string)=>void run(()=>api('/api/api-tokens/router',{aliases:{[name]:null}},'PUT'),()=>'별칭 "'+name+'"을(를) 지웠습니다 (기본 별칭이면 기본값으로 돌아갑니다).');
 const data=status.data;
 return <section className="api-token-section" aria-labelledby="api-token-router-heading">
  <h3 id="api-token-router-heading">LLM 라우터</h3>
  <p>같은 모델을 내주는 <strong>API 키 연결</strong> 여러 개(여러 계정·공급자)에 요청을 가중치대로 나눕니다. 첫 응답 전에 429·5xx·네트워크 오류가 나면 다음 연결로 넘어가고(최대 3번), 429를 받은 연결은 Retry-After 동안 쉽니다. 응답 헤더 <code>x-agentos-route</code>가 아래 경로 ID입니다.</p>
  <p className="api-token-warning">구독 로그인(Claude Max/Pro, ChatGPT/Codex 등)은 라우터에 절대 쓰지 않습니다 — 개인 구독을 다른 사용자에게 API로 내주는 것은 공급자 이용약관 위반입니다.{data?<> 제외된 구독 연결 {data.excluded.subscription}개{data.excluded.other?<>, 그 밖(로컬·무인증) {data.excluded.other}개</>:null}.</>:null}</p>
  <Messages error={error} notice={notice}/>
  {status.isPending?<p role="status">라우터 상태 확인 중…</p>:status.error||!data?<p className="error" role="alert">{failure(status.error,'라우터 상태를 불러오지 못했습니다.')}</p>:<>
   {!data.connections.length?<p className="empty">라우터가 쓸 API 키 연결이 없습니다. 제어판 → 모델 연결에서 API 키로 연결하세요.</p>:
    <div className="table-scroll"><table className="table-stack table-stack-early"><caption>후보 연결</caption>
     <thead><tr><th scope="col">연결</th><th scope="col">경로 ID</th><th scope="col">모델</th><th scope="col">수동 가중치 (0~10)</th><th scope="col">상태</th><th scope="col">진행 중 · 최근 오류</th></tr></thead>
     <tbody>{data.connections.map(item=><tr key={item.connectionId}>
      <td className="cell-wide"><span className="cell-title">{item.label}</span><small>{item.provider}</small></td>
      <td data-label="경로 ID"><code>{item.route}</code></td>
      <td data-label="모델">{count(item.models)}개</td>
      <td data-label="수동 가중치"><input key={item.manual+item.manualFrom} className="api-token-weight" type="number" min={0} max={10} step={0.5} disabled={busy} defaultValue={item.manualFrom==='router'?item.manual:''} placeholder={String(item.manual)} aria-label={item.label+' 라우터 가중치'} onBlur={event=>{const value=event.currentTarget.value;if(value!==(item.manualFrom==='router'?String(item.manual):''))void saveWeight(item.connectionId,value);}}/>
       <small> {item.manualFrom==='router'?'라우터 설정':item.manualFrom==='agent'?'에이전트 계정 가중치':'기본'}</small></td>
      <td data-label="상태">{item.blocked?<span className="api-token-blocked">{blockLabel[item.blocked]??item.blocked}{item.recoverAt?<small> ({when(new Date(item.recoverAt).toISOString())}까지)</small>:null}</span>:'사용 중'}</td>
      <td className="nowrap" data-label="진행 중 · 최근 오류">{item.inflight} · {item.errors}</td>
     </tr>)}</tbody></table></div>}
   {data.models.length>0&&<details className="api-token-router-models"><summary>여러 연결이 내주는 모델 {data.models.length}개 — 지금 몫</summary>
    <ul>{data.models.map(model=><li key={model.model}><code>{model.model}</code>: {model.candidates.map(item=>item.label+' '+item.share+'%'+(item.blocked?' ('+(blockLabel[item.blocked]??item.blocked)+')':'')).join(' · ')}</li>)}</ul>
   </details>}
   <h4>별칭 (가상 모델 이름)</h4>
   <p>요청의 <code>model</code>에 별칭을 쓰면 대상으로 풀립니다. 대상: <code>모델 id</code>, <code>공급자/모델</code>, <code>*</code> 패턴(가장 최신 모델), 쉼표로 여러 개(앞에서부터 처음 맞는 것). <code>auto</code>도 별칭입니다.</p>
   <div className="table-scroll"><table className="table-stack"><caption>별칭</caption>
    <thead><tr><th scope="col">이름</th><th scope="col">대상</th><th scope="col">지금</th><th scope="col">관리</th></tr></thead>
    <tbody>{data.aliases.map(item=><tr key={item.name}>
     <td data-label="이름"><code>{item.name}</code>{item.builtIn&&<small> 기본</small>}</td>
     <td data-label="대상"><code className="api-token-target">{item.target}</code></td>
     <td data-label="지금">{item.resolves?<code>{item.resolves}</code>:<small>맞는 모델 없음</small>}</td>
     <td data-label="관리">{item.builtIn?'—':<button type="button" className="secondary" disabled={busy} onClick={()=>removeAlias(item.name)} aria-label={item.name+' 별칭 지우기'}>지우기</button>}</td>
    </tr>)}</tbody></table></div>
   <form className="api-token-row api-token-alias-form" onSubmit={event=>void saveAlias(event)}>
    <label>별칭<input required maxLength={80} pattern="[A-Za-z0-9._:@+\-]+" value={alias} placeholder="예: claude-sonnet" onChange={event=>setAlias(event.target.value)}/></label>
    <label>대상<input required maxLength={400} value={target} placeholder="예: anthropic/*sonnet*" onChange={event=>setTarget(event.target.value)}/></label>
    <div><button type="submit" disabled={busy||!alias.trim()||!target.trim()}>별칭 저장</button></div>
   </form>
  </>}
 </section>;
}

/** Ready-made calls with this console's address; the token placeholder is never filled in. */
function Examples(){
 const origin=typeof window==='undefined'?'http://127.0.0.1:4310':window.location.origin,base=origin+'/v1';
 const anthropicPython=`# pip install anthropic
import os
from anthropic import Anthropic

client = Anthropic(base_url="${origin}", api_key=os.environ["AGENTOS_API_KEY"])
reply = client.messages.create(
    model="claude-sonnet",  # 별칭 또는 GET /v1/models 의 모델 id
    max_tokens=1024,
    messages=[{"role": "user", "content": "이 함수의 버그를 찾아 줘"}],
)
print(reply.content[0].text)`;
 const anthropicCurl=`curl ${origin}/v1/messages \\
  -H "x-api-key: $AGENTOS_API_KEY" -H "anthropic-version: 2023-06-01" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"claude-sonnet","max_tokens":512,"messages":[{"role":"user","content":"안녕"}]}'`;
 const curl=`curl ${base}/chat/completions \\
  -H "Authorization: Bearer $AGENTOS_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"agentos","messages":[{"role":"user","content":"작업 공간의 README를 요약해 줘"}]}'`;
 const python=`# pip install openai
import os
from openai import OpenAI

client = OpenAI(base_url="${base}", api_key=os.environ["AGENTOS_API_KEY"])
reply = client.chat.completions.create(
    model="agentos",  # 또는 GET /v1/models 의 API 키 모델 id
    messages=[{"role": "user", "content": "테스트가 왜 실패하는지 확인해 줘"}],
)
print(reply.choices[0].message.content)

# 스트리밍: 에이전트가 끝나면 최종 답이 옵니다
for chunk in client.chat.completions.create(model="agentos", stream=True,
        messages=[{"role": "user", "content": "변경 사항을 정리해 줘"}]):
    print(chunk.choices[0].delta.content or "", end="")`;
 const js=`// npm install openai
import OpenAI from "openai";

const client = new OpenAI({baseURL: "${base}", apiKey: process.env.AGENTOS_API_KEY});
const reply = await client.chat.completions.create({
  model: "agentos",
  messages: [{role: "user", content: "빌드 로그를 보고 원인을 알려 줘"}],
});
console.log(reply.choices[0].message.content);`;
 const session=`# 같은 대화를 이어 가기: 응답 헤더 X-AgentOS-Session 값을 다음 요청에 보냅니다
curl -i ${base}/chat/completions -H "Authorization: Bearer $AGENTOS_API_KEY" \\
  -H "Content-Type: application/json" -H "X-AgentOS-Session: <대화 ID>" \\
  -d '{"model":"agentos","messages":[{"role":"user","content":"이어서 테스트도 추가해 줘"}]}'`;
 return <section className="api-token-section" aria-labelledby="api-token-examples-heading">
  <h3 id="api-token-examples-heading">사용 예시</h3>
  <p>OpenAI SDK의 <code>base_url</code>을 <code>{base}</code>로 바꾸고 발급한 토큰을 API 키로 쓰면 됩니다. 아래 예시는 토큰을 환경 변수 <code>AGENTOS_API_KEY</code>에서 읽습니다.</p>
  {[['curl',curl],['OpenAI Python SDK',python],['OpenAI JS SDK',js],['Anthropic Python SDK',anthropicPython],['Anthropic 형식 curl',anthropicCurl],['대화 이어 가기',session]].map(([title,text])=><div key={title} className="api-token-example">
   <div className="api-token-example-head"><h4>{title}</h4><Copy text={text!} label={title+' 예시 복사'}/></div>
   <pre className="api-token-code">{text}</pre>
  </div>)}
  <ul className="api-token-notes">
   <li><code>agentos</code> / <code>agentos-agent</code>: 새 대화에서 내 에이전트가 도구로 일하고, 중간 과정 없이 최종 답만 돌려줍니다. 대화는 에이전트 채팅 목록에도 남습니다.</li>
   <li>직접 호출할 수 있는 모델은 API 키로 연결한 모델뿐입니다(<code>GET /v1/models</code>). 구독 로그인(Claude Max, ChatGPT/Codex 등)의 모델은 이용약관 때문에 API로 내주지 않습니다(403).</li>
   <li>API 키 모델은 OpenAI 형식(<code>{base}/chat/completions</code>)과 Anthropic 형식(<code>{origin}/v1/messages</code>) 어느 쪽으로도 부를 수 있고, 형식과 공급자가 달라도 변환됩니다. tools / function calling을 지원합니다(에이전트 모델 <code>agentos</code>는 제외). 이미지는 base64로 보내세요.</li>
   <li>한도: 토큰별 분당 요청 수, 토큰당 동시 실행 {apiTokenLimits.perTokenConcurrent}개, 전체 동시 실행 {apiTokenLimits.globalConcurrent}개. 넘으면 429와 Retry-After를 받습니다.</li>
  </ul>
 </section>;
}

export function ApiTokensSettings(){
 const list=useQuery(apiTokensQuery);
 const [created,setCreated]=useState<ApiTokenCreated|null>(null);
 return <section aria-labelledby="api-tokens-heading" className="api-tokens">
  <h2 id="api-tokens-heading">API 토큰</h2>
  <p>IDE·CI·스크립트·다른 사용자가 OpenAI 형식(<code>/v1/chat/completions</code>)이나 Anthropic 형식(<code>/v1/messages</code>)으로 AgentOS를 부를 때 쓰는 토큰입니다. 토큰마다 허용 모델·분당 요청·일일 토큰 한도를 둘 수 있습니다. 토큰은 해시로만 저장되고 에이전트 도구에는 보이지 않습니다.</p>
  <div className="api-token-risk"><strong>에이전트 범위 토큰은 이 Mac에서 에이전트를 실행할 수 있는 열쇠입니다.</strong> 필요한 범위만, 만료를 두고 발급하고, 새어 나갔다면 바로 폐기하세요.</div>
  <section className="api-token-section" aria-labelledby="api-token-create-heading">
   <h3 id="api-token-create-heading">새 토큰</h3>
   {created?<Issued created={created} onClose={()=>setCreated(null)}/>:<Create onCreated={setCreated}/>}
  </section>
  {list.isPending?<p role="status">토큰 목록 확인 중…</p>:list.error||!list.data?<p className="error" role="alert">{failure(list.error,'토큰 목록을 불러오지 못했습니다.')}</p>:<>
   <section className="api-token-section" aria-labelledby="api-token-list-heading">
    <h3 id="api-token-list-heading">발급한 토큰</h3>
    <Tokens items={list.data.items}/>
   </section>
   <Exposure key={JSON.stringify(list.data.exposure)} exposure={list.data.exposure}/>
   <Router/>
  </>}
  <Examples/>
 </section>;
}
