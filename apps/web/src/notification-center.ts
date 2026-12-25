import {z} from 'zod';
import type {WebAppId} from './web-desktop-context.tsx';

/**
 * Pure owner notification store. Events become a bounded, deduplicated list
 * with per-owner read/dismissed memory; toasts reference list entries or
 * pending approvals. Payload hygiene lives here: only typed safe fields are
 * ever turned into text, never run results, error bodies, host output,
 * tokens or approval inputs.
 */
export type NotificationTone='info'|'success'|'warning'|'error';
export interface CenterNotification {id:string;source:string;title:string;body:string;note?:string;tone:NotificationTone;at:string;target?:{app:WebAppId;path?:string}}
export interface ToastEntry {id:string;remaining:number|null}
export interface CenterMemory {read:string[];dismissed:string[]}
export interface OwnerEvent {seq:string;type:string;payload:unknown;runId:string|null;at:string}
export const NOTIFICATION_CAP=100,TOAST_LIMIT=3,TOAST_MS=6000,MEMORY_CAP=300,REPLAY_WINDOW=2000n;
const notificationId=/^[a-z][a-z-]{0,31}:[\w.:-]{1,160}$/;

/** Insert or replace by id, newest first, capped. Unchanged input returns the same array. */
export function upsertNotification(items:readonly CenterNotification[],next:CenterNotification,cap=NOTIFICATION_CAP):readonly CenterNotification[]{
 const existing=items.find(item=>item.id===next.id);
 if(existing&&JSON.stringify(existing)===JSON.stringify(next))return items;
 return [next,...items.filter(item=>item.id!==next.id)].sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)).slice(0,cap);
}
export function unreadCount(items:readonly CenterNotification[],read:readonly string[]){const known=new Set(read);return items.filter(item=>!known.has(item.id)).length;}
/** Remember ids most-recent-last, bounded so localStorage never grows without limit. */
export function rememberIds(list:readonly string[],ids:readonly string[],cap=MEMORY_CAP):string[]{const added=new Set(ids);return [...list.filter(id=>!added.has(id)),...ids].slice(-cap);}
export function dismissNotifications(items:readonly CenterNotification[],memory:CenterMemory,ids:readonly string[]):{items:readonly CenterNotification[];memory:CenterMemory}{
 const removed=new Set(ids);
 return {items:items.filter(item=>!removed.has(item.id)),memory:{read:memory.read.filter(id=>!removed.has(id)),dismissed:rememberIds(memory.dismissed,ids)}};
}
export function decodeMemory(raw:string|null):CenterMemory{
 if(!raw||raw.length>64*1024)return {read:[],dismissed:[]};
 try{
  const value:unknown=JSON.parse(raw),ids=(entry:unknown)=>Array.isArray(entry)?entry.filter((id:unknown):id is string=>typeof id==='string'&&notificationId.test(id)).slice(-MEMORY_CAP):[];
  return value&&typeof value==='object'?{read:ids((value as Record<string,unknown>).read),dismissed:ids((value as Record<string,unknown>).dismissed)}:{read:[],dismissed:[]};
 }catch{return {read:[],dismissed:[]};}
}
export function toggleSelected(selection:ReadonlySet<string>,id:string):Set<string>{const next=new Set(selection);if(next.has(id))next.delete(id);else next.add(id);return next;}
/** Selection never refers to notifications that are gone. */
export function pruneSelection(selection:ReadonlySet<string>,items:readonly CenterNotification[]):ReadonlySet<string>{const present=new Set(items.map(item=>item.id));return [...selection].every(id=>present.has(id))?selection:new Set([...selection].filter(id=>present.has(id)));}

/** A null duration stays until acted on or dismissed (approval requests); at most three toasts are stacked, evicting the oldest timed toast before any persistent one. */
export function pushToast(toasts:readonly ToastEntry[],id:string,remaining:number|null,limit=TOAST_LIMIT):readonly ToastEntry[]{
 const next=[...toasts.filter(toast=>toast.id!==id),{id,remaining}];
 while(next.length>limit){const timed=next.findIndex(toast=>toast.remaining!==null);next.splice(timed===-1?0:timed,1);}
 return next;
}
export function tickToasts(toasts:readonly ToastEntry[],elapsed:number):readonly ToastEntry[]{
 if(!toasts.some(toast=>toast.remaining!==null))return toasts;
 return toasts.flatMap(toast=>toast.remaining===null?[toast]:toast.remaining-elapsed>0?[{...toast,remaining:toast.remaining-elapsed}]:[]);
}

