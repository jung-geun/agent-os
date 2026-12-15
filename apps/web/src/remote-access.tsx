import {useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {parsePublicOrigin,type RemoteAccessConfig,type RemoteAccessStatus,type RemoteCommand,type RemoteCommandResult,type RemoteHealth,type RemoteSession} from '@agent-os/contracts/remote-access';
import {api,ApiError} from './api.ts';
import './remote-access.css';

/*
 * 제어판 → 원격 접속 (apps/control/src/remote-access.ts): the console's public origin, Tailscale Serve and Cloudflare Tunnel detection
 * with the exact commands (copy; the predefined tailscale serve commands also run after a confirm), a server-side health check,
 * the optional trusted-proxy identity, the owner's active sessions with revoke, and the recent remote-access audit.
 */
export const remoteAccessQuery=queryOptions({queryKey:['remote-access'],queryFn:()=>api<RemoteAccessStatus>('/api/remote-access')});
export const remoteSessionsQuery=queryOptions({queryKey:['remote-access','sessions'],queryFn:()=>api<{items:RemoteSession[]}>('/api/remote-access/sessions')});
const when=(value:string)=>{const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'short'});};
const failure=(error:unknown,fallback:string)=>error instanceof Error?error.message:fallback;
const viaLabel={tailscale:'Tailscale',cloudflare:'Cloudflare Access',password:'비밀번호 로그인'} as const;

function useAction(){
 const cache=useQueryClient();
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 async function run<T>(work:()=>Promise<T>,message?:(value:T)=>string):Promise<T|undefined>{
  if(busy)return;
  setBusy(true);setError('');setNotice('');
  try{const value=await work();if(message)setNotice(message(value));await cache.invalidateQueries({queryKey:['remote-access']});return value;}
  catch(caught){setError(failure(caught,'요청을 처리하지 못했습니다.'));return;}
  finally{setBusy(false);}
 }
 const fail=(message:string)=>{setNotice('');setError(message);};
 return {busy,error,notice,run,fail};
}

function Messages({error,notice}:{error:string;notice:string}){
 return <>{error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}</>;
}

/** The risks, in plain words, before anything else. */
function Risks(){
 return <section className="remote-section remote-risks" aria-labelledby="remote-risks-heading">
  <h3 id="remote-risks-heading">먼저 알아 두세요</h3>
  <ul>
   <li>원격 접속을 열면 이 Mac의 AgentOS를 밖에서 조작할 수 있습니다. 에이전트는 파일·명령·브라우저를 다룰 수 있으니, 콘솔에 들어오는 사람은 사실상 이 Mac을 쓰는 것과 같습니다.</li>
   <li><strong>Tailscale Serve</strong>는 내 tailnet 기기에서만 열립니다(인터넷 공개 아님). <strong>Tailscale Funnel</strong>이나 Cloudflare 빠른 터널(trycloudflare.com)은 누구나 주소만 알면 들어올 수 있으니 콘솔에는 쓰지 마세요.</li>
   <li><strong>Cloudflare Tunnel</strong>은 반드시 Cloudflare Access(로그인 정책)를 앞에 두세요. Access 없이 연결하면 비밀번호 하나만 남습니다.</li>
   <li>신원 헤더를 믿는 기능을 켜면, 허용 목록의 계정은 <strong>비밀번호 없이</strong> 소유자로 로그인됩니다. 그 계정(Tailscale·Cloudflare 로그인)이 털리면 AgentOS도 열립니다. 2단계 인증을 켜 두세요.</li>
   <li>신원 헤더는 이 Mac에서 직접(루프백으로) 들어온 요청에만, 그리고 검증을 통과했을 때만 믿습니다. 이 Mac 자신이 tailnet 주소로 보낸 요청은 믿지 않으므로 이 Mac에서는 비밀번호로 로그인하세요.</li>
   <li>공개 주소를 바꾸면 다시 시작한 뒤에는 그 주소에서만 로그인됩니다. 주소가 아직 연결되지 않았다면 콘솔에 들어오지 못할 수 있으니, 연결과 상태 확인을 먼저 하세요.</li>
   <li>모르는 세션이 보이면 아래 목록에서 바로 종료하고 비밀번호를 바꾸세요.</li>
  </ul>
 </section>;
}

