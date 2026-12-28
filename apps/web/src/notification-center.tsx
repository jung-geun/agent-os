import {Suspense,createContext,lazy,useCallback,useContext,useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {useQuery,useQueryClient,type QueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import type {HousekeepingNotice} from '@agent-os/contracts/housekeeping';
import {ShellActor} from '@agent-os/contracts/shell';
import {HostOperationPolicy,type HostOperationMode} from '@agent-os/contracts/host-approvals';
import {SourcePatchList,type SourcePatchView} from '@agent-os/contracts/source-dev';
import {api,isAuthError} from './api.ts';
import {DesktopIcon} from './desktop-icons.tsx';
import type {WebAppId} from './web-desktop-context.tsx';
import {TOAST_MS,actorLabels,approvalArrivals,computerActions,decodeMemory,dismissNotifications,invalidationKeys,notificationFromEvent,parseOwnerEvent,pruneSelection,pushToast,rememberIds,relativeTime,replayCursor,safePreview,tickToasts,toggleSelected,unreadCount,upsertNotification,type CenterMemory,type CenterNotification,type OwnerEvent,type ToastEntry} from './notification-center.ts';
import {formatBytes} from './source-dev.tsx';
import type {UpgradeProposal} from '@agent-os/contracts/upgrade';
import {UpgradeProgressOverlay} from './upgrade-progress.tsx';
import {reloadLabels} from './upgrade-progress.ts';
import {onUpgradeWindow,openUpgradeWindow,upgradeChangedAt,upgradeLabel,upgradeOutcomeStates,upgradeProposerLabels,upgradeStateLabels,upgradeTitle,useUpgradeStatus} from './agent-upgrade-status.ts';
import {McpApprovalCards,useMcpApprovalCount} from './mcp-approvals.tsx';
import {updateNoticeKey,updateSettingsPath,type UpdateNoticeView} from './plugins/agent-update/status.ts';
import {useVisualViewportInsets} from './visual-viewport-insets.ts';
import './notification-center.css';

const HostApprovals=z.object({items:z.array(z.object({id:z.uuid(),actor:ShellActor,method:z.string(),path:z.string(),body:z.json(),state:z.string(),expiresAt:z.iso.datetime(),scopeEligible:z.boolean(),executionKind:z.enum(['owner-replay','computer-retry','ssh-retry'])}))});
const BridgeApprovals=z.object({items:z.array(z.object({id:z.uuid(),agent_id:z.uuid(),run_id:z.uuid(),tool_id:z.string(),resource_name:z.string(),resource_id:z.uuid(),resource_revision:z.union([z.string(),z.number()]),input:z.json(),input_hash:z.string(),state:z.string(),expires_at:z.string(),risk:z.string(),scopeEligible:z.boolean()}))});
const Scopes=z.object({items:z.array(z.object({id:z.uuid(),actor:ShellActor,method:z.string(),path:z.string(),input_hash:z.string(),expiresAt:z.string(),remaining:z.number()}))});
const Grants=z.object({items:z.array(z.object({id:z.uuid(),agent_id:z.uuid(),tool_id:z.string(),resource_id:z.uuid(),scope:z.json(),expires_at:z.string().nullable(),revoked_at:z.string().nullable(),automatic_active:z.boolean()}))});
type ShellApproval=z.infer<typeof HostApprovals>['items'][number];
type BridgeApproval=z.infer<typeof BridgeApprovals>['items'][number];
const modeText:Record<HostOperationMode,string>={manual:'호스트와 컴퓨터 수명 주기 요청을 건별 승인합니다. 이전 자동 범위도 사용하지 않습니다.',security:'정확히 승인한 브라우저 snapshot만 15분간 자동 허용합니다. 컴퓨터 생성·시작·중지·재시작과 호스트 상태 변경은 매번 확인합니다.',automatic:'vm:use가 승인된 에이전트는 컴퓨터를 직접 생성·시작합니다. 정지·재시작과 위험 작업은 건별 확인하며, 호스트 자동 범위는 별도 승인과 만료가 필요합니다.'};
const modeLabels:Record<HostOperationMode,string>={manual:'수동',security:'보안',automatic:'자동'};
const approvalQueryKeys=['shell-host-approvals','host-approvals','notification-host-approvals','host-approval-policy','shell-host-scopes','host-grants','notification-host-grants'];
const panelId='notification-center';
/** The full upgrade window (history, diffs, approve/reject) is loaded only when the owner opens it. */
const UpgradeWindow=lazy(()=>import('./agent-upgrade.tsx'));
/** How long an upgrade outcome or a release needing a manual install is shown as a notification. */
const upgradeNoticeMs=7*24*60*60*1000;
const upgradeTones:Partial<Record<UpgradeProposal['state'],CenterNotification['tone']>>={succeeded:'success',reverted:'info',rolled_back:'warning',manual:'warning',failed:'error',uncertain:'error'};
/** One notification per upgrade outcome: applied, rolled back, failed, reverted, or a release that needs a manual install. */
function upgradeNotification(item:UpgradeProposal):CenterNotification{
 const release=item.proposer==='release';
 return {id:'upgrade:'+item.id+':'+item.state,source:release?'AgentOS 릴리스 업그레이드':'AgentOS 업그레이드',title:upgradeLabel(item)+' · '+upgradeStateLabels[item.state],body:upgradeTitle(item),
  ...item.result?{note:item.result.message.slice(0,300)}:{},tone:upgradeTones[item.state]??'info',at:upgradeChangedAt(item)};
}
const memoryKey=(ownerId:string)=>'agent-os.notifications.v1.'+encodeURIComponent(ownerId),cursorKey=(ownerId:string)=>'agent-os.notifications.cursor.v1.'+encodeURIComponent(ownerId);
function readStorage(key:string){try{return typeof localStorage==='undefined'?null:localStorage.getItem(key);}catch{return null;}}
function writeStorage(key:string,value:string){try{if(typeof localStorage!=='undefined')localStorage.setItem(key,value);}catch{/* Notification memory is optional; the server state stays authoritative. */}}
const SshBinding=z.object({alias:z.string(),argv:z.array(z.string()),target:z.string(),fingerprint:z.string()});
const kindLabels:Record<ShellApproval['executionKind'],string>={'owner-replay':'호스트 작업 요청','computer-retry':'컴퓨터 수명 주기','ssh-retry':'SSH 원격 명령'};
const toastSources:Record<ShellApproval['executionKind'],string>={'owner-replay':'호스트 승인 요청','computer-retry':'컴퓨터 승인 요청','ssh-retry':'SSH 명령 승인 요청'};
function sshBinding(item:ShellApproval){return item.executionKind==='ssh-retry'?SshBinding.safeParse(item.body).data??null:null;}
function shellTitle(item:ShellApproval){const ssh=sshBinding(item),action=item.path.split('/').at(-1)??'';return ssh?`SSH ${ssh.alias}`:item.executionKind==='computer-retry'?computerActions[action]??`컴퓨터 ${action}`:`${item.method} ${item.path}`;}
/** The exact SSH binding the owner approves: host alias, every argv element as its own token, target and host-key fingerprint. */
function SshDisclosure({item}:{item:ShellApproval}){
 const ssh=sshBinding(item);
 if(!ssh)return item.executionKind==='ssh-retry'?<p role="alert">SSH 요청 형식을 확인하지 못했습니다. 승인하지 말고 원문을 확인하세요.</p>:null;
 return <><dl className="notification-ssh"><div><dt>호스트 별칭</dt><dd><code>{ssh.alias}</code></dd></div><div><dt>대상</dt><dd><code>{ssh.target}</code></dd></div><div><dt>호스트 키 지문</dt><dd><code>{ssh.fingerprint}</code></dd></div><div><dt>명령 argv · {ssh.argv.length}개</dt><dd><ol className="notification-argv">{ssh.argv.map((arg,index)=><li key={index}><code>{arg}</code></li>)}</ol></dd></div></dl><p>승인은 에이전트가 같은 요청을 다시 호출할 권한만 저장하며 실행 성공이 아닙니다. 자동 범위로 승인할 수 없습니다.</p></>;
}
function expired(at:string){return Date.parse(at)<=Date.now();}
/** Pending source patch summary only: file count, sizes, hash prefix and paths. Post-image bytes stay in the review screen. */
function SourcePatchCard({item,onOpen}:{item:SourcePatchView;onOpen:()=>void}){
 return <article id={'notification-approval-'+item.id} tabIndex={-1} className="notification-approval" aria-labelledby={'source-approval-'+item.id}><h4 id={'source-approval-'+item.id}>AgentOS 소스 패치 · 파일 {item.files.length}개 · {formatBytes(item.total_bytes)}</h4><p>{actorLabels.main} {item.proposer.id} · 해시 <code>{item.confirm}</code> · 만료 {new Date(item.expires_at).toLocaleTimeString('ko-KR')}</p><ul className="notification-argv">{item.files.slice(0,5).map(file=><li key={file.path}><code>{file.path}</code> · {file.op==='create'?'새 파일':'수정'} · {formatBytes(file.after_bytes)}</li>)}{item.files.length>5&&<li>외 {item.files.length-5}개</li>}</ul><p>내용·diff 검토와 승인은 AgentOS 소스 개발에서만 할 수 있습니다. 적용은 파일만 바꾸며 재시작·배포하지 않습니다.</p><div className="notification-actions"><button type="button" onClick={onOpen}>AgentOS 소스 개발 열기</button></div></article>;
}

export type FeedState='connecting'|'connected'|'reconnecting';
export type FeedListener=(event:OwnerEvent,live:boolean)=>void;
interface Approvals {shell:ShellApproval[];bridge:BridgeApproval[];source:SourcePatchView[];upgrade:UpgradeProposal[];manualReleases:UpgradeProposal[];loading:boolean;unavailable:boolean;policy:z.infer<typeof HostOperationPolicy>|undefined;policyError:boolean;scopes:z.infer<typeof Scopes>['items'];grants:z.infer<typeof Grants>['items'];refresh:()=>Promise<unknown>}
interface CenterValue {
 enabled:boolean;feed:FeedState;now:number;items:readonly CenterNotification[];memory:CenterMemory;toasts:readonly ToastEntry[];approvals:Approvals;
 subscribe:(listener:FeedListener)=>()=>void;notify:(notification:CenterNotification,toast:boolean)=>void;
 markRead:(ids:readonly string[])=>void;dismiss:(ids:readonly string[])=>void;dismissToast:(id:string)=>void;pause:(paused:boolean)=>void;open:(notification:CenterNotification)=>void;reveal:(elementId:string)=>void;launch:(app:WebAppId,path?:string)=>void;
}
const noApprovals:Approvals={shell:[],bridge:[],source:[],upgrade:[],manualReleases:[],loading:false,unavailable:false,policy:undefined,policyError:false,scopes:[],grants:[],refresh:async()=>undefined};
const Context=createContext<CenterValue>({enabled:false,feed:'connecting',now:0,items:[],memory:{read:[],dismissed:[]},toasts:[],approvals:noApprovals,subscribe:()=>()=>{},notify:()=>{},markRead:()=>{},dismiss:()=>{},dismissToast:()=>{},pause:()=>{},open:()=>{},reveal:()=>{},launch:()=>{}});
/** The single owner event stream: other owner widgets subscribe instead of opening their own `/api/events` connection. */
export function useOwnerEventFeed(){const {feed,subscribe,notify}=useContext(Context);return {feed,subscribe,notify};}

/**
 * Owner-only notification center: one `/api/events` stream with its own
 * cursor, one shared approval poll, a bounded deduplicated list and top-right
 * toasts. Durable history is never toasted: the stream is seeded at the
 * server snapshot cursor and only later events are live.
 */
export function NotificationCenterProvider({enabled,ownerId,seedCursor,openApp,children}:{enabled:boolean;ownerId:string;seedCursor:(cache:QueryClient)=>Promise<string>;openApp:(app:WebAppId,path?:string)=>void;children:ReactNode}){
 const cache=useQueryClient(),options={enabled,refetchInterval:3000,refetchIntervalInBackground:false,retry:false} as const;
 const pending=useQuery({queryKey:['shell-host-approvals'],queryFn:async()=>HostApprovals.parse(await api('/api/shell/approvals')),...options});
 const bridge=useQuery({queryKey:['notification-host-approvals'],queryFn:async()=>BridgeApprovals.parse(await api('/api/approvals')),...options});
 const policy=useQuery({queryKey:['host-approval-policy'],queryFn:async()=>HostOperationPolicy.parse(await api('/api/host/approval-policy')),...options});
 const scopes=useQuery({queryKey:['shell-host-scopes'],queryFn:async()=>Scopes.parse(await api('/api/host/approval-scopes')),...options});
 const grants=useQuery({queryKey:['notification-host-grants'],queryFn:async()=>Grants.parse(await api('/api/host/grants')),...options});
 const sourcePatches=useQuery({queryKey:['notification-source-patches'],queryFn:async()=>SourcePatchList.parse(await api('/api/source-dev/patches?state=pending')),...options});
 const upgrades=useUpgradeStatus(enabled);
 const cleanup=useQuery({queryKey:['housekeeping-notice'],queryFn:()=>api<{notice:HousekeepingNotice|null}>('/api/housekeeping/notice'),...options,refetchInterval:60_000});
 const seenCleanup=useRef<string|null|undefined>(undefined);
 // 설정 › 업데이트: a new version (once per version, kept on the server in <home>/update/notice.json) or, just after an update, the way back.
 // The plugin may be off or absent (404) on this install: no notice then.
 const update=useQuery({queryKey:updateNoticeKey,queryFn:()=>api<{notice:UpdateNoticeView|null}>('/api/plugins/agent-update/notice'),...options,refetchInterval:5*60_000});
 const seenUpdate=useRef<string|null|undefined>(undefined);
 const [feed,setFeed]=useState<FeedState>('connecting'),[now,setNow]=useState(()=>Date.now()),[toasts,setToasts]=useState<readonly ToastEntry[]>([]);
 const [store,setStore]=useState(()=>({items:[] as readonly CenterNotification[],memory:enabled?decodeMemory(readStorage(memoryKey(ownerId))):{read:[],dismissed:[]}}));
 const listeners=useRef(new Set<FeedListener>()),paused=useRef(false),storeRef=useRef(store),seed=useRef(seedCursor),known=useRef<{shell:Set<string>|null;bridge:Set<string>|null;source:Set<string>|null;upgrade:Set<string>|null;upgradeOutcome:Set<string>|null}>({shell:null,bridge:null,source:null,upgrade:null,upgradeOutcome:null});
 storeRef.current=store;seed.current=seedCursor;
 const notify=useCallback((notification:CenterNotification,toast:boolean)=>{
  if(storeRef.current.memory.dismissed.includes(notification.id))return;
  // A live update (for example a new activity phase) is unread again; replayed history keeps its read state.
  setStore(previous=>{const items=upsertNotification(previous.items,notification);return items===previous.items&&!toast?previous:{items,memory:toast?{...previous.memory,read:previous.memory.read.filter(id=>id!==notification.id)}:previous.memory};});
  if(toast)setToasts(previous=>pushToast(previous,notification.id,TOAST_MS));
 },[]);
 useEffect(()=>{
  if(!enabled||!cleanup.data)return;
  const item=cleanup.data.notice,prev=seenCleanup.current;seenCleanup.current=item?.id??null;
  if(item&&prev!==item.id)notify({id:'housekeeping:'+item.id,source:'설정 › 정리',title:item.title,body:item.body,tone:'info',at:item.at,target:{app:'control-panel',path:'/agent-settings/housekeeping'}},prev!==undefined);
 },[enabled,cleanup.data,notify]);
 useEffect(()=>{
  if(!enabled||!update.data)return;
  const item=update.data.notice,prev=seenUpdate.current;seenUpdate.current=item?.id??null;
  if(item&&prev!==item.id)notify({id:'update:'+item.id,source:'설정 › 업데이트',title:item.title,body:item.body,tone:item.tone,at:item.at,target:{app:'control-panel',path:updateSettingsPath}},prev!==undefined);
 },[enabled,update.data,notify]);
 const subscribe=useCallback((listener:FeedListener)=>{listeners.current.add(listener);return()=>{listeners.current.delete(listener);};},[]);
 useEffect(()=>{if(enabled)writeStorage(memoryKey(ownerId),JSON.stringify(store.memory));},[enabled,ownerId,store.memory]);
 useEffect(()=>{
  if(!enabled)return;
  let stopped=false,source:EventSource|undefined,retry:number|undefined,persist:number|undefined,last=readStorage(cursorKey(ownerId));
  const save=()=>{persist=undefined;if(last)writeStorage(cursorKey(ownerId),last);};
  const reconnect=()=>{source?.close();source=undefined;window.clearTimeout(retry);if(stopped)return;setFeed('reconnecting');retry=window.setTimeout(()=>void connect(),2000);};
  async function connect(){
   try{
    const snapshot=await seed.current(cache);
    if(stopped)return;
    const live=BigInt(snapshot);source=new EventSource('/api/events?after='+replayCursor(last,snapshot),{withCredentials:true});
    source.onopen=()=>{if(!stopped)setFeed('connected');};source.onerror=reconnect;
    source.onmessage=message=>{
     const event=stopped?null:parseOwnerEvent(message.data,message.lastEventId);if(!event)return;
     const fresh=BigInt(event.seq)>live;last=event.seq;if(persist===undefined)persist=window.setTimeout(save,1000);
     for(const key of invalidationKeys(event))void cache.invalidateQueries({queryKey:[key]});
     const notification=notificationFromEvent(event);if(notification)notify(notification,fresh);
     for(const listener of listeners.current)listener(event,fresh);
    };
   }catch(error){if(stopped)return;if(isAuthError(error)){setFeed('reconnecting');return;}reconnect();}
  }
  void connect();
  const clock=window.setInterval(()=>setNow(Date.now()),30000);
  return()=>{stopped=true;source?.close();window.clearTimeout(retry);window.clearInterval(clock);if(persist!==undefined){window.clearTimeout(persist);save();}};
 },[cache,enabled,notify,ownerId]);
 useEffect(()=>{
  if(!toasts.some(toast=>toast.remaining!==null))return;
  const timer=window.setInterval(()=>{if(!paused.current)setToasts(previous=>tickToasts(previous,500));},500);
  return()=>window.clearInterval(timer);
 },[toasts]);
 const shellItems=useMemo(()=>pending.data?.items??[],[pending.data]),bridgeItems=useMemo(()=>bridge.data?.items.filter(item=>item.state==='pending')??[],[bridge.data]),sourceItems=useMemo(()=>sourcePatches.data?.items.filter(item=>item.state==='pending')??[],[sourcePatches.data]);
 const upgradeItems=useMemo(()=>upgrades.data?.items.filter(item=>item.state==='pending')??[],[upgrades.data]);
 const manualReleases=useMemo(()=>upgrades.data?.items.filter(item=>item.state==='manual'&&Date.now()-Date.parse(upgradeChangedAt(item))<upgradeNoticeMs)??[],[upgrades.data]);
 // The first poll of each queue is history; only approvals that arrive afterwards become (persistent) toasts.
 useEffect(()=>{if(!pending.data)return;const result=approvalArrivals(known.current.shell,pending.data.items.map(item=>item.id));known.current.shell=result.known;for(const id of result.added)setToasts(previous=>pushToast(previous,'approval:shell:'+id,null));},[pending.data]);
 useEffect(()=>{if(!bridge.data)return;const result=approvalArrivals(known.current.bridge,bridgeItems.map(item=>item.id));known.current.bridge=result.known;for(const id of result.added)setToasts(previous=>pushToast(previous,'approval:bridge:'+id,null));},[bridge.data,bridgeItems]);
 useEffect(()=>{if(!sourcePatches.data)return;const result=approvalArrivals(known.current.source,sourceItems.map(item=>item.id));known.current.source=result.known;for(const id of result.added)setToasts(previous=>pushToast(previous,'approval:source:'+id,null));},[sourcePatches.data,sourceItems]);
 useEffect(()=>{if(!upgrades.data)return;const result=approvalArrivals(known.current.upgrade,upgradeItems.map(item=>item.id));known.current.upgrade=result.known;for(const id of result.added)setToasts(previous=>pushToast(previous,'approval:upgrade:'+id,null));},[upgrades.data,upgradeItems]);
 // Upgrade outcomes become notifications; only those that happen while the desktop is open are toasted.
 useEffect(()=>{
  if(!upgrades.data)return;
  const notices=upgrades.data.items.filter(item=>upgradeOutcomeStates.includes(item.state)&&Date.now()-Date.parse(upgradeChangedAt(item))<upgradeNoticeMs).map(upgradeNotification);
  const result=approvalArrivals(known.current.upgradeOutcome,notices.map(item=>item.id));known.current.upgradeOutcome=result.known;
  for(const notice of notices)notify(notice,result.added.includes(notice.id));
 },[upgrades.data,notify]);
 useEffect(()=>{setToasts(previous=>{const next=previous.filter(toast=>toast.id.startsWith('approval:upgrade:')?upgradeItems.some(item=>'approval:upgrade:'+item.id===toast.id):toast.id.startsWith('approval:shell:')?shellItems.some(item=>'approval:shell:'+item.id===toast.id):toast.id.startsWith('approval:bridge:')?bridgeItems.some(item=>'approval:bridge:'+item.id===toast.id):toast.id.startsWith('approval:source:')?sourceItems.some(item=>'approval:source:'+item.id===toast.id):store.items.some(item=>item.id===toast.id));return next.length===previous.length?previous:next;});},[shellItems,bridgeItems,sourceItems,upgradeItems,store.items]);
 const refresh=()=>Promise.all([pending.refetch(),bridge.refetch(),policy.refetch(),scopes.refetch(),grants.refetch(),sourcePatches.refetch(),upgrades.refetch()]);
 const approvals:Approvals={shell:shellItems,bridge:bridgeItems,source:sourceItems,upgrade:upgradeItems,manualReleases,loading:pending.isPending||bridge.isPending,unavailable:Boolean(pending.error||bridge.error||policy.error||scopes.error||grants.error),policy:policy.data,policyError:policy.isError,scopes:scopes.data?.items??[],grants:grants.data?.items??[],refresh};
 const markRead=useCallback((ids:readonly string[])=>setStore(previous=>({...previous,memory:{...previous.memory,read:rememberIds(previous.memory.read,ids)}})),[]);
 const dismiss=useCallback((ids:readonly string[])=>{setStore(previous=>dismissNotifications(previous.items,previous.memory,ids));setToasts(previous=>previous.filter(toast=>!ids.includes(toast.id)));},[]);
 const dismissToast=useCallback((id:string)=>setToasts(previous=>previous.filter(toast=>toast.id!==id)),[]);
 const pause=useCallback((value:boolean)=>{paused.current=value;},[]);
 const reveal=useCallback((elementId:string)=>{const panel=document.getElementById(panelId);if(panel&&!panel.matches(':popover-open'))panel.showPopover();window.requestAnimationFrame(()=>document.getElementById(elementId)?.focus());},[]);
 const open=useCallback((notification:CenterNotification)=>{markRead([notification.id]);
  // Upgrade notifications open the upgrade window at that entry.
  const upgradeId=/^upgrade:([0-9a-f-]{36}):/.exec(notification.id)?.[1];
  if(upgradeId){document.getElementById(panelId)?.hidePopover();openUpgradeWindow(upgradeId);return;}
  if(!notification.target)return;document.getElementById(panelId)?.hidePopover();openApp(notification.target.app,notification.target.path);},[markRead,openApp]);
 const launch=useCallback((app:WebAppId,path?:string)=>{document.getElementById(panelId)?.hidePopover();openApp(app,path);},[openApp]);
 const value:CenterValue={enabled,feed,now,items:store.items,memory:store.memory,toasts,approvals,subscribe,notify,markRead,dismiss,dismissToast,pause,open,reveal,launch};
 return <Context.Provider value={value}>{children}</Context.Provider>;
}

function BellIcon(){return <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5 8.2a5 5 0 0 1 10 0c0 3.6 1.4 5 1.9 5.6H3.1C3.6 13.2 5 11.8 5 8.2Z"/><path d="M8.2 16.4a2 2 0 0 0 3.6 0"/></svg>;}

/** The id of the element that hosts the notification panel: the bell's popover, or on the mobile shell the account menu. */
export const notificationPanelId=panelId;
/** What the bell (or the mobile account button) shows: pending approvals plus unread notifications. */
export function useNotificationCount(){
 const center=useContext(Context),mcpPending=useMcpApprovalCount(),pending=center.approvals.shell.length+center.approvals.bridge.length+center.approvals.source.length+center.approvals.upgrade.length+mcpPending,unread=unreadCount(center.items,center.memory.read);
 return {enabled:center.enabled,pending,unread,badge:pending+unread,label:`대기 승인 ${pending}건 · 읽지 않은 알림 ${unread}건`};
}
/**
 * Menu-bar bell with a pending/unread badge; its popover is the center itself. `activity` is the owner's live tool-activity status line.
 * Without `trigger` (the mobile shell) only the upgrade window and restart overlay are kept here; the panel then lives in the
 * account menu (`NotificationPanel` inside the element with `notificationPanelId`).
 */
export function NotificationBell({activity,trigger=true}:{activity?:ReactNode;trigger?:boolean}){
 const center=useContext(Context),{pending:pendingCount,unread,badge}=useNotificationCount();
 const [upgradeWindow,setUpgradeWindow]=useState<{focus:string|null}|null>(null);
 useEffect(()=>center.enabled?onUpgradeWindow(focus=>setUpgradeWindow({focus})):undefined,[center.enabled]);
 if(!center.enabled)return null;
 return <div className="notification-anchor" data-trigger={trigger?undefined:'none'}>
  {trigger&&<button type="button" className="notification-bell" popoverTarget={panelId} aria-label={`알림 센터 · 대기 승인 ${pendingCount}건 · 읽지 않은 알림 ${unread}건`} title="알림 센터" data-pending={pendingCount>0||undefined}><BellIcon/><span className="topbar-label">알림</span>{badge>0&&<span className="notification-badge" aria-hidden="true">{badge>99?'99+':badge}</span>}</button>}
  {trigger&&<div id={panelId} className="notification-center" popover="auto" role="dialog" aria-label="알림 센터"><NotificationPanel activity={activity}/></div>}
  {/* Outside the popover, so closing the popover does not take the window with it. */}
  {upgradeWindow&&<Suspense fallback={null}><UpgradeWindow key={upgradeWindow.focus??'all'} focus={upgradeWindow.focus} onClose={()=>setUpgradeWindow(null)}/></Suspense>}
  {/* Blocks the desktop while an upgrade runs or AgentOS restarts, and reloads the page when the new version is up. */}
  <UpgradeProgressOverlay/>
 </div>;
}

export function NotificationPanel({activity}:{activity:ReactNode}){
 const center=useContext(Context),cache=useQueryClient(),{shell,bridge,source,upgrade,manualReleases,policy,unavailable}=center.approvals;
 const [busy,setBusy]=useState<string|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[modeDraft,setModeDraft]=useState<{mode:HostOperationMode;revision:number}|null>(null),[revealed,setRevealed]=useState<Set<string>>(()=>new Set()),[selection,setSelection]=useState<ReadonlySet<string>>(()=>new Set());
 const selected=pruneSelection(selection,center.items),hostCount=shell.length+bridge.length+source.length,count=hostCount+upgrade.length,read=new Set(center.memory.read),unread=unreadCount(center.items,center.memory.read);
 async function mutate(key:string,request:()=>Promise<unknown>,message:string){setBusy(key);setError('');setNotice('');try{await request();setNotice(message);}catch(reason){setError(reason instanceof Error?reason.message:'결과를 확인하지 못했습니다. 자동 재전송하지 않습니다.');}finally{await Promise.all(approvalQueryKeys.map(queryKey=>cache.invalidateQueries({queryKey:[queryKey]})));setBusy(null);}}
 const decide=(item:ShellApproval|BridgeApproval)=>{center.dismissToast(('executionKind' in item?'approval:shell:':'approval:bridge:')+item.id);};
 const all=center.items.length>0&&selected.size===center.items.length;
 return <>
  <header className="notification-header"><h2>알림</h2><span>{count?`대기 승인 ${count}건`:'대기 승인 없음'} · 읽지 않음 {unread}건</span></header>
  {activity}
  {unavailable&&<p role="alert">호스트 승인 상태를 갱신하지 못했습니다. 현재 요청을 다시 확인한 뒤 결정하세요. <button type="button" disabled={busy!==null} onClick={()=>void mutate('refresh',center.approvals.refresh,'최신 상태를 요청했습니다.')}>새로고침</button></p>}{error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  <UpgradeSection pending={upgrade} manual={manualReleases} now={center.now} onOpen={id=>{if(id)center.dismissToast('approval:upgrade:'+id);document.getElementById(panelId)?.hidePopover();openUpgradeWindow(id??undefined);}}/>
  <McpApprovalCards quiet/>
  <section className="notification-group" aria-labelledby="notification-pending-heading"><h3 id="notification-pending-heading">대기 중 승인 · {hostCount}건</h3>
   {shell.map(item=><article key={item.id} id={'notification-approval-'+item.id} tabIndex={-1} className="notification-approval" aria-labelledby={'shell-approval-'+item.id}><h4 id={'shell-approval-'+item.id}>{shellTitle(item)}</h4><p>{kindLabels[item.executionKind]} · {actorLabels[item.actor.kind]} {item.actor.id} · 만료 {new Date(item.expiresAt).toLocaleTimeString('ko-KR')}</p>{item.executionKind==='computer-retry'&&<p>승인은 권한만 저장하며 그 자체로 실행 성공은 아닙니다. 외부 에이전트는 같은 원본·정확한 요청으로 다시 호출해야 합니다. 승인 대기 중인 Pi 도구는 같은 run에서 검증 후 계속되며 끝난 run으로 승인을 넘기지 않습니다. VM 권한·할당·용량·취소 검사는 그대로 적용됩니다.</p>}<SshDisclosure item={item}/><details><summary>{revealed.has(item.id)?'정확한 요청 원문 확인':'요청 내용 확인 · 민감한 값 숨김'}</summary><button type="button" aria-pressed={revealed.has(item.id)} onClick={()=>setRevealed(previous=>toggleSelected(previous,item.id))}>{revealed.has(item.id)?'값 숨기기':'값 표시'}</button><pre tabIndex={0}>{JSON.stringify(revealed.has(item.id)?item.body:safePreview(item.body),null,2)}</pre><p>승인 전에 값을 표시하여 실제 요청을 확인하세요. 승인은 서버에 저장된 이 요청 한 건에만 적용됩니다.</p></details><div className="notification-actions"><button type="button" disabled={busy!==null||unavailable||expired(item.expiresAt)||item.executionKind==='ssh-retry'&&!sshBinding(item)} onClick={()=>{decide(item);void mutate(item.id,()=>api('/api/shell/approvals/'+item.id,{decision:'approve'}),item.executionKind==='computer-retry'?'컴퓨터 권한을 승인했습니다. 대기 중인 Pi 또는 외부의 정확한 재호출이 현재 원본 권한을 다시 검사합니다.':item.executionKind==='ssh-retry'?'SSH 명령 권한을 승인했습니다. 에이전트가 같은 요청을 다시 호출해야 실행되며, 이 승인은 실행 성공이 아닙니다.':'호스트 요청의 승인·실행 결과를 갱신했습니다.');}}>한 번 승인</button><button type="button" disabled={busy!==null||unavailable} onClick={()=>{decide(item);void mutate(item.id,()=>api('/api/shell/approvals/'+item.id,{decision:'deny'}),'요청을 거절했습니다.');}}>거절</button>{item.scopeEligible&&item.executionKind!=='ssh-retry'&&policy?.mode==='automatic'&&<button type="button" disabled={busy!==null||unavailable||expired(item.expiresAt)} onClick={()=>{decide(item);void mutate(item.id,()=>api('/api/shell/approvals/'+item.id,{decision:'scope'}),item.executionKind==='computer-retry'?'정확한 컴퓨터 시작의 15분·10회 범위를 승인했습니다. 원본 권한을 다시 검사한 뒤 실행합니다.':'현재 요청을 승인했습니다. 실행이 접수되면 같은 요청자의 정확한 sync 요청만 15분·10회 허용합니다.');}}>{item.executionKind==='computer-retry'?'동일 컴퓨터 시작 자동 승인 · 15분/10회':'동일 sync 자동 승인 · 15분/10회'}</button>}</div></article>)}
   {bridge.map(item=><article key={item.id} id={'notification-approval-'+item.id} tabIndex={-1} className="notification-approval" aria-labelledby={'bridge-approval-'+item.id}><h4 id={'bridge-approval-'+item.id}>{item.tool_id} · {item.resource_name}</h4><p>호스트 bridge · 에이전트 {item.agent_id} · 만료 {new Date(item.expires_at).toLocaleTimeString('ko-KR')}</p><p>{item.risk}</p><details><summary>{revealed.has(item.id)?'정확한 인자·리소스·실행 확인':'인자·리소스·실행 확인 · 민감한 값 숨김'}</summary><button type="button" aria-pressed={revealed.has(item.id)} onClick={()=>setRevealed(previous=>toggleSelected(previous,item.id))}>{revealed.has(item.id)?'값 숨기기':'값 표시'}</button><pre tabIndex={0}>{JSON.stringify({input:revealed.has(item.id)?item.input:safePreview(item.input),inputHash:item.input_hash,resourceId:item.resource_id,resourceRevision:item.resource_revision,run:item.run_id},null,2)}</pre><p>승인 전에 값을 표시하여 입력문·URL을 확인하세요. 자동 범위도 정확한 인자 hash·에이전트·도구 hash·리소스 revision에 결박됩니다.</p></details><div className="notification-actions"><button type="button" disabled={busy!==null||unavailable||expired(item.expires_at)} onClick={()=>{decide(item);void mutate(item.id,()=>api('/api/approvals/'+item.id+'/resolve',{decision:'once'}),'정확한 호스트 bridge 요청을 승인했습니다.');}}>한 번 승인</button><button type="button" disabled={busy!==null||unavailable} onClick={()=>{decide(item);void mutate(item.id,()=>api('/api/approvals/'+item.id+'/resolve',{decision:'deny'}),'요청을 거절했습니다.');}}>거절</button>{item.scopeEligible&&<button type="button" disabled={busy!==null||unavailable||expired(item.expires_at)} onClick={()=>{decide(item);void mutate(item.id,()=>api('/api/approvals/'+item.id+'/resolve',{decision:'scope'}),'정확히 같은 호스트 bridge 요청의 15분 자동 범위를 승인했습니다.');}}>동일 요청 자동 승인 · 15분</button>}</div></article>)}
   {source.map(item=><SourcePatchCard key={item.id} item={item} onOpen={()=>{center.dismissToast('approval:source:'+item.id);center.launch('control-panel','/agent-settings/source-dev');}}/>)}
   {!hostCount&&!center.approvals.loading&&!unavailable&&<p className="notification-empty">대기 중인 호스트 승인이 없습니다.</p>}
  </section>
  <section className="notification-group" aria-labelledby="notification-recent-heading">
   <div className="notification-toolbar"><h3 id="notification-recent-heading">최근 알림 · {center.items.length}건</h3>
    <label><input type="checkbox" checked={all} disabled={!center.items.length} onChange={()=>setSelection(all?new Set():new Set(center.items.map(item=>item.id)))}/>전체 선택</label>
    <button type="button" disabled={!selected.size} onClick={()=>{center.markRead([...selected]);setSelection(new Set());}}>선택 읽음</button>
    <button type="button" disabled={!selected.size} onClick={()=>{center.dismiss([...selected]);setSelection(new Set());}}>선택 지우기</button>
    <button type="button" disabled={!unread} onClick={()=>center.markRead(center.items.map(item=>item.id))}>모두 읽음</button>
    <button type="button" disabled={!center.items.length} onClick={()=>{center.dismiss(center.items.map(item=>item.id));setSelection(new Set());}}>모두 지우기</button>
   </div>
   {center.items.length?<ul className="notification-list">{center.items.map(item=><li key={item.id} data-unread={!read.has(item.id)||undefined} data-tone={item.tone}>
    <input type="checkbox" checked={selected.has(item.id)} aria-label={item.title+' 선택'} onChange={()=>setSelection(previous=>toggleSelected(pruneSelection(previous,center.items),item.id))}/>
    <button type="button" className="notification-row" onClick={()=>center.open(item)} title={item.target?'읽음 표시 후 열기':'읽음 표시'}><span className="notification-meta"><span>{item.source}</span><time dateTime={item.at}>{relativeTime(item.at,center.now)}</time></span><strong>{item.title}</strong><span>{item.body}</span>{item.note&&<small>{item.note}</small>}{!read.has(item.id)&&<span className="notification-unread-label">읽지 않음</span>}</button>
   </li>)}</ul>:<p className="notification-empty">최근 알림이 없습니다. 이 화면을 연 뒤 발생한 결과와 놓친 최근 기록만 표시합니다.</p>}
  </section>
  <section className="notification-group notification-policy" aria-labelledby="notification-policy-heading"><h3 id="notification-policy-heading">호스트 승인 모드{policy?` · ${modeLabels[policy.mode]}`:''}</h3>
   <div className="notification-mode"><label className="host-mode-label">호스트·컴퓨터 작업 모드<select value={modeDraft?.mode??policy?.mode??'security'} disabled={busy!==null||!policy||center.approvals.policyError} onChange={event=>{if(policy)setModeDraft({mode:event.target.value as HostOperationMode,revision:policy.revision});}}><option value="manual">수동</option><option value="security">보안</option><option value="automatic">자동</option></select></label><button type="button" disabled={busy!==null||!modeDraft||!policy||modeDraft.mode===policy.mode||center.approvals.policyError} onClick={()=>{if(modeDraft)void mutate('mode',async()=>{try{return await api('/api/host/approval-policy',modeDraft,'PUT');}finally{setModeDraft(null);}},'모드를 적용했습니다. 이전 자동 범위와 컴퓨터 실행 승인이 무효화되었습니다. 기존 명시적 grant 기록은 보존합니다.');}}>모드 적용</button></div>
   <p>{policy?modeText[policy.mode]:'서버 정책을 불러오는 중입니다.'}</p><p>적용 범위: 호스트 bridge·호스트 작업과 컴퓨터 생성·시작·중지·재시작 요청. 게스트 exec/input·일반 데스크톱 명령·외부 에이전트의 자체 실행 권한은 바꾸지 않습니다. 모드를 바꾸면 이전 자동 범위와 컴퓨터 실행 승인이 무효화됩니다. 기존 명시적 grant 기록과 이미 발생한 효과는 보존합니다.</p>
   <details><summary>활성 자동 범위 · 즉시 회수</summary>{center.approvals.scopes.map(scope=><article key={scope.id}><h4>{scope.method} {scope.path}</h4><p>{actorLabels[scope.actor.kind]} {scope.actor.id} · {scope.remaining}회 남음 · 만료 {new Date(scope.expiresAt).toLocaleTimeString('ko-KR')}</p><p>입력 hash <code>{scope.input_hash}</code></p><button type="button" disabled={busy!==null} onClick={()=>void mutate(scope.id,()=>api('/api/host/approval-scopes/'+scope.id,undefined,'DELETE'),'자동 범위를 회수했습니다.')}>자동 승인 회수</button></article>)}{center.approvals.grants.filter(grant=>grant.automatic_active).map(grant=><article key={grant.id}><h4>{grant.tool_id}</h4><p>에이전트 {grant.agent_id} · 리소스 {grant.resource_id} · 만료 {grant.expires_at?new Date(grant.expires_at).toLocaleTimeString('ko-KR'):'없음'}</p><pre tabIndex={0}>{JSON.stringify(grant.scope,null,2)}</pre><button type="button" disabled={busy!==null} onClick={()=>void mutate(grant.id,()=>api('/api/host/grants/'+grant.id,undefined,'DELETE'),'자동 범위를 회수했습니다.')}>자동 승인 회수</button></article>)}<p>회수·만료는 다음 승인 검사부터 적용됩니다. 진행·완료된 호스트 효과의 취소나 rollback은 아닙니다.</p></details>
  </section>
 </>;
}
/** Upgrade requests waiting for the owner, and tagged releases that need a manual install. Details and decisions live in the upgrade window. */
function UpgradeSection({pending,manual,now,onOpen}:{pending:readonly UpgradeProposal[];manual:readonly UpgradeProposal[];now:number;onOpen:(id:string|null)=>void}){
 return <section className="notification-group" aria-labelledby="notification-upgrade-heading">
  <div className="notification-toolbar"><h3 id="notification-upgrade-heading">AgentOS 업그레이드 · 승인 대기 {pending.length}건</h3><button type="button" onClick={()=>onOpen(null)}>업데이트 기록</button></div>
  {pending.map(item=><article key={item.id} id={'notification-approval-'+item.id} tabIndex={-1} className="notification-approval" aria-labelledby={'upgrade-approval-'+item.id}>
   <h4 id={'upgrade-approval-'+item.id}>{upgradeTitle(item)}</h4>
   <p>{upgradeProposerLabels[item.proposer]} · 파일 {item.files.length}개 · 반영 방식: {reloadLabels[item.reload?.mode??'restart']} · <time dateTime={item.createdAt}>{relativeTime(item.createdAt,now)}</time> · 만료 {new Date(item.expiresAt).toLocaleTimeString('ko-KR')}</p>
   <div className="notification-actions"><button type="button" onClick={()=>onOpen(item.id)}>자세히</button></div>
  </article>)}
  {manual.map(item=><article key={item.id} className="notification-approval" aria-labelledby={'upgrade-manual-'+item.id}>
   <h4 id={'upgrade-manual-'+item.id}>{upgradeLabel(item)} · 직접 설치 필요</h4>
   <p>{upgradeTitle(item)} · <time dateTime={upgradeChangedAt(item)}>{relativeTime(upgradeChangedAt(item),now)}</time></p>
   <p>{item.problems?.[0]?item.problems[0].path+' — '+item.problems[0].reason+(item.problems.length>1?' 외 '+(item.problems.length-1)+'건':''):'자동 업그레이드가 안전하게 적용할 수 없는 변경이 있습니다.'}</p>
   <div className="notification-actions"><button type="button" onClick={()=>onOpen(item.id)}>자세히</button></div>
  </article>)}
  {!pending.length&&!manual.length&&<p className="notification-empty">승인을 기다리는 AgentOS 업그레이드가 없습니다.</p>}
 </section>;
}
interface ToastView {toast:ToastEntry;source:string;time:string;title:string;body:string;tone:string;target:string|null;notification:CenterNotification|null}
/** Banners under the desktop menu bar or just above the mobile tab bar. Pending approvals stay until handled or dismissed; dismissing keeps the notification in the center. */
export function NotificationToasts(){
 const center=useContext(Context),[stack,setStack]=useState<HTMLElement|null>(null),hovered=useRef(false);
 useVisualViewportInsets(stack);
 // Removing a focused toast need not fire blur. Recompute after queue changes as well as on interaction.
 useLayoutEffect(()=>{
  if(!center.toasts.length)hovered.current=false;
  center.pause(hovered.current||!!stack?.contains(document.activeElement));
 },[stack,center.toasts,center.pause]);
 if(!center.enabled)return null;
 const entries=center.toasts.flatMap((toast):ToastView[]=>{
  if(toast.id.startsWith('approval:shell:')){const item=center.approvals.shell.find(entry=>'approval:shell:'+entry.id===toast.id);return item?[{toast,source:toastSources[item.executionKind],time:'만료 '+new Date(item.expiresAt).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'}),title:shellTitle(item),body:actorLabels[item.actor.kind]+' · 정확한 요청을 확인한 뒤 결정하세요.',tone:'warning',target:'notification-approval-'+item.id,notification:null}]:[];}
  if(toast.id.startsWith('approval:bridge:')){const item=center.approvals.bridge.find(entry=>'approval:bridge:'+entry.id===toast.id);return item?[{toast,source:'호스트 bridge 승인 요청',time:'만료 '+new Date(item.expires_at).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'}),title:item.tool_id+' · '+item.resource_name,body:item.risk,tone:'warning',target:'notification-approval-'+item.id,notification:null}]:[];}
  if(toast.id.startsWith('approval:source:')){const item=center.approvals.source.find(entry=>'approval:source:'+entry.id===toast.id);return item?[{toast,source:'AgentOS 소스 패치 승인 요청',time:'만료 '+new Date(item.expires_at).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'}),title:'파일 '+item.files.length+'개 · '+formatBytes(item.total_bytes)+' · 해시 '+item.confirm,body:'메인 에이전트 제안 · 내용은 AgentOS 소스 개발에서 검토하세요.',tone:'warning',target:'notification-approval-'+item.id,notification:null}]:[];}
  if(toast.id.startsWith('approval:upgrade:')){const item=center.approvals.upgrade.find(entry=>'approval:upgrade:'+entry.id===toast.id);return item?[{toast,source:'AgentOS 업그레이드 승인 요청',time:relativeTime(item.createdAt,center.now),title:upgradeTitle(item),body:upgradeProposerLabels[item.proposer]+' · 파일 '+item.files.length+'개 · '+reloadLabels[item.reload?.mode??'restart']+' · 변경 내용을 검토한 뒤 결정하세요.',tone:'warning',target:'notification-approval-'+item.id,notification:null}]:[];}
  const notification=center.items.find(item=>item.id===toast.id);
  return notification?[{toast,source:notification.source,time:relativeTime(notification.at,center.now),title:notification.title,body:notification.body+(notification.note?' '+notification.note:''),tone:notification.tone,target:null,notification}]:[];
 });
 return <section ref={setStack} className="notification-toasts" aria-label="새 알림" aria-live="polite" aria-relevant="additions text" aria-atomic="false"
  onPointerEnter={()=>{hovered.current=true;center.pause(true);}} onPointerLeave={event=>{hovered.current=false;center.pause(event.currentTarget.contains(document.activeElement));}}
  onFocus={()=>center.pause(true)} onBlur={event=>{center.pause(hovered.current||event.currentTarget.contains(event.relatedTarget as Node|null));}}>
  {entries.map(entry=><article key={entry.toast.id} className="notification-toast" data-tone={entry.tone} data-persistent={entry.toast.remaining===null||undefined}>
   <div><div className="notification-toast-copy"><span className="notification-meta"><span>{entry.source}</span><span>{entry.time}</span></span><strong>{entry.title}</strong><p>{entry.body}</p></div>
    <div className="notification-actions">{entry.target&&<button type="button" onClick={()=>{center.dismissToast(entry.toast.id);center.reveal(entry.target!);}}>검토하기</button>}{entry.notification?.target&&<button type="button" onClick={()=>{center.dismissToast(entry.toast.id);center.open(entry.notification!);}}>열기</button>}</div>
   </div>
   <button type="button" className="notification-toast-close" aria-label={entry.title+' 알림 닫기 · 알림 센터에는 남습니다'} onClick={()=>center.dismissToast(entry.toast.id)}><DesktopIcon name="close" size={16}/></button>
  </article>)}
 </section>;
}
