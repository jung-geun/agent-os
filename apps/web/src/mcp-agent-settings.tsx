import {useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {mcpConnectExamples,mcpDefaultModes,mcpLimits,type McpClientCreated,type McpClientView,type McpMode,type McpStatus,type McpTrust} from '@agent-os/contracts/mcp-agent';
import {api} from './api.ts';
import './api-tokens.css';

/*
 * 설정 → 외부 에이전트(MCP) (apps/control/src/mcp-agent.ts, docs/mcp-server.md): the owner turns AgentOS's MCP server for external
 * agents on or off, issues a token per client (name, scope agent / agent:read, trust level, allowed work folders and permission
 * modes, expiry), copies the connection lines for Claude Code, Codex and other MCP clients, sees the recent calls and revokes.
 * A new token is shown exactly once.
 */
export const mcpAgentQuery=queryOptions({queryKey:['mcp-agent'],queryFn:()=>api<McpStatus>('/api/mcp-agent'),refetchInterval:15_000});
const when=(value:string|null)=>{if(!value)return '—';const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'short'});};
const failure=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';
const trustLabel:Record<McpTrust,string>={standard:'표준 (위험 작업은 소유자 확인)',trusted:'신뢰 (소유자처럼 — 관리 도구 제외)'};
const modeLabel:Record<McpMode,string>={auto:'auto (확인 없이 실행)',acceptEdits:'acceptEdits (편집만 바로, 명령은 확인)',manual:'manual (편집·명령 모두 확인)',plan:'plan (읽기·계획만)'};
const stateLabel:Record<McpClientView['state'],string>={active:'사용 중',expired:'만료',revoked:'폐기됨'};
const endpoint=(path:string)=>(typeof window==='undefined'?'http://127.0.0.1:4000':window.location.origin)+path;

function useAction(){
 const cache=useQueryClient();
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 async function run<T>(work:()=>Promise<T>,message?:(value:T)=>string):Promise<T|undefined>{
  if(busy)return;
  setBusy(true);setError('');setNotice('');
  try{const value=await work();if(message)setNotice(message(value));await cache.invalidateQueries({queryKey:['mcp-agent']});return value;}
  catch(caught){setError(failure(caught));return;}
  finally{setBusy(false);}
 }
 return {busy,error,notice,run};
}
function Messages({error,notice}:{error:string;notice:string}){return <>{error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}</>;}
function Copy({text,label}:{text:string;label:string}){
 const [state,setState]=useState('');
 const copy=async()=>{try{await navigator.clipboard.writeText(text);setState('복사했습니다.');}catch{setState('복사하지 못했습니다. 직접 선택해서 복사하세요.');}};
 return <span className="api-token-copy"><button type="button" className="secondary" onClick={()=>void copy()} aria-label={label}>복사</button>{state&&<small role="status">{state}</small>}</span>;
}
/** The three connection examples; with the new token right after issuing, with a placeholder otherwise. */
function Connect({url,token}:{url:string;token?:string}){
 const examples=mcpConnectExamples(url,token);
 return <div className="api-token-examples">
  {([['Claude Code',examples.claudeCode],['Codex (~/.codex/config.toml)',examples.codex],['일반 MCP 클라이언트 (JSON)',examples.json]] as const).map(([label,text])=><div key={label}>
   <h4>{label}</h4><pre><code>{text}</code></pre><Copy text={text} label={label+' 연결 예시 복사'}/>
  </div>)}
 </div>;
}
function Issued({created,url,onClose}:{created:McpClientCreated;url:string;onClose:()=>void}){
 return <div className="api-token-issued" role="region" aria-labelledby="mcp-issued-heading">
  <h4 id="mcp-issued-heading">새 토큰: {created.item.name}</h4>
  <p><strong>지금 한 번만 보여 줍니다.</strong> 이 창을 닫으면 다시 볼 수 없으니 연결할 에이전트의 비밀 설정에 바로 넣으세요.</p>
  <div className="api-token-secret"><code>{created.token}</code><Copy text={created.token} label="새 MCP 토큰 복사"/></div>
  <Connect url={url} token={created.token}/>
  <button type="button" onClick={onClose}>복사했습니다, 닫기</button>
 </div>;
}

