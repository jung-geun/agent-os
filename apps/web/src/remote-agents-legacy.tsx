import {useEffect,useRef,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api,ApiError} from './api.ts';
import {Link,useSearchParams} from 'react-router';
import './external-agents.css';

/*
 * "직접 주소 연결 (구형)": remote agents registered by Gateway/API URL + token (external-agents.ts). They stay readable and usable
 * (connect/check/disconnect, sessions, history, messages, token rotation); new remote agents are created on SSH servers (remote-agents.tsx).
 */

type ConnectionType='openclaw'|'hermes';
interface Connection {
 id:string;name:string;type:ConnectionType;endpoint:string;allowInsecureLan:boolean;
 credentialConfigured:boolean;enabled:boolean;level:'local'|'external';managedRuntime:ConnectionType|null;
 health:'unchecked'|'ready'|'degraded'|'unavailable'|'disconnected';
 checkedAt:string|null;error:string|null;
 capabilities:{sessions:boolean;history:boolean;message:boolean;create:boolean};
 monitor:Record<string,unknown>|null;
}
interface SourceSession {id:string;key:string;title:string;source:string|null;status:string|null;updatedAt:string|number|null;canMessage:boolean}
interface SessionList {items:SourceSession[];hasMore:boolean}
interface History {session:unknown;items:{id:string;role:string;text:string;timestamp:string|number|null}[];truncated:boolean}
interface Receipt {accepted:true;runId:string;status:string}
interface RunStatus {runId?:string;status:string;error?:string|null}
interface Submission {session:string;sessionId?:string;title:string;target:string;message:string;idempotencyKey:string;state:'sending'|'uncertain'|'accepted';receipt?:Receipt}
type HistoryItem=History['items'][number];
interface LiveView {state:'off'|'connecting'|'live'|'unavailable'|'replaced';message:string}
interface CreatedSession {created:true;key:string;id:string}
const liveLabel:Record<LiveView['state'],string>={off:'꺼짐',connecting:'연결 중',live:'실시간 수신 중',unavailable:'사용 불가',replaced:'세션 교체됨'};
const root='/api/external-agents';
const connectionKey=['external-agents'];
const healthLabel:Record<Connection['health'],string>={unchecked:'미점검',ready:'연결 확인됨',degraded:'일부 기능 사용 불가',unavailable:'연결 불가',disconnected:'연결 해제됨'};
const messageOf=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const dateLabel=(value:string|number|null|undefined)=>typeof value==='number'?'원본 시각: '+value:value?(Number.isNaN(Date.parse(value))?value:new Date(value).toLocaleString('ko-KR')):'확인 이력 없음';
const pathOf=(id:string)=>root+'/'+encodeURIComponent(id);
const queryOptions={retry:false as const,refetchOnWindowFocus:false as const,refetchOnReconnect:false as const};
const outboundRequests=new Map<string,Promise<unknown>>();
async function externalRequest<T>(id:string,request:()=>Promise<T>,isActive:()=>boolean=()=>true) {
 const previous=outboundRequests.get(id)??Promise.resolve();
 const pending=previous.catch(()=>undefined).then(()=>{
  if(!isActive())throw new DOMException('조회가 중지되었습니다.','AbortError');
  return request();
 });
 outboundRequests.set(id,pending);
 try{return await pending;}
 finally{if(outboundRequests.get(id)===pending)outboundRequests.delete(id);}
}
function ConnectionForm({connection,onClose,onSaved}:{connection?:Connection;onClose:()=>void;onSaved:(item:Connection)=>void}) {
 const cache=useQueryClient();
 const [name,setName]=useState(connection?.name??''),[type,setType]=useState<ConnectionType>(connection?.type??'openclaw');
 const [endpoint,setEndpoint]=useState(connection?.endpoint??''),[token,setToken]=useState('');
 const [allowInsecureLan,setAllowInsecureLan]=useState(connection?.allowInsecureLan??false),[approved,setApproved]=useState(false);
 const [busy,setBusy]=useState(false),[error,setError]=useState('');const lock=useRef(false);
 const needsToken=!connection||endpoint.trim()!==connection.endpoint||type!==connection.type;
 async function submit(event:FormEvent) {
  event.preventDefault();if(lock.current)return;lock.current=true;setBusy(true);setError('');
  const body={name:name.trim(),type,endpoint:endpoint.trim(),allowInsecureLan,...(token?{token}:{})};
  setToken('');
  try{const saved=await api<Connection>(connection?pathOf(connection.id):root,body,connection?'PUT':'POST');await cache.invalidateQueries({queryKey:connectionKey});onSaved(saved);onClose();}
  catch(reason){setError(messageOf(reason));}
  finally{lock.current=false;setBusy(false);}
 }
 return <form className="external-form" onSubmit={submit} autoComplete="off">
  <h2>{connection?'구형 연결 수정':'구형 연결 등록'}</h2>
  <p>소유자가 관리하는 실제 서버 주소와 전용 접근 토큰만 입력하세요. 등록·저장은 모델 입력을 보내지 않습니다. 토큰은 저장 후 다시 표시하지 않습니다.</p>
  {error&&<p className="error" role="alert">{error} {connection?'토큰을 교체하려면 다시 입력하세요.':'토큰을 다시 입력하세요.'}</p>}
  <fieldset disabled={busy}><legend>소유자 전용 연결 설정</legend>
   <div className="external-fields">
    <label>이름<input autoFocus required maxLength={100} value={name} onChange={event=>setName(event.target.value)}/></label>
    <label>시스템<select value={type} onChange={event=>setType(event.target.value as ConnectionType)}><option value="openclaw">OpenClaw Gateway</option><option value="hermes">Hermes API Server</option></select></label>
    <label className="external-wide">서버 주소<input type="url" required maxLength={2048} value={endpoint} onChange={event=>setEndpoint(event.target.value)} placeholder={type==='openclaw'?'ws://127.0.0.1:18789':'https://hermes.example.com'} spellCheck={false}/><small>{type==='openclaw'?'공식 Gateway WebSocket 주소 (ws:// 또는 wss://). localhost는 AgentOS 서버 호스트를 뜻하며, 대시보드 HTTP 주소가 아닙니다.':'공식 Hermes API 서버 주소'} · 이미 실행 중인 원본 세션에 연결합니다.</small></label>
    <label className="external-wide">{needsToken?'접근 토큰 (주소·종류 변경 시 다시 입력 필수)':'접근 토큰 교체 (비워 두면 기존 값 유지)'}<input type="password" required={needsToken} maxLength={4096} value={token} onChange={event=>setToken(event.target.value)} autoComplete="new-password" spellCheck={false}/></label>
   </div>
   <label className="external-check"><input type="checkbox" checked={allowInsecureLan} onChange={event=>{setAllowInsecureLan(event.target.checked);setApproved(false);}}/>비암호화 사설 LAN 연결 허용 (루프백은 별도 승인 불필요)</label>
   {allowInsecureLan&&<p className="error">HTTP / WS는 토큰과 대화가 암호화되지 않습니다. 신뢰하는 사설망에서만 사용하세요.</p>}
   <label className="external-check"><input type="checkbox" required checked={approved} onChange={event=>setApproved(event.target.checked)}/>이 서버에 접근할 권한이 있으며, 저장한 주소와 토큰으로 명시적으로 연결·조회하는 것을 승인합니다.</label>
  </fieldset>
  <div className="external-actions"><button type="submit" disabled={busy||!approved}>{busy?'저장 중…':connection?'설정 저장':'등록만 하기'}</button><button className="secondary" type="button" disabled={busy} onClick={onClose}>취소</button></div>
 </form>;
}

