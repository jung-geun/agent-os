import {createContext,useCallback,useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import {useQuery,useQueryClient,type QueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import {api,ApiError} from './api.ts';
import {useOwnerEventFeed,type FeedState} from './notification-center.tsx';
import type {CenterNotification,NotificationTone} from './notification-center.ts';
import {StandaloneActivityAction,StandaloneActivityPhase,StandaloneActivityTool} from '@agent-os/contracts/standalone-activity';
import {settlesObservation,statusErrorText,statusQueryRetry,statusRetryLimits} from './standalone-control-model.ts';

const kinds=['open-app','focus','close','minimize','maximize','restore','move-resize','navigate','show-desktop','pin','unpin'] as const;
// Tool, action and phase come from the contract Control records with: an unknown value would make the whole status snapshot unreadable.
export const Activity=z.object({activityId:z.string().min(1).max(128),connectionId:z.string().min(1).max(128),tool:StandaloneActivityTool,action:StandaloneActivityAction,kind:z.enum(kinds).optional(),phase:StandaloneActivityPhase,at:z.iso.datetime()});
export type Activity=z.infer<typeof Activity>;
const LastActivity=z.object({id:z.string().max(128),tool:Activity.shape.tool,action:Activity.shape.action,kind:Activity.shape.kind,phase:Activity.shape.phase,startedAt:z.iso.datetime(),finishedAt:z.iso.datetime().optional()});
export const Snapshot=z.object({reportedAt:z.iso.datetime(),eventCursor:z.string().regex(/^\d+$/),items:z.array(z.object({id:z.string().max(128),label:z.string().max(200),status:z.enum(['unseen','online','stale']),lastSeenAt:z.iso.datetime().nullable(),lastActivityAt:z.iso.datetime().nullable(),lastActivity:LastActivity.nullable()})).max(100)});
export type Snapshot=z.infer<typeof Snapshot>;
const commandLabels:Record<typeof kinds[number],string>={'open-app':'앱 열기',focus:'창 활성화',close:'창 닫기',minimize:'창 최소화',maximize:'창 최대화',restore:'창 복원','move-resize':'창 위치·크기 변경',navigate:'앱 화면 이동','show-desktop':'바탕화면 보기',pin:'Dock에 고정',unpin:'Dock 고정 해제'};
export const phaseLabels:Record<Activity['phase'],string>={started:'시작됨',progress:'진행 중',completed:'완료',dispatched:'입력 전달 확인',applied:'적용됨',rejected:'거절됨',expired:'기한 만료 · 적용 미확인',uncertain:'결과 미확인',failed:'실패',cancelled:'취소됨'};
const browserLabels:Partial<Record<Activity['action'],string>>={status:'브라우저 상태 조회',tabs:'브라우저 탭 조회',open:'새 페이지 열기',goto:'주소 이동',back:'뒤로 가기',forward:'앞으로 가기',reload:'새로고침',snapshot:'페이지 내용 읽기',screenshot:'브라우저 화면 캡처',click:'페이지 클릭',type:'페이지에 입력',key:'키 입력',scroll:'페이지 스크롤',activate:'탭 전환',close:'탭 닫기'};
export function summary(activity:Pick<Activity,'tool'|'action'|'kind'>){
 if(activity.tool==='agent_os_browser')return browserLabels[activity.action]??'AgentOS 브라우저 조작';
 if(activity.tool==='agent_os_resources')return '시스템 리소스 조회';
 if(activity.tool==='agent_os_macos_vm')return activity.action==='provision'?'게스트 컴퓨터 준비':activity.action==='exec'?'게스트 컴퓨터 명령':activity.action==='input'?'게스트 컴퓨터 입력':activity.action==='screenshot'?'게스트 컴퓨터 화면 캡처':activity.action==='start'?'게스트 컴퓨터 시작':activity.action==='stop'?'게스트 컴퓨터 종료':activity.action==='restart'?'게스트 컴퓨터 재시작':'승인된 게스트 컴퓨터 조회';
 if(activity.tool==='agent_os_subagents')return activity.action==='spawn'?'서브 에이전트 생성':activity.action==='relaunch'?'번들로 서브 에이전트 재실행':activity.action==='bundle'?'서브 에이전트 번들화':activity.action==='cancel'?'서브 에이전트 작업 취소':activity.action==='close'?'서브 에이전트 세션 닫기':activity.action==='wait'?'서브 에이전트 결과 대기':'서브 에이전트 조회';
 if(activity.tool==='agent_os_source')return activity.action==='develop'?'AgentOS 소스 개발 서브 에이전트 시작':activity.action==='propose_patch'?'AgentOS 소스 패치 제안':activity.action==='patches'?'AgentOS 소스 패치 조회':'AgentOS 소스 개발 상태 조회';
 if(activity.tool==='agent_os_remote')return activity.action==='ssh_exec'?'SSH 명령 요청':activity.action==='ssh_hosts'?'SSH 서버 목록 조회':activity.action==='propose_connection'?'원격 연결 제안':'원격 연결 후보 조회';
 if(activity.tool==='agent_os_memory')return activity.action==='link'?'메모리 페이지 연결':activity.action==='unlink'?'메모리 연결 회수':activity.action==='promote'?'메모리 제안 반영':activity.action==='reject'?'메모리 제안 거절':'메인 메모리 조회';
 if(activity.tool==='agent_os_screen'){
  switch(activity.action){case 'screenshot':return 'AgentOS 화면 캡처';case 'move':return '포인터 이동';case 'click':return '화면 클릭';case 'double-click':return '화면 두 번 클릭';case 'drag':return '화면 드래그';case 'type':return '문자 입력';case 'key':return '키 입력';case 'scroll':return '화면 스크롤';case 'batch':return '화면 연속 동작';default:return 'AgentOS 화면 조작';}
 }
 return activity.action==='state'?'바탕화면 상태 조회':activity.kind?commandLabels[activity.kind]:'바탕화면 제어';
}
function sourceLabel(value:string){return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,80)||'등록된 연결';}
function time(value:string|null){return value?new Date(value).toLocaleString('ko-KR'):'아직 없음';}
function unauthorized(error:unknown){return error instanceof ApiError&&[401,403].includes(error.status);}
const queryKey=['standalone-control'];
const readStatus=async()=>Snapshot.parse(await api<unknown>('/api/standalone-control'));
/** The server's current owner event cursor: the notification center seeds its single owner stream here so history is never a popup. */
export async function readStandaloneCursor(cache:QueryClient){return (await cache.fetchQuery({queryKey,queryFn:readStatus,staleTime:0,...statusQueryRetry})).eventCursor;}
interface ControlState {data:Snapshot|undefined;error:unknown;feed:FeedState;active:number;uncertain:number;earlierUncertain:boolean}
const Context=createContext<ControlState>({data:undefined,error:null,feed:'connecting',active:0,uncertain:0,earlierUncertain:false});
export function useStandaloneControl(){return useContext(Context);}
const phaseTones:Record<Activity['phase'],NotificationTone>={started:'info',progress:'info',completed:'success',dispatched:'success',applied:'success',rejected:'warning',expired:'warning',uncertain:'warning',failed:'error',cancelled:'warning'};
/** One lifecycle entry per activity in the notification center; phase and uncertainty stay explicit. */
function activityNotification(activity:Activity,label:string|undefined):CenterNotification{
 return {id:'activity:'+activity.activityId,source:label?sourceLabel(label):'에이전트',title:summary(activity),body:phaseLabels[activity.phase],...activity.phase==='uncertain'?{note:'완료나 중단이 확인되지 않았습니다.'}:{},tone:phaseTones[activity.phase],at:activity.at,target:{app:'external-agents'}};
}
export function StandaloneControlProvider({enabled,children}:{enabled:boolean;children:ReactNode}){
 // A read that fails for a moment (generation switch, restart, network blink) is retried quietly before it reads as "확인 실패".
 const query=useQuery({queryKey,queryFn:readStatus,enabled,refetchInterval:query=>unauthorized(query.state.error)?false:5000,...statusQueryRetry});
 const {feed,subscribe,notify}=useOwnerEventFeed(),[counts,setCounts]=useState({active:0,uncertain:0,earlierUncertain:false});
 const observations=useRef(new Map<string,{seenAt:number;windowMs:number;uncertain:boolean}>()),seen=useRef(new Set<string>()),earlierUncertain=useRef(false),labels=useRef(query.data);labels.current=query.data;
 const publishCounts=useCallback(()=>{
  let active=0,uncertain=0;
  for(const observation of observations.current.values())if(observation.uncertain)uncertain++;else active++;
  setCounts(previous=>previous.active===active&&previous.uncertain===uncertain&&previous.earlierUncertain===earlierUncertain.current?previous:{active,uncertain,earlierUncertain:earlierUncertain.current});
 },[]);
 useEffect(()=>{
  if(!enabled||query.isError||!query.data)return;
  // A snapshot contains only each connection's latest activity, not a complete active set.
  for(const item of query.data.items){
   const activity=item.lastActivity;if(!activity)continue;
   const observation=observations.current.get(activity.id);if(!observation)continue;
   if(activity.phase==='uncertain')observation.uncertain=true;
   else if(activity.phase!=='started'&&activity.phase!=='progress')observations.current.delete(activity.id);
  }
  publishCounts();
 },[enabled,query.data,query.isError,publishCounts]);
 // A short reconnect replays the events it missed (notification-center replayCursor), so in-flight tools keep their state. Events
 // missed in a lasting outage are unknown: nothing in flight may read as completed, and the observation window still applies.
 useEffect(()=>{
  if(!enabled||feed!=='reconnecting')return;
  const timer=window.setTimeout(()=>{for(const observation of observations.current.values())observation.uncertain=true;publishCounts();},statusRetryLimits.feedGraceMs);
  return()=>window.clearTimeout(timer);
 },[enabled,feed,publishCounts]);
 useEffect(()=>{
  if(!enabled)return;
  const unsubscribe=subscribe((event,live)=>{
   if(event.type!=='standalone.control_activity')return;
   const result=Activity.safeParse(event.payload);if(!result.success)return;
   const activity=result.data,label=labels.current?.items.find(item=>item.id===activity.connectionId)?.label;
   // Replayed history is listed in the center without a toast and never becomes a live observation; a replayed end (missed during a
   // reconnect) still settles the observation it ends, and a replayed "uncertain" marks it.
   if(!live){
    notify(activityNotification(activity,label),false);
    const observation=observations.current.get(activity.activityId);
    if(observation){if(settlesObservation(activity.phase))observations.current.delete(activity.activityId);else if(activity.phase==='uncertain')observation.uncertain=true;publishCounts();}
    return;
   }
   const key=activity.activityId+':'+activity.phase;if(seen.current.has(key))return;
   seen.current.add(key);if(seen.current.size>512)seen.current.delete(seen.current.values().next().value!);
   const observation=observations.current.get(activity.activityId);
   if(activity.phase==='started'||activity.phase==='progress'||activity.phase==='uncertain'){
    if(!observation&&observations.current.size>=64){
     let discard=observations.current.keys().next().value!;
     for(const [id,value] of observations.current)if(value.uncertain){discard=id;break;}
     observations.current.delete(discard);earlierUncertain.current=true;
    }
    observations.current.set(activity.activityId,{seenAt:performance.now(),windowMs:activity.tool==='agent_os_macos_vm'||activity.tool==='agent_os_remote'||activity.tool==='agent_os_source'?135000:activity.tool==='agent_os_subagents'?80000:45000,uncertain:activity.phase==='uncertain'||!!observation?.uncertain});
   }else observations.current.delete(activity.activityId);
   publishCounts();notify(activityNotification(activity,label),true);
  });
  const expiry=window.setInterval(()=>{
   // No terminal receipt after the observation window is uncertainty, never completion.
   for(const observation of observations.current.values())if(performance.now()-observation.seenAt>observation.windowMs)observation.uncertain=true;
   publishCounts();
  },1000);
  return()=>{unsubscribe();window.clearInterval(expiry);observations.current.clear();earlierUncertain.current=false;};
 },[enabled,notify,publishCounts,subscribe]);
 const value={data:query.isError?undefined:query.data,error:query.error,feed,...counts};
 return <Context.Provider value={value}>{children}</Context.Provider>;
}
/** Live tool-activity line shown in the notification center while anything is in flight, unconfirmed or disconnected. */
export function StandaloneActivityStatus(){
 const {active,uncertain,earlierUncertain,feed}=useStandaloneControl();
 if(!active&&!uncertain&&!earlierUncertain&&feed!=='reconnecting')return null;
 return <p className="notification-activity" role="status"><span className="notification-activity-dot" aria-hidden="true"/>에이전트 · {active>0?'확인된 '+active+'개 도구 진행 중':''}{active>0&&uncertain>0?' · ':''}{uncertain>0?uncertain+'개 결과 미확인':''}{earlierUncertain?(active>0||uncertain>0?' · ':'')+'이전 활동 일부 결과 미확인':''}{feed!=='connected'?(active>0||uncertain>0||earlierUncertain?' · ':'')+'연결 확인 필요':''}</p>;
}
function StandaloneConnection({item,compact,disabled}:{item:Snapshot['items'][number];compact:boolean;disabled:boolean}){
 const cache=useQueryClient(),[removing,setRemoving]=useState(false),[confirm,setConfirm]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const lock=useRef(false);
 async function remove(){
  if(lock.current||disabled||confirm!==item.label)return;lock.current=true;setBusy(true);setError('');
  try{
   await api('/api/standalone-control/'+encodeURIComponent(item.id),{confirm},'DELETE');
   await Promise.all([cache.invalidateQueries({queryKey}),cache.invalidateQueries({queryKey:['external-agents']}),cache.invalidateQueries({queryKey:['external-agent-control',item.id]}),cache.invalidateQueries({queryKey:['vm-sandboxes']})]);
   setRemoving(false);setConfirm('');
  }catch(reason){setError(reason instanceof Error?reason.message:'제어 연결 기록을 제거하지 못했습니다. 다시 상태를 확인하세요.');}
  finally{lock.current=false;setBusy(false);}
 }
 return <li data-controller-status={item.status}><div><strong>{sourceLabel(item.label)}</strong><span>{item.status==='online'?'인증된 응답 확인됨':item.status==='unseen'?'아직 인증된 응답 없음':'최근 응답 없음'}</span></div><dl><div><dt>마지막 응답</dt><dd>{time(item.lastSeenAt)}</dd></div><div><dt>마지막 도구</dt><dd>{item.lastActivity?summary(item.lastActivity)+' · '+phaseLabels[item.lastActivity.phase]:'아직 없음'}{item.lastActivityAt&&<small>{time(item.lastActivityAt)}</small>}</dd></div></dl>
  {!compact&&<><button type="button" className="secondary" disabled={disabled||busy} onClick={()=>{setRemoving(value=>!value);setConfirm('');}}>제어 연결 기록 제거…</button>
   {removing&&<div className="external-removal"><p><strong>{item.label}</strong>의 AgentOS 토큰·도구 권한을 철회하고 할당된 게스트 권한과 진행 효과를 회수한 뒤 기록을 제거합니다. 응답이 오래되었다는 이유로 자동 제거하지 않습니다. 호스트 daemon은 제거·재시작하지 않으며 외부 OpenClaw 설정과 기존 활동 이력은 그대로 유지합니다. 위 서버 접속 등록은 별도입니다.</p><label>제어 연결 이름을 정확히 입력하세요<input value={confirm} disabled={disabled||busy} onChange={event=>setConfirm(event.target.value)} autoComplete="off" spellCheck={false}/></label><div className="external-actions"><button type="button" disabled={disabled||busy||confirm!==item.label} onClick={()=>void remove()}>{busy?'권한 회수 중…':item.label+' 제어 연결 제거'}</button><button type="button" className="secondary" disabled={busy} onClick={()=>{setRemoving(false);setConfirm('');}}>유지</button></div></div>}
   {error&&<p role="alert" className="error">{error}</p>}
  </>}
 </li>;
}
export function StandaloneStatus({compact=false,ids}:{compact?:boolean;ids?:readonly string[]}){
 const {data,error,feed}=useStandaloneControl();
 const items=ids?data?.items.filter(item=>ids.includes(item.id)):data?.items;
 return <section className={'standalone-status'+(compact?' is-compact':'')} aria-label="로컬 에이전트 제어 연결 상태">
  <h2>로컬 에이전트 · AgentOS 제어 연결</h2>
  {error?<p role="status">{statusErrorText(error)} 이전 응답을 현재 온라인 상태로 표시하지 않으며 변경은 잠깁니다.</p>:!items?<p role="status">등록된 연결의 실제 응답 확인 중…</p>:!items.length?<p>승인된 로컬 에이전트 제어 연결이 없습니다. AgentOS가 운영하는 호스트 에이전트 목록과는 별도입니다.</p>:<ul>{items.map(item=><StandaloneConnection key={item.id} item={item} compact={compact} disabled={!!error}/>)}</ul>}
  {!compact&&<p className="muted">소유자가 승인한 로컬(루프백) OpenClaw·Hermes 등이 AgentOS 도구를 사용하는 연결입니다. AgentOS UI/API에서는 외부(원격) 에이전트에 이 연결을 부여할 수 없습니다(호스트 CLI로 직접 발급한 연결은 별도입니다). 온라인은 최근 45초 이내 인증된 heartbeat 또는 도구 요청을 뜻하며, 해당 에이전트의 대화·모델·채널 준비를 보장하지 않습니다. 서버 접속 권한과 도구 접근 권한은 별도이며 저장소와 권한을 합치지 않습니다. 알림은 AgentOS 도구 활동만 표시합니다.</p>}
  {feed!=='connected'&&<p className="muted">활동 알림 {feed==='connecting'?'연결 중':'재연결 중'} · 이전 활동은 다시 알리지 않습니다.</p>}
 </section>;
}