function Create({onCreated}:{onCreated:(created:McpClientCreated)=>void}){
 const {busy,error,notice,run}=useAction();
 const [name,setName]=useState(''),[access,setAccess]=useState<'agent'|'read'>('agent'),[trust,setTrust]=useState<McpTrust>('standard');
 const [roots,setRoots]=useState(''),[modes,setModes]=useState<McpMode[]>(mcpDefaultModes.standard),[days,setDays]=useState('90');
 const chooseTrust=(next:McpTrust)=>{setTrust(next);setModes(mcpDefaultModes[next]);};
 const toggle=(mode:McpMode)=>setModes(current=>current.includes(mode)?current.filter(item=>item!==mode):[...current,mode]);
 async function submit(event:FormEvent){
  event.preventDefault();
  const allowedRoots=roots.split('\n').map(line=>line.trim()).filter(Boolean);
  const created=await run(()=>api<McpClientCreated>('/api/mcp-agent/clients',{name:name.trim(),access,trust,allowedRoots:allowedRoots.length?allowedRoots:null,allowedModes:modes,expiresInDays:days==='never'?null:Number(days)}));
  if(created){setName('');setRoots('');onCreated(created);}
 }
 return <form className="api-token-form" onSubmit={event=>void submit(event)} aria-label="MCP 클라이언트 토큰 발급">
  <Messages error={error} notice={notice}/>
  <div className="api-token-row">
   <label>클라이언트 이름<input required maxLength={80} value={name} placeholder="예: 노트북의 Claude Code" onChange={event=>setName(event.target.value)}/></label>
   <label>범위<select value={access} onChange={event=>setAccess(event.target.value as 'agent'|'read')}><option value="agent">agent — 태스크 만들기·보내기·취소·답하기</option><option value="read">agent:read — 읽기만</option></select></label>
   <label>신뢰 수준<select value={trust} onChange={event=>chooseTrust(event.target.value as McpTrust)}>{(['standard','trusted'] as const).map(value=><option key={value} value={value}>{trustLabel[value]}</option>)}</select></label>
   <label>만료<select value={days} onChange={event=>setDays(event.target.value)}>{[['7','7일'],['30','30일'],['90','90일'],['365','1년'],['never','만료 없음']].map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
  </div>
  <fieldset><legend>허용 권한 모드 (첫 번째가 기본)</legend>
   {(['acceptEdits','manual','plan','auto'] as const).map(mode=><label key={mode} className="api-token-check"><input type="checkbox" checked={modes.includes(mode)} disabled={mode==='auto'&&trust!=='trusted'} onChange={()=>toggle(mode)}/>{modeLabel[mode]}</label>)}
   <small>전체 권한(full)은 외부 에이전트에게 줄 수 없습니다. auto는 "신뢰" 클라이언트만.</small>
  </fieldset>
  <label>허용 작업 폴더 (한 줄에 하나, 절대 경로 · 비우면 어디든)<textarea rows={2} value={roots} placeholder="/Users/me/projects" onChange={event=>setRoots(event.target.value)}/></label>
  <button type="submit" disabled={busy||!name.trim()||!modes.length}>{busy?'발급 중…':'토큰 발급'}</button>
 </form>;
}

function Clients({items}:{items:McpClientView[]}){
 const {busy,error,notice,run}=useAction();
 const revoke=async(item:McpClientView)=>{
  if(!window.confirm('"'+item.name+'" 토큰을 폐기합니다. 이 클라이언트는 바로 401을 받고, 진행 중인 태스크는 게스트 권한으로 낮아집니다. 계속할까요?'))return;
  await run(()=>api('/api/mcp-agent/clients/'+encodeURIComponent(item.id),undefined,'DELETE'),()=>'"'+item.name+'" 토큰을 폐기했습니다.');
 };
 const changeTrust=async(item:McpClientView,trust:McpTrust)=>{
  if(trust==='trusted'&&!window.confirm('"'+item.name+'"을(를) 신뢰 클라이언트로 바꿉니다. 이 클라이언트는 auto 모드를 고르고 자기 태스크의 확인 카드를 직접 승인할 수 있습니다. 계속할까요?'))return;
  await run(()=>api('/api/mcp-agent/clients/'+encodeURIComponent(item.id),{trust},'PATCH'),()=>'"'+item.name+'"의 신뢰 수준을 바꿨습니다.');
 };
 return <>
  <Messages error={error} notice={notice}/>
  {!items.length?<p className="empty">발급한 MCP 클라이언트 토큰이 없습니다.</p>:
   <div className="table-scroll"><table className="table-stack table-stack-early"><caption>MCP 클라이언트</caption>
    <thead><tr><th scope="col">이름 · 토큰</th><th scope="col">범위</th><th scope="col">신뢰</th><th scope="col">모드 · 폴더</th><th scope="col">상태</th><th scope="col">마지막 사용</th><th scope="col">태스크</th><th scope="col">관리</th></tr></thead>
    <tbody>{items.map(item=><tr key={item.id} data-state={item.state}>
     <td className="cell-wide"><span className="cell-title">{item.name}</span><small><code>{item.prefix}_…</code> · 발급 {when(item.createdAt)} · 만료 {item.expiresAt?when(item.expiresAt):'없음'}</small></td>
     <td data-label="범위"><code>{item.scope}</code></td>
     <td data-label="신뢰">{item.state==='active'?<select aria-label={item.name+' 신뢰 수준'} value={item.trust} disabled={busy} onChange={event=>void changeTrust(item,event.target.value as McpTrust)}><option value="standard">표준</option><option value="trusted">신뢰</option></select>:item.trust}</td>
     <td data-label="모드 · 폴더"><small>{item.allowedModes.join(', ')}<br/>{item.allowedRoots?.length?item.allowedRoots.join(', '):'폴더 제한 없음'}</small></td>
     <td data-label="상태"><span className="api-token-state" data-state={item.state}>{stateLabel[item.state]}</span></td>
     <td className="nowrap" data-label="마지막 사용">{when(item.lastUsedAt)}</td>
     <td data-label="태스크">{item.tasks}</td>
     <td data-label="관리">{item.state==='active'?<button type="button" className="danger" disabled={busy} onClick={()=>void revoke(item)} aria-label={item.name+' 토큰 폐기'}>폐기</button>:'—'}</td>
    </tr>)}</tbody></table></div>}
 </>;
}

function Recent({recent}:{recent:McpStatus['recent']}){
 if(!recent.length)return <p className="empty">아직 요청이 없습니다.</p>;
 return <div className="table-scroll"><table className="table-stack"><caption>최근 요청 (최대 {mcpLimits.auditKept}개, 감사 기록에도 남습니다)</caption>
  <thead><tr><th scope="col">시각</th><th scope="col">클라이언트</th><th scope="col">도구</th><th scope="col">태스크</th><th scope="col">결과</th></tr></thead>
  <tbody>{recent.slice(0,50).map((entry,index)=><tr key={entry.at+index}>
   <td className="nowrap" data-label="시각">{when(entry.at)}</td><td data-label="클라이언트">{entry.clientName||'—'}</td><td data-label="도구"><code>{entry.tool}</code></td>
   <td data-label="태스크">{entry.taskId?<code>{entry.taskId.slice(0,8)}</code>:'—'}</td><td data-label="결과">{entry.ok?'성공':'실패 · '+(entry.code??'')}</td>
  </tr>)}</tbody></table></div>;
}

export function McpAgentSettings(){
 const query=useQuery(mcpAgentQuery);
 const {busy,error,notice,run}=useAction();
 const [created,setCreated]=useState<McpClientCreated|null>(null);
 const status=query.data;
 if(query.isPending)return <section className="api-tokens"><h2>외부 에이전트(MCP)</h2><p role="status">불러오는 중…</p></section>;
 if(!status)return <section className="api-tokens"><h2>외부 에이전트(MCP)</h2><p className="error" role="alert">{failure(query.error)}</p></section>;
 const url=endpoint(status.path);
 const toggle=()=>run(()=>api<{enabled:boolean}>('/api/mcp-agent/settings',{enabled:!status.enabled},'PUT'),value=>value.enabled?'외부 에이전트(MCP) 연결을 켰습니다.':'외부 에이전트(MCP) 연결을 껐습니다. 이제 모든 요청이 404를 받습니다.');
 return <section aria-labelledby="mcp-agent-heading" className="api-tokens">
  <h2 id="mcp-agent-heading">외부 에이전트(MCP)</h2>
  <p>Claude Code·Codex 같은 다른 에이전트가 MCP로 이 AgentOS에 작업(태스크)을 맡기고, 결과를 바로 또는 나중에 확인합니다. 외부 에이전트의 지시는 <strong>신뢰할 수 없는 입력</strong>으로 다루며 소유자 권한을 얻지 않습니다. 자세한 내용은 docs/mcp-server.md.</p>
  <Messages error={error} notice={notice}/>
  <div className="api-token-row">
   <label className="api-token-check"><input type="checkbox" checked={status.enabled} disabled={busy} onChange={()=>void toggle()}/>외부 에이전트(MCP) 연결 허용 {status.enabled?'(켜짐)':'(꺼짐 — 기본값)'}</label>
  </div>
  <p>주소: <code>{url}</code> <Copy text={url} label="MCP 주소 복사"/> · 이 Mac 밖(tailnet·외부 프록시)에서의 요청은 설정 → API 토큰의 접속 허용 범위를 따릅니다.</p>
  {created&&<Issued created={created} url={url} onClose={()=>setCreated(null)}/>}
  <h3>토큰 발급</h3>
  <Create onCreated={setCreated}/>
  <h3>클라이언트</h3>
  <Clients items={status.items}/>
  <h3>연결 방법</h3>
  <Connect url={url}/>
  <h3>최근 요청</h3>
  <Recent recent={status.recent}/>
 </section>;
}