function SafeMonitor({monitor}:{monitor:Connection['monitor']}) {
 if(!monitor)return <p className="muted">모니터 관측값이 없습니다. 연결 또는 상태 점검을 실행하세요.</p>;
 const hasValues=Object.keys(monitor).length>0;
 return hasValues?<><p className="muted">서버가 비밀값·대화 내용을 제외해 반환한 실제 운영 요약입니다. 런타임별 필드가 다를 수 있으며, 관측된 상태는 모델 추론 성공 증명이 아닙니다.</p><pre className="external-monitor" aria-label="외부 서버의 안전한 상태 요약">{JSON.stringify(monitor,null,2)}</pre></>:<p className="muted">점검은 완료했지만 서버가 운영 요약 필드를 제공하지 않았습니다.</p>;
}

function RunObservation({connection,receipt,onRefreshHistory}:{connection:Connection;receipt:Receipt;onRefreshHistory:()=>void}) {
 const cache=useQueryClient();
 const [observing,setObserving]=useState(true);
 const run=useQuery({queryKey:['external-agent-run',connection.id,connection.type,connection.endpoint,receipt.runId],queryFn:({signal})=>externalRequest(connection.id,()=>api<RunStatus>(pathOf(connection.id)+'/runs/'+encodeURIComponent(receipt.runId)),()=>!signal.aborted),...queryOptions,enabled:connection.type==='hermes'&&connection.enabled&&observing,refetchInterval:query=>query.state.error||!query.state.data||['completed','failed','cancelled','interrupted'].includes(query.state.data.status)?false:10000});
 useEffect(()=>{if(run.error)void cache.invalidateQueries({queryKey:connectionKey});},[run.error,cache]);
 // Hermes has no session event stream: every observed run status (10 s while active, then terminal) re-reads the bounded session history.
 const refreshHistory=useRef(onRefreshHistory);refreshHistory.current=onRefreshHistory;
 useEffect(()=>{if(connection.type==='hermes'&&run.dataUpdatedAt)refreshHistory.current();},[run.dataUpdatedAt,connection.type]);
 const status=run.data?.status??receipt.status;
 return <div className="external-receipt"><p role="status"><strong>외부 서버가 입력을 수락했습니다.</strong> 수락은 실행 완료나 추론 성공을 뜻하지 않습니다.</p><p>실행 ID <code>{receipt.runId}</code> · 관측 상태 <strong>{status}</strong></p>
  {connection.type==='hermes'?<><p className="muted">Hermes /runs 상태를 10초마다 읽고, 상태를 읽을 때마다 세션 기록도 다시 읽습니다. 오류나 종료 상태에서는 자동 조회를 멈춥니다. 실행 요청을 다시 보내지 않습니다.</p>{run.error&&<p role="alert" className="error">실행 상태 조회 실패: {messageOf(run.error)} · 마지막 관측 상태입니다.</p>}<div className="external-actions"><button type="button" className="secondary" disabled={!connection.enabled||run.isFetching} onClick={()=>void run.refetch()}>실행 상태 다시 조회</button><button type="button" className="secondary" disabled={!connection.enabled} onClick={()=>setObserving(value=>!value)}>{observing?'실행 자동 조회 중지':'실행 자동 조회 시작'}</button></div></>:<p className="muted">실시간 보기가 연결되어 있으면 응답이 위 대화에 자동으로 표시됩니다. 실시간 보기를 쓸 수 없으면 대화 이력을 직접 새로 조회해 완료를 확인하세요.</p>}
  <button type="button" className="secondary" disabled={!connection.enabled||!connection.capabilities.history} onClick={onRefreshHistory}>현재 선택한 세션 이력 새로 조회</button>
 </div>;
}

