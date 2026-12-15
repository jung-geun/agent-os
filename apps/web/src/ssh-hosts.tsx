import {useRef,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api,ApiError} from './api.ts';
import {AgentSshKeyCard,CopyField,SshKeyInstall} from './ssh-identity.tsx';

interface AgentStatus {state:'available'|'no_identities'|'no_socket'|'unavailable';identities:{bits:number;fingerprint:string;type:string}[];message:string|null;source?:'env'|'launchctl'|'launchd'|'openssh'|'known'|null;socket?:string|null;rejected?:string[]}
export interface SshHost {id:string;alias:string;label:string;user:string;host:string;port:number;source:'config'|'manual';hostKey:{type:string;fingerprint:string};/** Agent runs: the host user's keys, or AgentOS's own key (remote VMs AgentOS created). */auth?:'host-user'|'agentos-key';revision:number;createdAt:string}
interface Overview {agent:AgentStatus;config:{aliases:{alias:string;registered:boolean}[];skipped:{pattern:string;reason:string}[];warnings:string[];truncated:boolean};hosts:SshHost[]}
interface Scan {alias:string;user:string;host:string;port:number;source:'config'|'manual';knownHosts:'match'|'mismatch'|'absent';knownHostsName?:string;keys:{type:string;fingerprint:string;known?:boolean}[];knownKeys?:{type:string;fingerprint:string}[];resolve?:string}
type TestResult={ok:true;exitCode:number|null;uname:string;alias:string;fingerprint:string;agent:string}|{ok:false;error:{code:string;message:string};alias:string;fingerprint:string;agent:string};
interface Operations {bridge:{id:string;alias:string;argv:string[];state:string;exit_code:number|null;uncertain_effects:boolean;created_at:string}[];main:{seq:string;type:string;payload:Record<string,unknown>;created_at:string}[]}
const key=['ssh-hosts'];
const messageOf=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const agentLabel:Record<AgentStatus['state'],string>={available:'ssh-agent 사용 가능',no_identities:'ssh-agent에 키 없음',no_socket:'ssh-agent 없음 · 키 파일로 접속',unavailable:'ssh-agent 연결 실패'};
const knownLabel:Record<Scan['knownHosts'],string>={match:'~/.ssh/known_hosts의 기존 키와 일치',mismatch:'~/.ssh/known_hosts의 기존 키와 다름 · 등록 불가',absent:'known_hosts에 기록 없음 · 처음 연결'};