function PublicOrigin({status}:{status:RemoteAccessStatus}){
 const {busy,error,notice,run,fail}=useAction();
 const [value,setValue]=useState(status.publicOrigin.stored??'');
 const origin=status.publicOrigin;
 async function submit(next:string|null){
  if(next===origin.stored)return;
  const risk=next?'공개 주소를 '+next+'(으)로 저장합니다.\n\nAgentOS Control을 다시 시작한 뒤에는 웹 콘솔 로그인이 이 주소에서만 됩니다. 이 주소가 이 Mac으로 연결되어 있는지 먼저 확인하세요.\n\n계속할까요?':'공개 주소를 지웁니다.\n\n다시 시작한 뒤에는 이 Mac의 http://127.0.0.1 주소로만 콘솔에 들어올 수 있습니다.\n\n계속할까요?';
  if(!window.confirm(risk))return;
  await run(()=>api<{message:string}>('/api/remote-access/public-origin',{publicOrigin:next,confirm:true},'PUT'),result=>result.message+' · AgentOS Control을 다시 시작하면 적용됩니다.');
 }
 function save(event:FormEvent<HTMLFormElement>){
  event.preventDefault();
  let next:string;
  try{next=parsePublicOrigin(value);}catch(caught){fail(failure(caught,'주소가 올바르지 않습니다.'));return;}
  void submit(next);
 }
 return <section className="remote-section" aria-labelledby="remote-origin-heading">
  <h3 id="remote-origin-heading">공개 주소</h3>
  <p>링크·웹훅 주소·Discord 링크에 쓰이는 주소이며, 웹 콘솔 로그인은 이 주소에서만 됩니다. 에이전트 설정 <code>remote.publicOrigin</code>과 같은 값입니다.</p>
  <dl className="remote-facts">
   <div><dt>지금 쓰는 주소</dt><dd><code>{origin.running}</code></dd></div>
   <div><dt>저장된 공개 주소</dt><dd>{origin.stored?<code>{origin.stored}</code>:'없음'}</dd></div>
   {origin.env&&<div><dt>환경 변수</dt><dd><code>AGENT_OS_PUBLIC_URL={origin.env}</code> (저장된 값보다 우선합니다)</dd></div>}
  </dl>
  {origin.pendingRestart&&<p className="remote-note" role="status">저장된 주소는 AgentOS Control을 다시 시작해야 적용됩니다.</p>}
  <form className="remote-form" onSubmit={save}>
   <label>공개 주소 (https)<input type="url" inputMode="url" placeholder="https://mac.tail1234.ts.net" value={value} onChange={event=>setValue(event.target.value)} disabled={busy} spellCheck={false} autoComplete="off"/></label>
   <div className="remote-actions"><button type="submit" disabled={busy||!value.trim()}>저장</button>{origin.stored&&<button type="button" className="secondary" disabled={busy} onClick={()=>void submit(null)}>지우기</button>}</div>
  </form>
  <Messages error={error} notice={notice}/>
 </section>;
}

