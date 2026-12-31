import {useEffect,useRef,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {LoginStepResult,SecondFactorMethod} from '@agent-os/contracts/login-security';
import {api,isAuthError} from './api.ts';
import {MemberLoginSecurity} from './login-security.tsx';
import {getPasskey,type RequestOptionsJson} from './webauthn-client.ts';
import './collaboration.css';

type Conversation={id:string;title:string};
type Shared=Conversation&{mode:'watch'|'copy'};
type History={title:string;executionEnabled?:boolean;messages:{role:'user'|'assistant';text:string}[]};
type SharedProject={id:string;name:string;conversations:Conversation[]};
const explanation='소유자가 실행을 허용한 경우 내 복사본에서만 텍스트로 대화를 이어갈 수 있습니다.';
const errorText=(value:unknown)=>value instanceof Error?value.message:'요청을 처리하지 못했습니다.';
const authPath='/api/member/login/';
const initialInvite=location.pathname==='/member'?new URLSearchParams(location.hash.slice(1)).get('invite'):null;
if(initialInvite)window.history.replaceState(null,'',location.pathname);

export function MemberHome(){
 const cache=useQueryClient(),session=useQuery({queryKey:['member-session'],queryFn:()=>api<{name:string;username:string}>('/api/member/session')});
 const [invite,setInvite]=useState(initialInvite),[message,setMessage]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[security,setSecurity]=useState(false);
 const [second,setSecond]=useState<SecondFactorMethod[]|null>(null),[method,setMethod]=useState<SecondFactorMethod>('totp');
 async function run(action:()=>Promise<void>){setBusy(true);setError('');try{await action();}catch(reason){setError(errorText(reason));if(isAuthError(reason)&&second)setSecond(null);}finally{setBusy(false);}}
 async function finish(result:LoginStepResult){
  if(result.signedIn){setSecond(null);await cache.invalidateQueries({queryKey:['member-session']});return;}
  setSecond(result.secondFactor);setMethod(result.secondFactor[0]??'totp');
 }
 const submit=(event:FormEvent<HTMLFormElement>)=>{
  event.preventDefault();const data=new FormData(event.currentTarget);
  void run(async()=>{
   if(invite){await api('/api/member/accept',{invite,username:data.get('identity'),email:data.get('email'),password:data.get('password')});setInvite(null);setMessage('계정을 만들었습니다. 멤버로 로그인하세요.');return;}
   if(second){const code=String(data.get('code')??'').trim();const passkey=method==='passkey'?await getPasskey(await api<RequestOptionsJson>(authPath+'passkey/options',{})):undefined;
    await finish(await api<LoginStepResult>(authPath+'second-factor',{...method==='totp'?{totp:code}:method==='backup-code'?{backupCode:code}:{passkey},trustDevice:data.get('trust')==='on'}));return;}
   await finish(await api<LoginStepResult>(authPath+'password',{identity:data.get('identity'),password:data.get('password')}));
  });
 };
 async function signOut(redirect=false){await api('/api/member/logout',{});if(redirect){location.assign('/sign-in');return;}location.assign('/member');}
 return <main className="collab-page"><div className="collab-panel">
  <header className="collab-row"><h1>AgentOS 멤버</h1>{session.data&&<button type="button" disabled={busy} onClick={()=>void run(()=>signOut())}>로그아웃</button>}</header>
  {message&&<p role="status">{message}</p>}{error&&<p className="collab-error" role="alert">{error}</p>}
  {session.isPending?<p role="status">확인 중…</p>:invite||!session.data?<>
   <h2>{invite?'초대 수락':second?'2차 인증':'멤버 로그인'}</h2>
   {!invite&&!second&&<p>계정은 소유자가 보낸 초대 링크로만 만들 수 있습니다.</p>}
   <form className="collab-form" onSubmit={submit}>{second?<>
    <label>인증 방식<select value={method} onChange={event=>setMethod(event.target.value as SecondFactorMethod)}>{second.map(value=><option key={value} value={value}>{value==='totp'?'OTP 앱':value==='passkey'?'패스키':'백업 코드'}</option>)}</select></label>
    {method!=='passkey'&&<label>인증 코드<input name="code" autoComplete="one-time-code" required/></label>}
    <label className="collab-check"><input type="checkbox" name="trust"/> 이 기기를 30일 동안 신뢰</label>
   </>:<>
    <label>{invite?'아이디':'아이디 또는 이메일'}<input key={String(Boolean(invite))} name="identity" autoComplete="username" autoCapitalize="none" required {...invite?{minLength:3,maxLength:30,pattern:'[A-Za-z0-9_.]+'}:{}}/></label>
    {invite&&<label>이메일<input type="email" name="email" autoComplete="email" required/></label>}
    <label>비밀번호<input type="password" name="password" autoComplete={invite?'new-password':'current-password'} required minLength={invite?12:undefined} maxLength={128}/></label>
   </>}
    <div className="collab-row"><button disabled={busy}>{invite?'계정 만들기':second?'확인':'로그인'}</button>
     {second?<button type="button" disabled={busy} onClick={()=>void run(async()=>{await api(authPath+'cancel',{});setSecond(null);})}>처음부터 다시</button>:invite?<button type="button" onClick={()=>setInvite(null)}>초대 닫기</button>:<button type="button" disabled={busy} onClick={()=>void run(()=>signOut(true))}>소유자 로그인</button>}
    </div>
   </form>
  </>:<>
   <p>{session.data.name}님, {explanation}</p>
   <button type="button" aria-expanded={security} onClick={()=>setSecurity(value=>!value)}>{security?'대화 목록':'로그인 보안'}</button>
   {security?<><MemberLoginSecurity/><MemberTuiDevices/></>:<MemberConversations onLogout={()=>void cache.invalidateQueries({queryKey:['member-session']})}/>}
  </>}
 </div></main>;
}

function MemberConversations({onLogout}:{onLogout:()=>void}){
 const cache=useQueryClient(),list=useQuery({queryKey:['member-history'],queryFn:()=>api<{shared:Shared[];copies:Conversation[]}>('/api/member/history')});
 const projects=useQuery({queryKey:['member-projects'],queryFn:()=>api<{projects:SharedProject[]}>('/api/member/projects')});
 const [chosen,setChosen]=useState<{id:string;copy:boolean;project?:string}|null>(null),[history,setHistory]=useState<History|null>(null),[error,setError]=useState(''),[copying,setCopying]=useState(false);
 const id=chosen?.id,copy=chosen?.copy,project=chosen?.project;
 useEffect(()=>{
  if(!id)return;
  const controller=new AbortController();
  if(project){
   void api<History>('/api/member/projects/'+project+'/shared/'+id,undefined,'GET',controller.signal).then(value=>{if(!controller.signal.aborted)setHistory(value);},reason=>{if(!controller.signal.aborted){setError(errorText(reason));void cache.invalidateQueries({queryKey:['member-projects']});}});
   return ()=>controller.abort();
  }
  if(copy){void api<History>('/api/member/copies/'+id,undefined,'GET',controller.signal).then(value=>{if(!controller.signal.aborted)setHistory(value);},reason=>{if(!controller.signal.aborted)setError(errorText(reason));});return ()=>controller.abort();}
  const events=new EventSource('/api/member/shared/'+id+'/live');
  events.addEventListener('history',event=>{if(!controller.signal.aborted)setHistory(JSON.parse(event.data) as History);});
  events.onerror=()=>{
   if(controller.signal.aborted)return;
   events.close();setHistory(null);setError('공유가 철회되었거나 연결이 끊겼습니다. 목록에서 다시 확인하세요.');
   void cache.invalidateQueries({queryKey:['member-history']});
  };
  return ()=>{controller.abort();events.close();};
 },[cache,id,copy,project]);
 useEffect(()=>{if(isAuthError(list.error))onLogout();},[list.error,onLogout]);
 const open=(id:string,copy:boolean,project?:string)=>{setHistory(null);setError('');setChosen({id,copy,...project?{project}:{}});};
 const makeCopy=async()=>{if(!id)return;setCopying(true);setError('');try{const result=await api<Conversation>('/api/member/shared/'+id+'/copy',{});await cache.invalidateQueries({queryKey:['member-history']});open(result.id,true);}catch(reason){setError(errorText(reason));}finally{setCopying(false);}};
 const allowed=!project&&list.data?.shared.find(item=>item.id===id)?.mode==='copy';
 return <>
  {list.error&&<p className="collab-error" role="alert">{errorText(list.error)}</p>}
  <div className="collab-columns">
   <section><h2>나에게 공유된 대화</h2>{list.data?.shared.length?<ul>{list.data.shared.map(item=><li key={item.id}><button type="button" aria-pressed={id===item.id&&!copy&&!project} onClick={()=>open(item.id,false)}>{item.title} · {item.mode==='copy'?'복사해서 이어가기':'지켜보기'}</button></li>)}</ul>:<p>공유된 대화가 없습니다.</p>}</section>
   <section><h2>내 복사본</h2>{list.data?.copies.length?<ul>{list.data.copies.map(item=><li key={item.id}><button type="button" aria-pressed={id===item.id&&copy===true} onClick={()=>open(item.id,true)}>{item.title}</button></li>)}</ul>:<p>복사본이 없습니다.</p>}</section>
  </div>
  <section><h2>공유 프로젝트</h2>{projects.error&&<p role="alert" className="collab-error">{errorText(projects.error)}</p>}
   {projects.data?.projects.length?projects.data.projects.map(item=><section key={item.id}><h3>{item.name}</h3>
    {item.conversations.length?<ul>{item.conversations.map(chat=><li key={chat.id}><button type="button" aria-pressed={project===item.id&&id===chat.id} onClick={()=>open(chat.id,false,item.id)}>{chat.title}</button></li>)}</ul>:<p>공유된 대화가 없습니다.</p>}
   </section>):<p>공유 프로젝트가 없습니다.</p>}
  </section>
  {error&&<p className="collab-error" role="alert">{error}</p>}
  {history&&<section aria-label={copy?"내 복사본":"읽기 전용 대화"}><div className="collab-row"><h2>{history.title}</h2>{!copy&&allowed&&<button type="button" disabled={copying} onClick={()=>void makeCopy()}>복사해서 이어가기</button>}</div>
   <p>{copy?(history.executionEnabled?'텍스트 전용 복사본 · 도구나 첨부는 사용할 수 없습니다.':'읽기 전용 복사본'):project?'프로젝트 공유 · 읽기 전용':'지켜보기 · 입력하거나 승인할 수 없습니다.'}</p>
   {history.messages.map((item,index)=><article className="collab-message" key={index}><strong>{item.role==='user'?'사용자':'에이전트'}</strong><p>{item.text}</p></article>)}
   {copy&&id&&history.executionEnabled&&<CopyComposer key={id} id={id} onResult={setHistory}/>}
  </section>}
 </>;
}

type TuiDevice={id:string;label:string;expiresAt:string};
function MemberTuiDevices(){
 const path='/api/member/tui-devices',key=['member-tui-devices'];
 const cache=useQueryClient(),devices=useQuery({queryKey:key,queryFn:()=>api<{devices:TuiDevice[]}>(path)});
 const [fresh,setFresh]=useState<(TuiDevice&{token:string})|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 async function act(work:()=>Promise<void>){setBusy(true);setError('');try{await work();await cache.invalidateQueries({queryKey:key});}catch(reason){setError(errorText(reason));}finally{setBusy(false);}}
 function issue(event:FormEvent<HTMLFormElement>){
  event.preventDefault();const form=event.currentTarget,label=new FormData(form).get('label');
  void act(async()=>{setFresh(null);setFresh(await api(path,{label}));form.reset();});
 }
 return <section className="collab-settings"><h2>원격 TUI 기기</h2>
  <p>기기마다 토큰을 하나 만드세요. 토큰은 30일 뒤 만료되고, 원격 TUI에서 공유 프로젝트를 읽는 데만 쓸 수 있습니다.</p>
  <form className="collab-form" onSubmit={issue}><label>기기 이름<input name="label" required maxLength={80}/></label><button disabled={busy}>기기 토큰 만들기</button></form>
  {fresh&&<div className="collab-form"><p>토큰은 지금만 보입니다. 원격 TUI에 붙여넣으세요. 대화, 명령 인수, 주소에 넣지 마세요.</p><label>기기 토큰<input readOnly value={fresh.token} autoComplete="off" spellCheck={false} onFocus={event=>event.target.select()}/></label><button type="button" onClick={()=>setFresh(null)}>숨기기</button></div>}
  <ul className="collab-member-list">{devices.data?.devices.map(device=><li className="collab-row" key={device.id}><span>{device.label} · {new Date(device.expiresAt).toLocaleDateString('ko-KR')} 만료</span><button type="button" disabled={busy} onClick={()=>void act(async()=>{await api(path+'/'+device.id,undefined,'DELETE');if(fresh?.id===device.id)setFresh(null);})}>폐기</button></li>)}</ul>
  {(error||devices.error)&&<p className="collab-error" role="alert">{error||errorText(devices.error)}</p>}
 </section>;
}

function CopyComposer({id,onResult}:{id:string;onResult:(value:History)=>void}){
 const [text,setText]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const pending=useRef<AbortController|null>(null);
 useEffect(()=>()=>pending.current?.abort(),[]);
 async function send(event:FormEvent<HTMLFormElement>){
  event.preventDefault();if(pending.current||!text.trim())return;
  const controller=new AbortController();pending.current=controller;setError('');setBusy(true);
  try{
   const history=await api<History>('/api/member/copies/'+id+'/messages',{text},'POST',controller.signal);
   if(!controller.signal.aborted){onResult(history);setText('');}
  }catch(reason){if(!controller.signal.aborted)setError(errorText(reason));}
  finally{pending.current=null;if(!controller.signal.aborted)setBusy(false);}
 }
 return <form className="collab-form" onSubmit={event=>void send(event)}>
  <label>복사본에 보낼 메시지<textarea required maxLength={4000} rows={3} value={text} disabled={busy} onChange={event=>setText(event.target.value)}/></label>
  <button disabled={busy||!text.trim()}>{busy?'응답을 기다리는 중…':'메시지 보내기'}</button>
  {error&&<p className="collab-error" role="alert">{error}</p>}
 </form>;
}