/**
 * Where the owner stream resumes. Without a stored cursor it starts at the
 * snapshot seed (no history). A stored cursor replays a bounded window of
 * missed events into the panel; only events after the seed are live toasts.
 */
export function replayCursor(stored:string|null,seed:string,window=REPLAY_WINDOW):string{
 if(!/^\d+$/.test(seed))throw Error('Invalid event cursor');
 if(!stored||!/^\d+$/.test(stored))return seed;
 const from=BigInt(stored),to=BigInt(seed);
 if(from>=to)return seed;
 return String(from>to-window?from:to-window);
}
export function isLive(seq:string,seed:string){return BigInt(seq)>BigInt(seed);}
/** First observation of a queue is history (no toast); later new ids are arrivals. */
export function approvalArrivals(known:ReadonlySet<string>|null,ids:readonly string[]):{known:Set<string>;added:string[]}{return {known:new Set(ids),added:known?ids.filter(id=>!known.has(id)):[]};}

const EventRow=z.object({type:z.string().min(1).max(100),payload:z.unknown(),run_id:z.uuid().nullable().optional(),created_at:z.string().max(64).optional()});
export function parseOwnerEvent(data:string,lastEventId:string):OwnerEvent|null{
 if(!/^\d{1,20}$/.test(lastEventId)||data.length>256*1024)return null;
 let value:unknown;try{value=JSON.parse(data);}catch{return null;}
 const row=EventRow.safeParse(value);if(!row.success)return null;
 const at=row.data.created_at&&Number.isFinite(Date.parse(row.data.created_at))?new Date(row.data.created_at).toISOString():new Date().toISOString();
 return {seq:lastEventId,type:row.data.type,payload:row.data.payload,runId:row.data.run_id??null,at};
}

const approvalKeys=['shell-host-approvals','notification-host-approvals'],policyKeys=['host-approval-policy','shell-host-scopes','notification-host-grants'];
/** Owner-visible approval state that an event makes stale; the shared poll refetches it at once. */
export function invalidationKeys(event:Pick<OwnerEvent,'type'>):string[]{
 if(event.type.startsWith('source_dev.'))return ['notification-source-patches','source-dev-patches','source-dev-root'];
 switch(event.type){
  case 'cloud_resources.digest':return ['cloud-resources'];
  case 'agent.host_approval_requested':case 'agent.host_approval_resolved':case 'computer.approval_requested':case 'computer.approval_consumed':case 'host.approval_resolved':case 'ssh.approval_requested':return approvalKeys;
  case 'agent.host_scope_created':case 'computer.approvals_revoked':return [...approvalKeys,'shell-host-scopes'];
  case 'host.policy_changed':return [...approvalKeys,...policyKeys];
  case 'remote.connection_proposed':case 'remote.connection_proposal_resolved':return ['external-agents'];
  // A live upgrade (no restart) finished or was reverted: the upgrade status is read again at once, which shows the reload banner.
  case 'upgrade.live_applied':return ['upgrade'];
  // A Discord channel, category or server was renamed (chat-place-names.ts): conversation origins and the allowed channels are read again.
  case 'messenger.names_changed':return ['native-agent'];
  default:return [];
 }
}