function SessionBrowser({connection,open,requestedSession}:{connection:Connection;open:boolean;requestedSession:string|null}) {
 const cache=useQueryClient();
 const [offset,setOffset]=useState(0),[selected,setSelected]=useState<(SourceSession&{target:string})|null>(null),[draft,setDraft]=useState('');
 const [submission,setSubmission]=useState<Submission|null>(null),[error,setError]=useState('');const sending=useRef(false);
 const [live,setLive]=useState<LiveView>({state:'off',message:''}),[liveAttempt,setLiveAttempt]=useState(0),[preview,setPreview]=useState<{runId:string;text:string}|null>(null),[tail,setTail]=useState<HistoryItem[]>([]);
 const [newTitle,setNewTitle]=useState(''),[creating,setCreating]=useState(false),[createNotice,setCreateNotice]=useState('');
 const mounted=useRef(true),refreshTimer=useRef<number|undefined>(undefined);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 const target=connection.type+':'+connection.endpoint;
 useEffect(()=>{setSelected(null);setDraft('');setOffset(0);},[target]);
 useEffect(()=>{setSelected(null);setDraft('');setOffset(0);},[requestedSession]);
 const available=open&&connection.enabled;
 const sessions=useQuery({queryKey:['external-agent-sessions',connection.id,target,offset],queryFn:({signal})=>externalRequest(connection.id,()=>api<SessionList>(pathOf(connection.id)+'/sessions?limit=50&offset='+offset),()=>!signal.aborted),...queryOptions,enabled:available&&connection.capabilities.sessions});
 const history=useQuery({queryKey:['external-agent-history',connection.id,target,selected?.key,selected?.id],queryFn:({signal})=>externalRequest(connection.id,()=>api<History>(pathOf(connection.id)+'/sessions/history?session='+encodeURIComponent(selected!.key)+'&limit=100'+(connection.type==='openclaw'?'&sessionId='+encodeURIComponent(selected!.id):'')),()=>!signal.aborted),...queryOptions,enabled:available&&selected?.target===target&&connection.capabilities.history});
 useEffect(()=>{if(sessions.error||history.error)void cache.invalidateQueries({queryKey:connectionKey});},[sessions.error,history.error,cache]);
 useEffect(()=>{
  if(!requestedSession||selected||!open)return;
  const match=sessions.data?.items.find(item=>item.key===requestedSession);
  if(match)setSelected({...match,target});
 },[requestedSession,sessions.data,selected,open,target]);
 const liveSession=connection.type==='openclaw'&&available&&connection.capabilities.history&&selected?.target===target?selected:null;
 // One read-only Gateway observer per open view. Message events append immediately; run end, gap or reset re-read the bounded history.
 useEffect(()=>{
  setTail([]);setPreview(null);
  if(!liveSession){setLive({state:'off',message:''});return;}
  let disposed=false;setLive({state:'connecting',message:''});
  const refresh=()=>{window.clearTimeout(refreshTimer.current);refreshTimer.current=window.setTimeout(()=>{if(!disposed)void history.refetch().then(result=>{if(!disposed&&result.isSuccess)setTail([]);});},400);};
  const source=new EventSource(pathOf(connection.id)+'/sessions/'+encodeURIComponent(liveSession.key)+'/events?'+new URLSearchParams({sessionId:liveSession.id}));
  const data=(event:Event):Record<string,unknown>=>{try{const value:unknown=JSON.parse((event as MessageEvent<string>).data);return value&&typeof value==='object'?value as Record<string,unknown>:{};}catch{return {};}};
  const stop=(next:LiveView)=>{source.close();if(!disposed){setLive(next);setPreview(null);}};
  source.addEventListener('ready',()=>{setLive({state:'live',message:''});refresh();});
  source.addEventListener('transcript',event=>{const value=data(event);if(typeof value.id!=='string'||typeof value.text!=='string')return;const item:HistoryItem={id:value.id,role:typeof value.role==='string'?value.role:'',text:value.text,timestamp:typeof value.timestamp==='string'||typeof value.timestamp==='number'?value.timestamp:null};setTail(current=>current.some(entry=>entry.id===item.id)?current:[...current,item].slice(-100));if(item.role==='assistant')setPreview(null);});
  source.addEventListener('delta',event=>{const value=data(event);if(typeof value.text==='string')setPreview({runId:typeof value.runId==='string'?value.runId:'',text:value.text});});
  source.addEventListener('run',()=>{setPreview(null);refresh();});
  source.addEventListener('refresh',refresh);
  source.addEventListener('replaced',()=>stop({state:'replaced',message:'같은 키의 원본 세션이 교체되었습니다. 목록에서 현재 세션을 다시 선택하세요.'}));
  source.addEventListener('closed',event=>{const reason=data(event).reason;stop({state:'off',message:reason==='owner'?'소유자 세션을 다시 확인하지 못해 실시간 보기를 닫았습니다.':reason==='gateway'?'Gateway 연결이 끊겨 실시간 보기를 닫았습니다.':'실시간 보기가 종료되었습니다.'});});
  source.addEventListener('unavailable',event=>{const message=data(event).message;stop({state:'unavailable',message:typeof message==='string'?message:'실시간 보기를 사용할 수 없습니다.'});});
  source.onerror=()=>{if(disposed)return;if(source.readyState===EventSource.CLOSED)stop({state:'unavailable',message:'실시간 연결을 열지 못했습니다. 로그인과 연결 상태를 확인하세요.'});else setLive({state:'connecting',message:'연결이 끊겨 다시 연결하는 중입니다.'});};
  return()=>{disposed=true;window.clearTimeout(refreshTimer.current);source.close();};
 },[liveSession?.key,liveSession?.id,connection.id,liveAttempt]);
 async function createSession(event:FormEvent){
  event.preventDefault();if(creating||!connection.capabilities.create)return;setCreating(true);setCreateNotice('');const title=newTitle.trim();
  try{
   const created=await externalRequest(connection.id,()=>api<CreatedSession>(pathOf(connection.id)+'/sessions',{idempotencyKey:crypto.randomUUID(),...title?{title}:{}}),()=>mounted.current);
   setNewTitle('');setCreateNotice('새 세션을 만들었습니다. 모델 입력은 보내지 않았습니다.');setOffset(0);await cache.invalidateQueries({queryKey:['external-agent-sessions',connection.id]});
   setSelected({id:created.id,key:created.key,title:title||created.key,source:null,status:null,updatedAt:null,canMessage:connection.capabilities.message,target});setDraft('');
  }catch(reason){setCreateNotice((reason instanceof ApiError&&reason.status>=400&&reason.status<500?'세션을 만들지 못했습니다: ':'생성 여부를 확인하지 못했습니다. 세션 목록을 새로 조회해 확인한 뒤에만 다시 만드세요: ')+messageOf(reason));void cache.invalidateQueries({queryKey:connectionKey});}
  finally{setCreating(false);}
 }
 async function send(pending:Submission) {
  if(sending.current||!connection.enabled||pending.target!==target)return;sending.current=true;setError('');setSubmission({...pending,state:'sending'});
  try{
   const receipt=await externalRequest(connection.id,()=>api<Receipt>(pathOf(connection.id)+'/sessions/message',{session:pending.session,...(pending.sessionId?{sessionId:pending.sessionId}:{}),message:pending.message,idempotencyKey:pending.idempotencyKey}),()=>mounted.current);
   setSubmission({...pending,state:'accepted',receipt});setDraft('');
  }catch(reason){
   const rejected=pending.state!=='uncertain'&&reason instanceof ApiError&&reason.status>=400&&reason.status<500;
   setSubmission(rejected?null:{...pending,state:'uncertain'});setError(messageOf(reason));void cache.invalidateQueries({queryKey:connectionKey});
  }
  finally{sending.current=false;}
 }
 function submit(event:FormEvent) {
  event.preventDefault();if(!selected?.canMessage||!connection.capabilities.message||!draft.trim()||submission||sending.current)return;
  void send({session:selected.key,...(connection.type==='openclaw'?{sessionId:selected.id}:{}),title:selected.title,target,message:draft,idempotencyKey:crypto.randomUUID(),state:'sending'});
 }
 const selectedCurrent=sessions.data?.items.find(item=>item.key===selected?.key&&item.id===selected?.id);
 const replaced=Boolean(selected&&sessions.data?.items.some(item=>item.key===selected.key&&item.id!==selected.id));
 const writable=!replaced&&(selectedCurrent?.canMessage??selected?.canMessage??false);
 const retrySession=sessions.data?.items.find(item=>item.key===submission?.session);
 const retryReplaced=Boolean(submission?.sessionId&&retrySession&&retrySession.id!==submission.sessionId);
 return <div className="external-sessions">
  {!connection.enabled?<p className="muted">연결 후 기존 세션과 대화 이력을 조회할 수 있습니다. 연결 해제는 원격 작업 중지가 아닙니다.</p>:!connection.capabilities.sessions?<p className="muted">이 서버는 세션 목록 기능을 제공하지 않습니다. 새 세션을 자동 생성하지 않습니다.</p>:<div className="external-session-column">
   <div className="external-section-heading"><h3>기존 세션</h3><button type="button" className="secondary" disabled={sessions.isFetching} onClick={()=>void sessions.refetch()}>세션 목록 새로 조회</button></div>
   {sessions.error&&<p className="error" role="alert">세션 조회 실패: {messageOf(sessions.error)} {sessions.data&&'아래 목록은 마지막 조회 결과입니다.'}</p>}
   {sessions.isPending?<p role="status">세션 조회 중…</p>:sessions.data&&!sessions.data.items.length?<p className="muted">이 범위에 조회 가능한 기존 세션이 없습니다.</p>:<ul className="external-session-list">{sessions.data?.items.map(session=><li key={session.key+':'+session.id}><button type="button" className="secondary" aria-pressed={selected?.key===session.key&&selected?.id===session.id} onClick={()=>{setSelected({...session,target});setDraft('');}}><strong>{session.title||session.id}</strong><span>{session.source??'출처 미제공'} · {session.status??'상태 미제공'} · {session.canMessage?'입력 지원':'읽기 전용'}</span><small>{dateLabel(session.updatedAt)}</small><code>{session.key}</code></button></li>)}</ul>}
   <div className="external-actions"><button type="button" className="secondary" disabled={offset===0||sessions.isFetching} onClick={()=>setOffset(value=>Math.max(0,value-50))}>이전 50개</button><span>{offset/50+1}페이지 · {sessions.data?.items.length??0}개</span><button type="button" className="secondary" disabled={!sessions.data?.hasMore||sessions.isFetching} onClick={()=>setOffset(value=>value+50)}>다음 50개</button></div>
   {connection.capabilities.create&&<form className="external-create-session" onSubmit={event=>void createSession(event)}><label>새 세션 제목 (선택)<input maxLength={200} value={newTitle} disabled={creating} onChange={event=>setNewTitle(event.target.value)}/></label><button type="submit" disabled={creating}>{creating?'만드는 중…':'새 세션 만들기'}</button><p className="muted">Gateway의 공식 sessions.create로 빈 세션만 만듭니다. 메시지나 모델 입력은 보내지 않으며, 결과가 불확실하면 자동으로 다시 만들지 않습니다.</p>{createNotice&&<p role="status">{createNotice}</p>}</form>}
  </div>}

  {selected&&selected.target===target&&<section className="external-history" aria-label="선택한 원본 세션">
   <h3>{selected.title||selected.id}</h3><p>원본 세션 키 <code>{selected.key}</code> · 세션 ID <code>{selected.id}</code></p>
   <p><Link to={'/external-agents?'+new URLSearchParams({connection:connection.id,session:selected.key})}>이 서버의 세션 링크 열기</Link></p>
   {replaced&&<p role="alert" className="error">같은 키의 원본 세션이 교체되었습니다. 기존 선택에 메시지를 보내지 않습니다. 목록에서 현재 세션을 직접 다시 선택하세요.</p>}
   {!connection.capabilities.history?<p className="muted">이 서버는 대화 이력 조회를 지원하지 않습니다.</p>:!connection.enabled?<p className="muted">연결 해제됨 · 아래 이력은 마지막 조회 결과입니다.</p>:<button className="secondary" type="button" disabled={history.isFetching} onClick={()=>void history.refetch()}>대화 이력 새로 조회</button>}
   {connection.type==='openclaw'?connection.enabled&&connection.capabilities.history&&<p className="external-live" role="status" data-live={live.state}>실시간 보기: <strong>{liveLabel[live.state]}</strong>{live.message&&<> · {live.message}</>}{(live.state==='off'||live.state==='unavailable')&&<button type="button" className="secondary" onClick={()=>setLiveAttempt(value=>value+1)}>실시간 다시 연결</button>}</p>:<p className="muted">Hermes API는 세션 실시간 이벤트를 제공하지 않습니다. 메시지를 보내면 실행 상태와 함께 기록을 주기적으로 다시 읽습니다.</p>}
   {history.error&&<p className="error" role="alert">이력 조회 실패: {messageOf(history.error)} · 이전 관측값은 최신 상태가 아닙니다.</p>}
   {connection.capabilities.history&&connection.enabled&&history.isPending&&<p role="status">대화 이력 조회 중…</p>}
   {history.data&&<>{history.data.truncated&&<p className="muted">서버가 반환한 최대 100개 메시지입니다. 전체 이력이 아닐 수 있습니다.</p>}{history.data.items.length||tail.length?<ol className="external-messages">{history.data.items.map((item,index)=><li key={item.id+':'+index}><div><strong>{item.role}</strong> <time>{dateLabel(item.timestamp)}</time></div><p>{item.text}</p></li>)}{tail.filter(item=>!history.data.items.some(entry=>entry.id===item.id)).map(item=><li key={'live:'+item.id} data-live="true"><div><strong>{item.role}</strong> <small>실시간 수신</small> <time>{dateLabel(item.timestamp)}</time></div><p>{item.text}</p></li>)}</ol>:<p className="muted">조회된 메시지가 없습니다.</p>}</>}
   {preview&&<div className="external-live-preview" aria-live="polite"><strong>응답 생성 중…</strong><p>{preview.text}</p></div>}
   {!connection.capabilities.message||!writable?<p className="muted">{connection.type==='hermes'?'읽기 전용 세션입니다. Hermes API 서버는 자신이 만든 API 세션(api_server)에서만 실행을 이어 받습니다. CLI·TUI·메신저 세션은 해당 프로세스가 소유하며 공식 API로 이어쓰기를 제공하지 않으므로 AgentOS는 읽기만 합니다.':'읽기 전용입니다. 이 연결에 Gateway 쓰기 권한(operator.write)이 없거나 선택한 세션이 교체되었습니다.'}</p>:<form className="external-message-form" onSubmit={submit}><label>이 원본 세션에 보낼 메시지<textarea rows={4} required maxLength={32000} value={draft} disabled={!connection.enabled||Boolean(submission)} onChange={event=>setDraft(event.target.value)}/></label><p className="muted">소유자 전용 작업입니다. 이 입력은 외부 에이전트의 도구 실행과 모델 사용량 과금을 유발할 수 있습니다. 버튼을 누를 때만 전송합니다.</p><button type="submit" disabled={!connection.enabled||Boolean(submission)||!draft.trim()}>이 세션에 메시지 전송</button></form>}
   {error&&!submission&&<p role="alert" className="error">{error} · 외부 실행에 전송되지 않았습니다. 내용을 확인한 뒤 직접 다시 제출하세요.</p>}
  </section>}
  {submission&&<section className="external-submission" aria-label="외부 메시지 전송 상태"><h3>전송 대상: {submission.title||submission.session}</h3><p>변경되지 않는 원본 키 <code>{submission.session}</code>{submission.sessionId&&<> · 세션 ID <code>{submission.sessionId}</code></>}</p><p>요청 UUID <code>{submission.idempotencyKey}</code></p>
   {submission.target!==target&&<p role="alert" className="error">서버 주소 또는 종류가 변경되었습니다. 이전 요청을 다른 서버로 재전송하거나 실행 상태를 조회하지 않습니다. 원래 서버의 이력을 직접 확인하세요.</p>}
   {submission.state==='sending'&&<p role="status">전송 응답을 기다립니다. 다른 세션으로 바꾸어도 전송 대상은 변경되지 않습니다.</p>}
   {submission.state==='uncertain'&&<><p role="alert" className="error">{error} · 수락 여부를 확인하지 못했습니다. 새 요청으로 보내지 않습니다.</p><details><summary>재시도할 원래 메시지</summary><p className="external-plain-message">{submission.message}</p></details><p>아래 재시도는 정확히 같은 원본 세션 키·세션 ID·메시지·UUID를 재사용합니다. 새로고침하거나 창을 닫으면 이 브라우저의 미확정 요청은 보존되지 않으므로, 원격 이력을 먼저 확인하세요.</p><div className="external-actions"><button type="button" disabled={!connection.enabled||!connection.capabilities.message||submission.target!==target||retrySession?.canMessage===false||retryReplaced} onClick={()=>void send(submission)}>같은 요청으로 명시적 재시도</button><button type="button" className="secondary" onClick={()=>{setSubmission(null);setDraft('');setError('');}}>원격 이력 확인 후 닫기</button></div><p className="muted">닫기는 브라우저의 전송 기록만 비웁니다. 원격 실행을 취소하거나 완료를 확인하지 않습니다.</p></>}
   {submission.state==='accepted'&&submission.receipt&&<>{submission.target===target?<RunObservation connection={connection} receipt={submission.receipt} onRefreshHistory={()=>void history.refetch()}/>:<p>원래 서버가 입력을 수락했습니다. 완료는 확인되지 않았습니다. 실행 ID <code>{submission.receipt.runId}</code> · {submission.receipt.status}</p>}<button type="button" className="secondary" onClick={()=>setSubmission(null)}>수락 결과 확인 · 다음 입력 작성</button></>}
  </section>}
 </div>;
}

