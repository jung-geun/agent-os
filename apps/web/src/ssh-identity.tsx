import {useId,useRef,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import {errorText} from './format.ts';

export interface SshIdentity {publicKey:string;fingerprint:string;type:string;comment:string;publicKeyPath:string;createdAt:string}
export interface SshHostTarget {/** Registered server (ssh-hosts.ts); without one the key is installed by hand. */id?:string;alias:string;user:string;host:string;port:number;hostKey?:{type:string;fingerprint:string}}
export type SshAuth='host-user'|'agentos-key';
type TestResult={ok:true;uname:string;auth:SshAuth}|{ok:false;error:{code:string;message:string};auth:SshAuth};
type InstallResult={alias:string;fingerprint:string;installed:boolean;verified:boolean};
const key=['ssh-identity'];
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";

export function useSshIdentity(enabled=true){
 return useQuery({queryKey:key,queryFn:async()=>(await api<{identity:SshIdentity|null}>('/api/ssh/identity')).identity,enabled,retry:false,refetchOnWindowFocus:false});
}
/** Idempotent snippet to paste into a shell ON the remote server; mirrors the server-side install script. */
export const authorizeSnippet=(publicKey:string)=>`umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys && { [ ! -s ~/.ssh/authorized_keys ] || [ -z "$(tail -c1 ~/.ssh/authorized_keys)" ] || echo >> ~/.ssh/authorized_keys; } && (grep -qxF ${quote(publicKey)} ~/.ssh/authorized_keys || echo ${quote(publicKey)} >> ~/.ssh/authorized_keys)`;
export const copyIdCommand=(identity:SshIdentity,target:Pick<SshHostTarget,'user'|'host'|'port'>)=>`ssh-copy-id -i ${quote(identity.publicKeyPath)}${target.port!==22?' -p '+target.port:''} ${target.user}@${target.host}`;

export function CopyField({label,value,multiline=false}:{label:string;value:string;multiline?:boolean}){
 const [state,setState]=useState<'idle'|'copied'|'failed'>('idle'),field=useRef<HTMLTextAreaElement&HTMLInputElement>(null),id=useId();
 async function copy(){
  try{await navigator.clipboard.writeText(value);setState('copied');}
  catch{field.current?.select();setState('failed');}
  window.setTimeout(()=>setState('idle'),2500);
 }
 const button=<button type="button" className="secondary" onClick={()=>void copy()} aria-live="polite">{state==='copied'?'복사됨':state==='failed'?'선택됨 · ⌘C로 복사':'복사'}</button>;
 // Multi-line values put the copy button beside the label, so it lines up with the field's top edge instead of floating at its bottom.
 if(multiline)return <div className="ssh-copy-field is-multiline"><div className="ssh-copy-head"><label htmlFor={id}>{label}</label>{button}</div><textarea id={id} ref={field} readOnly rows={3} value={value} spellCheck={false} onFocus={event=>event.currentTarget.select()}/></div>;
 return <div className="ssh-copy-field"><label htmlFor={id}>{label}</label><div className="ssh-copy-row"><input id={id} ref={field} readOnly value={value} spellCheck={false} onFocus={event=>event.currentTarget.select()}/>{button}</div></div>;
}

/** AgentOS's own SSH identity: create on demand, show only the public half, regenerate only with an explicit typed confirmation. */
export function AgentSshKeyCard({heading='h3',className=''}:{heading?:'h2'|'h3';className?:string}){
 const cache=useQueryClient(),identity=useSshIdentity();
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[regenerating,setRegenerating]=useState(false),[confirm,setConfirm]=useState('');
 async function run(path:string,body:unknown){
  setBusy(true);setError('');
  try{const result=await api<{identity:SshIdentity}>(path,body);cache.setQueryData(key,result.identity);setRegenerating(false);setConfirm('');}
  catch(reason){setError(errorText(reason));}finally{setBusy(false);}
 }
 const Heading=heading,headingId=useId();
 return <section className={('ssh-identity '+className).trim()} aria-labelledby={headingId}>
  <Heading id={headingId}>AgentOS SSH 키</Heading>
  {identity.error?<p className="error" role="alert">키 정보를 읽지 못했습니다: {errorText(identity.error)}</p>
  :identity.isPending?<p role="status">키 정보를 확인하는 중…</p>
  :identity.data?<>
   <p className="muted">AgentOS 전용 ed25519 키입니다. 개인 키는 AgentOS 비공개 디렉터리(0600)에만 있으며 화면·API로 내보내지 않습니다. 아래 공개 키를 원격 서버의 <code>~/.ssh/authorized_keys</code>에 넣으면 이 키로 접속합니다.</p>
   <p><strong>{identity.data.type}</strong> <code>{identity.data.fingerprint}</code> · {identity.data.comment} · {new Date(identity.data.createdAt).toLocaleString('ko-KR')} 생성</p>
   <CopyField label="공개 키" value={identity.data.publicKey} multiline/>
   <div className="external-actions"><button type="button" className="secondary" disabled={busy} onClick={()=>setRegenerating(value=>!value)}>키 다시 만들기…</button></div>
   {regenerating&&<div className="external-removal"><p><strong>기존 키를 폐기하고 새 키를 만듭니다.</strong> 원격 서버에 설치한 기존 공개 키로는 더 이상 접속할 수 없으므로 새 키를 다시 설치해야 합니다.</p><label>확인을 위해 <code>regenerate</code>를 입력하세요<input value={confirm} onChange={event=>setConfirm(event.target.value)} autoComplete="off" spellCheck={false} disabled={busy}/></label><div className="external-actions"><button type="button" disabled={busy||confirm!=='regenerate'} onClick={()=>void run('/api/ssh/identity/regenerate',{confirm})}>새 키 만들기</button><button type="button" className="secondary" disabled={busy} onClick={()=>{setRegenerating(false);setConfirm('');}}>유지</button></div></div>}
  </>:<>
   <p className="muted">아직 AgentOS SSH 키가 없습니다. 키를 만들면 공개 키를 원격 서버에 복사해 붙여 넣거나 ssh-copy-id로 설치할 수 있습니다. 비밀번호는 묻지 않습니다.</p>
   <div className="external-actions"><button type="button" disabled={busy} onClick={()=>void run('/api/ssh/identity',{})}>{busy?'만드는 중…':'AgentOS SSH 키 만들기'}</button></div>
  </>}
  {error&&<p className="error" role="alert">{error}</p>}
 </section>;
}

/**
 * Three ways to put AgentOS's public key on a registered server: paste a snippet on the server, run ssh-copy-id in the user's own terminal
 * (it may ask for the remote password there, never in AgentOS), or push it over the host user's existing key access. Then verify.
 */
export function SshKeyInstall({host,onVerified}:{host:SshHostTarget;onVerified?:()=>void}){
 const identity=useSshIdentity();
 const [busy,setBusy]=useState<'install'|'test'|null>(null),[error,setError]=useState(''),[result,setResult]=useState('');
 async function install(){
  setBusy('install');setError('');setResult('');
  try{const value=await api<InstallResult>('/api/ssh/hosts/'+host.id+'/install-key',{});setResult(value.verified?'공개 키를 설치했고 AgentOS 키만으로 접속되는 것을 확인했습니다.':'공개 키를 추가했지만 AgentOS 키 접속 확인은 실패했습니다. 원격 sshd의 AuthorizedKeysFile 설정을 확인하세요.');if(value.verified)onVerified?.();}
  catch(reason){setError(errorText(reason));}finally{setBusy(null);}
 }
 async function verify(){
  setBusy('test');setError('');setResult('');
  try{const value=await api<TestResult>('/api/ssh/hosts/'+host.id+'/test',{auth:'agentos-key'});if(value.ok){setResult('AgentOS 키로 접속했습니다 · '+(value.uname||'출력 없음'));onVerified?.();}else setError(value.error.message);}
  catch(reason){setError(errorText(reason));}finally{setBusy(null);}
 }
 if(identity.isPending)return <p role="status">AgentOS SSH 키를 확인하는 중…</p>;
 if(!identity.data)return <AgentSshKeyCard/>;
 return <section className="ssh-key-install" aria-label={host.alias+'에 AgentOS 공개 키 설치'}>
  <h4>{host.alias}에 AgentOS 공개 키 설치</h4>
  <ol className="ssh-install-options">
   <li><strong>원격 서버에서 붙여 넣기</strong><p className="muted">원격 서버 콘솔이나 기존 SSH 세션에서 실행하세요. 이미 있으면 중복 추가하지 않습니다.</p><CopyField label="원격 서버에서 실행할 명령" value={authorizeSnippet(identity.data.publicKey)} multiline/></li>
   <li><strong>이 Mac의 터미널에서 ssh-copy-id</strong><p className="muted">원격 비밀번호는 터미널에서만 입력합니다. AgentOS는 비밀번호를 받거나 저장하지 않습니다.</p><CopyField label="터미널에서 실행할 명령" value={copyIdCommand(identity.data,host)}/>{host.hostKey&&<p className="muted">터미널이 처음 보는 호스트 키를 물으면 지문이 고정된 값 <code>{host.hostKey.fingerprint}</code>과 같은지 확인한 뒤에만 수락하세요. 다르면 비밀번호를 입력하지 마세요.</p>}</li>
   {host.id&&<li><strong>기존 SSH 키로 자동 설치</strong><p className="muted">호스트 사용자의 ssh-agent·키로 이미 접속되는 서버라면 AgentOS가 고정된 호스트 키로 접속해 공개 키를 추가하고 바로 검증합니다.</p><div className="external-actions"><button type="button" className="secondary" disabled={!!busy} onClick={()=>void install()}>{busy==='install'?'설치 중…':'자동 설치'}</button></div></li>}
  </ol>
  {host.id&&<div className="external-actions"><button type="button" disabled={!!busy} onClick={()=>void verify()}>{busy==='test'?'확인 중…':'AgentOS 키로 접속 확인'}</button></div>}
  {result&&<p role="status" className="ssh-ok">{result}</p>}{error&&<p className="error" role="alert">{error}</p>}
 </section>;
}