function CommandItem({command,onResult}:{command:RemoteCommand;onResult:(result:RemoteCommandResult)=>void}){
 const {busy,error,run}=useAction();
 const [copied,setCopied]=useState('');
 const copy=async()=>{try{await navigator.clipboard.writeText(command.display);setCopied('복사했습니다.');}catch{setCopied('복사하지 못했습니다. 직접 선택해서 복사하세요.');}};
 const execute=async()=>{
  if(!window.confirm('이 Mac에서 다음 명령을 실행합니다:\n\n'+command.display+'\n\n'+command.description+'\n\n계속할까요?'))return;
  const result=await run(()=>api<RemoteCommandResult>('/api/remote-access/commands/'+command.id+'/run',{confirm:true}));
  if(result)onResult(result);
 };
 return <li className="remote-command">
  <div className="remote-command-head"><strong>{command.title}</strong><small>{command.description}</small></div>
  <pre className="remote-command-text"><code>{command.display}</code></pre>
  <div className="remote-actions">
   <button type="button" className="secondary" onClick={()=>void copy()} aria-label={command.title+' 명령 복사'}>복사</button>
   {command.runnable&&<button type="button" disabled={busy} onClick={()=>void execute()} aria-label={command.title+' 명령 실행'}>{busy?'실행 중…':'실행'}</button>}
   {copied&&<span className="muted" role="status">{copied}</span>}
  </div>
  {!command.runnable&&command.blocked&&<p className="muted remote-small">{command.blocked}</p>}
  {error&&<p className="error" role="alert">{error}</p>}
 </li>;
}

function Commands({commands}:{commands:RemoteCommand[]}){
 const [result,setResult]=useState<RemoteCommandResult|null>(null);
 if(!commands.length)return null;
 return <>
  <ul className="remote-commands">{commands.map(command=><CommandItem key={command.id} command={command} onResult={setResult}/>)}</ul>
  {result&&<div className="remote-result" role="status">
   <p><strong>{result.ok?'완료':'실패'}</strong> · <code>{result.display}</code> · 종료 코드 {result.exitCode??'없음'} · {when(result.at)}</p>
   {result.output&&<pre className="remote-command-text"><code>{result.output}</code></pre>}
  </div>}
 </>;
}

function Health({urls}:{urls:string[]}){
 const {busy,error,run}=useAction();
 const [results,setResults]=useState<Record<string,RemoteHealth>>({});
 if(!urls.length)return <p className="muted">확인할 공개 주소나 터널 주소가 아직 없습니다.</p>;
 return <>
  <ul className="remote-health">{urls.map(url=>{const result=results[url];return <li key={url}>
   <code>{url}</code>
   <button type="button" className="secondary" disabled={busy} onClick={()=>void run(()=>api<RemoteHealth>('/api/remote-access/health',{url})).then(value=>{if(value)setResults(current=>({...current,[url]:value}));})} aria-label={url+' 상태 확인'}>상태 확인</button>
   {result&&<span className={result.ok?'remote-ok':'error'}>{result.ok?'정상':'문제'} · {result.detail}{result.latencyMs!==null?' · '+result.latencyMs+'ms':''}</span>}
  </li>;})}</ul>
  {error&&<p className="error" role="alert">{error}</p>}
 </>;
}

function Tailscale({status}:{status:RemoteAccessStatus}){
 const ts=status.tailscale;
 return <section className="remote-section" aria-labelledby="remote-tailscale-heading">
  <h3 id="remote-tailscale-heading">Tailscale</h3>
  <dl className="remote-facts">
   <div><dt>설치</dt><dd>{ts.installed?<>설치됨{ts.version?' · '+ts.version:''} · <code>{ts.path}</code></>:'찾지 못함 (tailscale.com/download에서 설치)'}</dd></div>
   {ts.installed&&<div><dt>로그인</dt><dd>{ts.loggedIn?'로그인됨'+(ts.login?' · '+ts.login:''):'로그인 안 됨'+(ts.backendState?' ('+ts.backendState+')':'')}</dd></div>}
   {ts.tailnet&&<div><dt>tailnet</dt><dd>{ts.tailnet}</dd></div>}
   {ts.installed&&<div><dt>MagicDNS 이름</dt><dd>{ts.magicDnsName?<code>{ts.magicDnsName}</code>:'없음 (관리 콘솔에서 MagicDNS·HTTPS를 켜세요)'}</dd></div>}
   {ts.serve&&<div><dt>tailscale serve</dt><dd>{ts.serve.mapped?<>AgentOS(포트 {status.controlPort})에 연결됨{ts.url&&<> · <code>{ts.url}</code></>}</>:ts.serve.entries.length?'다른 주소에 연결됨 — AgentOS에는 연결되지 않음':'연결된 주소 없음'}</dd></div>}
   {ts.serve?.entries.map(entry=><div key={entry.host+entry.path}><dt>serve 연결</dt><dd><code>{entry.host}{entry.path}</code> → <code>{entry.target}</code>{entry.funnel&&' · Funnel(인터넷 공개)'}</dd></div>)}
  </dl>
  {ts.serve?.funnel&&<p className="remote-note remote-warning" role="alert">Funnel이 켜져 있습니다: 인터넷의 누구나 이 주소로 들어올 수 있고, Funnel 요청에는 신원 헤더가 없습니다. 콘솔에는 Funnel을 쓰지 마세요.</p>}
  {ts.error&&<p className="error">{ts.error}</p>}
  <Commands commands={status.commands.filter(command=>command.provider==='tailscale')}/>
 </section>;
}

