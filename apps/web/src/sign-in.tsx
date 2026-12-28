import {useEffect,useMemo,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {useNavigate} from 'react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {LoginOptions,LoginStepResult,SecondFactorMethod} from '@agent-os/contracts/login-security';
import {api,ApiError} from './api.ts';
import {getPasskey,passkeysInBrowser,type RequestOptionsJson} from './webauthn-client.ts';

/*
 * The sign-in page. Password mode keeps Better Auth's /api/auth/sign-in/* exactly as before. Other login modes
 * (apps/control/src/login-security.ts) go through /api/auth/login/*: password or login token first, then a second factor
 * (OTP code, passkey or backup code) on a 5-minute pending cookie, or a passkey alone.
 * Login token handoff: `/sign-in#token=aos_login_…` is read here and removed from the address bar at once (a fragment never reaches
 * the server or its logs). `?token=` is not supported: it is removed from the address bar and never sent.
 */
const fallbackOptions:LoginOptions={mode:'password',firstStep:'password',passkeySupported:false};
const methodLabel:Record<SecondFactorMethod,string>={totp:'OTP 앱 코드','passkey':'패스키','backup-code':'백업 코드'};

/** Reads and removes #token= and ?token= from the address bar once; the OAuth query (if any) is kept without token. */
function takeHandoff():{token:string|null;queryTokenRefused:boolean;oauthQuery:string}{
 const url=new URL(window.location.href),fragment=new URLSearchParams(url.hash.slice(1)),token=fragment.get('token');
 const queryTokenRefused=url.searchParams.has('token');
 if(token!==null)url.hash='';
 url.searchParams.delete('token');
 if(token!==null||queryTokenRefused)window.history.replaceState(window.history.state,'',url.pathname+url.search+url.hash);
 return {token,queryTokenRefused,oauthQuery:url.search.slice(1)};
}

// Once per page load (StrictMode renders twice; the address bar is already cleaned the second time).
let handoffOnce:ReturnType<typeof takeHandoff>|undefined;
/** Words for the first-run screen by AgentOS edition (/api/setup/status edition): which device this is and where its bootstrap secret lives. */
export function setupDevice(edition?:string):{here:string;secret:ReactNode}{
 if(edition==='os')return {here:'이 기기',secret:<>이 기기의 <code>/var/lib/agentos/private/bootstrap-secret</code> 파일에 있습니다. SSH로 접속해 <code>sudo cat /var/lib/agentos/private/bootstrap-secret</code> 으로 확인하세요.</>};
 if(edition==='linux')return {here:'이 컴퓨터',secret:<>이 컴퓨터의 AgentOS 홈(기본 <code>~/.local/share/agentos</code>) 안 <code>private/bootstrap-secret</code> 파일에 있습니다.</>};
 return {here:'이 Mac',secret:<>이 Mac의 AgentOS <code>private/bootstrap-secret</code> 파일에 있습니다.</>};
}
export function SignIn(){
 const navigate=useNavigate(),cache=useQueryClient();
 const handoff=useMemo(()=>handoffOnce??=takeHandoff(),[]);
 const status=useQuery({queryKey:['setup'],queryFn:async()=>{const value=await api<{ownerConfigured:boolean;localSetupUrl:string;signInUrl:string;edition?:string;installMethod?:string}>('/api/setup/status');if(typeof value.ownerConfigured!=='boolean'||typeof value.localSetupUrl!=='string'||typeof value.signInUrl!=='string')throw new Error('설정 상태를 확인하지 못했습니다.');return value;}});
 const options=useQuery({queryKey:['login-options'],enabled:status.data?.ownerConfigured===true,queryFn:async()=>{try{return await api<LoginOptions>('/api/auth/login/options');}catch(error){if(error instanceof ApiError&&error.status===404)return fallbackOptions;throw error;}}});
 const [error,setError]=useState(''),[notice,setNotice]=useState(handoff.queryTokenRefused?'주소의 ?token= 은 보안상 쓰지 않았습니다 (서버·프록시 로그에 남습니다). 토큰을 아래에 직접 붙여 넣거나 #token= 주소를 쓰세요.':''),[busy,setBusy]=useState(false);
 const [second,setSecond]=useState<{methods:SecondFactorMethod[];expiresAt:string}|null>(null);
 const bootstrap=status.data?.ownerConfigured===false,localSetup=status.data?.localSetupUrl===window.location.origin+'/sign-in',canonicalSignIn=status.data?.signInUrl??'/sign-in';
 const login=options.data??(options.error?fallbackOptions:undefined);
 const oauthQuery=handoff.oauthQuery;

 async function finish(result:LoginStepResult){
  if(result.signedIn){await cache.invalidateQueries();if(result.redirect)window.location.assign(result.redirect);else navigate('/');return;}
  setSecond({methods:result.secondFactor,expiresAt:result.expiresAt});setNotice('');
 }
 async function attempt(work:()=>Promise<void>){
  setBusy(true);setError('');
  try{await work();}
  catch(e){
   if(e instanceof ApiError&&(e.code==='login_restart'||e.code==='login_flow_required')){setSecond(null);await options.refetch();}
   setError(e instanceof Error?e.message:'로그인 실패');
  }finally{setBusy(false);}
 }
 async function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();const form=event.currentTarget,data=new FormData(form);
  await attempt(async()=>{
   const identity=String(data.get('identity')??'');
   if(bootstrap){
    if(data.get('password')!==data.get('confirmation'))throw new Error('비밀번호 확인이 일치하지 않습니다.');
    await api('/api/owner/bootstrap',{username:identity,password:data.get('password'),name:data.get('name'),secret:data.get('secret')});
    form.reset();setNotice('소유자 계정을 만들었습니다. 방금 만든 아이디와 비밀번호로 로그인하세요.');await status.refetch();return;
   }
   if(login?.mode==='password+2fa'){await finish(await api<LoginStepResult>('/api/auth/login/password',{identity,password:data.get('password'),...oauthQuery?{oauthQuery}:{}}));return;}
   const email=identity.includes('@');
   const result=await api<{redirect?:boolean;url?:string}>(email?'/api/auth/sign-in/email':'/api/auth/sign-in/username',{[email?'email':'username']:identity,password:data.get('password'),...(oauthQuery?{oauth_query:oauthQuery}:{})});
   await cache.invalidateQueries();if(result.redirect&&result.url)window.location.assign(result.url);else navigate('/');
  }).finally(()=>{void status.refetch();});
 }
 async function submitToken(token:string){await attempt(async()=>{await finish(await api<LoginStepResult>('/api/auth/login/token',{token:token.trim(),...oauthQuery?{oauthQuery}:{}}));});}
 async function passkeyOnly(){await attempt(async()=>{const request=await api<RequestOptionsJson>('/api/auth/login/passkey/options',{});await finish(await api<LoginStepResult>('/api/auth/login/passkey',{passkey:await getPasskey(request),...oauthQuery?{oauthQuery}:{}}));});}
 // #token= handoff: submit once the page knows it is in a token mode.
 const handed=useRef(false);
 useEffect(()=>{if(handoff.token&&login&&!handed.current&&login.firstStep==='token'){handed.current=true;void submitToken(handoff.token);}},[handoff.token,login]);// eslint-disable-line react-hooks/exhaustive-deps

 const device=setupDevice(status.data?.edition);
 const heading=bootstrap?device.here+'의 첫 시작':second?'2차 인증':'작업실에 오신 것을 환영합니다';
 const description=bootstrap?'소유자 계정을 만들고, 나만의 작업 환경을 시작하세요.':second?'로그인을 마치려면 등록한 2차 인증 수단으로 확인하세요.':device.here+'의 에이전트와 지식을 이어서 관리하세요.';
 const arrow=<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6"/></svg>;
 const messages=<>{notice&&<p className="os-login-message os-login-notice" role="status">{notice}</p>}{error&&<p role="alert" className="os-login-message os-login-error">{error}</p>}</>;

 let body;
 if(status.isPending||(status.data?.ownerConfigured&&!login&&options.isPending))body=<p className="os-login-message" role="status">설정 상태 확인 중…</p>;
 else if(status.error)body=<div className="os-login-message os-login-error" role="alert"><strong>서버에 연결할 수 없습니다.</strong><p>control 상태를 확인한 뒤 페이지를 새로고침하세요.</p></div>;
 // The Docker image: a published port never arrives as a loopback connection, so the first owner is made inside the container.
 else if(bootstrap&&status.data?.installMethod==='container')body=<div className="os-login-message" role="status"><h2>컨테이너 안에서 처음 설정하세요</h2><p>Docker 이미지에서는 첫 소유자 계정을 웹이 아니라 컨테이너 안의 명령으로 만듭니다 (포트로 들어온 연결은 로컬 연결이 아니어서 등록이 닫혀 있습니다).</p><p>이 컴퓨터의 터미널에서 <code>docker exec -it agentos agentos owner bootstrap</code> 을 실행하고 (컨테이너 이름이 다르면 바꿔서) 아이디와 비밀번호를 정한 뒤 이 페이지를 새로고침해 로그인하세요.</p></div>;
 else if(bootstrap&&!localSetup)body=<div className="os-login-message" role="status"><h2>{device.here}에서 처음 설정하세요</h2><p>첫 계정 등록은 {device.here}의 직접 로컬 연결에서만 가능합니다. 공개 주소나 프록시에서는 등록할 수 없습니다.</p><p>{device.here}에서 <a href={status.data?.localSetupUrl}>{status.data?.localSetupUrl}</a>을 여세요. 원격에서는 SSH 로컬 포트 터널로 해당 주소에 연결하세요.</p><p>Mac의 <code>private/bootstrap-secret</code>으로 호스트 소유권을 확인한 뒤 원하는 아이디와 비밀번호를 만드세요.</p></div>;
 else if(!bootstrap&&canonicalSignIn!==window.location.origin+'/sign-in')body=<div className="os-login-message"><p role="status">{notice||'계정이 이미 설정되어 있습니다.'}</p><a className="os-login-destination" href={canonicalSignIn+(handoff.token?'#token='+encodeURIComponent(handoff.token):'')}>안전한 로그인 주소로 이동 <span aria-hidden="true">→</span></a></div>;
 else if(second)body=<SecondFactor methods={second.methods} expiresAt={second.expiresAt} busy={busy} messages={messages} arrow={arrow}
   onSubmit={(payload)=>attempt(async()=>{const passkey=payload.method==='passkey'?await getPasskey(await api<RequestOptionsJson>('/api/auth/login/passkey/options',{})):undefined;await finish(await api<LoginStepResult>('/api/auth/login/second-factor',{...payload.method==='totp'?{totp:payload.code}:payload.method==='backup-code'?{backupCode:payload.code}:{passkey},trustDevice:payload.trustDevice}));})}
   onCancel={()=>attempt(async()=>{await api('/api/auth/login/cancel',{}).catch(()=>undefined);setSecond(null);})}/>;
 else if(!bootstrap&&login?.firstStep==='token')body=<form className="os-login-form" aria-busy={busy} onSubmit={event=>{event.preventDefault();void submitToken(String(new FormData(event.currentTarget).get('token')??''));}}>
   {messages}
   <label>로그인 토큰<input name="token" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} required maxLength={200} placeholder="aos_login_…" aria-describedby="token-help" disabled={busy}/><small id="token-help">AgentOS 로그인 보안에서 발급한 <code>aos_login_</code> 토큰을 붙여 넣으세요. 잃어버렸다면 {device.here}의 터미널에서 <code>agentos auth token</code>.</small></label>
   <button disabled={busy} type="submit"><span>{busy?'확인 중…':'로그인'}</span>{arrow}</button>
  </form>;
 else if(!bootstrap&&login?.firstStep==='passkey')body=<div className="os-login-form" aria-busy={busy}>
   {messages}
   <p className="os-login-form-help">이 AgentOS는 비밀번호 없이 패스키로만 로그인합니다.</p>
   {!passkeysInBrowser()&&<p className="os-login-message os-login-error" role="alert">이 브라우저나 주소에서는 패스키를 쓸 수 없습니다. https 공개 주소(또는 localhost)로 여세요.</p>}
   <button type="button" disabled={busy} onClick={()=>void passkeyOnly()}><span>{busy?'확인 중…':'패스키로 로그인'}</span>{arrow}</button>
   <p className="os-login-form-help">패스키를 잃어버렸다면 {device.here}의 터미널에서 <code>agentos auth reset</code>.</p>
  </div>;
 else body=<form className="os-login-form" onSubmit={submit} key={bootstrap?'bootstrap':'login'} aria-busy={busy}>
    {notice&&<p className="os-login-message os-login-notice" role="status">{notice}</p>}
    {bootstrap&&<label>이름<input name="name" required maxLength={200} autoComplete="name" disabled={busy}/></label>}
    <label>{bootstrap?'아이디':'아이디 또는 이메일'}<input name="identity" autoComplete="username" autoCapitalize="none" spellCheck={false} required minLength={bootstrap?3:undefined} maxLength={bootstrap?30:320} pattern={bootstrap?'[a-zA-Z0-9_.]+':undefined} aria-describedby={bootstrap?'username-help':undefined} disabled={busy}/>{bootstrap&&<small id="username-help">영문, 숫자, 밑줄(_), 마침표(.) 3–30자. 대소문자를 구분하지 않습니다.</small>}</label>
    <label>비밀번호<input name="password" type="password" autoComplete={bootstrap?'new-password':'current-password'} minLength={12} maxLength={128} aria-describedby={bootstrap?'password-help':undefined} required disabled={busy}/>{bootstrap&&<small id="password-help">12–128자로 만드세요.</small>}</label>
    {bootstrap&&<><label>비밀번호 확인<input name="confirmation" type="password" autoComplete="new-password" minLength={12} maxLength={128} required disabled={busy}/></label><label className="os-login-secret">호스트 확인용 bootstrap secret<input name="secret" type="password" autoComplete="off" aria-describedby="secret-help" required disabled={busy}/><small id="secret-help">{device.secret} 로그인 비밀번호가 아니며 URL에 넣지 마세요. 첫 등록 후 추가 계정 등록은 닫힙니다.</small></label></>}
    {error&&<p role="alert" className="os-login-message os-login-error">{error}</p>}
    <button disabled={busy} type="submit"><span>{busy?'처리 중…':bootstrap?'소유자 계정 만들기':login?.mode==='password+2fa'?'다음':'로그인'}</span>{arrow}</button>
    {!bootstrap&&<p className="os-login-form-help">{login?.mode==='password+2fa'?'비밀번호 다음에 2차 인증을 합니다.':'기존 이메일 계정도 그대로 로그인할 수 있습니다.'}</p>}
   </form>;

 return <main className="os-login" data-setup={bootstrap?'bootstrap':'login'} data-step={second?'second-factor':login?.firstStep??'password'}>
  <header className="os-login-header"><a className="os-login-wordmark" href="/" aria-label="Agent OS 홈"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="3"/><path d="M8 21h8m-4-4v4M7 9l3 2-3 2m6 0h4"/></svg>Agent OS</a></header>
  <section className="os-login-content" aria-labelledby="signin-heading">
   <div className="os-login-avatar" aria-hidden="true">{second?<svg viewBox="0 0 48 48" width="48" height="48" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="12" y="21" width="24" height="17" rx="3"/><path d="M17 21v-5a7 7 0 0 1 14 0v5M24 28v4"/></svg>:<svg viewBox="0 0 48 48" width="48" height="48" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="24" cy="17" r="7"/><path d="M10 39v-3a14 14 0 0 1 28 0v3"/></svg>}</div>
   <h1 id="signin-heading">{heading}</h1>
   <p className="os-login-description">{description}</p>
   {body}
   {!bootstrap&&!oauthQuery&&<p className="os-login-form-help"><a href="/member">멤버로 로그인</a></p>}
  </section>
  <footer className="os-login-footer"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="4" y="8" width="12" height="9" rx="2"/><path d="M6.5 8V5.5a3.5 3.5 0 0 1 7 0V8"/></svg><span>개인 작업 환경 · 소유자 전용</span></footer>
 </main>;
}