function ConnectionPanel({connection,onEdit,requestedSession,requestedConnection}:{connection:Connection;onEdit:()=>void;requestedSession:string|null;requestedConnection:string|null}) {
 const cache=useQueryClient();const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [monitoring,setMonitoring]=useState(false),[detailsOpen,setDetailsOpen]=useState(requestedConnection===connection.id),[sessionsOpen,setSessionsOpen]=useState(requestedConnection===connection.id),[removing,setRemoving]=useState(false);
 const [removeConfirm,setRemoveConfirm]=useState('');
 useEffect(()=>{if(requestedConnection===connection.id){setDetailsOpen(true);setSessionsOpen(true);}},[requestedConnection,requestedSession,connection.id]);
 const [ending,setEnding]=useState(false);const lifecycle=useRef(false);
 const locked=useRef(false),mounted=useRef(true),generation=useRef(0);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 useEffect(()=>{if(connection.health==='unavailable'||connection.health==='disconnected')setMonitoring(false);},[connection.health]);
 function store(value:Connection){cache.setQueryData<{items:Connection[]}>(connectionKey,current=>current?{items:current.items.map(item=>item.id===value.id?value:item)}:current);}
 async function action(kind:'connect'|'check'|'disconnect'|'remove') {
  if(lifecycle.current||(locked.current&&kind!=='disconnect'&&kind!=='remove'))return;
  if(kind==='disconnect'||kind==='remove'){generation.current++;lifecycle.current=true;setEnding(true);setMonitoring(false);}
  const requestedGeneration=generation.current;
  locked.current=true;setBusy(true);setError('');setNotice('');
  try{
   if(kind==='remove'){if(removeConfirm!==connection.name)return;await api(pathOf(connection.id),{confirm:removeConfirm},'DELETE');await cache.invalidateQueries({queryKey:connectionKey});return;}
   const result=await (kind==='disconnect'?api<Connection>(pathOf(connection.id)+'/disconnect',{}):externalRequest(connection.id,()=>api<Connection>(pathOf(connection.id)+'/'+kind,{}),()=>requestedGeneration===generation.current&&mounted.current));
   if(requestedGeneration!==generation.current)return;store(result);
   if(mounted.current){setMonitoring(result.enabled&&result.health!=='unavailable'&&result.health!=='disconnected'&&(kind==='connect'||monitoring));setNotice(kind==='connect'?'서버 연결을 점검했습니다. 모델 추론을 실행하지 않았습니다.':kind==='disconnect'?'등록된 연결만 해제했습니다. 원격 세션과 작업은 중지하지 않았습니다.':'서버 상태를 점검했습니다.');}
  }catch(reason){if(mounted.current&&requestedGeneration===generation.current){setError(messageOf(reason));setMonitoring(false);}await cache.invalidateQueries({queryKey:connectionKey});}
  finally{if(requestedGeneration===generation.current){locked.current=false;if(kind==='disconnect'||kind==='remove'){lifecycle.current=false;if(mounted.current)setEnding(false);}if(mounted.current)setBusy(false);}}
 }
 useEffect(()=>{
  if(!monitoring||!connection.enabled)return;
  let stopped=false;let timer:number;
  async function check(){
   if(stopped)return;
   if(locked.current){timer=window.setTimeout(()=>void check(),10000);return;}
   locked.current=true;
   try{const result=await externalRequest(connection.id,()=>api<Connection>(pathOf(connection.id)+'/check',{}),()=>!stopped);if(!stopped){store(result);setError('');if(!result.enabled||result.health==='unavailable'||result.health==='disconnected'){setMonitoring(false);return;}}}
   catch(reason){
    if(!stopped&&reason instanceof ApiError&&reason.status===409&&reason.code==='revision_conflict'){timer=window.setTimeout(()=>void check(),10000);return;}
    if(!stopped){setError(messageOf(reason));setMonitoring(false);await cache.invalidateQueries({queryKey:connectionKey});}return;
   }
   finally{locked.current=false;}
   if(!stopped)timer=window.setTimeout(()=>void check(),10000);
  }
  timer=window.setTimeout(()=>void check(),10000);
  return()=>{stopped=true;clearTimeout(timer);};
 },[monitoring,connection.enabled,connection.id,cache]);
 return <article className="external-connection">
  <header className="external-section-heading"><div><h2>{connection.name} <span className="agent-level" data-level={connection.level}>{connection.level==='local'?'로컬':'외부'}</span></h2><p>{connection.type==='openclaw'?'OpenClaw Gateway':'Hermes API Server'} · <strong>{healthLabel[connection.health]}</strong>{connection.managedRuntime?' · AgentOS 설치·관리':''}</p></div>{connection.managedRuntime?<span className="muted">AgentOS가 설치·관리하던 연결</span>:<button type="button" className="secondary" disabled={busy} onClick={onEdit}>주소·토큰 수정</button>}</header>
  <p><code>{connection.endpoint}</code></p><p className="muted">토큰 {connection.credentialConfigured?'저장됨 (읽기 불가)':'미설정'} · 마지막 서버 점검 <time>{dateLabel(connection.checkedAt)}</time>{error?' · 최신 상태 확인 실패 (마지막 관측값)':''}</p>
  {connection.error&&<p role="alert" className="error">서버 점검: {connection.error}</p>}{error&&<p role="alert" className="error">{error} · 자동 점검을 중지했습니다. 명시적으로 다시 점검하세요.</p>}{notice&&<p role="status">{notice}</p>}
  <div className="external-actions"><button type="button" disabled={busy||ending||!connection.credentialConfigured} onClick={()=>void action('connect')}>{connection.enabled?'다시 연결·점검':'명시적으로 연결'}</button><button type="button" className="secondary" disabled={busy||ending||!connection.enabled} onClick={()=>void action('check')}>지금 상태 점검</button><button type="button" className="secondary" disabled={ending||!connection.enabled} onClick={()=>void action('disconnect')}>연결 해제</button>{!connection.managedRuntime&&<button type="button" className="secondary" disabled={ending} onClick={()=>setRemoving(value=>!value)}>등록 제거…</button>}</div>
  {removing&&!connection.managedRuntime&&<div className="external-removal"><p><strong>{connection.name}</strong> 등록과 저장된 토큰·도구 권한을 제거하고 할당된 게스트 권한과 진행 효과를 회수합니다. 호스트 daemon·OpenClaw 설정·원본 세션·대화는 변경하거나 중지하지 않습니다. 연결 해제만으로는 등록이 제거되지 않습니다.</p><label>등록 이름을 정확히 입력하세요<input value={removeConfirm} onChange={event=>setRemoveConfirm(event.target.value)} autoComplete="off" spellCheck={false} disabled={ending}/></label><div className="external-actions"><button type="button" disabled={ending||removeConfirm!==connection.name} onClick={()=>void action('remove')}>{connection.name} 등록 제거</button><button type="button" className="secondary" disabled={ending} onClick={()=>{setRemoving(false);setRemoveConfirm('');}}>유지</button></div></div>}
  <details className="agent-fold" open={detailsOpen} onToggle={event=>setDetailsOpen(event.currentTarget.open)}><summary>운영 상태 · 세션 자세히</summary>
   <h3>운영 상태</h3><label className="external-check"><input type="checkbox" checked={monitoring&&connection.enabled} disabled={!connection.enabled||busy} onChange={event=>setMonitoring(event.target.checked)}/>10초마다 서버 상태 점검{monitoring&&connection.enabled?' 중':' (중지됨)'}</label>
   {connection.monitor&&(connection.health!=='ready'||error)&&<p className="muted">아래 요약은 이전 관측값을 포함할 수 있습니다. 현재 정상 연결이나 최신 표본으로 해석하지 마세요.</p>}
   <SafeMonitor monitor={connection.monitor}/>
   <dl className="external-facts"><div><dt>세션 목록</dt><dd>{connection.capabilities.sessions?'지원':'사용 불가'}</dd></div><div><dt>대화 이력</dt><dd>{connection.capabilities.history?'지원':'사용 불가'}</dd></div><div><dt>메시지 입력</dt><dd>{connection.capabilities.message?'지원 세션만 가능':'읽기 전용 / 사용 불가'}</dd></div></dl>
   <details open={sessionsOpen} onToggle={event=>setSessionsOpen(event.currentTarget.open)}><summary>기존 세션 · 대화 이력 · 명시적 입력</summary>
    <SessionBrowser connection={connection} open={detailsOpen&&sessionsOpen} requestedSession={requestedConnection===connection.id?requestedSession:null}/>
   </details>
  </details>
 </article>;
}