function Cloudflare({status}:{status:RemoteAccessStatus}){
 const cf=status.cloudflare;
 return <section className="remote-section" aria-labelledby="remote-cloudflare-heading">
  <h3 id="remote-cloudflare-heading">Cloudflare Tunnel</h3>
  <dl className="remote-facts">
   <div><dt>cloudflared</dt><dd>{cf.installed?<>설치됨{cf.version?' · '+cf.version:''} · <code>{cf.path}</code></>:'찾지 못함 (brew install cloudflared)'}</dd></div>
   <div><dt>실행 중인 터널</dt><dd>{cf.tunnels.length?cf.tunnels.map(tunnel=><span key={tunnel.metrics} className="remote-line">{tunnel.ready?'연결됨':'준비 안 됨'}{tunnel.connections!==null?' · 연결 '+tunnel.connections+'개':''} · 지표 <code>{tunnel.metrics}</code>{tunnel.quickTunnel&&<> · 빠른 터널 <code>{tunnel.quickTunnel}</code> (Access 보호 없음 — 콘솔에 쓰지 마세요)</>}</span>):'찾지 못함 (지표 포트 20241–20245 응답 없음)'}</dd></div>
  </dl>
  {cf.error&&<p className="error">{cf.error}</p>}
  <p className="muted remote-small">Cloudflare 명령은 대화형이거나 계속 실행되므로 터미널에서 직접 실행하세요. 터널 앞에 Zero Trust → Access 애플리케이션(허용할 이메일 정책)을 먼저 만드세요.</p>
  <Commands commands={status.commands.filter(command=>command.provider==='cloudflare')}/>
 </section>;
}

