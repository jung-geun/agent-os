import {useEffect,useId,useRef,useState,type ReactNode} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {defaultProtectedBranches,gitSourceKindInfo,normalizeGitOrigin,type GitSourceView} from '@agent-os/contracts/git-sources';
import {gitHostKeyAdvice,gitLoginCli,gitLoginKeyTitle,gitLoginKindLabels,gitLoginKinds,gitLoginRunning,gitLoginScopes,gitLoginStepLabels,gitLoginStepStates,gitOAuthAppSetup,isGitLoginKind,
 type GitHostKeyCheck,type GitLoginKind,type GitLoginMethod,type GitLoginOptions,type GitLoginProtocol,type GitLoginView} from '@agent-os/contracts/git-login';
import {api} from './api.ts';
import {errorText} from './format.ts';
import {useAction} from './git-sources-action.ts';
import {Copy} from './ui-bits.tsx';

/*
 * 설정 › Git 소스 › 로그인 (apps/control/src/git-sources-login.ts, docs/git-sources.md): GitHub and GitLab registered the way `gh auth
 * login` does. Every choice is made on one form — service, how to sign in, protocol, SSH key — then Control runs the steps and this page
 * shows them, with the one-time code while the browser sign-in waits. Nothing is signed in to or uploaded before 로그인 시작 is pressed.
 */
const optionsKey=['git-logins','options'];
export const gitLoginOptionsQuery=queryOptions({queryKey:optionsKey,queryFn:()=>api<GitLoginOptions>('/api/git-logins'),retry:false,refetchOnWindowFocus:false});
const lines=(value:string)=>value.split(/[\n,]+/).map(item=>item.trim()).filter(Boolean);
const link=(url:string,text:string)=>/^https?:\/\//.test(url)?<a href={url} target="_blank" rel="noopener noreferrer">{text}</a>:null;

function Choice({name,checked,onChange,label,detail,disabled}:{name:string;checked:boolean;onChange:()=>void;label:string;detail?:string|undefined;disabled?:boolean}){
 return <label className="gts-choice"><input type="radio" name={name} checked={checked} disabled={disabled??false} onChange={onChange}/><span className="gts-wrap">{label}{detail&&<small className="muted">{detail}</small>}</span></label>;
}

/** The client ID of the owner's OAuth app for a host: what it is once set, how to get one when it is not. */
function OAuthApp({kind,host,insecure,options}:{kind:GitLoginKind;host:string|null;insecure:boolean;options:GitLoginOptions}){
 const cache=useQueryClient(),action=useAction();
 const app=options.apps.find(item=>item.host===host),[editing,setEditing]=useState(false),[clientId,setClientId]=useState('');
 if(!host)return <small className="muted">호스트 주소를 먼저 넣으세요.</small>;
 if(app&&!editing)return <div className="gts-actions"><small className="muted gts-wrap">OAuth 앱 클라이언트 ID <code>{app.clientId}</code></small><button type="button" className="secondary" onClick={()=>{setClientId(app.clientId);setEditing(true);}}>ID 바꾸기</button></div>;
 const setup=gitOAuthAppSetup(kind,host);
 const save=(value:string|null)=>void action.run(async()=>{
  cache.setQueryData(optionsKey,await api<GitLoginOptions>('/api/git-logins/app',{kind,...gitSourceKindInfo[kind].host?{}:{host},...insecure?{allowInsecureHttp:true}:{},clientId:value},'PUT'));setEditing(false);setClientId('');
 });
 return <div className="gts-setup">
  <strong>{app?'클라이언트 ID 바꾸기':'처음 한 번: OAuth 앱 등록'}</strong>
  <p className="muted gts-wrap">브라우저 로그인에는 본인 계정에 등록한 OAuth 앱의 클라이언트 ID가 필요합니다. 등록이 번거로우면 토큰 붙여넣기를 고르세요.</p>
  <ol className="gts-steps-text">{setup.steps.map(step=><li key={step} className="gts-wrap">{step}</li>)}</ol>
  <div className="gts-actions">{link(setup.url,'앱 등록 페이지 열기')}</div>
  <label className="gts-field"><span>클라이언트 ID</span><input value={clientId} spellCheck={false} autoComplete="off" onChange={event=>setClientId(event.target.value)}/></label>
  <div className="gts-actions"><button type="button" className="secondary" disabled={action.busy||clientId.trim().length<8} onClick={()=>save(clientId.trim())}>{action.busy?'저장 중…':'ID 저장'}</button>
   {app&&<><button type="button" className="secondary" disabled={action.busy} onClick={()=>setEditing(false)}>취소</button><button type="button" className="secondary" disabled={action.busy} onClick={()=>save(null)}>ID 지우기</button></>}</div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </div>;
}

