import {createContext,useContext,useMemo,useRef,useState,type FormEvent,type ReactNode,type RefObject} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {loginModeLabel,type LoginMode,type LoginSecurityStatus,type PasskeyView} from '@agent-os/contracts/login-security';
import {api,ApiError} from './api.ts';
import {qrMatrix,qrSvgPath} from './qr-code.ts';
import {createPasskey,getPasskey,passkeysInBrowser,type CreationOptionsJson,type RequestOptionsJson} from './webauthn-client.ts';
import './login-security.css';
import {errorText,whenShort} from './format.ts';
import {Messages} from './ui-bits.tsx';

/*
 * 설정 → 로그인 보안 (apps/control/src/login-security.ts, routes /api/owner/security*): login mode, OTP app (QR), passkeys,
 * backup codes, login token, trusted devices and sessions. Every change needs a fresh confirmation of the current login factors
 * ("다시 확인", 5 minutes). Tokens and backup codes are shown exactly once. Agents can neither read nor change any of this.
 */
export const loginSecurityQuery=queryOptions({queryKey:['login-security'],queryFn:()=>api<LoginSecurityStatus>('/api/owner/security')});
const SecurityRoot=createContext('/api/owner/security');
const memberSecurityQuery=queryOptions({queryKey:['member-security'],queryFn:()=>api<LoginSecurityStatus>('/api/member/security')});
export function MemberLoginSecurity(){return <SecurityRoot.Provider value="/api/member/security"><LoginSecuritySettings/></SecurityRoot.Provider>;}

const modeHelp:Record<LoginMode,string>={
 'password':'아이디와 비밀번호만으로 로그인합니다 (기존 방식).',
 'password+2fa':'비밀번호 다음에 OTP 앱 코드, 패스키 또는 백업 코드로 한 번 더 확인합니다.',
 'passkey-only':'비밀번호 없이 패스키(Touch ID·보안 키, PIN/생체 확인 필수)로만 로그인합니다.',
 'token':'OpenClaw처럼 긴 랜덤 로그인 토큰 하나로만 로그인합니다. 토큰은 바꿀 때 한 번만 보여 줍니다.',
 'token+2fa':'로그인 토큰 다음에 2차 인증을 합니다.',
};

function useAction(onReauth:()=>void){
 const root=useContext(SecurityRoot);
 const cache=useQueryClient();
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 async function run<T>(work:()=>Promise<T>,message?:(value:T)=>string):Promise<T|undefined>{
  if(busy)return;setBusy(true);setError('');setNotice('');
  try{const value=await work();if(message)setNotice(message(value));return value;}
  catch(caught){setError(errorText(caught,'요청을 처리하지 못했습니다.'));if(caught instanceof ApiError&&caught.code==='reauth_required')onReauth();return;}
  finally{setBusy(false);await cache.invalidateQueries({queryKey:root==='/api/member/security'?['member-security']:['login-security']});}
 }
 return {busy,error,notice,run};
}
function Copy({text,label}:{text:string;label:string}){
 const [state,setState]=useState('');
 return <span className="login-sec-copy"><button type="button" className="secondary" aria-label={label} onClick={()=>void navigator.clipboard.writeText(text).then(()=>setState('복사했습니다.'),()=>setState('직접 선택해서 복사하세요.'))}>복사</button>{state&&<small role="status">{state}</small>}</span>;
}
/** A secret shown once (login token or backup codes). */
function OneTime({title,values,onClose}:{title:string;values:string[];onClose:()=>void}){
 return <div className="login-sec-once" role="region" aria-labelledby="login-sec-once-heading">
  <h4 id="login-sec-once-heading">{title}</h4>
  <p><strong>지금 한 번만 보여 줍니다.</strong> 비밀번호 관리자 등 안전한 곳에 저장하세요. 닫으면 다시 볼 수 없습니다.</p>
  <div className={values.length>1?'login-sec-codes':'login-sec-secret'}>{values.map(value=><code key={value}>{value}</code>)}</div>
  <div className="login-sec-actions"><Copy text={values.join('\n')} label={title+' 복사'}/><button type="button" onClick={onClose}>저장했습니다, 닫기</button></div>
 </div>;
}
function Section({id,title,children}:{id:string;title:string;children:ReactNode}){return <section className="login-sec-section" aria-labelledby={id}><h3 id={id}>{title}</h3>{children}</section>;}