export function FirstContact({choices,onDone}:{choices:{alias:string;registered:boolean}[];onDone:(alias:string)=>void}){
 const [mode,setMode]=useState<'config'|'manual'>(choices.some(item=>!item.registered)?'config':'manual');
 const [alias,setAlias]=useState(''),[target,setTarget]=useState(''),[label,setLabel]=useState('');
 const [scan,setScan]=useState<Scan|null>(null),[fingerprint,setFingerprint]=useState(''),[confirmed,setConfirmed]=useState(false);
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');const lock=useRef(false);
 const request=()=>mode==='config'?{alias}:{alias,target};
 function reset(){setScan(null);setFingerprint('');setConfirmed(false);setError('');setNotice('');}
 async function check(event:FormEvent){
  event.preventDefault();if(lock.current)return;lock.current=true;setBusy(true);reset();
  try{const value=await api<Scan>('/api/ssh/hosts/scan',request());setScan(value);const known=value.knownHosts==='match'?value.keys.find(item=>item.known):undefined;if(known)setFingerprint(known.fingerprint);}catch(reason){setError(messageOf(reason));}finally{lock.current=false;setBusy(false);}
 }
 async function register(){
  if(lock.current||!scan||!fingerprint||!confirmed)return;lock.current=true;setBusy(true);setError('');
  try{await api('/api/ssh/hosts',{...request(),...label.trim()?{label:label.trim()}:{},confirmFingerprint:fingerprint});const registered=alias;reset();setAlias('');setTarget('');setLabel('');setNotice(registered+' 서버를 등록했습니다. 위 목록에서 연결 확인을 눌러 접속을 확인하세요.');onDone(registered);}
  catch(reason){setError(messageOf(reason));if(reason instanceof ApiError&&reason.code==='ssh_host_key_mismatch')setScan(null);}
  finally{lock.current=false;setBusy(false);}
 }
 return <form className="external-removal" onSubmit={check} autoComplete="off">
  <h3>SSH 서버 등록 · 첫 연결 확인</h3>
  <p className="muted">호스트 키를 받아 지문만 보여 줍니다. 서버 관리자에게 받은 지문과 같을 때만 고정하세요. 비밀번호·키 암호문은 묻지도 저장하지도 않습니다.</p>
  <fieldset disabled={busy}><legend>대상</legend>
   <label className="external-check"><input type="radio" name="ssh-source" checked={mode==='config'} onChange={()=>{setMode('config');reset();}}/>~/.ssh/config의 별칭</label>
   <label className="external-check"><input type="radio" name="ssh-source" checked={mode==='manual'} onChange={()=>{setMode('manual');reset();}}/>직접 입력 (user@host[:port])</label>
   <div className="external-fields">
    {mode==='config'?<label>별칭<select required value={alias} onChange={event=>{setAlias(event.target.value);reset();}}><option value="">선택하세요</option>{choices.filter(item=>!item.registered).map(item=><option key={item.alias} value={item.alias}>{item.alias}</option>)}</select></label>
    :<><label>새 별칭<input required maxLength={63} pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{0,62}" value={alias} onChange={event=>{setAlias(event.target.value);reset();}} spellCheck={false}/></label><label>대상<input required maxLength={300} placeholder="deploy@server.example.com:22" value={target} onChange={event=>{setTarget(event.target.value);reset();}} spellCheck={false}/></label></>}
    <label>표시 이름 (선택)<input maxLength={100} value={label} onChange={event=>setLabel(event.target.value)}/></label>
   </div>
  </fieldset>
  <div className="external-actions"><button type="submit" disabled={busy||!alias||mode==='manual'&&!target}>{busy&&!scan?'확인 중…':'호스트 키 지문 확인'}</button></div>
  {error&&<p className="error" role="alert">{error}</p>}
  {notice&&<p role="status" className="ssh-ok">{notice}</p>}
  {scan&&<div>
   <p><strong>{scan.alias}</strong> · <code>{scan.user}@{scan.host}:{scan.port}</code> · {knownLabel[scan.knownHosts]}</p>
   {scan.knownHosts==='mismatch'&&<div className="error" role="alert"><p>기존 known_hosts 기록과 서버가 제시한 키가 다릅니다. 중간자 공격일 수 있어 등록할 수 없습니다.</p>
    {scan.knownKeys&&scan.knownKeys.length>0&&<p>known_hosts에 기록된 키 ({scan.knownHostsName}): {scan.knownKeys.map(item=><span key={item.fingerprint}> {item.type} <code>{item.fingerprint}</code></span>)}</p>}
    <p>서버를 재설치했거나 키를 교체한 것이 확실하면(아래 새 지문을 서버 콘솔의 <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> 결과와 비교하세요) 이 Mac의 터미널에서 오래된 기록을 지운 뒤 다시 확인하세요. AgentOS는 known_hosts를 직접 고치지 않습니다.</p>
    {scan.resolve&&<CopyField label="터미널에서 실행할 명령" value={scan.resolve}/>}</div>}
   <fieldset disabled={busy||scan.knownHosts==='mismatch'}><legend>고정할 호스트 키</legend>
    {scan.keys.map(item=><label key={item.fingerprint} className="external-check"><input type="radio" name="ssh-fingerprint" checked={fingerprint===item.fingerprint} onChange={()=>{setFingerprint(item.fingerprint);setConfirmed(false);}}/><span>{item.type} <code>{item.fingerprint}</code>{item.known?' · known_hosts의 기존 키와 같음':''}</span></label>)}
    <label className="external-check"><input type="checkbox" checked={confirmed} disabled={!fingerprint} onChange={event=>setConfirmed(event.target.checked)}/>{scan.keys.find(item=>item.fingerprint===fingerprint)?.known?'선택한 지문이 이 Mac의 ~/.ssh/known_hosts에 이미 기록된 키와 같음을 확인했습니다.':'선택한 지문이 서버 관리자가 알려 준 값(또는 서버 콘솔의 ssh-keygen -lf 결과)과 정확히 같음을 확인했습니다.'} 이 키만 고정하고, 키가 바뀌면 모든 접속을 거부합니다.</label>
   </fieldset>
   <div className="external-actions"><button type="button" disabled={busy||!fingerprint||!confirmed||scan.knownHosts==='mismatch'} onClick={()=>void register()}>지문 고정하고 등록</button><button type="button" className="secondary" disabled={busy} onClick={reset}>취소</button></div>
  </div>}
 </form>;
}

function HostCard({host,onChanged}:{host:SshHost;onChanged:()=>void}){
 const [busy,setBusy]=useState(false),[result,setResult]=useState<TestResult|null>(null),[error,setError]=useState(''),[removing,setRemoving]=useState(false),[confirm,setConfirm]=useState(''),[installing,setInstalling]=useState(false);
 const lock=useRef(false);
 async function run(work:()=>Promise<void>){if(lock.current)return;lock.current=true;setBusy(true);setError('');try{await work();}catch(reason){setError(messageOf(reason));}finally{lock.current=false;setBusy(false);}}
 return <article className="external-connection">
  <header className="external-section-heading"><div><h3>{host.label} <code>{host.alias}</code></h3><p className="muted"><code>{host.user}@{host.host}:{host.port}</code> · {host.source==='config'?'~/.ssh/config 별칭':'직접 입력'}{host.auth==='agentos-key'?' · AgentOS 키 인증':''}</p></div></header>
  <p>고정된 호스트 키 · {host.hostKey.type} <code>{host.hostKey.fingerprint}</code></p>
  <div className="external-actions"><button type="button" disabled={busy} onClick={()=>void run(async()=>{setResult(null);setResult(await api<TestResult>('/api/ssh/hosts/'+host.id+'/test',{}));})}>{busy&&!removing?'확인 중…':'연결 확인 (uname -sm)'}</button><button type="button" className="secondary" disabled={busy} aria-expanded={installing} onClick={()=>setInstalling(value=>!value)}>AgentOS 키 설치…</button><button type="button" className="secondary" disabled={busy} onClick={()=>setRemoving(value=>!value)}>등록 제거…</button></div>
  {installing&&<SshKeyInstall host={host}/>}
  {error&&<p className="error" role="alert">{error}</p>}
  {result&&(result.ok?<p role="status">BatchMode 접속 성공 · 종료 코드 {String(result.exitCode)} · <code>{result.uname||'(출력 없음)'}</code></p>
   :<p className="error" role="alert"><strong>{result.error.code==='ssh_host_key_mismatch'?'경고: 호스트 키가 바뀌었습니다. ':''}</strong>{result.error.message}{result.agent==='no_socket'&&result.error.code==='ssh_auth_failed'?' 현재 AgentOS 제어 프로세스는 ssh-agent에 접근할 수 없습니다.':''}</p>)}
  {removing&&<div className="external-removal"><p><strong>{host.alias}</strong> 등록과 고정 키를 제거하고 대기 중인 에이전트 SSH 승인을 무효화합니다. 원격 서버와 ~/.ssh 파일은 변경하지 않습니다.</p><label>별칭을 정확히 입력하세요<input value={confirm} onChange={event=>setConfirm(event.target.value)} autoComplete="off" spellCheck={false} disabled={busy}/></label><div className="external-actions"><button type="button" disabled={busy||confirm!==host.alias} onClick={()=>void run(async()=>{await api('/api/ssh/hosts/'+host.id,{confirm},'DELETE');onChanged();})}>{host.alias} 등록 제거</button><button type="button" className="secondary" disabled={busy} onClick={()=>{setRemoving(false);setConfirm('');}}>유지</button></div></div>}
 </article>;
}

/** Each argv element as its own JSON-quoted chip, so ['a b'] and ['a','b'] never look the same. */
function ArgvChips({argv}:{argv:readonly string[]}){return <span className="ssh-argv" aria-label={'인자 '+argv.length+'개'}>{argv.map((value,index)=><code key={index}>{JSON.stringify(value)}</code>)}</span>;}
function OperationsLog(){
 const operations=useQuery({queryKey:['ssh-operations'],queryFn:()=>api<Operations>('/api/ssh/operations'),retry:false,refetchOnWindowFocus:false});
 if(operations.error)return <p className="error">실행 기록을 불러오지 못했습니다: {messageOf(operations.error)}</p>;
 if(!operations.data)return <p role="status">실행 기록 확인 중…</p>;
 const {bridge,main}=operations.data;
 return <>{!bridge.length&&!main.length&&<p className="muted">아직 SSH 실행 기록이 없습니다.</p>}
  <ul className="agent-mini-list">{main.map(item=><li key={item.seq}><strong>{item.type==='ssh.approval_requested'?'승인 요청':item.type==='ssh.exec_started'?'실행 시작':'실행 결과'}</strong><code>{String(item.payload.alias??'')}</code>{Array.isArray(item.payload.argv)&&<ArgvChips argv={item.payload.argv.map(String)}/>}{item.type==='ssh.exec_result'&&<span>{String(item.payload.outcome)} · 종료 코드 {String(item.payload.exitCode??'없음')}</span>}<time>{new Date(item.created_at).toLocaleString('ko-KR')}</time></li>)}
   {bridge.map(item=><li key={item.id}><strong>Pi 실행</strong><code>{item.alias}</code>{item.argv&&<ArgvChips argv={item.argv}/>}<span>{item.state}{item.uncertain_effects?' · 효과 불확실':''} · 종료 코드 {String(item.exit_code??'없음')}</span><time>{new Date(item.created_at).toLocaleString('ko-KR')}</time></li>)}</ul></>;
}

/** Owner-only manager for SSH servers reached with the host user's own SSH keys. */
export function SshHostsPanel(){
 const cache=useQueryClient();
 const overview=useQuery({queryKey:key,queryFn:()=>api<Overview>('/api/ssh/hosts'),retry:false,refetchOnWindowFocus:false});
 const [rechecking,setRechecking]=useState(false);
 async function recheck(){setRechecking(true);try{cache.setQueryData(key,await api<Overview>('/api/ssh/hosts?refresh=1'));}catch{await overview.refetch();}finally{setRechecking(false);}}
 const refresh=()=>void Promise.all([cache.invalidateQueries({queryKey:key}),cache.invalidateQueries({queryKey:['ssh-operations']})]);
 if(overview.error)return <div role="alert"><p className="error">SSH 서버 정보를 불러오지 못했습니다: {messageOf(overview.error)}</p><button type="button" className="secondary" onClick={()=>void overview.refetch()}>다시 조회</button></div>;
 if(!overview.data)return <p role="status">SSH 서버 정보 확인 중…</p>;
 const {agent,config,hosts}=overview.data;
 return <div>
  <p className="muted">호스트 사용자 권한(ssh-agent·키)으로 외부 서버에 접속합니다. 항상 BatchMode·고정 호스트 키·공개 키 인증만 쓰며 포워딩·프록시·비밀번호 입력을 사용하지 않습니다.</p>
  <section className="external-existing" aria-labelledby="ssh-agent-heading"><h2 id="ssh-agent-heading">SSH 키 · {agentLabel[agent.state]}</h2>
   {agent.message&&<p className={agent.state==='unavailable'?'error':'muted'}>{agent.message}</p>}
   {agent.identities.length>0&&<ul className="agent-mini-list">{agent.identities.map(item=><li key={item.fingerprint}><strong>{item.type}</strong><span>{item.bits}bit</span><code>{item.fingerprint}</code></li>)}</ul>}
   <p className="muted">AgentOS 서비스 환경에 SSH_AUTH_SOCK이 없으면 launchd(<code>launchctl getenv SSH_AUTH_SOCK</code>, <code>/private/tmp</code>·<code>/private/var/run</code>의 <code>com.apple.launchd.*/Listeners</code>)와 OpenSSH 기본 위치(<code>~/.ssh/agent</code>)에서 이 사용자 소유의 응답하는 ssh-agent를 자동으로 찾습니다. 암호문이 있는 키는 ssh-agent에 등록되어 있어야 합니다.</p>
   <div className="external-actions"><button type="button" className="secondary" disabled={rechecking} onClick={()=>void recheck()}>{rechecking?'확인 중…':'ssh-agent 다시 확인'}</button></div>
  </section>
  <AgentSshKeyCard heading="h2" className="external-existing"/>
  <section aria-labelledby="ssh-hosts-heading"><h2 id="ssh-hosts-heading">승인된 SSH 서버 {hosts.length}개</h2>
   {!hosts.length&&<p className="muted">아직 승인한 서버가 없습니다. 아래에서 지문을 확인해 등록하세요.</p>}
   {hosts.map(host=><HostCard key={host.id} host={host} onChanged={refresh}/>)}
  </section>
  <FirstContact choices={config.aliases} onDone={refresh}/>
  {(config.warnings.length>0||config.skipped.length>0||config.truncated)&&<details className="agent-fold"><summary>~/.ssh/config 해석 참고 · 별칭 {config.aliases.length}개{config.truncated?' · 한도 초과로 일부 생략':''}</summary>
   {config.warnings.map(text=><p key={text} className="muted">{text}</p>)}
   {config.skipped.length>0&&<p className="muted">와일드카드·부정·허용되지 않는 패턴은 목록에서 제외했습니다: {config.skipped.map(item=>item.pattern).join(', ')}</p>}
  </details>}
  <details className="agent-fold"><summary>에이전트 사용 방식</summary>
   <p>로컬 OpenClaw에 <code>ssh:use</code> 권한을 승인하면 메인 에이전트는 승인된 별칭과 이름만 보고, 명령은 인자 배열로만 요청할 수 있습니다. <strong>모든 명령은 매번 우측 상단 알림에서 정확한 별칭과 인자를 확인해 승인해야 실행됩니다.</strong> 자동 모드에서도 범위 자동 승인은 없습니다. 원격 출력은 신뢰하지 않는 데이터로 취급합니다.</p>
  </details>
  <details className="agent-fold"><summary>SSH 실행 기록</summary><OperationsLog/></details>
 </div>;
}