interface Proposal {id:string;actor:{kind:string;id:string};kind:'local-openclaw'|'registered'|'ssh-host';type:ConnectionType;endpoint:string;name:string;fingerprint:string;reason:string|null;state:string;createdAt:string;expiresAt:string;resolvedAt:string|null;connectionId:string|null;error:string|null}
const proposalSource:Record<Proposal['kind'],string>={'local-openclaw':'이 호스트의 기존 OpenClaw 설정','registered':'등록되어 있지만 연결 해제된 에이전트','ssh-host':'승인된 SSH 서버의 기본 Gateway 포트 · 새 원격 에이전트'};
// Under the ['external-agents'] prefix the notification center invalidates on remote.connection_proposed/resolved events.
const proposalKey=['external-agents','proposals'];
/** Agent-proposed connections: exact server-derived endpoint and fingerprint; approval runs the normal owner connect path, never automatically. */
function AgentProposals(){
 const cache=useQueryClient();
 const proposals=useQuery({queryKey:proposalKey,queryFn:()=>api<{pending:Proposal[];recent:Proposal[]}>(root+'/proposals'),...queryOptions,refetchInterval:15000});
 const [busy,setBusy]=useState<string|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState('');const lock=useRef(false);
 const [tokens,setTokens]=useState<Record<string,string>>({}),[insecure,setInsecure]=useState<Record<string,boolean>>({});
 async function decide(proposal:Proposal,decision:'approve'|'reject'){
  if(lock.current)return;lock.current=true;setBusy(proposal.id);setError('');setNotice('');
  // Only a new remote agent needs a credential, and it comes from the owner here, never from the proposing agent.
  const credentials=decision==='approve'&&proposal.kind==='ssh-host'?{token:tokens[proposal.id]??'',allowInsecureLan:insecure[proposal.id]??false}:{};
  setTokens(previous=>({...previous,[proposal.id]:''}));
  try{const result=await api<{state:string;connection?:Connection}>(root+'/proposals/'+encodeURIComponent(proposal.id),{decision,fingerprint:proposal.fingerprint,...credentials});setNotice(result.state==='approved'?(result.connection?.health==='ready'?'연결을 승인하고 인증·상태를 확인했습니다.':'연결을 승인했지만 인증 또는 상태를 확인하지 못했습니다. 연결 카드에서 확인하세요.'):'제안을 거절했습니다. 연결하지 않았습니다.');}
  catch(reason){setError(messageOf(reason));}
  finally{await Promise.all([cache.invalidateQueries({queryKey:proposalKey}),cache.invalidateQueries({queryKey:connectionKey})]);lock.current=false;setBusy(null);}
 }
 const pending=proposals.data?.pending??[];
 if(!pending.length&&!proposals.error&&!error&&!notice)return null;
 return <section className="external-existing" aria-labelledby="agent-proposals-heading">
  <h2 id="agent-proposals-heading">에이전트가 제안한 연결 {pending.length}개</h2>
  <p className="muted">메인 에이전트가 서버가 찾은 후보 중 하나를 골라 제안했습니다. 주소·토큰은 에이전트가 정하지 않습니다. 승인하면 표시된 주소로만 연결하며, 제안 이후 대상이 바뀌면 승인이 거부됩니다.</p>
  {proposals.error&&<p className="error" role="alert">제안 목록을 불러오지 못했습니다: {messageOf(proposals.error)}</p>}
  {error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  <ul className="agent-mini-list">{pending.map(proposal=><li key={proposal.id}>
   <strong>{proposal.name}</strong><span>{proposal.type==='openclaw'?'OpenClaw Gateway':'Hermes API Server'} · {proposalSource[proposal.kind]}</span>
   <code>{proposal.endpoint}</code><small>지문 <code>{proposal.fingerprint}</code> · 만료 <time>{new Date(proposal.expiresAt).toLocaleString('ko-KR')}</time></small>
   {proposal.reason&&<small>제안 이유(에이전트 작성, 신뢰하지 않음): {proposal.reason}</small>}
   {proposal.kind==='ssh-host'&&<span className="external-fields"><label>이 Gateway의 접근 토큰 (소유자 입력, 저장 후 표시 안 함)<input type="password" autoComplete="new-password" spellCheck={false} maxLength={4096} value={tokens[proposal.id]??''} disabled={busy!==null} onChange={event=>{const value=event.target.value;setTokens(previous=>({...previous,[proposal.id]:value}));}}/></label>{proposal.endpoint.startsWith('ws://')&&<label className="external-check"><input type="checkbox" checked={insecure[proposal.id]??false} disabled={busy!==null} onChange={event=>{const value=event.target.checked;setInsecure(previous=>({...previous,[proposal.id]:value}));}}/>비암호화 사설 LAN 연결 허용 (토큰과 대화가 암호화되지 않음)</label>}</span>}
   <span className="external-actions"><button type="button" disabled={busy!==null||proposal.kind==='ssh-host'&&!(tokens[proposal.id]??'')} onClick={()=>void decide(proposal,'approve')}>{busy===proposal.id?'처리 중…':'이 주소로 연결 승인'}</button><button type="button" className="secondary" disabled={busy!==null} onClick={()=>void decide(proposal,'reject')}>거절</button></span>
  </li>)}</ul>
 </section>;
}

/** Older direct-address registrations, listed under the remote agents tab. Adding new ones is not offered: remote agents live on SSH servers now. */
export function LegacyConnections(){
 const [params]=useSearchParams(),requestedSession=params.get('session'),requestedConnection=params.get('connection');
 const connections=useQuery({queryKey:connectionKey,queryFn:()=>api<{items:Connection[]}>(root),...queryOptions});
 const [editing,setEditing]=useState<Connection|null>(null);
 const items=connections.data?.items??[];
 return <section className="remote-legacy" aria-labelledby="remote-legacy-heading">
  <AgentProposals/>
  <h3 id="remote-legacy-heading">직접 주소 연결 (구형) {items.length}개</h3>
  <p className="muted">Gateway·API 주소와 토큰으로 등록했던 연결입니다. 그대로 점검·세션 조회·메시지 전송을 쓸 수 있습니다. 새 원격 에이전트는 SSH 서버에 설치하거나 감지해서 만듭니다(설치·관리·명령을 SSH로만 하고 포트를 열지 않음).</p>
  {connections.error&&<p className="error" role="alert">등록 목록 조회 실패: {messageOf(connections.error)}</p>}
  {editing&&<ConnectionForm key={editing.id} connection={editing} onClose={()=>setEditing(null)} onSaved={()=>undefined}/>}
  {connections.isPending?<p role="status">구형 연결 확인 중…</p>:!items.length?<p className="muted">구형 연결이 없습니다.</p>:items.map(connection=><ConnectionPanel key={connection.id} connection={connection} requestedSession={requestedSession} requestedConnection={requestedConnection} onEdit={()=>setEditing(connection)}/>)}
 </section>;
}
/** How many older registrations exist (the remote agents tab hides the legacy fold when there are none). */
export function useLegacyCount(){const connections=useQuery({queryKey:connectionKey,queryFn:()=>api<{items:Connection[]}>(root),...queryOptions});return connections.data?.items.length??0;}