function Reauth({status,sectionRef}:{status:LoginSecurityStatus;sectionRef:RefObject<HTMLElement|null>}){
 const root=useContext(SecurityRoot);
 const {busy,error,notice,run}=useAction(()=>undefined);
 const needs=status.reauthNeeds;
 const [factor,setFactor]=useState<'totp'|'backupCode'|'passkey'>(status.totp.enabled?'totp':status.passkeys.some(item=>item.confirmed)&&passkeysInBrowser()?'passkey':'backupCode');
 async function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();const data=new FormData(event.currentTarget),form=event.currentTarget;
  await run(async()=>{
   const body:Record<string,unknown>={};
   if(needs.password)body.password=String(data.get('password')??'');
   if(needs.token)body.token=String(data.get('token')??'');
   if(needs.secondFactor&&factor!=='passkey')body[factor]=String(data.get('code')??'');
   if(needs.passkey||(needs.secondFactor&&factor==='passkey'))body.passkey=await getPasskey(await api<RequestOptionsJson>(root+'/passkeys/challenge',{purpose:'reauth'}));
   const result=await api<{reauthenticatedUntil:string}>(root+'/reauth',body);form.reset();return result;
  },result=>'확인했습니다. '+whenShort(result.reauthenticatedUntil)+'까지 로그인 보안을 바꿀 수 있습니다.');
 }
 const fresh=status.reauthenticatedUntil&&Date.parse(status.reauthenticatedUntil)>Date.now();
 return <section ref={sectionRef} tabIndex={-1} className="login-sec-section login-sec-reauth" aria-labelledby="login-sec-reauth-heading" data-fresh={fresh?'true':'false'}>
  <h3 id="login-sec-reauth-heading">다시 확인</h3>
  <p>{fresh?'확인됨 — '+whenShort(status.reauthenticatedUntil)+'까지 바꿀 수 있습니다.':'로그인 보안을 바꾸려면 먼저 현재 로그인 수단으로 다시 확인하세요 (5분 동안 유효).'}</p>
  <form className="login-sec-form" onSubmit={event=>void submit(event)}>
   {needs.password&&<label>비밀번호<input name="password" type="password" autoComplete="current-password" required disabled={busy}/></label>}
   {needs.token&&<label>현재 로그인 토큰<input name="token" type="password" autoComplete="off" spellCheck={false} required disabled={busy} placeholder="aos_login_…"/></label>}
   {needs.secondFactor&&<fieldset className="login-sec-fieldset"><legend>2차 인증</legend>
    <div className="login-sec-choice">{([['totp','OTP 코드',status.totp.enabled],['passkey','패스키',status.passkeys.some(item=>item.confirmed)&&passkeysInBrowser()],['backupCode','백업 코드',status.backupCodes.remaining>0]] as const).filter(item=>item[2]).map(([value,label])=><label key={value} className="login-sec-check"><input type="radio" name="reauth-factor" checked={factor===value} onChange={()=>setFactor(value)} disabled={busy}/><span>{label}</span></label>)}</div>
    {factor!=='passkey'&&<label>{factor==='totp'?'OTP 앱의 6자리 코드':'백업 코드'}<input name="code" inputMode={factor==='totp'?'numeric':'text'} autoComplete={factor==='totp'?'one-time-code':'off'} required disabled={busy}/></label>}
   </fieldset>}
   {needs.passkey&&<p className="login-sec-hint">확인 버튼을 누르면 브라우저가 패스키를 요청합니다.</p>}
   <Messages error={error} notice={notice}/>
   <button type="submit" disabled={busy}>{busy?'확인 중…':'다시 확인'}</button>
  </form>
 </section>;
}

