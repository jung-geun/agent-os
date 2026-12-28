import {useEffect,useId,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {StudioArtifact,StudioVersion} from '@agent-os/contracts/studio';
import {StudioInvite,StudioLog,StudioShareState,StudioSharingState,studioShareLimits,type StudioLogType,type StudioShare,type StudioViewerAccount} from '@agent-os/contracts/studio-share';
import {api,ApiError,noAutoRetry} from './api.ts';
import {formatTime} from './agent-ui.tsx';
import {MacButton,MacEmptyState,MacPopup,MacSegmented,MacTabPanel,MacTabs} from './mac-app/index.ts';
import {UiModal} from './ui-modal.tsx';
import './studio-share.css';

/*
 * 공유 (docs/artifacts.md "Sharing"): the owner's dialog for one artifact's link, the viewer accounts and the access log. The server decides
 * everything; while it says sharing is locked, this only explains why and still lets access be taken away.
 */
type Tab='share'|'viewers'|'log';
const problem=(reason:unknown)=>reason instanceof ApiError&&reason.code==='invalid_input'?'입력한 값이 올바르지 않습니다. 로그인 이름은 이메일 주소나 영문 소문자·숫자로 3자 이상이어야 합니다.':reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const sharingQuery={queryKey:['studio','sharing'] as const,queryFn:async()=>StudioSharingState.parse(await api('/api/studio/sharing')),...noAutoRetry};
const shareKey=(id:string)=>['studio','share',id] as const;
const viewerPath=(id:string)=>'/api/studio/viewers/'+encodeURIComponent(id);

/** Work with one error and one notice line of its own. */
function useWork(){
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const run=async(work:()=>Promise<string|void>)=>{setBusy(true);setError('');setNotice('');try{setNotice(await work()??'');}catch(reason){setError(problem(reason));}finally{setBusy(false);}};
 return {busy,run,lines:<>{error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}</>};
}
/** A link to hand on: the whole address is there to select, also where the clipboard is not allowed. */
function LinkField({label,url}:{label:string;url:string}){
 const id=useId(),field=useRef<HTMLInputElement>(null),[said,setSaid]=useState('');
 const copy=async()=>{try{await navigator.clipboard.writeText(url);setSaid('복사했습니다');}catch{field.current?.select();setSaid('선택했습니다. 직접 복사하세요');}};
 return <div className="studio-share-link"><label htmlFor={id}>{label}</label><div><input ref={field} id={id} type="text" readOnly value={url} onFocus={event=>event.target.select()}/><MacButton role="secondary" onClick={()=>void copy()}>복사</MacButton></div><span role="status">{said}</span></div>;
}

export function ShareDialog({artifact,versions,onClose,reviewTarget}:{artifact:StudioArtifact;versions:readonly StudioVersion[];onClose:()=>void;reviewTarget?:string}){
 const title=useId(),base=useId(),[tab,setTab]=useState<Tab>('share'),state=useQuery(sharingQuery);
 const reviewing=reviewTarget!==undefined,ready=state.isFetchedAfterMount&&!state.isError&&state.data?.open===true;
 const share=useQuery({queryKey:reviewing?[...shareKey(artifact.id),'review']:shareKey(artifact.id),
  queryFn:async()=>StudioShareState.parse(await api('/api/studio/artifacts/'+encodeURIComponent(artifact.id)+'/share')).share,
  ...noAutoRetry,enabled:!reviewing||ready});
 if(reviewing)return <UiModal labelledBy={title} size="md" className="studio-dialog studio-share" onClose={onClose}>
  <h2 id={title}>기존 공유 링크 확인</h2>
  <div className="studio-share-body studio-share-part">
   <p><strong>{artifact.title}</strong> · 전달할 곳: <code>{reviewTarget}</code></p>
   <p>아무것도 전송되지 않았습니다. 열람자와 대상을 확인한 뒤 이 대상에만 공유 링크를 직접 붙여 넣으세요. 링크로 열람 권한이 생기지는 않습니다.</p>
   {state.isError||ready&&share.isError?<p role="alert">공유 상태를 확인할 수 없습니다. 창을 닫고 다시 시도하세요.</p>
    :state.isFetchedAfterMount&&state.data&&!state.data.open?<Locked data={state.data}/>
    :!ready||!share.isFetchedAfterMount||share.isPending?<p role="status">공유 상태를 확인하는 중…</p>
    :<ShareReview data={state.data!} share={share.data??null}/>}
  </div>
 </UiModal>;

 const failed=state.error??share.error;
 const body=(part:(data:StudioSharingState,current:StudioShare|null)=>ReactNode)=>state.data&&share.data !== undefined?part(state.data,share.data)
  :failed?<div className="studio-share-part"><p role="alert" className="error">{problem(failed)}</p><MacButton role="secondary" onClick={()=>{void state.refetch();void share.refetch();}}>다시 시도</MacButton></div>
  :<p role="status" className="muted">불러오는 중…</p>;
 return <UiModal labelledBy={title} size="md" className="studio-dialog studio-share" onClose={onClose}>
  <h2 id={title}>공유</h2>
  <MacTabs label="공유 구역" idBase={base} value={tab} onChange={setTab} tabs={[{id:'share',label:'링크'},{id:'viewers',label:'열람자 계정'},{id:'log',label:'접속 기록'}]}/>
  <div className="studio-share-body">
   <MacTabPanel idBase={base} id="share" active={tab==='share'}>{body((data,current)=><SharePart key={(current?.id??'none')+data.viewers.length} artifact={artifact} versions={versions} data={data} share={current} onViewers={()=>setTab('viewers')}/>)}</MacTabPanel>
   <MacTabPanel idBase={base} id="viewers" active={tab==='viewers'}>{body(data=><ViewersPart data={data} active={tab==='viewers'}/>)}</MacTabPanel>
   <MacTabPanel idBase={base} id="log" active={tab==='log'}><LogPart artifact={artifact}/></MacTabPanel>
  </div>
 </UiModal>;
}

function Locked({data}:{data:StudioSharingState}){return data.open?null:<div className="studio-banner" role="note"><span>{data.reason} 그때까지 새로 공유하거나 초대할 수 없고, 이미 준 권한을 거두는 것만 됩니다.</span></div>;}

function ShareReview({data,share}:{data:StudioSharingState;share:StudioShare|null}){
 const viewers=data.viewers.filter(viewer=>viewer.state==='active'&&share?.viewerIds.includes(viewer.id));
 if(!share||share.expired||share.expiresAt!==null&&Date.parse(share.expiresAt)<=Date.now()||!viewers.length)return <p role="status">전달할 수 있는 활성 공유 링크가 없습니다. 열람 권한은 바뀌지 않았습니다.</p>;
 if(!data.publicOrigin)return <p role="note">공개 주소가 없어 이 링크는 다른 컴퓨터에서 열 수 없습니다.</p>;
 return <>
  <p>로그인 후 볼 수 있는 열람자: {viewers.map(viewer=>viewer.login).join(', ')}</p>
  <p>{share.version===null?'항상 최신 버전':'버전 '+share.version} · {share.expiresAt?formatTime(share.expiresAt)+'까지':'만료 없음'}</p>
  <LinkField label="공유 링크" url={share.url}/>
 </>;
}

const dayMs=86_400_000;
type Expiry='none'|'keep'|'1'|'7'|'30';
function SharePart({artifact,versions,data,share,onViewers}:{artifact:StudioArtifact;versions:readonly StudioVersion[];data:StudioSharingState;share:StudioShare|null;onViewers:()=>void}){
 const cache=useQueryClient(),work=useWork(),group=useId(),usable=data.viewers.filter(viewer=>viewer.state!=='disabled'||share?.viewerIds.includes(viewer.id));
 const [picked,setPicked]=useState<readonly string[]>(share?.viewerIds??[]),[version,setVersion]=useState(share?share.version===null?'newest':String(share.version):String(artifact.currentVersion)),[expiry,setExpiry]=useState<Expiry>(share?share.expiresAt?'keep':'none':'7'),[ending,setEnding]=useState(false);
 const path='/api/studio/artifacts/'+encodeURIComponent(artifact.id)+'/share';
 const refresh=()=>Promise.all([cache.invalidateQueries({queryKey:shareKey(artifact.id)}),cache.invalidateQueries({queryKey:sharingQuery.queryKey})]);
 const save=()=>work.run(async()=>{
  const expiresAt=expiry==='none'?null:expiry==='keep'?share?.expiresAt??null:new Date(Date.now()+Number(expiry)*dayMs).toISOString();
  const saved=StudioShareState.parse(await api(path,{viewerIds:picked,version:version==='newest'?null:Number(version),expiresAt},'PUT')).share;
  cache.setQueryData(shareKey(artifact.id),saved);if(saved?.expiresAt)setExpiry('keep');await refresh();
  return share?'바꾼 내용을 저장했습니다. 바로 적용됩니다.':'공유를 켰습니다. 위의 링크를 전하세요.';
 });
 const revoke=()=>work.run(async()=>{await api(path,undefined,'DELETE');cache.setQueryData(shareKey(artifact.id),null);await refresh();return '공유를 껐습니다. 열려 있던 화면도 닫힙니다.';});
 return <div className="studio-share-part">
  <Locked data={data}/>
  {!data.publicOrigin&&<div className="studio-banner" role="note"><span>이 콘솔에는 공개 주소가 없습니다. 링크는 이 컴퓨터에서만 열리고 다른 사람은 열 수 없습니다. 공개 주소는 설정 → 원격 접속에서 정합니다.</span></div>}
  <p className="studio-share-state"><strong>{share?share.expired?'만료됨':'공유 중':'꺼짐'}</strong><span>{share?share.expired?formatTime(share.expiresAt!)+'에 끝났습니다.'+(share.messenger?'':' 만료를 바꾸면 같은 링크가 다시 열립니다.'):'고른 사람만 로그인해서 봅니다.'+(share.expiresAt?' '+formatTime(share.expiresAt)+'에 끝납니다.':''):'링크를 아는 사람도 볼 수 없습니다.'}</span></p>
  {share&&<LinkField label="공유 링크" url={share.url}/>}
  {share?.messenger?<p role="note">메신저에 보낸 링크입니다. 버전 {share.version} · {data.viewers.filter(viewer=>share.viewerIds.includes(viewer.id)).map(viewer=>viewer.login).join(', ')||'열람자 없음'}. 이 링크의 권한이나 만료를 바꿀 수 없으며 공유를 끌 수 있습니다.</p>:<>
  <fieldset className="studio-share-people" disabled={!data.open||work.busy}><legend>볼 수 있는 사람</legend>
   {usable.map(viewer=><label key={viewer.id} htmlFor={group+viewer.id}><input id={group+viewer.id} type="checkbox" checked={picked.includes(viewer.id)} onChange={event=>setPicked(event.target.checked?[...picked,viewer.id]:picked.filter(id=>id!==viewer.id))}/><span>{viewer.login}</span><small>{states[viewer.state]}</small></label>)}
   {!usable.length&&<p className="muted">초대한 사람이 없습니다.</p>}
  </fieldset>
  <div><MacButton small role="secondary" onClick={onViewers}>열람자 계정 관리</MacButton></div>
  <div className="studio-share-row"><span id={group+'v'}>보여 줄 버전</span><MacPopup labelledBy={group+'v'} value={version} onChange={setVersion} disabled={!data.open||work.busy} options={[{value:'newest',label:'항상 최신 버전'},...versions.map(item=>({value:String(item.version),label:'버전 '+item.version+(item.version===artifact.currentVersion?' (지금 최신)':'')}))]}/></div>
  {version==='newest'&&<p className="muted">에이전트가 저장한 새 버전도 확인 없이 바로 보입니다.</p>}
  <div className="studio-share-row"><span id={group+'e'}>만료</span><MacPopup<Expiry> labelledBy={group+'e'} value={expiry} onChange={setExpiry} disabled={!data.open||work.busy} options={[...share?.expiresAt?[{value:'keep' as const,label:formatTime(share.expiresAt)+' (그대로)'}]:[],{value:'1',label:'1일 뒤'},{value:'7',label:'7일 뒤'},{value:'30',label:'30일 뒤'},{value:'none',label:'만료 없음'}]}/></div>
  </>}
  <div className="studio-share-row"><span>열람자의 질문</span><span>제공하지 않음</span></div>
  <p className="muted">질문에 답하는 모델을 소유자의 도구·기억과 확실히 떼어 놓을 수 없어 넣지 않았습니다. 열람자는 보기만 합니다.</p>
  {work.lines}
  <div className="studio-dialog-actions">
   {share&&(ending?<span className="studio-share-ask" role="group" aria-label="공유 끄기 확인"><span role="alert">이 링크는 다시 살릴 수 없습니다.</span><MacButton role="secondary" disabled={work.busy} onClick={()=>setEnding(false)}>취소</MacButton><MacButton role="destructive" disabled={work.busy} onClick={()=>{setEnding(false);void revoke();}}>링크 없애기</MacButton></span>
    :<MacButton role="destructive" disabled={work.busy} onClick={()=>setEnding(true)}>공유 끄기</MacButton>)}
   {!ending&&!share?.messenger&&<MacButton disabled={!data.open||work.busy||!picked.length} onClick={()=>void save()}>{work.busy?'처리하는 중…':share?'변경 저장':'공유 켜기'}</MacButton>}
  </div>
 </div>;
}

const states:Readonly<Record<StudioViewerAccount['state'],string>>={invited:'초대함, 아직 안 들어옴','invite-expired':'초대 만료됨',active:'사용 중',disabled:'막음'};
function ViewersPart({data,active}:{data:StudioSharingState;active:boolean}){
 const cache=useQueryClient(),work=useWork(),field=useId(),shown=useRef<HTMLDivElement>(null),[login,setLogin]=useState(''),[invite,setInvite]=useState<StudioInvite|null>(null),[removing,setRemoving]=useState<string|null>(null);
 useEffect(()=>{if(invite)shown.current?.scrollIntoView({block:'nearest'});},[invite]);
 // A hidden tab stays mounted (MacTabPanel), but the invite link is shown once: leaving this tab takes it away.
 useEffect(()=>{if(!active)setInvite(null);},[active]);
 const act=(done:string,path:string,body?:unknown,method?:string)=>work.run(async()=>{await api(path,body,method);setInvite(null);await cache.invalidateQueries({queryKey:['studio']});return done;});
 const issue=(path:string,body:unknown)=>work.run(async()=>{setInvite(null);const made=StudioInvite.parse(await api(path,body,'POST'));setInvite(made);setLogin('');await cache.invalidateQueries({queryKey:sharingQuery.queryKey});});
 const submit=(event:FormEvent)=>{event.preventDefault();void issue('/api/studio/viewers',{login});};
 return <div className="studio-share-part">
  <Locked data={data}/>
  <p className="muted">열람자 계정은 공유한 아티팩트만 볼 수 있습니다. 소유자 계정과 따로이고 콘솔에는 들어올 수 없습니다. 스스로 가입할 수 없습니다.</p>
  <form onSubmit={submit}><label htmlFor={field}>초대할 사람의 로그인 이름</label><div className="studio-share-add"><input id={field} type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={120} placeholder="이메일 주소나 짧은 이름" disabled={!data.open||work.busy} value={login} onChange={event=>setLogin(event.target.value)}/><MacButton type="submit" disabled={!data.open||work.busy||login.trim().length<3}>초대 링크 만들기</MacButton></div></form>
  {invite&&<div ref={shown} className="studio-share-invite" role="group" aria-label="초대 링크"><LinkField label={invite.viewer.login+' 초대 링크'} url={invite.url}/><p>이 링크는 지금 한 번만 보입니다. 한 번 쓸 수 있고 {studioShareLimits.inviteHours}시간 뒤 만료됩니다. 받은 사람이 비밀번호를 정하므로 그 사람에게만 전하세요.</p></div>}
  {work.lines}
  {data.viewers.length?<ul className="studio-share-list" aria-label="열람자 계정">{data.viewers.map(viewer=><li key={viewer.id}>
   <div><strong>{viewer.login}</strong><small>{states[viewer.state]} · 공유 {viewer.shares}개 · 로그인된 곳 {viewer.sessions}{viewer.lastSignInAt?' · 마지막 로그인 '+formatTime(viewer.lastSignInAt):''}</small></div>
   {removing===viewer.id?<div className="studio-share-acts" role="group" aria-label={viewer.login+' 삭제 확인'}><span role="alert">계정을 지울까요? 접속 기록은 남습니다.</span><MacButton small role="secondary" onClick={()=>setRemoving(null)}>취소</MacButton><MacButton small role="destructive" disabled={work.busy} onClick={()=>{setRemoving(null);void act(viewer.login+' 계정을 지웠습니다.',viewerPath(viewer.id),undefined,'DELETE');}}>지우기</MacButton></div>
    :<div className="studio-share-acts" role="group" aria-label={viewer.login+' 작업'}>
     {viewer.state!=='disabled'&&<MacButton small role="secondary" disabled={!data.open||work.busy} onClick={()=>void issue(viewerPath(viewer.id)+'/invite',{})}>{viewer.state==='active'?'비밀번호 다시 정하기 링크':'새 초대 링크'}</MacButton>}
     {viewer.sessions>0&&<MacButton small role="secondary" disabled={work.busy} onClick={()=>void act(viewer.login+'의 로그인을 모두 끝냈습니다.',viewerPath(viewer.id)+'/sign-out',{})}>모두 로그아웃</MacButton>}
     {viewer.state==='disabled'?<MacButton small role="secondary" disabled={!data.open||work.busy} onClick={()=>void act(viewer.login+' 계정을 다시 허용했습니다.',viewerPath(viewer.id),{disabled:false},'PATCH')}>다시 허용</MacButton>
      :<MacButton small role="secondary" disabled={work.busy} onClick={()=>void act(viewer.login+' 계정을 막았습니다. 열려 있던 화면도 닫힙니다.',viewerPath(viewer.id),{disabled:true},'PATCH')}>막기</MacButton>}
     <MacButton small role="destructive" disabled={work.busy} onClick={()=>setRemoving(viewer.id)}>삭제</MacButton>
    </div>}
  </li>)}</ul>:<MacEmptyState title="열람자 계정이 없습니다">위에서 초대 링크를 만들면 여기에 나타납니다.</MacEmptyState>}
 </div>;
}

const logWords:Readonly<Record<StudioLogType,string>>={'sign-in':'로그인','sign-in-failed':'로그인 실패','sign-in-locked':'시도가 많아 잠김','sign-out':'로그아웃','password-set':'비밀번호 정함',opened:'아티팩트 열람',refused:'권한 없는 링크 거부'};
function LogPart({artifact}:{artifact:StudioArtifact}){
 const [scope,setScope]=useState<'this'|'all'>('this');
 const log=useQuery({queryKey:['studio','sharing-log',scope==='this'?artifact.id:''] as const,queryFn:async()=>StudioLog.parse(await api('/api/studio/sharing/log'+(scope==='this'?'?artifact='+encodeURIComponent(artifact.id):''))).items,...noAutoRetry});
 return <div className="studio-share-part">
  <div className="studio-share-logbar"><MacSegmented label="기록 범위" options={[{value:'this',label:'이 아티팩트'},{value:'all',label:'모든 접속'}]} value={scope} onChange={setScope}/><MacButton small role="secondary" onClick={()=>void log.refetch()}>새로 고침</MacButton></div>
  <p className="muted">주소는 대략만 남기고 {studioShareLimits.logDays}일 뒤 지웁니다. 로그인과 실패는 “모든 접속”에 있습니다.</p>
  {log.error?<p role="alert" className="error">{problem(log.error)}</p>:!log.data?<p role="status" className="muted">불러오는 중…</p>
   :!log.data.length?<MacEmptyState title="기록이 없습니다">{scope==='this'?'아직 아무도 이 아티팩트를 열지 않았습니다.':'아직 접속한 사람이 없습니다.'}</MacEmptyState>
   :<ul className="studio-share-log" aria-label="접속 기록">{log.data.map((entry,index)=><li key={index} data-bad={['sign-in-failed','sign-in-locked','refused'].includes(entry.type)||undefined}><strong>{logWords[entry.type]}</strong><span>{entry.viewer??'알 수 없는 이름'}</span><small><time dateTime={entry.at}>{formatTime(entry.at)}</time> · {entry.address}</small></li>)}</ul>}
 </div>;
}
