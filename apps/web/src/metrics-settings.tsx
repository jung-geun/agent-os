import {useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import './metrics-settings.css';

/*
 * 제어판 → 관측성 (apps/control/src/metrics-export.ts): the Prometheus address (GET /metrics), the scrape token (issued once, only its
 * hash is kept), a prometheus.yml example and the optional OTLP/HTTP push (endpoint; header values are write-only).
 */
export interface MetricsSettingsView{
 path:string;url:string;token:{set:boolean;createdAt:string|null};
 otlp:{endpoint:string|null;headerNames:string[];intervalSeconds:number;lastPush:{at:string|null;ok:boolean|null;status:number|null;error:string|null}};
}
export const metricsSettingsQuery=queryOptions({queryKey:['metrics-settings'],queryFn:()=>api<MetricsSettingsView>('/api/metrics/settings'),refetchInterval:30_000});
const failure=(error:unknown,fallback:string)=>error instanceof Error?error.message:fallback;
const when=(value:string|null)=>{if(!value)return '없음';const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'medium'});};

/** Prometheus scrape job for this console; a remote scraper sends the token, a scraper on this Mac needs none. */
export function scrapeExample(view:Pick<MetricsSettingsView,'url'>,token:string):string{
 const url=(()=>{try{return new URL(view.url);}catch{return null;}})();
 return ['scrape_configs:','  - job_name: agentos','    scrape_interval: 15s','    metrics_path: /metrics',url?'    scheme: '+url.protocol.replace(':',''):'    scheme: https',
  '    static_configs:','      - targets: [\''+(url?.host??'agentos.example.com')+'\']','    authorization:','      type: Bearer','      credentials: '+token].join('\n');
}

function useAction(){
 const cache=useQueryClient();
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 async function run<T>(work:()=>Promise<T>,message?:(value:T)=>string):Promise<T|undefined>{
  if(busy)return;
  setBusy(true);setError('');setNotice('');
  try{const value=await work();if(message)setNotice(message(value));await cache.invalidateQueries({queryKey:['metrics-settings']});return value;}
  catch(caught){setError(failure(caught,'요청을 처리하지 못했습니다.'));return;}
  finally{setBusy(false);}
 }
 return {busy,error,notice,run};
}
function Messages({error,notice}:{error:string;notice:string}){return <>{error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}</>;}

function Token({view}:{view:MetricsSettingsView}){
 const {busy,error,notice,run}=useAction();
 const [issued,setIssued]=useState('');
 async function issue(){
  if(view.token.set&&!window.confirm('새 토큰을 발급하면 기존 토큰은 바로 쓸 수 없게 됩니다. 계속할까요?'))return;
  const result=await run(()=>api<{issuedToken:string}>('/api/metrics/token',{}),()=>'새 토큰을 발급했습니다. 지금만 볼 수 있으니 복사해 두세요.');
  if(result)setIssued(result.issuedToken);
 }
 async function revoke(){
  if(!window.confirm('토큰을 폐기하면 그 토큰으로 지표를 읽던 수집기는 401을 받습니다. 계속할까요?'))return;
  if(await run(()=>api<unknown>('/api/metrics/token',undefined,'DELETE'),()=>'토큰을 폐기했습니다.'))setIssued('');
 }
 return <section className="metrics-section" aria-labelledby="metrics-token-heading">
  <h3 id="metrics-token-heading">Prometheus 주소와 토큰</h3>
  <p>수집 주소: <code>{view.url||view.path}</code> (텍스트 노출 형식, 15초 캐시)</p>
  <p className="muted">이 Mac에서(프록시를 거치지 않고) 읽을 때와 로그인한 소유자 브라우저는 토큰이 필요 없습니다. 다른 기기나 공개 주소로 읽으려면 토큰을 <code>Authorization: Bearer</code>로 보내야 합니다.
   지표에는 프롬프트·비밀·이메일·파일 경로가 들어가지 않으며, 계정은 연결 id의 해시로만 표시됩니다.</p>
  <p>토큰: {view.token.set?<span className="metrics-ok">발급됨 ({when(view.token.createdAt)})</span>:'없음 (원격 수집 불가)'}</p>
  <div className="metrics-actions">
   <button type="button" disabled={busy} onClick={()=>void issue()}>{view.token.set?'토큰 다시 발급':'토큰 발급'}</button>
   {view.token.set&&<button type="button" disabled={busy} onClick={()=>void revoke()}>토큰 폐기</button>}
  </div>
  <Messages error={error} notice={notice}/>
  {issued&&<div className="metrics-code metrics-token" aria-label="새 토큰">{issued}</div>}
  <p className="metrics-small">prometheus.yml 예시:</p>
  <pre className="metrics-code">{scrapeExample(view,issued||'<발급한 토큰>')}</pre>
 </section>;
}