function ModeChooser({status,onSecret,onReauth}:{status:LoginSecurityStatus;onSecret:(title:string,values:string[])=>void;onReauth:()=>void}){
 const root=useContext(SecurityRoot);
 const {busy,error,notice,run}=useAction(onReauth);
 const [mode,setMode]=useState<LoginMode>(status.mode),[revoke,setRevoke]=useState(true),[acknowledge,setAcknowledge]=useState(false);
 async function submit(event:FormEvent){
  event.preventDefault();
  const result=await run(()=>api<{mode:LoginMode;changed:boolean;revokedSessions:number;token?:string;backupCodes?:string[]}>(root+'/mode',{mode,revokeOtherSessions:revoke,...acknowledge?{acknowledgeRemoteRisk:true}:{}}),
   value=>value.changed?'로그인 방식을 "'+loginModeLabel[value.mode]+'"(으)로 바꿨습니다.'+(value.revokedSessions?' 다른 세션 '+value.revokedSessions+'개를 끝냈습니다.':''):'바뀐 것이 없습니다.');
  if(result?.token)onSecret('새 로그인 토큰',[result.token]);
  else if(result?.backupCodes)onSecret('백업 코드 10개',result.backupCodes);
 }
 return <Section id="login-sec-mode-heading" title="로그인 방식">
  <form className="login-sec-form" onSubmit={event=>void submit(event)}>
   <fieldset className="login-sec-fieldset"><legend>방식 고르기</legend>
    {status.modes.map(item=><label key={item.mode} className="login-sec-check" data-disabled={!item.allowed}>
     <input type="radio" name="login-mode" checked={mode===item.mode} disabled={busy||!item.allowed} onChange={()=>setMode(item.mode)}/>
     <span><strong>{loginModeLabel[item.mode]}</strong>{item.mode===status.mode&&<em className="login-sec-badge">사용 중</em>}<small>{modeHelp[item.mode]}</small>{!item.allowed&&item.reason&&<small className="login-sec-why">{item.reason}</small>}</span>
    </label>)}
   </fieldset>
   <label className="login-sec-check"><input type="checkbox" checked={revoke} onChange={event=>setRevoke(event.target.checked)} disabled={busy}/><span>이 기기를 뺀 다른 로그인 세션 모두 종료 (권장)</span></label>
   {mode==='password'&&status.remote.active&&status.mode!=='password'&&<label className="login-sec-check login-sec-risk"><input type="checkbox" checked={acknowledge} onChange={event=>setAcknowledge(event.target.checked)} disabled={busy}/><span>원격 접속이 열려 있는데도 비밀번호만으로 로그인하게 하는 위험을 이해했습니다.</span></label>}
   {(mode==='token'||mode==='token+2fa')&&status.mode!=='token'&&status.mode!=='token+2fa'&&<p className="login-sec-hint">바꾸면 새 로그인 토큰을 한 번 보여 줍니다. 저장하지 않으면 이 Mac에서 <code>agentos auth token</code>으로만 다시 발급할 수 있습니다.</p>}
   <Messages error={error} notice={notice}/>
   <button type="submit" disabled={busy||mode===status.mode}>{busy?'바꾸는 중…':'이 방식으로 바꾸기'}</button>
  </form>
 </Section>;
}

