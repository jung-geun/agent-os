import {useCallback,useEffect,useId,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {isStructuredKind} from '@agent-os/contracts/studio';
import {studioShareLimits,viewerApi,viewerCsrfHeader,viewerHeader,ViewerInviteAccepted,ViewerItem,viewerItemPath,viewerRoot,ViewerSession} from '@agent-os/contracts/studio-share';
import {MacButton,MacPopup,MacSegmented} from './mac-app/controls.tsx';
import {studioFirstMode,studioKindLabels,studioPreview} from './studio-model.ts';
import {PickArea,StudioFrame} from './studio-pick.tsx';
import {CodeView,Diagram,PlantUml,StructuredView,StudioMarkdown} from './studio-render.tsx';
import './studio.css';
import './viewer.css';

/*
 * What a viewer sees under /shared (docs/artifacts.md "Sharing"): sign in, choose a password from an invite, and one shared artifact,
 * read-only. It talks to /shared/api alone (studio-viewer-routes.ts). What is shown stays only while the server confirms it: the page
 * listens to `watch`, and hides everything at once when access ends or can no longer be confirmed.
 */
class Refused extends Error{constructor(readonly status:number,message:string){super(message);}}
/** Never waits without an end: a server that does not answer counts as gone. */
async function call(path:string,body?:unknown,csrf?:string):Promise<unknown>{
 const change=body !== undefined;
 let response:Response;
 try{response=await fetch(viewerApi+path,{method:change?'POST':'GET',cache:'no-store',credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(15_000),referrerPolicy:'no-referrer',headers:change?{'content-type':'application/json',[viewerHeader]:'1',...csrf?{[viewerCsrfHeader]:csrf}:{}}:{},...change?{body:JSON.stringify(body)}:{}});}
 catch{throw new Refused(0,'서버에 연결할 수 없습니다. 잠시 뒤 다시 하세요.');}
 const value=await response.json().catch(()=>null) as {error?:{message?:unknown}}|null;
 if(!response.ok)throw new Refused(response.status,typeof value?.error?.message==='string'?value.error.message:'처리하지 못했습니다.');
 return value;
}
const problem=(reason:unknown)=>reason instanceof Error?reason.message:'처리하지 못했습니다.';
/** The link's id in /shared/<id>, 'invite', or '' for the page without a link. */
const target=(path:string)=>{const part=path.slice(viewerRoot.length).replace(/^\/+|\/+$/g,'');return /^[0-9a-f-]{36}$/i.test(part)?part:part==='invite'?'invite':part?'unknown':'';};

/** `at` stands in for the address bar (the design audit shows the pages inside a window). */
export function ViewerApp({at}:{at?:string}){
 const [where,setWhere]=useState(()=>target((at??window.location.pathname).split('#')[0]!)),[session,setSession]=useState<ViewerSession|null|undefined>(undefined),[notice,setNotice]=useState('');
 const check=useCallback(async()=>{try{setSession(ViewerSession.parse(await call('/session')));}catch(reason){if(reason instanceof Refused&&reason.status===0)setNotice(reason.message);setSession(null);}},[]);
 useEffect(()=>{if(where!=='invite')void check();},[where,check]);
 const ended=useCallback((said:string)=>{setNotice(said);void check();},[check]);
 if(where==='invite')return <Invite given={(at??window.location.hash).split('#')[1]??''} onDone={login=>{window.history.replaceState(null,'',viewerRoot);setNotice('비밀번호를 정했습니다. '+login+'(으)로 로그인하세요. 그다음 받은 공유 링크를 여세요.');setWhere('');}}/>;
 if(session === undefined)return <Card title="공유된 아티팩트"><p role="status" className="muted">확인하는 중…</p></Card>;
 if(!session)return <SignIn notice={notice} onSignedIn={next=>{setNotice('');setSession(next);}}/>;
 const signOut=async()=>{
  // Hidden first: whatever the server answers, nothing stays on the screen.
  setSession(null);
  try{await call('/sign-out',{},session.csrfToken);setNotice('로그아웃했습니다.');}catch(reason){setNotice(reason instanceof Refused&&reason.status===401?'로그아웃했습니다.':'로그아웃을 확인하지 못했습니다: '+problem(reason));}
 };
 return where===''?<Card title="공유된 아티팩트" actions={<MacButton role="secondary" onClick={()=>void signOut()}>로그아웃</MacButton>}><p>{session.login}(으)로 로그인했습니다. 받은 공유 링크를 열면 아티팩트가 보입니다.</p></Card>
  :<Item key={session.csrfToken} id={where} login={session.login} onSignOut={()=>void signOut()} onSessionEnded={()=>ended('로그인이 끝났습니다. 다시 로그인하세요.')}/>;
}

/** The small pages: a heading, a line or a form. */
function Card({title,children,actions}:{title:string;children:ReactNode;actions?:ReactNode}){
 return <main className="viewer-card"><section><p className="viewer-mark">AgentOS</p><h1>{title}</h1>{children}{actions&&<div className="viewer-actions">{actions}</div>}</section></main>;
}

function SignIn({notice,onSignedIn}:{notice:string;onSignedIn:(session:ViewerSession)=>void}){
 const name=useId(),word=useId(),first=useRef<HTMLInputElement>(null),again=useRef<HTMLInputElement>(null),[login,setLogin]=useState(''),[typed,setTyped]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{first.current?.focus();},[]);
 const submit=async(event:FormEvent)=>{
  event.preventDefault();if(busy)return;
  setBusy(true);setError('');
  try{onSignedIn(ViewerSession.parse(await call('/sign-in',{login,password:typed})));}
  catch(reason){setError(problem(reason));setTyped('');setBusy(false);again.current?.focus();}
 };
 return <Card title="로그인">
  <p className="muted">공유된 아티팩트를 보려면 초대받은 계정으로 로그인하세요.</p>
  {notice&&<p role="status">{notice}</p>}
  <form onSubmit={event=>void submit(event)}>
   <label htmlFor={name}>로그인 이름<input ref={first} id={name} type="text" autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={200} value={login} onChange={event=>setLogin(event.target.value)}/></label>
   <label htmlFor={word}>비밀번호<input ref={again} id={word} type="password" autoComplete="current-password" required maxLength={studioShareLimits.passwordMax} value={typed} onChange={event=>setTyped(event.target.value)}/></label>
   {error&&<p role="alert" className="error">{error}</p>}
   <button type="submit" disabled={busy||!login.trim()||!typed}>{busy?'확인하는 중…':'로그인'}</button>
  </form>
 </Card>;
}