function Otlp({view}:{view:MetricsSettingsView}){
 const {busy,error,notice,run}=useAction();
 const [endpoint,setEndpoint]=useState(view.otlp.endpoint??''),[headers,setHeaders]=useState('');
 /** "이름: 값" lines; empty text keeps the stored headers, "-" clears them. */
 function parseHeaders(text:string):Record<string,string>|undefined{
  const trimmed=text.trim();if(!trimmed)return undefined;if(trimmed==='-')return {};
  const result:Record<string,string>={};
  for(const line of trimmed.split('\n')){const at=line.indexOf(':');if(at<1)throw new Error('헤더는 "이름: 값" 형식으로 한 줄에 하나씩 적습니다.');result[line.slice(0,at).trim()]=line.slice(at+1).trim();}
  return result;
 }
 async function submit(event:FormEvent){
  event.preventDefault();
  let parsed:Record<string,string>|undefined;
  try{parsed=parseHeaders(headers);}catch(caught){await run(async()=>{throw caught;});return;}
  await run(()=>api<unknown>('/api/metrics/otlp',{endpoint:endpoint.trim()||null,...parsed?{headers:parsed}:{}},'PUT'),()=>endpoint.trim()?'OTLP 전송을 저장했습니다. 60초마다 보냅니다.':'OTLP 전송을 껐습니다.');
  setHeaders('');
 }
 const last=view.otlp.lastPush;
 return <section className="metrics-section" aria-labelledby="metrics-otlp-heading">
  <h3 id="metrics-otlp-heading">OTLP 내보내기 (선택)</h3>
  <p className="muted">주소를 넣으면 {view.otlp.intervalSeconds}초마다 OTLP/HTTP JSON(<code>/v1/metrics</code>)으로 같은 지표를 보냅니다. 비워 두면 꺼집니다(기본).</p>
  <form className="metrics-form" onSubmit={event=>void submit(event)}>
   <label>수신 주소<input type="url" value={endpoint} placeholder="http://127.0.0.1:4318" onChange={event=>setEndpoint(event.target.value)}/></label>
   <label>헤더 (인증 키 등, 저장 후에는 이름만 보입니다)
    <textarea rows={3} value={headers} placeholder={view.otlp.headerNames.length?'저장됨: '+view.otlp.headerNames.join(', ')+' — 비워 두면 유지, "-"만 적으면 지움':'Authorization: Bearer …'} onChange={event=>setHeaders(event.target.value)}/>
   </label>
   <div className="metrics-actions"><button type="submit" disabled={busy}>저장</button></div>
  </form>
  <Messages error={error} notice={notice}/>
  {view.otlp.endpoint&&<p className="metrics-small">마지막 전송: {last.at?when(last.at)+' · '+(last.ok?'성공 (HTTP '+last.status+')':'실패 '+(last.error??'')):'아직 없음'}</p>}
 </section>;
}

export function MetricsSettings(){
 const query=useQuery(metricsSettingsQuery);
 if(query.isPending)return <p role="status">불러오는 중…</p>;
 if(query.isError||!query.data)return <p className="error" role="alert">{failure(query.error,'관측성 설정을 읽지 못했습니다.')}</p>;
 return <div className="metrics-settings"><Token view={query.data}/><Otlp key={query.data.otlp.endpoint??''} view={query.data}/></div>;
}