function TotpSection({status,onSecret,onReauth}:{status:LoginSecurityStatus;onSecret:(title:string,values:string[])=>void;onReauth:()=>void}){
 const root=useContext(SecurityRoot);
 const {busy,error,notice,run}=useAction(onReauth);
 const [enrollment,setEnrollment]=useState<{secret:string;uri:string}|null>(null);
 const qr=useMemo(()=>{if(!enrollment)return null;try{const matrix=qrMatrix(enrollment.uri);return {size:matrix.length+8,path:qrSvgPath(matrix)};}catch{return null;}},[enrollment]);
 async function confirm(event:FormEvent<HTMLFormElement>){
  event.preventDefault();const code=String(new FormData(event.currentTarget).get('code')??'');
  const result=await run(()=>api<{enabled:true;backupCodes?:string[]}>(root+'/totp/confirm',{code}),()=>'OTP 앱을 등록했습니다.');
  if(result){setEnrollment(null);if(result.backupCodes)onSecret('백업 코드 10개',result.backupCodes);}
 }
 return <Section id="login-sec-totp-heading" title="OTP 앱 (TOTP)">
  <p>{status.totp.enabled?'등록됨 · '+whenShort(status.totp.confirmedAt):'등록된 OTP 앱이 없습니다.'} Google Authenticator, 1Password, Authy 등 30초·6자리 앱을 씁니다.</p>
  {!enrollment&&<div className="login-sec-actions">
   <button type="button" disabled={busy} onClick={()=>void run(()=>api<{secret:string;uri:string}>(root+'/totp/begin',{})).then(value=>{if(value)setEnrollment(value);})}>{status.totp.enabled?'다른 앱으로 다시 등록':'OTP 앱 등록'}</button>
   {status.totp.enabled&&<button type="button" className="danger" disabled={busy} onClick={()=>void run(()=>api(root+'/totp',undefined,'DELETE'),()=>'OTP 앱 등록을 해제했습니다.')}>해제</button>}
  </div>}
  {enrollment&&<div className="login-sec-enroll">
   {qr?<svg className="login-sec-qr" viewBox={'0 0 '+qr.size+' '+qr.size} role="img" aria-label="OTP 앱 등록 QR 코드" shapeRendering="crispEdges"><rect width={qr.size} height={qr.size} fill="#fff"/><path d={qr.path} fill="#000"/></svg>:<p className="error">QR 코드를 만들지 못했습니다. 아래 비밀키를 직접 입력하세요.</p>}
   <div className="login-sec-enroll-text">
    <p>앱에서 QR 코드를 찍거나 비밀키를 직접 입력하세요 (시간 기반, 30초, 6자리).</p>
    <div className="login-sec-secret"><code>{enrollment.secret.replace(/(.{4})/g,'$1 ').trim()}</code><Copy text={enrollment.secret} label="OTP 비밀키 복사"/></div>
    <details><summary>otpauth:// 주소</summary><code className="login-sec-uri">{enrollment.uri}</code></details>
    <form className="login-sec-form" onSubmit={event=>void confirm(event)}>
     <label>앱에 보이는 6자리 코드<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required disabled={busy}/></label>
     <div className="login-sec-actions"><button type="submit" disabled={busy}>확인하고 등록</button><button type="button" className="secondary" disabled={busy} onClick={()=>setEnrollment(null)}>취소</button></div>
    </form>
   </div>
  </div>}
  <Messages error={error} notice={notice}/>
 </Section>;
}

function PasskeyRow({item,busy,run}:{item:PasskeyView;busy:boolean;run:ReturnType<typeof useAction>['run']}){
 const root=useContext(SecurityRoot);
 const [name,setName]=useState(item.name);
 return <li className="login-sec-item">
  <div className="login-sec-item-main"><strong>{item.name}</strong><small>{item.confirmed?'확인됨':'확인 안 됨 (로그인에 쓰지 않음)'}{item.userVerified?' · 사용자 확인':''} · 등록 {whenShort(item.createdAt)} · 마지막 사용 {whenShort(item.lastUsedAt)}</small></div>
  <form className="login-sec-inline" onSubmit={event=>{event.preventDefault();void run(()=>api(root+'/passkeys/'+item.id+'/rename',{name:name.trim()}),()=>'이름을 바꿨습니다.');}}>
   <input aria-label={item.name+' 이름'} value={name} maxLength={80} onChange={event=>setName(event.target.value)} disabled={busy}/>
   <button type="submit" className="secondary" disabled={busy||!name.trim()||name.trim()===item.name}>이름 저장</button>
   <button type="button" className="danger" disabled={busy} onClick={()=>void run(()=>api(root+'/passkeys/'+item.id,undefined,'DELETE'),()=>'"'+item.name+'" 패스키를 지웠습니다.')}>삭제</button>
  </form>
 </li>;
}
function PasskeySection({status,onReauth}:{status:LoginSecurityStatus;onReauth:()=>void}){
 const root=useContext(SecurityRoot);
 const action=useAction(onReauth),{busy,error,notice,run}=action;
 const [name,setName]=useState('');
 async function add(event:FormEvent){
  event.preventDefault();
  await run(async()=>{
   const options=await api<CreationOptionsJson>(root+'/passkeys/challenge',{purpose:'register'});
   const created=await api<{id:string}>(root+'/passkeys',{credential:await createPasskey(options),name:name.trim()||'패스키'});
   // Confirm once with a real sign-in ceremony before it counts as a login factor.
   const confirm=await api<RequestOptionsJson>(root+'/passkeys/challenge',{purpose:'confirm',credentialId:created.id});
   const result=await api<{userVerified:boolean}>(root+'/passkeys/'+created.id+'/confirm',{passkey:await getPasskey(confirm)});
   setName('');return result;
  },result=>'패스키를 등록하고 확인했습니다.'+(result.userVerified?'':' (PIN·생체 확인 없이 확인되어 "패스키만" 모드에는 쓸 수 없습니다.)'));
 }
 const support=status.passkeySupport,browser=passkeysInBrowser();
 return <Section id="login-sec-passkey-heading" title="패스키 (WebAuthn)">
  {!support.available?<p className="login-sec-hint">{support.reason}</p>:!browser&&<p className="login-sec-hint">이 브라우저에서는 패스키를 쓸 수 없습니다.</p>}
  {status.passkeys.length?<ul className="login-sec-list">{status.passkeys.map(item=><PasskeyRow key={item.id} item={item} busy={busy} run={run}/>)}</ul>:<p className="empty">등록된 패스키가 없습니다.</p>}
  {support.available&&browser&&<form className="login-sec-inline" onSubmit={event=>void add(event)}>
   <input aria-label="새 패스키 이름" placeholder="예: MacBook Touch ID" value={name} maxLength={80} onChange={event=>setName(event.target.value)} disabled={busy}/>
   <button type="submit" disabled={busy}>{busy?'진행 중…':'패스키 추가'}</button>
  </form>}
  <Messages error={error} notice={notice}/>
 </Section>;
}

