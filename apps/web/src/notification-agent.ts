import type {NativeDashboard,DashboardNotice} from '@agent-os/contracts/native-dashboard';
import type {McpApprovalView} from '@agent-os/contracts/mcp-servers';
import type {UpgradeProposal} from '@agent-os/contracts/upgrade';

/**
 * Browser notifications of the agent chat: a run ended or failed, a question waits, an MCP call or an upgrade waits for approval.
 * Only while a tab with the agent chat is open (there is no server push) and only while that tab is hidden. Off by default; the
 * setting is local to this browser.
 */
export const notifyKey='agentos.chat.notify',notifyChange='agentos:chat-notify';
export const notifyOpenMessage='agentos:open-session';
export const notifyScope='탭(에이전트 채팅 화면)이 열려 있을 때만 알립니다. 서버 푸시는 없어 탭을 닫으면 알림이 오지 않습니다.';

export const notifyEnabled=():boolean=>{try{return localStorage.getItem(notifyKey)==='1';}catch{return false;}};
export function setNotifyEnabled(value:boolean){
 try{if(value)localStorage.setItem(notifyKey,'1');else localStorage.removeItem(notifyKey);}catch{/* private mode: the setting stays off */}
 if(typeof window!=='undefined')window.dispatchEvent(new Event(notifyChange));
}
export const notifySupported=()=>typeof Notification!=='undefined';
export const notifyPermission=():NotificationPermission|'unsupported'=>notifySupported()?Notification.permission:'unsupported';

/** The one condition for showing a notification: switched on, permitted, and the tab is not in front. */
export function shouldNotify(input:{enabled:boolean;permission:NotificationPermission|'unsupported';hidden:boolean}):boolean{
 return input.enabled&&input.permission==='granted'&&input.hidden;
}

/** Everything that can ask for a notification, by a stable key (a key never notifies twice). */
export function noticeMap(dashboard:NativeDashboard|undefined,approvals:readonly McpApprovalView[]|undefined,upgrades:readonly Pick<UpgradeProposal,'id'|'state'|'summary'|'version'>[]|undefined):Map<string,DashboardNotice>{
 const map=new Map<string,DashboardNotice>();
 const asked=new Set((dashboard?.questions??[]).map(item=>item.runId));
 for(const item of dashboard?.questions??[])map.set('ask:'+item.runId,{key:'ask:'+item.runId,kind:'question',title:'질문 대기 · '+item.title,body:item.question,sessionId:item.sessionId});
 for(const item of dashboard?.recent??[]){
  if(asked.has(item.runId)||item.state==='cancelled')continue;
  const failed=item.state==='failed'||item.state==='interrupted';
  map.set('run:'+item.runId,{key:'run:'+item.runId,kind:failed?'failed':'finished',title:(failed?'실행 실패 · ':'실행 완료 · ')+item.title,body:failed?'오류가 났습니다. 눌러서 확인하세요.':'작업이 끝났습니다.',sessionId:item.sessionId});
 }
 for(const item of approvals??[])if(item.status==='pending')map.set('mcp:'+item.id,{key:'mcp:'+item.id,kind:'approval',title:'MCP 승인 대기',body:item.server+' · '+item.tool,sessionId:item.sessionId||null});
 for(const item of upgrades??[])if(item.state==='pending'){
  const line=item.summary.split('\n').map(text=>text.replace(/^#+\s*/,'').trim()).find(Boolean)??'';
  map.set('upg:'+item.id,{key:'upg:'+item.id,kind:'upgrade',title:'업그레이드 승인 대기',body:((item.version?item.version+' · ':'')+line).slice(0,120)||'승인을 기다립니다.',sessionId:null});
 }
 return map;
}
/** What is new since the last snapshot. The first snapshot (null before) is only a baseline: opening the page notifies about nothing. */
export function newNotices(before:ReadonlyMap<string,DashboardNotice>|null,after:ReadonlyMap<string,DashboardNotice>):DashboardNotice[]{
 if(!before)return [];
 return [...after.values()].filter(item=>!before.has(item.key));
}

/** Shows one notification (through the service worker when there is one, so a click works with the page in the background). */
export async function showNotice(notice:DashboardNotice,open:(sessionId:string|null)=>void){
 const options:NotificationOptions={body:notice.body,tag:notice.key,icon:'/icon-192.png',data:{sessionId:notice.sessionId}};
 try{
  const registration=typeof navigator!=='undefined'&&'serviceWorker' in navigator?await navigator.serviceWorker.getRegistration():undefined;
  if(registration){await registration.showNotification(notice.title,options);return;}
 }catch{/* fall back to a page notification */}
 const note=new Notification(notice.title,options);
 note.onclick=()=>{window.focus();open(notice.sessionId);note.close();};
}