/** How to sign in: the browser, a token, or the CLI's own sign-in. */
function SignInMethod({kind,protocol,host,insecure,method,setMethod,token,setToken,options}:{kind:GitLoginKind;protocol:GitLoginProtocol;host:string|null;insecure:boolean;method:GitLoginMethod;setMethod:(method:GitLoginMethod)=>void;token:string;setToken:(token:string)=>void;options:GitLoginOptions}){
 const id=useId(),cli=gitLoginCli(kind),scopes=gitLoginScopes(kind,protocol).join(', ');
 return <fieldset className="gts-choices"><legend>로그인 방법</legend>
  <Choice name={id} checked={method==='device'} onChange={()=>setMethod('device')} label="웹 브라우저로 로그인" detail="일회용 코드를 브라우저에 입력합니다"/>
  {method==='device'&&<OAuthApp key={kind+host} kind={kind} host={host} insecure={insecure} options={options}/>}
  <Choice name={id} checked={method==='token'} onChange={()=>setMethod('token')} label="토큰 붙여넣기" detail={'필요한 권한: '+scopes}/>
  {method==='token'&&<label className="gts-field"><span>토큰</span><input type="password" value={token} spellCheck={false} autoComplete="new-password" placeholder="토큰 값 또는 keychain:서비스/계정 · op://… · env:이름 · file:/경로" onChange={event=>setToken(event.target.value)}/>
   <small className="muted gts-wrap">{gitSourceKindInfo[kind].tokenHelp}. 저장 뒤에는 다시 보이지 않습니다.</small></label>}
  <Choice name={id} checked={method==='import'} onChange={()=>setMethod('import')} label={cli+' CLI의 로그인 가져오기'} detail={'시작을 누르면 이 컴퓨터의 '+cli+'가 저장한 토큰을 한 번 읽습니다'}/>
 </fieldset>;
}
const canSignIn=(method:GitLoginMethod,token:string,host:string|null,options:GitLoginOptions)=>!!host&&(method==='token'?!!token.trim():method==='import'||options.apps.some(app=>app.host===host));
const signInBody=(method:GitLoginMethod,token:string)=>({method,...method==='token'?{token:token.trim()}:{}});

/**
 * The missing host key of an SSH source, fixed where it is reported: a key the service publishes is pinned at once, any other is shown for
 * the owner to compare and confirm. A key that differs from the published one can not be confirmed here.
 */
