import type {RemoteWatchList} from '@agent-os/contracts/remote-watch';
import {useId,useState} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {defaultProtectedBranches,gitHostKeyTrouble,gitSourceKindInfo,gitSourceKinds,type GitHostKeys,type GitSourceKind,type GitSourceList,type GitSourceView} from '@agent-os/contracts/git-sources';
import {isGitLoginKind} from '@agent-os/contracts/git-login';
import {api} from './api.ts';
import {errorText,when} from './format.ts';
import {useAction} from './git-sources-action.ts';
import {HostKeyFix,LoginWizard,SourceLogin} from './git-login.tsx';
import './git-sources.css';

/*
 * 설정 › Git 소스 (apps/control/src/git-sources*.ts, docs/git-sources.md): GitHub, GitLab (also self-hosted and community instances),
 * Gitea/Forgejo, Bitbucket and other hosts the owner registers with a token or an SSH key. Agents' ordinary git clone/pull/push to
 * them then authenticates through AgentOS's relay; the credential never reaches an agent. A token typed here is sent once and never
 * shown again (the list says only whether one is set); GitHub and GitLab are signed in to in git-login.tsx; of an SSH key only the public half is shown. Shared tokens only, light and dark.
 */
const key=['git-sources'];
export const gitSourcesQuery=queryOptions({queryKey:key,queryFn:()=>api<GitSourceList>('/api/git-sources'),retry:false,refetchOnWindowFocus:false});
const path=(id:string)=>'/api/git-sources/'+encodeURIComponent(id);
const lines=(value:string)=>value.split(/[\n,]+/).map(item=>item.trim()).filter(Boolean);
const outcomeLabel:Record<string,string>={granted:'허용',denied:'거부',ok:'성공',failed:'실패'};