function Invite({given,onDone}:{given:string;onDone:(login:string)=>void}){
 // The token leaves the address bar and the history at once; it was never sent anywhere (it is behind '#').
 const [token]=useState(given),word=useId(),repeat=useId(),hint=useId(),first=useRef<HTMLInputElement>(null),[typed,setTyped]=useState(''),[second,setSecond]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{if(window.location.hash)window.history.replaceState(null,'',window.location.pathname);first.current?.focus();},[]);
 const submit=async(event:FormEvent)=>{
  event.preventDefault();if(busy)return;
  if(typed.length<studioShareLimits.passwordMin){setError('비밀번호는 '+studioShareLimits.passwordMin+'자 이상이어야 합니다.');return;}
  if(typed!==second){setError('두 비밀번호가 다릅니다.');return;}
  setBusy(true);setError('');
  try{onDone(ViewerInviteAccepted.parse(await call('/invite',{token,password:typed})).login);}
  catch(reason){setError(problem(reason));setBusy(false);}
 };
 if(!token)return <Card title="초대 링크"><p>초대 링크의 주소가 온전하지 않습니다. 받은 링크를 처음부터 끝까지 그대로 여세요. 이미 비밀번호를 정했다면 로그인하면 됩니다.</p><div className="viewer-actions"><a className="button" href={viewerRoot}>로그인</a></div></Card>;
 return <Card title="비밀번호 정하기">
  <p className="muted" id={hint}>초대를 받아들이고 쓸 비밀번호를 정합니다. {studioShareLimits.passwordMin}자 이상으로 하세요. 이 링크는 한 번만 쓸 수 있습니다.</p>
  <form onSubmit={event=>void submit(event)}>
   <label htmlFor={word}>새 비밀번호<input ref={first} id={word} type="password" autoComplete="new-password" aria-describedby={hint} required maxLength={studioShareLimits.passwordMax} value={typed} onChange={event=>setTyped(event.target.value)}/></label>
   <label htmlFor={repeat}>한 번 더<input id={repeat} type="password" autoComplete="new-password" required maxLength={studioShareLimits.passwordMax} value={second} onChange={event=>setSecond(event.target.value)}/></label>
   {error&&<p role="alert" className="error">{error}</p>}
   <button type="submit" disabled={busy||!typed||!second}>{busy?'저장하는 중…':'비밀번호 정하기'}</button>
  </form>
 </Card>;
}