export function HostKeyFix({source,initial,onChanged}:{source:GitSourceView;initial?:GitHostKeyCheck|null|undefined;onChanged:()=>void}){
 const action=useAction(),id=useId(),[check,setCheck]=useState<GitHostKeyCheck|null>(initial??null),[chosen,setChosen]=useState('');
 const ssh=source.ssh;if(!ssh)return null;
 const ask=(confirm?:string)=>void action.run(async()=>{const found=await api<GitHostKeyCheck>('/api/git-sources/'+encodeURIComponent(source.id)+'/host-key',confirm?{confirm}:{});setCheck(found);setChosen('');if(found.pinned)onChanged();});
 const confirmable=check&&!check.pinned&&check.official!=='mismatch';
 return <div className="gts-hostkey">
  {!check&&<p className="muted gts-wrap">{ssh.hostname}의 호스트 키를 읽어 확인합니다. GitHub.com과 GitLab.com은 공식 지문과 같으면 바로 고정하고, 다른 호스트는 지문을 보여 드립니다.</p>}
  {check&&!check.pinned&&<p className={'gts-wrap'+(check.official==='mismatch'?' error':'')} role={check.official==='mismatch'?'alert':undefined}>{gitHostKeyAdvice(check)}</p>}
  {check&&!check.pinned&&<fieldset className="gts-choices"><legend>{check.hostname}:{check.port}의 지문</legend>
   {check.keys.map(key=>confirmable?<Choice key={key.fingerprint} name={id} checked={chosen===key.fingerprint} onChange={()=>setChosen(key.fingerprint)} label={key.fingerprint} detail={key.type}/>:<code key={key.fingerprint} className="gts-wrap">{key.type} {key.fingerprint}</code>)}</fieldset>}
  <div className="gts-actions">
   {confirmable&&<button type="button" disabled={action.busy||!chosen} onClick={()=>ask(chosen)}>{action.busy?'고정 중…':'이 지문이 맞습니다 · 고정'}</button>}
   <button type="button" className={confirmable?'secondary':''} disabled={action.busy} onClick={()=>ask()}>{action.busy?'확인 중…':check?'다시 읽기':'호스트 키 확인·고정'}</button></div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </div>;
}