const lines=(text:string)=>text.split(/[\s,]+/).map(item=>item.trim()).filter(Boolean);
function Trust({config,detectedHost}:{config:RemoteAccessConfig;detectedHost:string|null}){
 const {busy,error,notice,run}=useAction();
 const [tailscale,setTailscale]=useState(config.tailscale.trustIdentity),[cloudflare,setCloudflare]=useState(config.cloudflare.trustIdentity);
 const [allowlist,setAllowlist]=useState(config.allowlist.join('\n')),[host,setHost]=useState(config.tailscale.host??'');
 const [team,setTeam]=useState(config.cloudflare.team??''),[audience,setAudience]=useState(config.cloudflare.audience??'');
 async function save(event:FormEvent<HTMLFormElement>){
  event.preventDefault();
  const enabling=(tailscale&&!config.tailscale.trustIdentity)||(cloudflare&&!config.cloudflare.trustIdentity);
  if(enabling&&!window.confirm('허용 목록의 계정은 Tailscale·Cloudflare 로그인만으로, 비밀번호 없이 소유자로 로그인됩니다.\n\n그 계정에 2단계 인증이 켜져 있는지 확인하세요. 계속할까요?'))return;
  const next={tailscale:{trustIdentity:tailscale,host:host.trim()||null},cloudflare:{trustIdentity:cloudflare,team:team.trim()||null,audience:audience.trim()||null},allowlist:lines(allowlist)};
  await run(()=>api<{config:RemoteAccessConfig}>('/api/remote-access/settings',next,'PUT'),()=>'신원 설정을 저장했습니다. 더 이상 믿지 않는 계정의 원격 세션은 종료했습니다.');
 }
 return <section className="remote-section" aria-labelledby="remote-trust-heading">
  <h3 id="remote-trust-heading">원격 신원으로 로그인 (선택)</h3>
  <p>Tailscale Serve가 붙이는 <code>Tailscale-User-Login</code>, Cloudflare Access가 붙이는 서명된 <code>Cf-Access-Jwt-Assertion</code>을 믿고, 허용 목록에 있는 계정이면 비밀번호 없이 소유자 세션을 만듭니다. 목록에 없는 계정은 거부(403)합니다. 쓰기 요청은 계속 CSRF 보호를 받습니다.</p>
  <form className="remote-form" onSubmit={event=>void save(event)}>
   <fieldset className="remote-fieldset"><legend>믿을 방식</legend>
    <label className="remote-check"><input type="checkbox" checked={tailscale} onChange={event=>setTailscale(event.target.checked)} disabled={busy}/>Tailscale Serve 신원</label>
    <label className="remote-check"><input type="checkbox" checked={cloudflare} onChange={event=>setCloudflare(event.target.checked)} disabled={busy}/>Cloudflare Access 신원 (JWT 검증)</label>
   </fieldset>
   <label>허용할 로그인·이메일 (한 줄에 하나)<textarea rows={3} value={allowlist} onChange={event=>setAllowlist(event.target.value)} disabled={busy} spellCheck={false} placeholder="me@example.com"/></label>
   <label>Tailscale MagicDNS 이름 (비우면 감지된 이름{detectedHost?': '+detectedHost:''})<input value={host} onChange={event=>setHost(event.target.value)} disabled={busy} spellCheck={false} autoComplete="off" placeholder={detectedHost??'mac.tail1234.ts.net'}/></label>
   <label>Cloudflare 팀 이름<input value={team} onChange={event=>setTeam(event.target.value)} disabled={busy} spellCheck={false} autoComplete="off" placeholder="myteam (myteam.cloudflareaccess.com)"/></label>
   <label>Cloudflare Access AUD 태그<input value={audience} onChange={event=>setAudience(event.target.value)} disabled={busy} spellCheck={false} autoComplete="off" placeholder="Access 애플리케이션 개요의 AUD 태그"/></label>
   <div className="remote-actions"><button type="submit" disabled={busy}>저장</button></div>
  </form>
  <Messages error={error} notice={notice}/>
 </section>;
}