/** Without a word from the server for this long, the page no longer knows whether it may show the artifact. */
const silenceMs=25_000,retryMs=3_000;
type Shown={state:'loading'}|{state:'ready';item:ViewerItem}|{state:'gone'}|{state:'offline'};
function Item({id,login,onSignOut,onSessionEnded}:{id:string;login:string;onSignOut:()=>void;onSessionEnded:()=>void}){
 const [shown,setShown]=useState<Shown>({state:'loading'}),over=useRef(onSessionEnded);
 over.current=onSessionEnded;
 useEffect(()=>{
  let live=true,stream:EventSource|null=null,timer=0,loads=0;
  const later=(work:()=>void,ms:number)=>{window.clearTimeout(timer);timer=window.setTimeout(work,ms);};
  const heard=()=>later(()=>{stop();void load();},silenceMs);
  const stop=()=>{stream?.close();stream=null;};
  const listen=()=>{
   stop();
   const next=stream=new EventSource(viewerItemPath(id)+'/watch');
   next.addEventListener('alive',heard);
   next.addEventListener('changed',()=>{heard();void load();});
   // Off the screen first, then asked why.
   next.addEventListener('ended',()=>{stop();setShown({state:'loading'});void load();});
   next.onerror=()=>{if(stream!==next)return;stop();void load();};
   heard();
  };
  const load=async()=>{
   const mine=++loads;
   try{
    const item=ViewerItem.parse(await call('/items/'+encodeURIComponent(id)));
    if(!live||mine!==loads)return;
    setShown(old=>old.state==='ready'&&old.item.revision===item.revision?old:{state:'ready',item});
    if(!stream)later(listen,loads>1?retryMs:0);
   }catch(reason){
    if(!live||mine!==loads)return;
    stop();
    const status=reason instanceof Refused?reason.status:0;
    if(status===401){window.clearTimeout(timer);setShown({state:'gone'});over.current();}
    else if(status===404||status===403){window.clearTimeout(timer);setShown({state:'gone'});}
    else{setShown({state:'offline'});later(()=>void load(),retryMs);}
   }
  };
  void load();
  return()=>{live=false;window.clearTimeout(timer);stop();};
 },[id]);
 const out=<MacButton role="secondary" small onClick={onSignOut}>로그아웃</MacButton>;
 if(shown.state==='gone')return <Card title="링크를 열 수 없습니다" actions={<MacButton role="secondary" onClick={onSignOut}>다른 계정으로 로그인</MacButton>}><p>주소가 잘못되었거나 더는 공유하지 않는 링크입니다. {login} 계정에 공유되지 않았을 수도 있습니다. 링크를 준 사람에게 물어보세요.</p></Card>;
 return <main className="viewer-page window-page">
  <header className="viewer-head"><div><h1>{shown.state==='ready'?shown.item.title:'공유된 아티팩트'}</h1><p className="muted">{shown.state==='ready'?studioKindLabels[shown.item.kind]+' · 읽기 전용':'읽기 전용'}</p></div><div className="viewer-who"><span className="muted">{login}</span>{out}</div></header>
  {shown.state==='ready'?<Content key={shown.item.revision} id={id} item={shown.item}/>
   :<p role="status" className="viewer-wait">{shown.state==='offline'?'서버와 연결이 끊겨 내용을 가렸습니다. 다시 연결하는 중…':'불러오는 중…'}</p>}
 </main>;
}

function Content({id,item}:{id:string;item:ViewerItem}){
 const preview=studioPreview(item.kind,item.entry),[mode,setMode]=useState<'preview'|'code'>(()=>studioFirstMode(item.kind,item.entry)),[file,setFile]=useState(item.entry);
 const paths=Object.keys(item.files),view=preview==='source'?'code':mode,source=item.files[item.entry]??'',both=item.kind==='code'&&preview!=='source';
 const area=(children:ReactNode,className?:string,still=false)=><PickArea still={still} picking={false} onPick={()=>undefined} onCancel={()=>undefined} label={item.title} {...className?{className}:{}}>{children}</PickArea>;
 return <>
  {(both||paths.length>1&&view==='code')&&<div className="viewer-bar">
   {both&&<MacSegmented label="보기 방식" options={[{value:'preview',label:'미리보기'},{value:'code',label:'코드'}]} value={view} onChange={setMode}/>}
   {view==='code'&&paths.length>1&&<MacPopup label="파일" value={file} onChange={setFile} options={paths.map(value=>({value,label:value}))}/>}
  </div>}
  <div className="studio-stage viewer-stage" data-view={view}>
   {view==='code'?area(<CodeView source={item.files[file]??source} path={file}/>,'is-code',true)
    :preview==='frame'?<Framed id={id} item={item}/>
    :preview==='structured'&&isStructuredKind(item.kind)?area(<StructuredView kind={item.kind} source={source}/>,'is-'+item.kind,item.kind==='spreadsheet'||item.kind==='whiteboard')
    :area(<div className="studio-page"><div className="studio-paper">{preview==='markdown'?<StudioMarkdown text={source} path={item.entry}/>:preview==='mermaid'?<Diagram source={source} path={item.entry}/>:<PlantUml source={source} path={item.entry}/>}</div></div>)}
  </div>
 </>;
}

/**
 * Part of the frame's protection (no window of its own with WebRTC, studio-frame.ts) needs Trusted Types. The console leaves an older browser to
 * the owner; a viewer's browser is anybody's, so it does not get the page at all.
 */
const canFrame=()=>'trustedTypes' in window;
function Framed({id,item}:{id:string;item:ViewerItem}){
 if(!canFrame())return <p role="alert" className="viewer-wait">이 브라우저는 오래되어 이 아티팩트를 안전하게 열 수 없습니다. 브라우저를 최신 버전으로 업데이트한 뒤 다시 여세요.</p>;
 return <StudioFrame src={viewerItemPath(id)+'/frame?r='+encodeURIComponent(item.revision)} title={item.title} picking={false} onPick={()=>undefined} onError={()=>undefined}/>;
}
