import {useEffect,useRef,useSyncExternalStore} from 'react';
import {useQuery} from '@tanstack/react-query';
import {McpApprovalList} from '@agent-os/contracts/mcp-servers';
import type {DashboardNotice} from '@agent-os/contracts/native-dashboard';
import {api} from './api.ts';
import {agentDashboardQuery} from './agent-dashboard-query.ts';
import {requestChatSession} from './agent-chat-open.ts';
import {subscribeNativeCommands} from './native-bridge.ts';
import {useUpgradeStatus} from './agent-upgrade-status.ts';
import {newNotices,noticeMap,notifyChange,notifyEnabled,notifyOpenMessage,notifyPermission,shouldNotify,showNotice} from './notification-agent.ts';

const subscribe=(listener:()=>void)=>{window.addEventListener(notifyChange,listener);window.addEventListener('storage',listener);return()=>{window.removeEventListener(notifyChange,listener);window.removeEventListener('storage',listener);};};
export const useNotifySetting=()=>useSyncExternalStore(subscribe,notifyEnabled,()=>false);

/**
 * Watches the dashboard, MCP approvals and upgrades while the setting is on, and notifies about what is new while the tab is hidden.
 * `openSession` opens a conversation (a click on the notification, the service worker's message).
 */
export function useAgentNotifications(openSession:(id:string)=>void){
 const enabled=useNotifySetting(),seen=useRef<Map<string,DashboardNotice>|null>(null);
 const dashboard=useQuery({...agentDashboardQuery(),enabled,refetchIntervalInBackground:true});
 const approvals=useQuery({queryKey:['mcp-approvals'],queryFn:async()=>McpApprovalList.parse(await api('/api/mcp/approvals')),refetchInterval:15_000,refetchIntervalInBackground:true,retry:false,enabled});
 const upgrades=useUpgradeStatus(enabled);
 const open=useRef(openSession);open.current=openSession;
 useEffect(()=>{
  if(!enabled){seen.current=null;return;}
  if(!dashboard.data)return;
  const current=noticeMap(dashboard.data,approvals.data?.items,upgrades.data?.items),fresh=newNotices(seen.current,current);
  seen.current=current;
  if(!shouldNotify({enabled,permission:notifyPermission(),hidden:document.visibilityState==='hidden'}))return;
  for(const notice of fresh.slice(0,5))void showNotice(notice,id=>{if(id)open.current(id);});
 },[enabled,dashboard.data,approvals.data,upgrades.data]);
 // A click on a notification: the service worker focuses this tab and tells it which conversation to open.
 // The macOS AgentOS app (apps/desktop-mac) asks the page to open a conversation (notification click, quick chat).
 useEffect(()=>subscribeNativeCommands({openSession:requestChatSession}),[]);
 useEffect(()=>{
  if(!('serviceWorker' in navigator))return;
  const handle=(event:MessageEvent)=>{const data=event.data as {type?:string;sessionId?:string|null}|null;if(data?.type===notifyOpenMessage&&typeof data.sessionId==='string')requestChatSession(data.sessionId);};
  navigator.serviceWorker.addEventListener('message',handle);
  return()=>navigator.serviceWorker.removeEventListener('message',handle);
 },[]);
}