function Sessions(){
 const sessions=useQuery(remoteSessionsQuery);
 const {busy,error,notice,run}=useAction();
 const revoke=async(session:RemoteSession)=>{
  if(!window.confirm(session.current?'지금 쓰고 있는 이 세션을 종료합니다. 다시 로그인해야 합니다. 계속할까요?':'이 세션을 종료합니다 ('+viaLabel[session.via]+(session.identity?' · '+session.identity:'')+'). 계속할까요?'))return;
  await run(()=>api('/api/remote-access/sessions/'+encodeURIComponent(session.id)+'/revoke',{}),()=>'세션을 종료했습니다.');
 };
 return <section className="remote-section" aria-labelledby="remote-sessions-heading">
  <h3 id="remote-sessions-heading">활성 세션</h3>
  <p>소유자로 로그인된 모든 세션입니다. 원격 신원으로 만든 세션에는 계정이 표시됩니다.</p>
  <Messages error={error} notice={notice}/>
  {sessions.isPending?<p role="status">세션 확인 중…</p>:sessions.error?<p className="error" role="alert">{failure(sessions.error,'세션을 불러오지 못했습니다.')}</p>:!sessions.data?.items.length?<p className="empty">활성 세션이 없습니다.</p>:
   <div className="table-scroll"><table className="table-stack table-stack-early"><caption>활성 소유자 세션</caption><thead><tr><th scope="col">방식 · 계정</th><th scope="col">접속 주소</th><th scope="col">브라우저</th><th scope="col">시작</th><th scope="col">만료</th><th scope="col">관리</th></tr></thead>
    <tbody>{sessions.data.items.map(session=><tr key={session.id}>
     <td className="cell-wide"><span className="cell-title">{viaLabel[session.via]}{session.current&&<span className="badge remote-badge">이 세션</span>}</span>{session.identity&&<small>{session.identity}</small>}</td>
     <td data-label="접속 주소">{session.client?<code>{session.client}</code>:'—'}</td>
     <td data-label="브라우저"><small>{session.userAgent??'—'}</small></td>
     <td className="nowrap" data-label="시작">{when(session.createdAt)}</td>
     <td className="nowrap" data-label="만료">{when(session.expiresAt)}</td>
     <td data-label="관리"><button type="button" className="danger" disabled={busy} onClick={()=>void revoke(session)} aria-label={viaLabel[session.via]+' 세션 종료 '+session.id.slice(0,8)}>종료</button></td>
    </tr>)}</tbody></table></div>}
 </section>;
}

function Audit({status}:{status:RemoteAccessStatus}){
 return <section className="remote-section" aria-labelledby="remote-audit-heading">
  <h3 id="remote-audit-heading">최근 기록</h3>
  {status.audit.length?<ul className="remote-audit">{status.audit.slice(0,15).map((entry,index)=><li key={entry.at+index}><span className="remote-audit-time">{when(entry.at)}</span> {entry.summary}</li>)}</ul>:<p className="empty">아직 기록이 없습니다.</p>}
 </section>;
}

export function RemoteAccessSettings(){
 const status=useQuery(remoteAccessQuery);
 const cache=useQueryClient();
 const [refreshing,setRefreshing]=useState(false);
 const refresh=async()=>{setRefreshing(true);try{cache.setQueryData(remoteAccessQuery.queryKey,await api<RemoteAccessStatus>('/api/remote-access?refresh=1'));}catch(error){if(!(error instanceof ApiError))throw error;}finally{setRefreshing(false);}};
 return <section aria-labelledby="remote-access-heading" className="remote-access">
  <h2 id="remote-access-heading">원격 접속</h2>
  <p>밖에서 이 Mac의 AgentOS 웹 콘솔을 안전하게 여는 방법입니다. Tailscale Serve(내 기기끼리만)나 Cloudflare Tunnel + Access(로그인 정책)를 쓰세요. 포트를 공유기에서 직접 여는 방법은 권하지 않습니다.</p>
  <Risks/>
  {status.isPending?<p role="status">원격 접속 상태 확인 중…</p>:status.error||!status.data?<p className="error" role="alert">{failure(status.error,'원격 접속 상태를 불러오지 못했습니다.')}</p>:<>
   <div className="remote-actions remote-refresh"><button type="button" className="secondary" disabled={refreshing} onClick={()=>void refresh()}>{refreshing?'확인 중…':'다시 감지'}</button><small>마지막 확인 {when(status.data.checkedAt)}</small></div>
   <PublicOrigin key={status.data.publicOrigin.stored??''} status={status.data}/>
   <Tailscale status={status.data}/>
   <Cloudflare status={status.data}/>
   <section className="remote-section" aria-labelledby="remote-health-heading">
    <h3 id="remote-health-heading">상태 확인</h3>
    <p>이 Mac(서버)에서 공개 주소·터널 주소로 <code>/api/health</code>를 요청해 봅니다.</p>
    <Health urls={status.data.candidates}/>
   </section>
   <Trust key={JSON.stringify(status.data.config)} config={status.data.config} detectedHost={status.data.tailscale.magicDnsName}/>
   <Sessions/>
   <Audit status={status.data}/>
  </>}
 </section>;
}