const Actor=z.object({kind:z.enum(['main','subagent','owner']),id:z.string().max(1024)});
export const actorLabels:Record<z.infer<typeof Actor>['kind'],string>={main:'메인 에이전트',subagent:'서브 에이전트',owner:'소유자'};
export const computerActions:Record<string,string>={provision:'컴퓨터 생성',start:'컴퓨터 시작',stop:'컴퓨터 종료',restart:'컴퓨터 재시작'};
const RunState=z.object({state:z.enum(['succeeded','failed','interrupted','cancelled'])});
const HostResult=z.object({operation_id:z.uuid(),state:z.string().max(32),uncertain_effects:z.boolean().optional()});
const ComputerEvent=z.object({id:z.uuid().optional(),actor:Actor,action:z.string().max(32).optional()});
const ShellSettled=z.object({id:z.uuid(),actor:Actor,state:z.string().max(32),reason:z.string().optional()});
const runText:Record<z.infer<typeof RunState>['state'],[string,NotificationTone]>={succeeded:['작업 완료','success'],failed:['작업 실패','error'],interrupted:['작업 중단됨','warning'],cancelled:['작업 취소됨','info']};
const shellText:Record<string,string>={rejected:'거절됨',expired:'만료됨',failed:'실패'};
const SshResult=z.object({approvalId:z.uuid(),outcome:z.enum(['completed','failed','uncertain']),exitCode:z.number().int().nullable().optional()});
const sshText:Record<z.infer<typeof SshResult>['outcome'],[string,NotificationTone]>={completed:['SSH 명령 완료','success'],failed:['SSH 명령 실패','error'],uncertain:['SSH 명령 결과 미확인','warning']};
const Proposal=z.object({id:z.uuid(),actor:Actor,name:z.string().optional(),endpoint:z.string().optional()});
const ProposalResolved=z.object({id:z.uuid(),state:z.string().max(32)});
const proposalText:Record<string,[string,NotificationTone]>={approved:['승인됨','success'],rejected:['거절됨','info'],expired:['만료됨','info'],failed:['승인 실패','error'],invalidated:['무효화됨 · 다시 확인 필요','warning']};
const short=(id:string)=>id.slice(0,8);
/** Agent-proposed display text: control and bidi characters removed, bounded. */
const proposedText=(value:string|undefined)=>(value??'').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,80);