export function LoginSecuritySettings(){
 const root=useContext(SecurityRoot);
 const member=root==='/api/member/security';
 const status=useQuery(member?memberSecurityQuery:loginSecurityQuery);
 const reauthRef=useRef<HTMLElement|null>(null);
 const focusReauth=()=>{reauthRef.current?.scrollIntoView({behavior:'smooth',block:'center'});reauthRef.current?.focus({preventScroll:true});};
 const [secret,setSecret]=useState<{title:string;values:string[]}|null>(null);
 const showSecret=(title:string,values:string[])=>setSecret({title,values});
 const misc=useAction(focusReauth);
 const [revokeOnToken,setRevokeOnToken]=useState(true);
 if(status.isPending)return <section className="login-security"><h2>로그인 보안</h2><p role="status">확인 중…</p></section>;
 if(status.error||!status.data||!Array.isArray(status.data.modes))return <section className="login-security"><h2>로그인 보안</h2><p className="error" role="alert">{errorText(status.error,'로그인 보안 상태를 불러오지 못했습니다.')}</p></section>;
 const data=status.data;
 return <section className="login-security" aria-labelledby="login-security-heading">
  <h2 id="login-security-heading">로그인 보안</h2>
  <p className="login-sec-current">현재 방식: <strong>{loginModeLabel[data.mode]}</strong> — {modeHelp[data.mode]}</p>
  {data.remote.warning&&<div className="login-sec-warning" role="note"><strong>{data.remote.warning}</strong><ul>{data.remote.reasons.map(reason=><li key={reason}>{reason}</li>)}</ul></div>}
  {!data.remote.warning&&data.remote.active&&<p className="login-sec-hint">{data.remote.reasons.join(' ')}</p>}
  {secret&&<OneTime title={secret.title} values={secret.values} onClose={()=>setSecret(null)}/>}
  <Reauth status={data} sectionRef={reauthRef}/>
  <ModeChooser key={data.mode} status={data} onSecret={showSecret} onReauth={focusReauth}/>
  <TotpSection status={data} onSecret={showSecret} onReauth={focusReauth}/>
  <PasskeySection status={data} onReauth={focusReauth}/>
  <Section id="login-sec-backup-heading" title="백업 코드">
   <p>남은 코드 {data.backupCodes.remaining} / {data.backupCodes.total}개. 휴대폰·패스키를 모두 잃었을 때 2차 인증 대신 한 번씩 쓸 수 있습니다.</p>
   <div className="login-sec-actions"><button type="button" disabled={misc.busy} onClick={()=>void misc.run(()=>api<{backupCodes:string[]}>(root+'/backup-codes',{})).then(value=>{if(value)showSecret('백업 코드 10개',value.backupCodes);})}>새 백업 코드 만들기 (이전 코드 무효)</button></div>
  </Section>
  {!member&&<Section id="login-sec-token-heading" title="로그인 토큰">
   <p>{data.token.issued?'발급됨 · '+whenShort(data.token.createdAt):'발급된 토큰이 없습니다.'} 토큰은 해시로만 저장되며 다시 볼 수 없습니다. 새로 발급하면 이전 토큰은 즉시 무효입니다.</p>
   <p className="login-sec-hint">다른 기기로 넘길 때는 <code>{window.location.origin}/sign-in#token=…</code> 형식만 쓰세요(#뒤는 서버로 가지 않고 바로 지워집니다). <code>?token=</code> 은 지원하지 않습니다.</p>
   <label className="login-sec-check"><input type="checkbox" checked={revokeOnToken} onChange={event=>setRevokeOnToken(event.target.checked)} disabled={misc.busy}/><span>다른 로그인 세션 모두 종료</span></label>
   <div className="login-sec-actions"><button type="button" disabled={misc.busy} onClick={()=>void misc.run(()=>api<{token:string}>(root+'/token',{revokeOtherSessions:revokeOnToken})).then(value=>{if(value)showSecret('새 로그인 토큰',[value.token]);})}>{data.token.issued?'토큰 다시 발급':'토큰 발급'}</button></div>
  </Section>
  }
  <Section id="login-sec-devices-heading" title="신뢰 기기 (30일)">
   {data.trustedDevices.length?<ul className="login-sec-list">{data.trustedDevices.map(item=><li key={item.id} className="login-sec-item"><div className="login-sec-item-main"><strong>{item.label}{item.current&&<em className="login-sec-badge">이 기기</em>}</strong><small>{whenShort(item.createdAt)} · {whenShort(item.expiresAt)}까지 · 마지막 사용 {whenShort(item.lastUsedAt)}</small></div><button type="button" className="danger" disabled={misc.busy} onClick={()=>void misc.run(()=>api(root+'/trusted-devices/'+item.id,undefined,'DELETE'),()=>'신뢰를 해제했습니다.')}>해제</button></li>)}</ul>:<p className="empty">2차 인증을 건너뛰는 신뢰 기기가 없습니다.</p>}
   {data.trustedDevices.length>1&&<button type="button" className="secondary" disabled={misc.busy} onClick={()=>void misc.run(()=>api(root+'/trusted-devices',undefined,'DELETE'),()=>'모든 신뢰 기기를 해제했습니다.')}>모두 해제</button>}
  </Section>
  <Section id="login-sec-sessions-heading" title="로그인 세션">
   <ul className="login-sec-list">{data.sessions.map(item=><li key={item.id} className="login-sec-item"><div className="login-sec-item-main"><strong>{item.userAgent??'알 수 없는 브라우저'}{item.current&&<em className="login-sec-badge">현재</em>}</strong><small>{item.client??'주소 없음'} · 시작 {whenShort(item.createdAt)} · 만료 {whenShort(item.expiresAt)}</small></div>{!item.current&&<button type="button" className="danger" disabled={misc.busy} onClick={()=>void misc.run(()=>api(root+'/sessions/'+encodeURIComponent(item.id)+'/revoke',{}),()=>'세션을 끝냈습니다.')}>종료</button>}</li>)}</ul>
   {data.sessions.length>1&&<button type="button" className="secondary" disabled={misc.busy} onClick={()=>void misc.run(()=>api<{revoked:number}>(root+'/sessions/revoke-others',{}),value=>'다른 세션 '+value.revoked+'개를 끝냈습니다.')}>다른 세션 모두 종료</button>}
  </Section>
  <Messages error={misc.error} notice={misc.notice}/>
  {!member&&<>
  <Section id="login-sec-audit-heading" title="최근 기록">
   {data.audit.length?<ul className="login-sec-audit">{data.audit.map((item,index)=><li key={item.at+index}><time dateTime={item.at}>{whenShort(item.at)}</time><span>{item.summary}</span></li>)}</ul>:<p className="empty">기록이 없습니다.</p>}
  </Section>
  <Section id="login-sec-recovery-heading" title="잠겼을 때">
   <p>이 Mac의 터미널에서만 복구할 수 있습니다 (원격 불가): <code>agentos auth status</code> · <code>agentos auth reset</code> (비밀번호 로그인으로 되돌림, <code>--all</code>이면 OTP·패스키·백업 코드·토큰 삭제) · <code>agentos auth token</code> (새 로그인 토큰). 비밀번호를 잊었다면 <code>agent-os reset-password</code>.</p>
  </Section>
  </>}
 </section>;
}