function SecondFactor({methods,expiresAt,busy,messages,arrow,onSubmit,onCancel}:{methods:SecondFactorMethod[];expiresAt:string;busy:boolean;messages:ReactNode;arrow:ReactNode;
 onSubmit:(payload:{method:SecondFactorMethod;code:string;trustDevice:boolean})=>Promise<void>;onCancel:()=>Promise<void>}){
 const usable=methods.filter(method=>method!=='passkey'||passkeysInBrowser());
 const [method,setMethod]=useState<SecondFactorMethod>(usable.includes('totp')?'totp':usable[0]??'backup-code');
 const [trustDevice,setTrustDevice]=useState(false);
 const minutes=Math.max(1,Math.round((Date.parse(expiresAt)-Date.now())/60000));
 return <form className="os-login-form os-login-second" aria-busy={busy} onSubmit={event=>{event.preventDefault();void onSubmit({method,code:String(new FormData(event.currentTarget).get('code')??''),trustDevice});}}>
  {messages}
  {usable.length>1&&<div className="os-login-methods" role="radiogroup" aria-label="2차 인증 수단">{usable.map(item=><button key={item} type="button" role="radio" aria-checked={method===item} className="os-login-method" data-selected={method===item} onClick={()=>setMethod(item)} disabled={busy}>{methodLabel[item]}</button>)}</div>}
  {method==='totp'&&<label>OTP 앱의 6자리 코드<input key="totp" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required autoFocus disabled={busy}/></label>}
  {method==='backup-code'&&<label>백업 코드<input key="backup" name="code" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="xxxxx-xxxxx" maxLength={20} required autoFocus disabled={busy}/><small>백업 코드는 한 번씩만 쓸 수 있습니다.</small></label>}
  {method==='passkey'&&<p className="os-login-form-help">버튼을 누르면 브라우저가 패스키(Touch ID, 보안 키 등)를 요청합니다.</p>}
  <label className="os-login-check"><input type="checkbox" checked={trustDevice} onChange={event=>setTrustDevice(event.target.checked)} disabled={busy}/><span>이 기기를 30일 동안 신뢰 (다음에는 2차 인증 생략, 비밀번호·토큰은 계속 필요)</span></label>
  <button disabled={busy} type="submit"><span>{busy?'확인 중…':method==='passkey'?'패스키로 확인':'확인'}</span>{arrow}</button>
  <button type="button" className="os-login-secondary" disabled={busy} onClick={()=>void onCancel()}>처음부터 다시</button>
  <p className="os-login-form-help">약 {minutes}분 안에 끝내야 합니다. 모든 수단을 잃었다면 AgentOS가 설치된 컴퓨터에서 <code>agentos auth reset</code>.</p>
 </form>;
}