/** The source a login saved, and whether every step after that went well. */
export type LoginSaved=(source:GitSourceView|null,clean:boolean)=>void;
/** One login while Control runs it, then what came of it. */
export function LoginProgress({id,onSaved,onClose,onRetry}:{id:string;onSaved:LoginSaved;onClose:()=>void;onRetry:()=>void}){
 const action=useAction(),saved=useRef(false);
 const query=useQuery({queryKey:['git-logins',id],queryFn:()=>api<GitLoginView>('/api/git-logins/'+id),retry:false,refetchOnWindowFocus:false,refetchInterval:({state})=>!state.error&&state.data&&gitLoginRunning(state.data)?1500:false});
 const view=query.data,done=view?.state==='done',troubled=!!done&&view.steps.some(step=>step.state==='failed'||step.state==='action');
 useEffect(()=>{if(done&&!saved.current){saved.current=true;onSaved(view.source,!troubled);}},[done,view,troubled,onSaved]);
 if(query.error)return <div className="gts-card"><p className="error" role="alert">{errorText(query.error)}</p><div className="gts-actions"><button type="button" className="secondary" onClick={onRetry}>처음으로</button></div></div>;
 if(!view)return <p className="muted" role="status">불러오는 중…</p>;
 const running=gitLoginRunning(view),source=view.source;
 const byHand=done&&source?.ssh?.publicKey&&view.steps.some(step=>step.id==='upload'&&(step.state==='skipped'||step.state==='failed'));
 return <section className="gts-card" aria-label="Git 로그인 진행">
  <h3>{running?(view.device?'브라우저에서 코드를 입력하세요':'설정하는 중…'):done?(troubled?'저장했습니다 · 확인할 것이 남았습니다':'연결했습니다'):view.state==='cancelled'?'취소했습니다':'로그인하지 못했습니다'}</h3>
  <p className="muted gts-wrap">{gitLoginKindLabels[view.kind]} · {view.host} · {view.protocol==='ssh'?'SSH':'HTTPS'}{view.account&&<> · {view.account}</>}</p>
  {view.device&&<div className="gts-device">
   <span>일회용 코드</span><strong className="gts-code" aria-label={'일회용 코드 '+view.device.userCode}>{view.device.userCode}</strong>
   <div className="gts-actions"><Copy text={view.device.userCode} label="일회용 코드 복사"/>{link(view.device.verificationUri,'로그인 페이지 열기')}</div>
   <small className="muted gts-wrap">{view.device.verificationUri} · {new Date(view.device.expiresAt).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'})}까지. 직접 시작한 로그인일 때만 코드를 입력하세요.</small></div>}
  <ol className="gts-steps">{view.steps.map(step=><li key={step.id} data-state={step.state}><span className="gts-step-name">{gitLoginStepLabels[step.id]}</span><span className={'gts-wrap'+(step.state==='failed'?' error':step.state==='done'?' gts-ok':'')}>{gitLoginStepStates[step.state]}{step.note&&<span className="gts-step-note"> · {step.note}</span>}</span></li>)}</ol>
  <p className="gts-sr" role="status">{running?(view.device?'브라우저 로그인을 기다리는 중':'진행 중'):done?'끝났습니다':view.error}</p>
  {view.error&&view.state==='failed'&&<p className="error" role="alert">{view.error}</p>}
  {byHand&&<label className="gts-field"><span>공개 키 (계정에 직접 등록)</span><textarea readOnly rows={2} value={source.ssh!.publicKey!} onFocus={event=>event.target.select()}/></label>}
  {done&&source&&view.hostKeys&&<HostKeyFix source={source} initial={view.hostKeys} onChanged={()=>{onSaved(source,true);onClose();}}/>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
  <div className="gts-actions">{running?<button type="button" className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>{await api('/api/git-logins/'+id,undefined,'DELETE');await query.refetch();})}>취소</button>
   :<><button type="button" onClick={onClose}>닫기</button>{!done&&<button type="button" className="secondary" onClick={onRetry}>다시 시도</button>}</>}</div>
 </section>;
}

function Start({busy,error,disabled,label,children}:{busy:boolean;error:string;disabled:boolean;label:string;children?:ReactNode}){
 return <>{error&&<p className="error" role="alert">{error}</p>}<div className="gts-actions"><button type="submit" disabled={busy||disabled}>{busy?'시작하는 중…':label}</button>{children}</div></>;
}

/** Signing in again for one source: a new token over HTTPS, its public key on the account over SSH. */
export function SourceLogin({source,onSaved,onClose}:{source:GitSourceView;onSaved:LoginSaved;onClose:()=>void}){
 const options=useQuery(gitLoginOptionsQuery),action=useAction();
 const [method,setMethod]=useState<GitLoginMethod>('device'),[token,setToken]=useState(''),[login,setLogin]=useState('');
 if(!isGitLoginKind(source.kind))return null;
 if(login)return <LoginProgress id={login} onSaved={onSaved} onClose={onClose} onRetry={()=>setLogin('')}/>;
 if(options.error)return <p className="error" role="alert">{errorText(options.error)}</p>;
 if(!options.data)return <p className="muted">불러오는 중…</p>;
 const protocol=source.ssh?'ssh':'https';
 return <form className="gts-card gts-form" autoComplete="off" onSubmit={event=>{event.preventDefault();void action.run(async()=>{const view=await api<GitLoginView>('/api/git-logins',{source:source.id,...signInBody(method,token),...source.ssh?{upload:true}:{}});setToken('');setLogin(view.id);});}}>
  <h3>{source.ssh?'공개 키 올리기':'다시 로그인'}</h3>
  <p className="muted gts-wrap">{source.ssh?'로그인해서 이 소스의 공개 키를 계정에 등록합니다. 로그인 토큰은 키를 올린 뒤 버립니다.':'새 토큰을 받아 지금 토큰과 바꿉니다.'}</p>
  <SignInMethod kind={source.kind} protocol={protocol} host={source.host} insecure={source.insecureHttp} method={method} setMethod={setMethod} token={token} setToken={setToken} options={options.data}/>
  <Start busy={action.busy} error={action.error} disabled={!canSignIn(method,token,source.host,options.data)} label={source.ssh?'로그인하고 키 올리기':'로그인 시작'}><button type="button" className="secondary" onClick={onClose}>닫기</button></Start>
 </form>;
}

/** Where the form starts; every choice can still be changed. */
export interface LoginStart {kind:GitLoginKind;protocol:GitLoginProtocol;host?:string;insecure?:boolean;caBundle?:string;scopes?:readonly string[];branches?:readonly string[]}
export function LoginWizard({sources,onSaved,onClose,onManual,initial}:{sources:readonly GitSourceView[];onSaved:LoginSaved;onClose:()=>void;/** Absent: only what can be signed in to. */onManual?:()=>void;initial?:LoginStart}){
 const options=useQuery(gitLoginOptionsQuery),action=useAction(),id=useId();
 const [kind,setKind]=useState<GitLoginKind>(initial?.kind??'github'),[host,setHost]=useState(initial?.host??''),[insecure,setInsecure]=useState(initial?.insecure??false),[caBundle,setCaBundle]=useState(initial?.caBundle??'');
 const [method,setMethod]=useState<GitLoginMethod>('device'),[token,setToken]=useState(''),[protocol,setProtocol]=useState<GitLoginProtocol>(initial?.protocol??'ssh');
 /** 'new', 'skip' or the path of an existing key. */
 const [key,setKey]=useState('new'),[keyTitle,setKeyTitle]=useState(gitLoginKeyTitle),[sshUser,setSshUser]=useState('git'),[sshPort,setSshPort]=useState('22');
 const [name,setName]=useState(''),[scopes,setScopes]=useState(initial?.scopes?.join('\n')??''),[branches,setBranches]=useState((initial?.branches??defaultProtectedBranches).join(', ')),[devHosts,setDevHosts]=useState(false),[login,setLogin]=useState('');
 if(login)return <LoginProgress id={login} onSaved={onSaved} onClose={onClose} onRetry={()=>setLogin('')}/>;
 if(options.error)return <div className="gts-card"><p className="error" role="alert">{errorText(options.error)}</p><div className="gts-actions"><button type="button" className="secondary" onClick={()=>void options.refetch()}>다시 조회</button></div></div>;
 if(!options.data)return <p className="muted">불러오는 중…</p>;
 const info=gitSourceKindInfo[kind],origin=info.host??normalizeGitOrigin(host),ssh=protocol==='ssh';
 const twin=sources.find(item=>item.host===origin&&item.method===(ssh?'ssh':'token')&&item.scopes.join()===lines(scopes).join()),skips=ssh&&!twin&&key==='skip';
 const ready=skips?!!origin:canSignIn(method,token,origin,options.data);
 const start=()=>void action.run(async()=>{
  const body=twin?{source:twin.id,...signInBody(method,token),...twin.ssh?{upload:true}:{}}:{
   kind,protocol,...skips?{}:signInBody(method,token),...info.host?{}:{host:host.trim()},...insecure?{allowInsecureHttp:true}:{},...caBundle.trim()?{caBundle:caBundle.trim()}:{},
   ...ssh?{upload:!skips,keyTitle:keyTitle.trim()||gitLoginKeyTitle,sshUser:sshUser.trim()||'git',sshPort:Number(sshPort)||22,...key==='new'||skips?{key:'generated'}:{key:'path',keyPath:key}}:{},
   name:name.trim()||info.label,scopes:lines(scopes),protectedBranches:lines(branches),allowDevHosts:devHosts};
  const view=await api<GitLoginView>('/api/git-logins',body);setToken('');setLogin(view.id);
 });
 return <form className="gts-card gts-form" autoComplete="off" onSubmit={event=>{event.preventDefault();start();}}>
  <h3>Git 로그인</h3>
  <fieldset className="gts-choices"><legend>서비스</legend>
   {gitLoginKinds.map(item=><Choice key={item} name={id+'k'} checked={kind===item} onChange={()=>setKind(item)} label={gitLoginKindLabels[item]}/>)}
   {onManual&&<div className="gts-actions"><button type="button" className="secondary" onClick={onManual}>Gitea·Bitbucket·기타 직접 입력</button></div>}</fieldset>
  {!info.host&&<div className="gts-grid">
   <label className="gts-field gts-span"><span>호스트 주소</span><input value={host} spellCheck={false} placeholder={kind==='gitlab-self'?'https://gitlab.example.com':'https://github.example.com'} onChange={event=>setHost(event.target.value)}/></label>
   <label className="gts-field gts-span"><span>사설 인증서 CA 파일 (선택)</span><input value={caBundle} spellCheck={false} placeholder="/etc/ssl/company-ca.pem" onChange={event=>setCaBundle(event.target.value)}/></label>
   <label className="gts-check gts-span"><input type="checkbox" checked={insecure} onChange={event=>setInsecure(event.target.checked)}/> 암호화 없는 http:// 허용 (사내망 전용 서버만)</label></div>}
  <SignInMethod kind={kind} protocol={protocol} host={origin} insecure={insecure} method={method} setMethod={setMethod} token={token} setToken={setToken} options={options.data}/>
  <fieldset className="gts-choices"><legend>Git 프로토콜</legend>
   <Choice name={id+'p'} checked={ssh} onChange={()=>setProtocol('ssh')} label="SSH" detail="공개 키를 계정에 등록하고, 로그인 토큰은 저장하지 않습니다"/>
   <Choice name={id+'p'} checked={!ssh} onChange={()=>setProtocol('https')} label="HTTPS" detail="로그인 토큰을 이 컴퓨터의 비공개 폴더에 저장해 씁니다"/></fieldset>
  {twin&&<p className="gts-warning">이미 등록한 "{twin.name}"에 이어서 {twin.ssh?'공개 키를 올립니다':'새로 로그인합니다'}. 새 소스는 만들지 않습니다.</p>}
  {ssh&&!twin&&<fieldset className="gts-choices"><legend>SSH 키</legend>
   <Choice name={id+'s'} checked={key==='new'} onChange={()=>setKey('new')} label="AgentOS 키를 새로 만들어 올리기 (권장)"/>
   {options.data.sshKeys.map(item=><Choice key={item.keyPath} name={id+'s'} checked={key===item.keyPath} disabled={!item.usable} onChange={()=>setKey(item.keyPath)} label={'~/.ssh/'+item.name+' 올리기'} detail={item.usable?[item.type,item.comment,item.fingerprint].filter(Boolean).join(' · '):'짝이 되는 개인 키 파일이 없어 쓸 수 없습니다'}/>)}
   <Choice name={id+'s'} checked={skips} onChange={()=>setKey('skip')} label="건너뛰기" detail="로그인하지 않고 새 키만 만듭니다. 공개 키는 직접 등록하세요"/>
   {options.data.sshKeys.length>0&&<small className="muted gts-wrap">암호가 걸린 키는 쓸 수 없습니다. 공개 키 파일(.pub)만 읽었습니다.</small>}
   {!skips&&<label className="gts-field"><span>계정에 표시할 키 제목</span><input value={keyTitle} maxLength={80} onChange={event=>setKeyTitle(event.target.value)}/></label>}</fieldset>}
  {!twin&&<details open={!!initial?.scopes?.length}><summary>세부 설정</summary><div className="gts-grid gts-details">
   <label className="gts-field gts-span"><span>이름</span><input value={name} maxLength={60} placeholder={info.label} onChange={event=>setName(event.target.value)}/></label>
   {ssh&&<><label className="gts-field"><span>SSH 사용자</span><input value={sshUser} spellCheck={false} onChange={event=>setSshUser(event.target.value)}/></label>
    <label className="gts-field"><span>SSH 포트</span><input value={sshPort} inputMode="numeric" onChange={event=>setSshPort(event.target.value.replace(/\D/g,''))}/></label></>}
   <label className="gts-field"><span>허용 저장소 (비우면 전부)</span><textarea rows={2} value={scopes} spellCheck={false} placeholder={'my-org\nteam/app'} onChange={event=>setScopes(event.target.value)}/></label>
   <label className="gts-field"><span>보호 브랜치 (에이전트 push 거부)</span><textarea rows={2} value={branches} spellCheck={false} onChange={event=>setBranches(event.target.value)}/></label>
   <label className="gts-check gts-span"><input type="checkbox" checked={devHosts} onChange={event=>setDevHosts(event.target.checked)}/> 개발 컴퓨터의 명령에서도 쓰기</label></div></details>}
  <Start busy={action.busy} error={action.error} disabled={!ready} label={skips?'키 만들기':'로그인 시작'}/>
 </form>;
}