/** Host key scan and choice for an SSH source: the owner compares the fingerprint with the one the provider publishes. */
function HostKeyPicker({host,port,value,onChange}:{host:string;port:number;value:string;onChange:(fingerprint:string)=>void}){
 const action=useAction(),id=useId();const [keys,setKeys]=useState<GitHostKeys|null>(null);
 const hostname=(()=>{try{return new URL(/^[a-z]+:\/\//i.test(host)?host:'https://'+host).hostname;}catch{return '';}})();
 return <div className="gts-hostkey">
  <div className="gts-actions"><button type="button" className="secondary" disabled={action.busy||!hostname} onClick={()=>void action.run(async()=>{const found=await api<GitHostKeys>('/api/git-sources/host-keys',{host:hostname,port});setKeys(found);if(found.keys.length===1)onChange(found.keys[0]!.fingerprint);})}>{action.busy?'읽는 중…':'호스트 키 읽기'}</button>
   <small className="muted">{hostname?hostname+':'+port:'호스트 주소를 먼저 넣으세요'}</small></div>
  {keys&&<fieldset className="gts-keys"><legend>호스트 키 지문 — 제공자가 공개한 지문과 같은지 확인하고 고르세요</legend>
   {keys.keys.map(item=><label key={item.fingerprint} className="gts-wrap"><input type="radio" name={id} checked={value===item.fingerprint} onChange={()=>onChange(item.fingerprint)}/> <code>{item.type} {item.fingerprint}</code></label>)}</fieldset>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </div>;
}

function AddForm({onSaved}:{onSaved:()=>void}){
 const action=useAction(),id=useId();
 const [kind,setKind]=useState<GitSourceKind>('github'),[method,setMethod]=useState<'token'|'ssh'>('token');
 const info=gitSourceKindInfo[kind];
 const [name,setName]=useState(''),[host,setHost]=useState(''),[token,setToken]=useState(''),[username,setUsername]=useState('');
 const [keySource,setKeySource]=useState<'generated'|'path'>('generated'),[keyPath,setKeyPath]=useState(''),[sshUser,setSshUser]=useState('git'),[sshPort,setSshPort]=useState('22'),[hostKey,setHostKey]=useState('');
 const [scopes,setScopes]=useState(''),[branches,setBranches]=useState(defaultProtectedBranches.join(', ')),[devHosts,setDevHosts]=useState(false),[insecure,setInsecure]=useState(false),[caBundle,setCaBundle]=useState('');
 const effectiveHost=info.host??host;
 const submit=()=>void action.run(async()=>{
  const body:Record<string,unknown>={kind,method,name:name.trim()||info.label,scopes:lines(scopes),protectedBranches:lines(branches),allowDevHosts:devHosts};
  if(!info.host)body.host=host.trim();
  if(insecure)body.allowInsecureHttp=true;
  if(caBundle.trim())body.caBundle=caBundle.trim();
  if(method==='token'){if(token.trim())body.token=token.trim();if(username.trim())body.username=username.trim();}
  else{body.keySource=keySource;if(keySource==='path')body.keyPath=keyPath.trim();body.sshUser=sshUser.trim()||'git';body.sshPort=Number(sshPort)||22;if(hostKey)body.confirmHostKey=hostKey;}
  await api('/api/git-sources',body);setToken('');onSaved();
 });
 return <form className="gts-card gts-form" onSubmit={event=>{event.preventDefault();submit();}} autoComplete="off">
  <h3>Git 소스 직접 입력</h3>
  <div className="gts-grid">
   <label className="gts-field"><span>종류</span><select value={kind} onChange={event=>{setKind(event.target.value as GitSourceKind);setHostKey('');}}>{gitSourceKinds.map(item=><option key={item} value={item}>{gitSourceKindInfo[item].label}</option>)}</select></label>
   <label className="gts-field"><span>이름</span><input value={name} maxLength={60} placeholder={info.label} onChange={event=>setName(event.target.value)}/></label>
   {!info.host&&<label className="gts-field gts-span"><span>호스트 주소</span><input value={host} spellCheck={false} placeholder="https://gitlab.example.com" onChange={event=>{setHost(event.target.value);setHostKey('');}}/></label>}
  </div>
  <fieldset className="gts-method"><legend>인증 방식</legend>
   <label><input type="radio" name={id+'m'} checked={method==='token'} onChange={()=>setMethod('token')}/> 토큰 (HTTPS)</label>
   <label><input type="radio" name={id+'m'} checked={method==='ssh'} onChange={()=>setMethod('ssh')}/> SSH 키</label>
  </fieldset>
  {method==='token'?<div className="gts-grid">
   <label className="gts-field gts-span"><span>토큰</span><input type="password" value={token} spellCheck={false} autoComplete="new-password" placeholder="토큰 값 또는 keychain:서비스/계정 · op://… · env:이름 · file:/경로" onChange={event=>setToken(event.target.value)}/>
    <small className="muted">{info.tokenHelp}. 저장 뒤에는 다시 보이지 않고, 에이전트에게도 보이지 않습니다.</small></label>
   <label className="gts-field"><span>사용자 이름 (선택)</span><input value={username} spellCheck={false} placeholder={info.tokenUser} onChange={event=>setUsername(event.target.value)}/></label>
  </div>:<div className="gts-grid">
   <label className="gts-field"><span>키</span><select value={keySource} onChange={event=>setKeySource(event.target.value as 'generated'|'path')}><option value="generated">AgentOS가 새로 만들기 (권장)</option><option value="path">기존 키 파일 사용</option></select></label>
   {keySource==='path'&&<label className="gts-field"><span>키 파일 경로</span><input value={keyPath} spellCheck={false} placeholder="/Users/me/.ssh/id_ed25519" onChange={event=>setKeyPath(event.target.value)}/></label>}
   <label className="gts-field"><span>SSH 사용자</span><input value={sshUser} spellCheck={false} onChange={event=>setSshUser(event.target.value)}/></label>
   <label className="gts-field"><span>SSH 포트</span><input value={sshPort} inputMode="numeric" onChange={event=>setSshPort(event.target.value.replace(/\D/g,''))}/></label>
   <div className="gts-span"><HostKeyPicker host={effectiveHost} port={Number(sshPort)||22} value={hostKey} onChange={setHostKey}/></div>
   <small className="muted gts-span">새로 만든 키는 저장 뒤 공개 키가 표시됩니다. 그 공개 키를 호스트의 SSH 키(배포 키)로 등록하세요. 암호가 걸린 기존 키는 쓸 수 없습니다.</small>
  </div>}
  <div className="gts-grid">
   <label className="gts-field"><span>허용 저장소 (비우면 토큰이 닿는 전부)</span><textarea rows={2} value={scopes} spellCheck={false} placeholder={'my-org\nteam/app'} onChange={event=>setScopes(event.target.value)}/></label>
   <label className="gts-field"><span>보호 브랜치 (에이전트 push 거부)</span><textarea rows={2} value={branches} spellCheck={false} onChange={event=>setBranches(event.target.value)}/></label>
   <label className="gts-check gts-span"><input type="checkbox" checked={devHosts} onChange={event=>setDevHosts(event.target.checked)}/> 개발 컴퓨터(원격 샌드박스)의 명령에서도 쓰기 — 인증은 SSH 연결로 이 컴퓨터를 거치고, 키·토큰은 그 컴퓨터에 저장되지 않습니다</label>
   {!info.host&&<label className="gts-check gts-span"><input type="checkbox" checked={insecure} onChange={event=>setInsecure(event.target.checked)}/> 암호화 없는 http:// 허용 (사내망 전용 서버만)</label>}
   {!info.host&&<label className="gts-field gts-span"><span>사설 인증서 CA 파일 (선택)</span><input value={caBundle} spellCheck={false} placeholder="/etc/ssl/company-ca.pem" onChange={event=>setCaBundle(event.target.value)}/></label>}
  </div>
  <div className="gts-actions"><button type="submit" disabled={action.busy||(!info.host&&!host.trim())||(method==='token'&&!token.trim())||(method==='ssh'&&keySource==='path'&&!keyPath.trim())}>{action.busy?'저장 중…':'추가'}</button></div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </form>;
}

function SourceCard({source,onChanged}:{source:GitSourceView;onChanged:()=>void}){
 const action=useAction();
 const [repo,setRepo]=useState(''),[token,setToken]=useState(''),[rotating,setRotating]=useState(false),[editing,setEditing]=useState(false),[signingIn,setSigningIn]=useState(false);
 const [scopes,setScopes]=useState(source.scopes.join('\n')),[branches,setBranches]=useState(source.protectedBranches.join(', ')),[devHosts,setDevHosts]=useState(source.allowDevHosts);
 const status=source.status,hostKey=gitHostKeyTrouble(source);
 return <article className={'gts-card'+(source.usable?' on':'')}>
  <div className="gts-head">
   <div><h3>{source.name} <span className={'gts-badge'+(source.usable?' on':' bad')}>{source.usable?'사용 가능':'준비 안 됨'}</span></h3>
    <p className="muted gts-wrap">{source.kindLabel} · {source.host}{source.insecureHttp&&' (암호화 없음)'} · {source.method==='token'?'토큰'+(source.tokenRef?' (참조)':''):'SSH 키'+(source.ssh?' · '+source.ssh.user+'@'+source.ssh.hostname+':'+source.ssh.port:'')}</p></div>
   <div className="gts-actions">
    <button type="button" className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>{await api(path(source.id)+'/test',repo.trim()?{repo:repo.trim()}:{});onChanged();})}>{action.busy?'확인 중…':'연결 시험'}</button>
    {isGitLoginKind(source.kind)&&<button type="button" className="secondary" disabled={action.busy} onClick={()=>setSigningIn(!signingIn)}>{source.ssh?'공개 키 올리기':'다시 로그인'}</button>}
    <button type="button" className="secondary" disabled={action.busy} onClick={()=>{if(!editing){setScopes(source.scopes.join('\n'));setBranches(source.protectedBranches.join(', '));setDevHosts(source.allowDevHosts);}setEditing(!editing);}}>{editing?'닫기':'설정'}</button>
    <button type="button" className="secondary" disabled={action.busy} onClick={()=>{if(window.confirm(source.name+'을(를) 지울까요? 저장된 토큰·AgentOS가 만든 키도 함께 지워집니다(호스트에 등록한 키는 직접 지우세요).'))void action.run(async()=>{await api(path(source.id),undefined,'DELETE');onChanged();});}}>삭제</button>
   </div>
  </div>
  {(source.problem||hostKey)&&<div className="gts-warning gts-problem"><strong>{source.problem??status?.error}</strong>{hostKey&&<HostKeyFix source={source} onChanged={onChanged}/>}</div>}
  {signingIn&&<SourceLogin source={source} onSaved={onChanged} onClose={()=>setSigningIn(false)}/>}
  <dl className="gts-facts">
   <div><dt>저장소</dt><dd className="gts-wrap">{source.scopes.length?source.scopes.join(', '):'토큰이 닿는 전부'}</dd></div>
   <div><dt>보호 브랜치</dt><dd className="gts-wrap">{source.protectedBranches.length?source.protectedBranches.join(', '):'없음'}</dd></div>
   <div><dt>개발 컴퓨터</dt><dd>{source.allowDevHosts?'함께 사용':'이 컴퓨터만'}</dd></div>
   {status&&<div><dt>시험</dt><dd className="gts-wrap">{status.ok?<span className="gts-ok">성공</span>:<span className="error">실패</span>}{status.login&&<> · {status.login}</>}{status.tokenScopes?.length?<> · 권한 {status.tokenScopes.join(', ')}</>:null}{status.expiresAt&&<> · 만료 {status.expiresAt.slice(0,10)}</>} · {when(status.checkedAt)}{status.error&&!hostKey&&<> · <span className="error">{status.error}</span></>}</dd></div>}
   {source.oauth&&<div><dt>로그인</dt><dd className="gts-wrap">{source.oauth.refreshable?'만료 전에 자동으로 갱신':source.oauth.expiresAt?when(source.oauth.expiresAt)+'까지 (자동 갱신 안 됨)':'만료 없음'}</dd></div>}
   <div><dt>마지막 사용</dt><dd>{source.lastUsedAt?when(source.lastUsedAt):'아직 없음'}</dd></div>
  </dl>
  {source.ssh?.publicKey&&<div className="gts-field"><span>공개 키 (호스트에 등록)</span><textarea readOnly rows={2} value={source.ssh.publicKey} onFocus={event=>event.target.select()}/><small className="muted gts-wrap">{source.ssh.keyFingerprint}{source.ssh.hostKeyFingerprint&&<> · 고정한 호스트 키 {source.ssh.hostKeyType} {source.ssh.hostKeyFingerprint}</>}</small></div>}
  <label className="gts-field"><span>시험할 저장소 주소 (선택: git ls-remote까지)</span><input value={repo} spellCheck={false} placeholder={source.method==='ssh'&&source.ssh?'git@'+source.ssh.hostname+':org/repo.git':source.host+'/org/repo.git'} onChange={event=>setRepo(event.target.value)}/></label>
  {editing&&<div className="gts-form">
   {source.method==='token'&&<div className="gts-actions">{rotating?<><input type="password" aria-label="새 토큰" className="gts-grow" value={token} autoComplete="new-password" onChange={event=>setToken(event.target.value)}/><button type="button" disabled={action.busy||!token.trim()} onClick={()=>void action.run(async()=>{await api(path(source.id)+'/token',{token:token.trim()});setToken('');setRotating(false);onChanged();})}>토큰 바꾸기</button></>:<button type="button" className="secondary" onClick={()=>setRotating(true)}>토큰 교체</button>}</div>}
   {source.ssh&&<>
    <div className="gts-actions"><button type="button" className="secondary" disabled={action.busy} onClick={()=>{if(window.confirm('새 SSH 키를 만들까요? 지금 키는 지워지고, 새 공개 키를 호스트에 다시 등록해야 합니다.'))void action.run(async()=>{await api(path(source.id)+'/key',{});onChanged();});}}>SSH 키 다시 만들기</button></div>
   </>}
   <div className="gts-grid">
    <label className="gts-field"><span>허용 저장소</span><textarea rows={2} value={scopes} spellCheck={false} onChange={event=>setScopes(event.target.value)}/></label>
    <label className="gts-field"><span>보호 브랜치</span><textarea rows={2} value={branches} spellCheck={false} onChange={event=>setBranches(event.target.value)}/></label>
    <label className="gts-check gts-span"><input type="checkbox" checked={devHosts} onChange={event=>setDevHosts(event.target.checked)}/> 개발 컴퓨터의 명령에서도 쓰기</label>
   </div>
   <div className="gts-actions"><button type="button" disabled={action.busy} onClick={()=>void action.run(async()=>{await api(path(source.id),{scopes:lines(scopes),protectedBranches:lines(branches),allowDevHosts:devHosts},'PATCH');setEditing(false);onChanged();})}>저장</button></div>
  </div>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </article>;
}

function RemoteWatchSettings(){
 const action=useAction();
 const query=useQuery({queryKey:['git-remote-watch'],queryFn:()=>api<RemoteWatchList>('/api/git-sources/watch'),refetchInterval:15_000});
 return <section className="gts-card"><h3>PR/MR·CI 원격 감시</h3>
  <p className="muted">발견한 GitHub·GitLab 저장소의 상태만 읽습니다. 처음 확인한 기존 상태는 알리지 않습니다.</p>
  {query.isPending?<p>불러오는 중…</p>:query.isError?<p role="alert">감시 상태를 불러오지 못했습니다.</p>:query.data.items.length===0?<p>감시할 저장소가 없습니다.</p>:<ul className="gts-recent">{query.data.items.map(row=><li key={row.id} className="gts-wrap">
   <label><input type="checkbox" checked={row.enabled} disabled={action.busy} onChange={event=>{
    const enabled=event.currentTarget.checked;
    void action.run(async()=>{await api('/api/git-sources/watch/'+row.id,{enabled},'PATCH');await query.refetch();});
   }}/> {row.host}/{row.repository}</label><div className="muted">{row.provider} · {!row.connected?'연결 끊김':row.enabled?'감시 중':'꺼짐'} · 열린 요청 {row.open}개
    {row.lastCheckedAt&&' · 마지막 확인 '+when(row.lastCheckedAt)}{row.nextCheckAt&&' · 다음 확인 '+when(row.nextCheckAt)}</div>
   {row.error&&<div className="error">{row.error}</div>}
  </li>)}</ul>}
  {action.error&&<p role="alert" className="error">{action.error}</p>}
 </section>;
}

export function GitSourcesSettings(){
 const list=useQuery(gitSourcesQuery),cache=useQueryClient();
 const [adding,setAdding]=useState<'login'|'manual'|null>(null);
 const changed=()=>void cache.invalidateQueries({queryKey:key});
 if(list.isPending)return <p className="muted">불러오는 중…</p>;
 if(list.error)return <div role="alert"><p className="error">Git 소스 목록을 불러오지 못했습니다: {errorText(list.error)}</p><button type="button" className="secondary" onClick={()=>void list.refetch()}>다시 조회</button></div>;
 const data=list.data;
 return <div className="gts">
  <p className="muted gts-wrap">GitHub·GitLab(자체 호스팅·커뮤니티 GitLab 포함)·Gitea 같은 Git 호스트의 인증을 미리 넣어 두면, 에이전트가 평소처럼 <code>git clone</code>·<code>pull</code>·<code>push</code>할 때 AgentOS가 대신 인증합니다. 토큰과 키는 이 컴퓨터의 비공개 폴더에만 있고 에이전트는 읽을 수 없습니다. 보호 브랜치로의 push와 허용 밖 저장소는 거부됩니다. 터미널에서는 <code>agentos git</code>.</p>
  <div className="gts-actions"><button type="button" onClick={()=>setAdding(adding?null:'login')}>{adding?'추가 닫기':'Git 소스 추가'}</button></div>
  {adding==='login'&&<LoginWizard sources={data.items} onSaved={changed} onClose={()=>setAdding(null)} onManual={()=>setAdding('manual')}/>}
  {adding==='manual'&&<AddForm onSaved={()=>{setAdding(null);changed();}}/>}
  <div className="gts-list">{data.items.length?data.items.map(item=><SourceCard key={item.id} source={item} onChanged={changed}/>):<p className="muted">등록한 Git 소스가 없습니다.</p>}</div>
  <RemoteWatchSettings/>
  {data.recent.length>0&&<section className="gts-card"><h3>최근 사용</h3><ul className="gts-recent">{data.recent.slice(0,15).map((entry,index)=><li key={entry.at+index} className="gts-wrap">{when(entry.at)} · {entry.source??'?'} · {entry.operation??entry.action}{entry.path&&<> · {entry.path}</>} · <span className={entry.outcome==='denied'||entry.outcome==='failed'?'error':'gts-ok'}>{outcomeLabel[entry.outcome]??entry.outcome}</span>{entry.reason&&<> · {entry.reason}</>}</li>)}</ul></section>}
 </div>;
}
