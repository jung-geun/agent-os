import {useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import {SecretInput,SecretStatus} from './secret-input.tsx';
import './web-search-settings.css';
import {errorText} from './format.ts';

/*
 * 설정 → 웹 검색 (apps/control/src/web-search-routes.ts): which backend the agent's web_search uses, the API keys (only 설정됨/없음 is
 * ever shown; a key may be a SecretRef, shown as 설정됨 · 참조: keychain), which answer-style backends the current model connections allow,
 * and a test search.
 */
interface AnswerBackendView{id:string;label:string;available:boolean;defaultModel:string;source:string;note:string}
interface LinkEngineView{id:string;label:string;enabled:boolean;state:string;until:number|null;reason:string|null}
export interface WebSearchView{
 provider:string;ollamaKey:string;order:string[];disabled:string[];failover:boolean;engines:LinkEngineView[];braveKey:string;tavilyKey:string;searxngUrl:string;perplexityKey:string;backend:string|null;providers:string[];
 /** SecretRef kind of each key (env/file/keychain/op), null for a literal key; older servers omit it. */
 refs?:{braveKey:string|null;tavilyKey:string|null;perplexityKey:string|null;ollamaKey?:string|null};
 answer:{backends:AnswerBackendView[];autoOrder:string[];using:string|null};
}
interface TestResult{ok:boolean;mode:string;backend?:string;label?:string;model?:string;answer?:string;sources?:{title:string;url:string;engines?:string[]}[];notes?:string[];error?:string;ms:number}
export const webSearchQuery=queryOptions({queryKey:['web-search'],queryFn:()=>api<WebSearchView>('/api/native-agent/web-search')});
const providerLabels:Record<string,string>={auto:'자동',brave:'Brave Search',tavily:'Tavily',searxng:'SearXNG',duckduckgo:'DuckDuckGo(기본, 키 없음)',ollama:'Ollama Cloud',gemini:'Google 검색(Gemini)',perplexity:'Perplexity Sonar(답변형)',openai:'OpenAI 웹 검색(답변형)',anthropic:'Claude 웹 검색(답변형)'};
const names:Record<string,string>={gemini:'Gemini',perplexity:'Perplexity',openai:'OpenAI',anthropic:'Claude'};

/** One secret or address: shows 설정됨/없음 (and a reference's kind), saves a new value or reference, clears. */
function SecretField({label,field,state,refKind,placeholder,type='password',help}:{label:string;field:string;state:string;refKind?:string|null;placeholder:string;type?:'password'|'url';help?:string}){
 const cache=useQueryClient();
 const [value,setValue]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function save(next:string|null){
  setBusy(true);setError('');
  try{await api('/api/native-agent/web-search',{[field]:next},'PUT');setValue('');await cache.invalidateQueries({queryKey:['web-search']});}
  catch(caught){setError(errorText(caught,'저장하지 못했습니다.'));}
  finally{setBusy(false);}
 }
 const submit=(event:FormEvent)=>{event.preventDefault();if(value.trim())void save(value.trim());};
 return <form className="web-search-field" onSubmit={submit}>
  <label htmlFor={'ws-'+field}>{label} {type==='password'?<SecretStatus set={state==='설정됨'} refKind={refKind}/>:<span className={'web-search-state '+(state==='설정됨'?'on':'off')}>{state}</span>}</label>
  <div className="web-search-row">
   {type==='password'?<SecretInput id={'ws-'+field} label={label} value={value} maxLength={500} placeholder={state==='설정됨'?'새 값을 입력하면 바꿉니다':placeholder} onChange={setValue}/>
    :<input id={'ws-'+field} type={type} autoComplete="off" value={value} placeholder={state==='설정됨'?'새 값을 입력하면 바꿉니다':placeholder} onChange={event=>setValue(event.target.value)}/>}
   <button type="submit" disabled={busy||!value.trim()}>저장</button>
   <button type="button" disabled={busy||state!=='설정됨'} onClick={()=>void save(null)}>지우기</button>
  </div>
  {help&&<small className="muted">{help}</small>}
  {error&&<p className="error" role="alert">{error}</p>}
 </form>;
}

function TestSearch({data}:{data:WebSearchView}){
 const cache=useQueryClient();
 const [engine,setEngine]=useState('');
 const [query,setQuery]=useState('오늘 서울 날씨'),[mode,setMode]=useState<'links'|'answer'|'deep'>('links'),[busy,setBusy]=useState(false),[result,setResult]=useState<TestResult>(),[error,setError]=useState('');
 async function run(event:FormEvent){
  event.preventDefault();setBusy(true);setError('');setResult(undefined);
  try{setResult(await api<TestResult>('/api/native-agent/web-search/test',{query,mode,...engine?{engine}:{}}));await cache.invalidateQueries({queryKey:['web-search']});}
  catch(caught){setError(errorText(caught,'테스트하지 못했습니다.'));}
  finally{setBusy(false);}
 }
 return <section className="web-search-section" aria-labelledby="ws-test-heading">
  <h3 id="ws-test-heading">테스트 검색</h3>
  <p className="muted">실제 API를 호출하므로 연결에 따라 요금이 들 수 있습니다. 엔진을 직접 지정하면 그 엔진만 테스트합니다.</p>
  <form className="web-search-row" onSubmit={run}>
   <input aria-label="테스트 검색어" value={query} maxLength={200} onChange={event=>setQuery(event.target.value)}/>
   <select aria-label="검색 방식" value={mode} onChange={event=>{setMode(event.target.value as 'links'|'answer'|'deep');setEngine('');}}><option value="links">링크 목록</option><option value="answer">답변형</option><option value="deep">심층 검색</option></select>
   {mode!=='deep'&&<select aria-label="테스트 엔진" value={engine} onChange={event=>setEngine(event.target.value)}>
    <option value="">저장된 설정대로</option>
    {(mode==='answer'?data.answer.backends:data.engines??[]).map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
   </select>}
   <button type="submit" disabled={busy||!query.trim()}>{busy?'검색 중…':'테스트 검색'}</button>
  </form>
  {error&&<p className="error" role="alert">{error}</p>}
  {result&&<div className="web-search-result" role="status">
   {result.ok?<>
    <p><strong>{result.label??result.backend}</strong>{result.model?' · 모델 '+result.model:''} · {result.ms}ms</p>
    {result.notes?.map(note=><p key={note} className="muted">{note}</p>)}
    {result.answer&&<p className="web-search-answer">{result.answer}</p>}
    <ol>{result.sources?.map(source=><li key={source.url}>{source.title}{source.engines?.length?' · '+source.engines.join(', '):''}<br/><small className="muted">{source.url}</small></li>)}</ol>
    {!result.sources?.length&&!result.answer&&<p>결과가 없습니다.</p>}
   </>:<p className="error">실패: {result.error}</p>}
  </div>}
 </section>;
}

export function WebSearchSettings(){
 const cache=useQueryClient(),query=useQuery(webSearchQuery);
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 if(query.isPending)return <p>불러오는 중…</p>;
 if(query.error||!query.data)return <p className="error" role="alert">웹 검색 설정을 불러오지 못했습니다. {errorText(query.error,'')}</p>;
 const data=query.data;
 async function save(patch:Record<string,unknown>){
  setBusy(true);setError('');
  try{await api('/api/native-agent/web-search',patch,'PUT');await cache.invalidateQueries({queryKey:['web-search']});}
  catch(caught){setError(errorText(caught,'저장하지 못했습니다.'));}
  finally{setBusy(false);}
 }
 function move(index:number,step:number){
  const order=[...data.order],to=index+step;
  if(to<0||to>=order.length)return;
  [order[index],order[to]]=[order[to]!,order[index]!];
  void save({order});
 }
 return <div className="web-search">
  <p>에이전트가 웹을 검색할 때 쓰는 방법입니다. <strong>링크 목록</strong>은 검색 결과 주소를 돌려주고, <strong>심층 검색</strong>은 최대 세 엔진의 결과를 합칩니다. <strong>답변형</strong>은 검색하는 AI가 짧은 답과 출처를 만들어 줍니다. 답변형이 실패하면 링크 검색으로 대신합니다.</p>
  <section className="web-search-section" aria-labelledby="ws-backend-heading">
   <h3 id="ws-backend-heading">검색 방식</h3>
   <label htmlFor="ws-provider">사용할 백엔드</label>
   <select id="ws-provider" value={data.provider} disabled={busy} onChange={event=>void save({provider:event.target.value})}>
    {data.providers.map(id=><option key={id} value={id}>{providerLabels[id]??id}</option>)}
   </select>
   {error&&<p className="error" role="alert">{error}</p>}
   <label><input type="checkbox" checked={data.failover??true} disabled={busy} onChange={event=>void save({failover:event.target.checked})}/> 지정한 링크 엔진이 실패하면 다른 엔진도 시도</label>
   <p className="muted">답변형 자동 순서: {data.answer.autoOrder.map(id=>names[id]??id).join(' → ')} (연결된 것만).</p>
  </section>
  <section className="web-search-section" aria-labelledby="ws-links-heading">
   <h3 id="ws-links-heading">링크 엔진 상태와 순서</h3>
   <p className="muted">자동 검색은 위에서부터 켜져 있고 사용 가능한 엔진을 시도합니다. DuckDuckGo는 키가 필요 없습니다.</p>
   <ol className="web-search-backends">
    {data.engines?.map((item,index)=><li key={item.id}>
     <div><strong>{index+1}. {item.label}</strong><span className={'web-search-state '+(item.state==='사용 가능'?'on':'off')}>{item.state}</span></div>
     {item.state==='쉬는 중'&&<small className="muted">{item.reason} · {item.until===null?'설정 변경까지':new Date(item.until).toLocaleString('ko-KR')+'까지'}</small>}
     <div className="web-search-row">
      <label><input type="checkbox" aria-label={item.label+' 사용'} checked={item.enabled} disabled={busy} onChange={event=>void save({disabled:event.target.checked?data.disabled.filter(id=>id!==item.id):[...data.disabled,item.id]})}/> 사용</label>
      <button type="button" aria-label={item.label+' 위로'} disabled={busy||index===0} onClick={()=>move(index,-1)}>위로</button>
      <button type="button" aria-label={item.label+' 아래로'} disabled={busy||index===data.engines.length-1} onClick={()=>move(index,1)}>아래로</button>
     </div>
    </li>)}
   </ol>
  </section>
  <section className="web-search-section" aria-labelledby="ws-answer-heading">
   <h3 id="ws-answer-heading">답변형 백엔드 상태</h3>
   <ul className="web-search-backends">
    {data.answer.backends.map(item=><li key={item.id}>
     <strong>{item.label}</strong> <span className={'web-search-state '+(item.available?'on':'off')}>{item.available?'사용 가능':'사용 불가'}</span>
     <small className="muted">{item.available?item.source+' · 모델 '+item.defaultModel:item.id==='perplexity'?'아래에 Perplexity API 키를 입력하세요.':'AI 프로바이더에서 API 키로 연결하면 사용할 수 있습니다.'}</small>
     {item.note&&<small className="muted">{item.note}</small>}
    </li>)}
   </ul>
   <p className="muted">구독 로그인(ChatGPT·Claude·Gemini CLI)은 이 기능에 쓸 수 없고, API 키 연결에서만 사용 가능합니다.</p>
  </section>
  <section className="web-search-section" aria-labelledby="ws-keys-heading">
   <h3 id="ws-keys-heading">API 키·주소</h3>
   <p className="muted">저장한 키는 다시 표시되지 않고 설정됨/없음만 보입니다. 키 대신 참조(환경 변수·파일·macOS 키체인·1Password)를 저장할 수도 있습니다.</p>
   <SecretField label="Brave Search API 키" field="braveKey" state={data.braveKey} refKind={data.refs?.braveKey} placeholder="BSA…"/>
   <SecretField label="Tavily API 키" field="tavilyKey" state={data.tavilyKey} refKind={data.refs?.tavilyKey} placeholder="tvly-…"/>
   <SecretField label="Ollama Cloud API 키" field="ollamaKey" state={data.ollamaKey??'없음'} refKind={data.refs?.ollamaKey} placeholder="API 키 또는 참조" help="별도 키가 없으면 연결된 Ollama Cloud의 키를 씁니다. 로컬 Ollama는 검색에 쓰지 않습니다."/>
   <SecretField label="SearXNG 주소" field="searxngUrl" state={data.searxngUrl} placeholder="http://127.0.0.1:8080" type="url" help="직접 운영하는 SearXNG 주소입니다. 이 Mac이나 내부망 주소도 쓸 수 있습니다."/>
   <SecretField label="Perplexity API 키" field="perplexityKey" state={data.perplexityKey} refKind={data.refs?.perplexityKey} placeholder="pplx-…" help="Perplexity Sonar 답변형 검색에 씁니다."/>
  </section>
  <TestSearch data={data}/>
 </div>;
}