/** Turn one owner event into a notification using typed safe fields only; anything else is not a notification. */
export function notificationFromEvent(event:OwnerEvent):CenterNotification|null{
 const at=event.at;
 if(event.type==='cloud_resources.digest'){
  const parsed=z.object({count:z.number().int().nonnegative(),unknownPrices:z.number().int().nonnegative(),estimatedUsd:z.number().nonnegative(),dailyUsd:z.number().nonnegative()}).safeParse(event.payload);if(!parsed.success)return null;
  const s=parsed.data;return {id:'resources:'+event.seq,at,source:'클라우드 리소스',title:'원장 점검 · '+s.count+'건',tone:s.count?'warning':'success',body:`가격 확인분 추정 누적 $${s.estimatedUsd.toFixed(2)} · 하루 $${s.dailyUsd.toFixed(2)} · 가격 알 수 없음 ${s.unknownPrices}건`,target:{app:'control-panel',path:'/agent-settings/cloud-resources'}};
 }
 if(event.type==='run.state'&&event.runId){
  const parsed=RunState.safeParse(event.payload);if(!parsed.success)return null;
  const [title,tone]=runText[parsed.data.state];
  return {id:'run:'+event.runId,source:'서브 에이전트 작업',title,body:'작업 '+short(event.runId)+' · Control이 최종 상태를 기록했습니다.',note:'결과와 오류 내용은 작업 상세에서 확인하세요. 이 알림만으로 프로세스 정지를 확인하지 않습니다.',tone,at,target:{app:'tasks',path:'/tasks/'+event.runId}};
 }
 if(event.type==='host.result'){
  const parsed=HostResult.safeParse(event.payload);if(!parsed.success)return null;
  const failed=parsed.data.state==='failed',uncertain=parsed.data.uncertain_effects===true||parsed.data.state==='uncertain';
  if(!failed&&!uncertain)return null;
  return {id:'host:'+parsed.data.operation_id,source:'호스트 bridge',title:failed?'호스트 작업 실패':'호스트 작업 효과 미확인',body:'작업 '+short(parsed.data.operation_id),...uncertain?{note:'호스트 효과가 발생했는지 확인되지 않았습니다.'}:{},tone:failed?'error':'warning',at,target:{app:'control-panel',path:'/agent-settings/host-tools'}};
 }
 if(event.type==='computer.approval_consumed'||event.type==='computer.approvals_revoked'||event.type==='computer.automatic_authorized'){
  const parsed=ComputerEvent.safeParse(event.payload);if(!parsed.success)return null;
  const action=parsed.data.action?computerActions[parsed.data.action]??'컴퓨터 작업':'컴퓨터 작업',actor=actorLabels[parsed.data.actor.kind];
  if(event.type==='computer.approval_consumed')return {id:'computer-consumed:'+(parsed.data.id??event.seq),source:'컴퓨터',title:'컴퓨터 승인 사용됨',body:actor+' · '+action,note:'승인 사용은 실행 성공을 뜻하지 않습니다.',tone:'info',at,target:{app:'macos-vm'}};
  if(event.type==='computer.approvals_revoked')return {id:'computer-revoked:'+event.seq,source:'컴퓨터',title:'컴퓨터 승인 회수됨',body:actor+'의 컴퓨터 실행 승인과 자동 범위를 회수했습니다.',tone:'info',at,target:{app:'macos-vm'}};
  return {id:'computer-auto:'+event.seq,source:'컴퓨터',title:'컴퓨터 자동 허용',body:actor+' · '+action,note:'자동 모드의 vm:use 권한으로 허용했습니다. 실행 결과는 별도로 확인됩니다.',tone:'info',at,target:{app:'macos-vm'}};
 }
 if(event.type==='shell.command_settled'){
  const parsed=ShellSettled.safeParse(event.payload);if(!parsed.success)return null;
  // Connected external agents already report their own lifecycle as tool activity.
  if(!Object.hasOwn(shellText,parsed.data.state)||parsed.data.actor.id.startsWith('external:'))return null;
  return {id:'shell:'+parsed.data.id,source:'바탕화면',title:'에이전트 바탕화면 명령 '+shellText[parsed.data.state],body:actorLabels[parsed.data.actor.kind],...parsed.data.reason==='main_execution_cancelled'?{note:'메인 실행이 취소되어 적용하지 않았습니다.'}:{},tone:'warning',at};
 }
 if(event.type==='ssh.exec_result'){
  const parsed=SshResult.safeParse(event.payload);if(!parsed.success)return null;
  const [title,tone]=sshText[parsed.data.outcome],exit=typeof parsed.data.exitCode==='number'?' · 종료 코드 '+parsed.data.exitCode:'';
  return {id:'ssh:'+parsed.data.approvalId,source:'SSH 원격 호스트',title,body:'승인 '+short(parsed.data.approvalId)+exit,note:parsed.data.outcome==='uncertain'?'원격 효과가 발생했는지 확인되지 않았습니다. 출력은 알림에 표시하지 않습니다.':'출력은 알림에 표시하지 않습니다.',tone,at,target:{app:'external-agents'}};
 }
 if(event.type==='remote.connection_proposed'){
  const parsed=Proposal.safeParse(event.payload);if(!parsed.success)return null;
  const name=proposedText(parsed.data.name),endpoint=proposedText(parsed.data.endpoint);
  return {id:'proposal:'+parsed.data.id,source:'호스트 연결',title:'원격 연결 제안 · 확인 필요',body:actorLabels[parsed.data.actor.kind]+' 제안'+(name?' · '+name:'')+(endpoint?' · '+endpoint:''),note:'이름과 주소는 에이전트가 제안한 값입니다. 호스트 연결 앱에서 지문을 확인한 뒤 승인하거나 거절하세요.',tone:'warning',at,target:{app:'external-agents'}};
 }
 if(event.type==='remote.connection_proposal_resolved'){
  const parsed=ProposalResolved.safeParse(event.payload);if(!parsed.success)return null;
  const [label,tone]=proposalText[parsed.data.state]??['상태 확인 필요','warning'];
  return {id:'proposal:'+parsed.data.id,source:'호스트 연결',title:'원격 연결 제안 '+label,body:'제안 '+short(parsed.data.id),tone,at,target:{app:'external-agents'}};
 }
 return null;
}

export function relativeTime(at:string,now:number){
 const seconds=Math.max(0,Math.round((now-Date.parse(at))/1000));
 if(seconds<45)return '방금';
 if(seconds<3600)return Math.max(1,Math.round(seconds/60))+'분 전';
 if(seconds<86400)return Math.round(seconds/3600)+'시간 전';
 return new Date(at).toLocaleDateString('ko-KR',{month:'short',day:'numeric'});
}

export type Json=null|boolean|number|string|Json[]|{[key:string]:Json};
/** Redacted preview of an approval binding: secret-named keys, free text and URL credentials/query/fragment are hidden. */
export function safePreview(value:Json):Json{if(Array.isArray(value))return value.map(safePreview);if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,/password|secret|token|cookie|authorization|^text$/i.test(key)?'[민감한 값 숨김]':safePreview(item)]));if(typeof value==='string'&&/^https?:\/\//.test(value)){try{const url=new URL(value);if(url.search||url.hash||url.username||url.password)return url.origin+url.pathname+' [인증·query·fragment 숨김]';}catch{/* Not a URL; render inert text. */}}return value;}
