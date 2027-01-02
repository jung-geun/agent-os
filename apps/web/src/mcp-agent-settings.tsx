import {createContext,useContext,useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {a2aConnectExamples,externalAgentScopeLabels,checkMcpConnection,mcpCheckCommand,mcpConnectionUrl,mcpConnectExamples,mcpOAuthExamples,mcpDefaultEnv,mcpEnvHint,mcpEnvNameOk,mcpProxyHint,type McpConnectionResult,mcpDefaultModes,mcpLimits,type ExternalAgentConnection,type ExternalAgentKind,type ExternalAgentScope,type ExternalAgentTestResult,type McpClientCreated,type McpClientView,type McpMode,type McpStatus,type McpTrust} from '@agent-os/contracts/mcp-agent';
import {api} from './api.ts';
import './api-tokens.css';
import './external-agents-settings.css';
import {errorText,whenShort} from './format.ts';
import {Messages,Copy} from './ui-bits.tsx';

/*
 * 설정 → 외부 에이전트 연결 (apps/control/src/mcp-agent.ts, a2a-agent.ts, external-agent-access.ts, docs/mcp-server.md): the two ways
 * another agent hands AgentOS work, MCP and A2A, each a section of its own with its switch, its network scope and the addresses that
 * answer now, its connection test, its tokens and its recent calls. Neither shares anything with 설정 → API 토큰. A new token is shown
 * exactly once.
 */
interface Kind {kind:ExternalAgentKind;label:string;base:string}
const kinds:Record<ExternalAgentKind,Kind>={mcp:{kind:'mcp',label:'MCP',base:'/api/mcp-agent'},a2a:{kind:'a2a',label:'A2A',base:'/api/a2a-agent'}};
const KindContext=createContext<Kind>(kinds.mcp);
export const externalAgentQuery=(kind:ExternalAgentKind)=>queryOptions({queryKey:['external-agent',kind],queryFn:()=>api<McpStatus>(kinds[kind].base),refetchInterval:15_000});
const trustLabel:Record<McpTrust,string>={standard:'표준 (위험 작업은 소유자 확인)',trusted:'신뢰 (소유자처럼 — 관리 도구 제외)'};
const modeLabel:Record<McpMode,string>={auto:'auto (확인 없이 실행)',acceptEdits:'acceptEdits (편집만 바로, 명령은 확인)',manual:'manual (편집·명령 모두 확인)',plan:'plan (읽기·계획만)',dontAsk:'dontAsk (허용된 도구만, 나머지는 거절)'};
const stateLabel:Record<McpClientView['state'],string>={active:'사용 중',expired:'만료',revoked:'폐기됨'};
const originOf=(url:string)=>new URL(url).origin;

function useAction(){
 const cache=useQueryClient(),{kind}=useContext(KindContext);
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 async function run<T>(work:()=>Promise<T>,message?:(value:T)=>string):Promise<T|undefined>{
  if(busy)return;
  setBusy(true);setError('');setNotice('');
  try{const value=await work();if(message)setNotice(message(value));await cache.invalidateQueries({queryKey:['external-agent',kind]});return value;}
  catch(caught){setError(errorText(caught));return;}
  finally{setBusy(false);}
 }
 return {busy,error,notice,run};
}
function McpConnect({url}:{url:string}){
 const [env,setEnv]=useState(mcpDefaultEnv);
 const valid=mcpEnvNameOk(env);
 const examples=mcpConnectExamples(url,valid?env:mcpDefaultEnv);
 return <>
  <label>환경 변수 이름 (Codex·Claude Code) <input autoComplete="off" spellCheck={false} value={env} onChange={event=>setEnv(event.target.value)} aria-invalid={!valid}/></label>
  <p role={valid?undefined:'alert'}>{mcpEnvHint}</p>
  <p>클라이언트가 실행되는 환경에 토큰을 설정하고 다시 시작하세요. Claude Code의 예시는 프로젝트의 <code>.mcp.json</code>에 추가합니다.</p>
  <div className="api-token-examples">
  {([['Codex (~/.codex/config.toml)',examples.codex],['Claude Code (.mcp.json)',examples.claudeCode],['일반 MCP 클라이언트 (Streamable HTTP JSON)',examples.json]] as const).map(([label,text],index)=><div key={label}>
   <h4>{label}</h4>{(valid||index===2)&&<><pre><code>{text}</code></pre><Copy text={text} label={label+' 연결 예시 복사'}/></>}
  </div>)}
  </div>
 </>;
}
function Connect({url,token}:{url:string;token?:string}){
 const {kind}=useContext(KindContext);
 if(kind==='mcp')return <McpConnect url={url}/>;
 const a2a=a2aConnectExamples(originOf(url),token);
 const rows=[['에이전트 카드 주소',a2a.card],['A2A 주소 (JSON-RPC, 1.0)',a2a.endpoint],['첫 요청 (curl)',a2a.curl]] as const;
 return <div className="external-agent-examples">
  {(rows).map(([label,text])=><div key={label} className="api-token-example">
   <div className="api-token-example-head"><h4>{label}</h4><Copy text={text} label={label+' 복사'}/></div><pre className="api-token-code"><code>{text}</code></pre>
  </div>)}
 </div>;
}
function ConnectionCheck({url,currentUrl}:{url:string;currentUrl:string}){
 const [result,setResult]=useState<McpConnectionResult|null>(null);
 const [busy,setBusy]=useState(false);
 const command=mcpCheckCommand(url);
 const submit=async(event:FormEvent<HTMLFormElement>)=>{
  event.preventDefault();
  if(busy||url!==currentUrl)return;
  const form=event.currentTarget,token=String(new FormData(form).get('token')??'').trim();
  form.reset();setBusy(true);setResult(null);
  try{setResult(await checkMcpConnection(mcpConnectionUrl(url),token||undefined));}
  catch{setResult({code:'invalid_url',hint:'원격 MCP에는 HTTPS 주소를 사용하세요.'});}
  finally{setBusy(false);}
 };
 return <>
  <h3>연결 확인</h3>
  {url===currentUrl&&<form onSubmit={event=>void submit(event)}>
   <label>MCP 토큰 (선택) <input name="token" type="password" autoComplete="off"/></label>{' '}
   <button disabled={busy} type="submit">{busy?'확인 중…':'이 브라우저에서 확인'}</button>
   <p>토큰을 비워 두면 응답이 AgentOS에서 왔는지만 확인합니다. 입력한 값은 이 검사에만 사용합니다.</p>
   {result&&<p role="status"><code>{result.code}</code>{result.status?' · HTTP '+result.status:''} — {result.hint}</p>}
  </form>}
  <p>다른 컴퓨터 또는 Codex에서만 실패하면 그 컴퓨터에서 검사하세요. 브라우저 결과는 네이티브 클라이언트의 프록시 판정과 다를 수 있습니다.</p>
  <pre><code>{command}</code></pre><Copy text={command} label="연결 확인 명령 복사"/>
  <p>{mcpProxyHint}</p>
 </>;
}
function Issued({created,url,onClose}:{created:McpClientCreated;url:string;onClose:()=>void}){
 const {kind,label}=useContext(KindContext);
 return <div className="api-token-issued" role="region" aria-labelledby={kind+'-issued-heading'}>
  <h4 id={kind+'-issued-heading'}>새 토큰: {created.item.name}</h4>
  <p><strong>지금 한 번만 보여 줍니다.</strong> 이 창을 닫으면 다시 볼 수 없으니 연결할 에이전트의 비밀 설정에 바로 넣으세요.</p>
  <div className="api-token-secret"><code>{created.token}</code><Copy text={created.token} label={'새 '+label+' 토큰 복사'}/></div>
  {kind==='a2a'&&<Connect url={url} token={created.token}/>}
  <button type="button" onClick={onClose}>복사했습니다, 닫기</button>
 </div>;
}

function Create({onCreated}:{onCreated:(created:McpClientCreated)=>void}){
 const {busy,error,notice,run}=useAction(),{base,label}=useContext(KindContext);
 const [name,setName]=useState(''),[access,setAccess]=useState<'agent'|'read'>('agent'),[trust,setTrust]=useState<McpTrust>('standard');
 const [roots,setRoots]=useState(''),[modes,setModes]=useState<McpMode[]>(mcpDefaultModes.standard),[days,setDays]=useState('90');
 const chooseTrust=(next:McpTrust)=>{setTrust(next);setModes(mcpDefaultModes[next]);};
 const toggle=(mode:McpMode)=>setModes(current=>current.includes(mode)?current.filter(item=>item!==mode):[...current,mode]);
 async function submit(event:FormEvent){
  event.preventDefault();
  const allowedRoots=roots.split('\n').map(line=>line.trim()).filter(Boolean);
  const created=await run(()=>api<McpClientCreated>(base+'/clients',{name:name.trim(),access,trust,allowedRoots:allowedRoots.length?allowedRoots:null,allowedModes:modes,expiresInDays:days==='never'?null:Number(days)}));
  if(created){setName('');setRoots('');onCreated(created);}
 }
 return <form className="api-token-form" onSubmit={event=>void submit(event)} aria-label={label+' 클라이언트 토큰 발급'}>
  <Messages error={error} notice={notice}/>
  <div className="api-token-row">
   <label>클라이언트 이름<input required maxLength={80} value={name} placeholder={'예: 노트북의 '+(label==='MCP'?'Claude Code':'조사 에이전트')} onChange={event=>setName(event.target.value)}/></label>
   <label>범위<select value={access} onChange={event=>setAccess(event.target.value as 'agent'|'read')}><option value="agent">agent — 태스크 만들기·보내기·취소·답하기</option><option value="read">agent:read — 읽기만</option></select></label>
   <label>신뢰 수준<select value={trust} onChange={event=>chooseTrust(event.target.value as McpTrust)}>{(['standard','trusted'] as const).map(value=><option key={value} value={value}>{trustLabel[value]}</option>)}</select></label>
   <label>만료<select value={days} onChange={event=>setDays(event.target.value)}>{[['7','7일'],['30','30일'],['90','90일'],['365','1년'],['never','만료 없음']].map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
  </div>
  <fieldset><legend>허용 권한 모드 (첫 번째가 기본)</legend>
   {(['acceptEdits','manual','plan','dontAsk','auto'] as const).map(mode=><label key={mode} className="api-token-check"><input type="checkbox" checked={modes.includes(mode)} disabled={mode==='auto'&&trust!=='trusted'} onChange={()=>toggle(mode)}/>{modeLabel[mode]}</label>)}
   <small>전체 권한(full)은 외부 에이전트에게 줄 수 없습니다. auto는 "신뢰" 클라이언트만.</small>
  </fieldset>
  <label>허용 작업 폴더 (한 줄에 하나, 절대 경로 · 비우면 어디든)<textarea rows={2} value={roots} placeholder="/Users/me/projects" onChange={event=>setRoots(event.target.value)}/></label>
  <button type="submit" disabled={busy||!name.trim()||!modes.length}>{busy?'발급 중…':'토큰 발급'}</button>
 </form>;
}

function Clients({items}:{items:McpClientView[]}){
 const {busy,error,notice,run}=useAction(),{base,label}=useContext(KindContext);
 const revoke=async(item:McpClientView)=>{
  if(!window.confirm('"'+item.name+'" 토큰을 폐기합니다. 이 클라이언트는 바로 401을 받고, 진행 중인 태스크는 게스트 권한으로 낮아집니다. 계속할까요?'))return;
  await run(()=>api(base+'/clients/'+encodeURIComponent(item.id),undefined,'DELETE'),()=>'"'+item.name+'" 토큰을 폐기했습니다.');
 };
 const changeTrust=async(item:McpClientView,trust:McpTrust)=>{
  if(trust==='trusted'&&!window.confirm('"'+item.name+'"을(를) 신뢰 클라이언트로 바꿉니다. 이 클라이언트는 auto 모드를 고르고 자기 태스크의 확인 카드를 직접 승인할 수 있습니다. 계속할까요?'))return;
  await run(()=>api(base+'/clients/'+encodeURIComponent(item.id),{trust},'PATCH'),()=>'"'+item.name+'"의 신뢰 수준을 바꿨습니다.');
 };
 return <>
  <Messages error={error} notice={notice}/>
  {!items.length?<p className="empty">발급한 {label} 토큰이 없습니다.</p>:
   <div className="table-scroll"><table className="table-stack table-stack-early"><caption>{label} 클라이언트</caption>
    <thead><tr><th scope="col">이름 · 토큰</th><th scope="col">범위</th><th scope="col">신뢰</th><th scope="col">모드 · 폴더</th><th scope="col">상태</th><th scope="col">마지막 사용</th><th scope="col">태스크</th><th scope="col">관리</th></tr></thead>
    <tbody>{items.map(item=><tr key={item.id} data-state={item.state}>
     <td className="cell-wide"><span className="cell-title">{item.name}</span><small><code>{item.prefix}_…</code> · 발급 {whenShort(item.createdAt)} · 만료 {item.expiresAt?whenShort(item.expiresAt):'없음'}</small></td>
     <td data-label="범위"><code>{item.scope}</code></td>
     <td data-label="신뢰">{item.state==='active'?<select aria-label={item.name+' 신뢰 수준'} value={item.trust} disabled={busy} onChange={event=>void changeTrust(item,event.target.value as McpTrust)}><option value="standard">표준</option><option value="trusted">신뢰</option></select>:item.trust}</td>
     <td data-label="모드 · 폴더"><small>{item.allowedModes.join(', ')}<br/>{item.allowedRoots?.length?item.allowedRoots.join(', '):'폴더 제한 없음'}</small></td>
     <td data-label="상태"><span className="api-token-state" data-state={item.state}>{stateLabel[item.state]}</span></td>
     <td className="nowrap" data-label="마지막 사용">{whenShort(item.lastUsedAt)}</td>
     <td data-label="태스크">{item.tasks}</td>
     <td data-label="관리">{item.state==='active'?<button type="button" className="danger" disabled={busy} onClick={()=>void revoke(item)} aria-label={item.name+' 토큰 폐기'}>폐기</button>:'—'}</td>
    </tr>)}</tbody></table></div>}
 </>;
}

function Recent({recent}:{recent:McpStatus['recent']}){
 if(!recent.length)return <p className="empty">아직 요청이 없습니다.</p>;
 return <div className="table-scroll"><table className="table-stack table-stack-early"><caption>최근 요청 (최대 {mcpLimits.auditKept}개, 감사 기록에도 남습니다)</caption>
  <thead><tr><th scope="col">시각</th><th scope="col">클라이언트</th><th scope="col">도구</th><th scope="col">태스크</th><th scope="col">결과</th></tr></thead>
  <tbody>{recent.slice(0,50).map((entry,index)=><tr key={entry.at+index}>
   <td className="nowrap" data-label="시각">{whenShort(entry.at)}</td><td data-label="클라이언트">{entry.clientName||'—'}</td><td data-label="도구"><code>{entry.tool}</code></td>
   <td className="nowrap" data-label="태스크">{entry.taskId?<code>{entry.taskId.slice(0,8)}</code>:'—'}</td><td data-label="결과">{entry.ok?'성공':'실패 · '+(entry.code??'')}</td>
  </tr>)}</tbody></table></div>;
}

const networkLabel={local:'이 Mac',tailnet:'tailnet',public:'공개 주소'} as const;
/** Who can connect now and the exact address to use from there, and the scope itself. */
function Access({connection}:{connection:ExternalAgentConnection}){
 const {busy,error,notice,run}=useAction(),{kind,label,base}=useContext(KindContext);
 const save=async(scope:ExternalAgentScope)=>{
  const wide=connection.scope==='public'||connection.scope==='external';
  if(scope==='public'&&!wide&&!window.confirm(label+' 연결을 공개 주소까지 엽니다.\n\n인터넷 어디서든 '+label+' 토큰만 있으면 에이전트에게 작업을 맡길 수 있습니다. 토큰은 계속 필요합니다. 계속할까요?'))return;
  await run(()=>api(base+'/scope',{scope,confirm:true},'PUT'),()=>label+' 접속 범위를 바꿨습니다. API 토큰과 '+(kind==='mcp'?'A2A':'MCP')+' 범위는 그대로입니다.');
 };
 const choices:ExternalAgentScope[]=['local','tailnet','public',...connection.scope==='external'?['external' as const]:[]];
 return <div className="external-agent-access">
  <Messages error={error} notice={notice}/>
  <label className="external-agent-scope">{label} 접속 범위<select value={connection.scope} disabled={busy} onChange={event=>void save(event.target.value as ExternalAgentScope)}>{choices.map(value=><option key={value} value={value}>{externalAgentScopeLabels[value]}</option>)}</select></label>
  <p className="external-agent-note">설정 → API 토큰의 접속 범위와 별개입니다. 하나를 바꿔도 다른 것은 바뀌지 않습니다.</p>
  {connection.migrated&&<p className="external-agent-note">업데이트 전에 연결되던 범위(<strong>{externalAgentScopeLabels[connection.migrated.scope]}</strong>)를 {whenShort(connection.migrated.at)}에 한 번 이어받았습니다. 더 좁히려면 위에서 고르세요.</p>}
  <ul className="external-agent-networks" aria-label={label+'로 연결할 수 있는 곳'}>{connection.networks.map((item,index)=><li key={item.network+index} data-open={item.allowed}>
   <strong>{networkLabel[item.network]}</strong><span className="external-agent-open">{item.allowed?'열림':'닫힘'}</span>
   {item.url?<span className="external-agent-address"><code>{item.cardUrl??item.url}</code><Copy text={item.cardUrl??item.url} label={networkLabel[item.network]+' '+label+' 주소 복사'}/></span>:<span className="external-agent-address">{item.note}</span>}
  </li>)}</ul>
 </div>;
}
const stepLabel={ok:'정상',warning:'확인 필요',failed:'실패',skipped:'건너뜀'} as const;
function ConnectionTest({connection}:{connection:ExternalAgentConnection|null}){
 const {busy,error,run}=useAction(),{kind,label,base}=useContext(KindContext);
 const [via,setVia]=useState<'local'|'tailnet'|'public'>('local'),[token,setToken]=useState(''),[result,setResult]=useState<ExternalAgentTestResult|null>(null);
 const start=async()=>{setResult(null);const done=await run(()=>api<ExternalAgentTestResult>(base+'/test',{via,...token.trim()?{token:token.trim()}:{}}));if(done)setResult(done);};
 const has=(network:string)=>connection?.networks.some(item=>item.network===network&&item.url)===true;
 return <div className="external-agent-test">
  <div className="external-agent-test-form">
   <label>시험할 주소<select value={via} onChange={event=>setVia(event.target.value as typeof via)}>{(['local','tailnet','public'] as const).map(value=><option key={value} value={value} disabled={value!=='local'&&!has(value)}>{networkLabel[value]}</option>)}</select></label>
   <label>확인할 토큰 (선택)<input type="password" value={token} autoComplete="off" spellCheck={false} placeholder="비우면 시험용 읽기 토큰" onChange={event=>setToken(event.target.value)}/></label>
   <button type="button" className="secondary" disabled={busy} onClick={()=>void start()}>{busy?'시험 중…':label+' 연결 시험'}</button>
  </div>
  <Messages error={error} notice=""/>
  {result&&<div role="status"><p>{result.ok?'연결할 수 있습니다.':'연결할 수 없습니다. 실패한 단계를 고친 뒤 다시 시험하세요.'}</p>
   <ol className="external-agent-steps" aria-label={kind+' 연결 시험 결과'}>{result.steps.map(step=><li key={step.id} data-state={step.state}><strong>{step.label}</strong><span className="external-agent-step-state">{stepLabel[step.state]}</span><span>{step.detail}</span></li>)}</ol></div>}
 </div>;
}

/** OAuth sign-in for MCP clients: the setting `mcp.taskOAuth`, saved through the same owner route as 설정 → AgentOS 설정. */
function OAuth({oauth,mcpEnabled}:{oauth:NonNullable<McpStatus['oauth']>;mcpEnabled:boolean}){
 const {busy,error,notice,run}=useAction();
 const toggle=()=>{
  const value=!oauth.enabled;
  if(value&&!window.confirm('MCP OAuth 로그인을 켭니다.\n\n외부 MCP 클라이언트가 토큰 복사 없이 접근 권한을 요청할 수 있게 됩니다. 권한은 소유자가 동의 화면에서 승인해야 생깁니다. 계속할까요?'))return;
  void run(()=>api('/api/agentos-settings/mcp.taskOAuth',{value,...value?{confirm:true}:{}},'PUT'),()=>value?'OAuth 로그인을 켰습니다. 재시작 없이 바로 적용됩니다.':'OAuth 로그인을 껐습니다. aos_mcp_ 받은 접근도 꺼져 있는 동안에는 쓸 수 없습니다.');
 };
 return <>
  <h4>OAuth 로그인</h4>
  <Messages error={error} notice={notice}/>
  <label className="api-token-check"><input type="checkbox" role="switch" checked={oauth.enabled} disabled={busy||oauth.forced} onChange={toggle}/><span>MCP OAuth 로그인 허용 {oauth.enabled?'(켜짐)':'(꺼짐)'}</span></label>
  {oauth.forced&&<p className="external-agent-note">환경 변수 <code>AGENTOS_MCP_AGENT_OAUTH=1</code>로 켜져 있어 여기서는 끌 수 없습니다.</p>}
  <p className="external-agent-note">토큰을 복사하는 대신 클라이언트가 로그인을 요청하고 소유자가 브라우저에서 승인합니다. 접근은 1시간 뒤 만료되고 아래 토큰 목록에서 폐기할 수 있습니다. 접속 범위는 넓어지지 않습니다.</p>
  {oauth.enabled&&<details className="external-agent-more"><summary>OAuth로 연결하는 방법</summary>
   {!mcpEnabled&&<p role="alert">MCP 연결이 꺼져 있습니다. 위에서 먼저 켜세요.</p>}
   <p className="external-agent-note">OAuth는 <code>{oauth.url}</code> 주소에서만 됩니다. 클라이언트와 승인하는 브라우저가 이 주소에 접속할 수 있어야 하며, 브라우저에 소유자로 로그인해 있어야 합니다.</p>
   <div className="external-agent-examples">{mcpOAuthExamples(oauth.url).map(item=><div key={item.client} className="api-token-example">
    <div className="api-token-example-head"><h4>{item.client}</h4><Copy text={item.text} label={item.client+' OAuth 연결 방법 복사'}/></div><p className="external-agent-note">{item.note}</p><pre className="api-token-code"><code>{item.text}</code></pre>
   </div>)}</div>
  </details>}
 </>;
}

const intro:Record<ExternalAgentKind,string>={mcp:'Claude Code·Codex처럼 MCP를 쓰는 에이전트가 도구로 작업을 맡기고 결과를 확인합니다.',a2a:'A2A(Agent2Agent) 1.0을 쓰는 에이전트가 에이전트 카드를 읽고 작업을 맡깁니다.'};
function ConnectionSection(){
 const {kind,label,base}=useContext(KindContext),query=useQuery(externalAgentQuery(kind));
 const {busy,error,notice,run}=useAction();
 const [created,setCreated]=useState<McpClientCreated|null>(null),[selectedUrl,setSelectedUrl]=useState('');
 const status=query.data,heading='external-agent-'+kind;
 if(!status)return <section className="api-token-section" aria-labelledby={heading}><h3 id={heading}>{label} 연결</h3>{query.isPending?<p role="status">불러오는 중…</p>:<p className="error" role="alert">{errorText(query.error)}</p>}</section>;
 const networks=status.connection?.networks??[],best=[...networks].reverse().find(item=>item.allowed&&item.url)??networks[0],url=best?.url??window.location.origin+status.path;
 const currentUrl=window.location.origin+status.path;
 const addresses=[...new Set([currentUrl,...networks.flatMap(row=>row.url?[row.url]:[])])];
 const setupUrl=addresses.includes(selectedUrl)?selectedUrl:url;
 const lastUsed=status.items.map(item=>item.lastUsedAt).filter(value=>value!==null).sort().at(-1)??null;
 const toggle=()=>run(()=>api<{enabled:boolean}>(base+'/settings',{enabled:!status.enabled},'PUT'),value=>value.enabled?label+' 연결을 켰습니다.':label+' 연결을 껐습니다. 이제 모든 '+label+' 요청이 404를 받습니다.');
 return <section className="api-token-section external-agent-section" aria-labelledby={heading}>
  <h3 id={heading}>{label} 연결</h3>
  <p>{intro[kind]}</p>
  <Messages error={error} notice={notice}/>
  <label className="api-token-check"><input type="checkbox" role="switch" checked={status.enabled} disabled={busy} onChange={()=>void toggle()}/><span>{label} 연결 허용 {status.enabled?'(켜짐)':'(꺼짐)'} · 마지막 사용 {whenShort(lastUsed)}</span></label>
  {status.connection&&<Access connection={status.connection}/>}
  {status.oauth&&<OAuth oauth={status.oauth} mcpEnabled={status.enabled}/>}
  <h4>연결 시험</h4>
  <ConnectionTest connection={status.connection??null}/>
  <h4>{label} 토큰</h4>
  <p className="external-agent-note">이 토큰은 {label} 연결에서만 쓸 수 있습니다. API 토큰이나 {kind==='mcp'?'A2A':'MCP'} 토큰은 여기서 받지 않습니다.</p>
  {created&&<Issued created={created} url={url} onClose={()=>setCreated(null)}/>}
  <Clients items={status.items}/>
  <details className="external-agent-more"><summary>{label} 토큰 발급</summary><Create onCreated={setCreated}/></details>
  <details className="external-agent-more"><summary>{label} 연결 방법</summary>
   {kind==='mcp'&&addresses.length>1&&<label>연결 주소 <select value={setupUrl} onChange={event=>setSelectedUrl(event.target.value)}>{addresses.map(address=><option key={address} value={address}>{address}</option>)}</select></label>}
   <Connect url={kind==='mcp'?setupUrl:url}/>
   {kind==='mcp'&&<ConnectionCheck key={setupUrl} url={setupUrl} currentUrl={currentUrl}/>}
  </details>
  <details className="external-agent-more"><summary>{label} 최근 요청</summary><Recent recent={status.recent}/></details>
 </section>;
}

export function McpAgentSettings(){
 return <section aria-labelledby="mcp-agent-heading" className="api-tokens">
  <h2 id="mcp-agent-heading">외부 에이전트 연결</h2>
  <p>다른 에이전트가 이 AgentOS에 작업을 맡기는 두 가지 방법입니다. MCP와 A2A는 스위치·접속 범위·토큰을 따로 씁니다. 외부 에이전트의 지시는 <strong>신뢰할 수 없는 입력</strong>으로 다루며 소유자 권한을 얻지 않습니다.</p>
  {(['mcp','a2a'] as const).map(kind=><KindContext.Provider key={kind} value={kinds[kind]}><ConnectionSection/></KindContext.Provider>)}
 </section>;
}
