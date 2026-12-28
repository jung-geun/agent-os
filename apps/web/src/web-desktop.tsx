import {trackOverlay,untrackOverlay} from './overlay-placement.ts';
import {MainVoiceContext,useVoiceCall,VoiceCallBar,VoiceCallButton,VoiceCallDetails} from './voice-call.tsx';
import {memo,useCallback,useEffect,useLayoutEffect,useMemo,useReducer,useRef,useState,type CSSProperties,type Dispatch,type MouseEvent,type PointerEvent} from 'react';
import {MemoryRouter,useLocation,useNavigate,useNavigationType} from 'react-router';
import {useQuery} from '@tanstack/react-query';
import {z} from 'zod';
import {api,ApiError,setApiSession} from './api.ts';
import {AppRoutes} from './app-routes.tsx';
import {DesktopIcon} from './desktop-icons.tsx';
import {application,applicationForPath,desktopShortcutApplications} from './web-desktop-apps.ts';
import {WebDesktopContext,WebWindowContext,type DesktopTheme,type WebAppId,type WebDesktopAPI,type WebWindowAPI} from './web-desktop-context.tsx';
import {desktopReducer,emptyDesktop,initialRectangle,projectRectangle,screenLayoutOperation,windowFrame,type DesktopAction,type DesktopBounds,type DesktopWindowState,type WindowRectangle} from './web-desktop-state.ts';
import {SystemMetricsProvider} from './system-metrics-query.tsx';
import {SystemMemoryProvider} from './system-memory-query.tsx';
import {DesktopResourceWidget} from './desktop-resource-widget.tsx';
import {MenubarStatusItems,MenubarStatusPopover,MenubarStatusProvider} from './menubar.tsx';
import {UpdateIndicator} from './update-indicator.tsx';
import {compactDesktopQuery} from './menubar-state.ts';
import {resizeEdges,resizedRectangle,type ResizeEdge} from './web-desktop-geometry.ts';
import {safePath,serializeDesktop,restoreDesktop,type WindowScrollPosition} from './web-desktop-persistence.ts';
import {useWindowScroll} from './web-desktop-scroll.ts';
import {DesktopAccountMenu,type DesktopAccountMenuProps} from './desktop-account-menu.tsx';
import {DesktopApplications,DesktopDock,DesktopSpotlight} from './desktop-applications.tsx';
import {useWebShell,type ShellSession} from './web-shell.ts';
import {NotificationBell,NotificationCenterProvider,NotificationPanel,NotificationToasts,notificationPanelId,useNotificationCount} from './notification-center.tsx';
import {useMobileShell} from './mobile-shell.ts';
import {MobileTabBar} from './mobile-tab-bar.tsx';
import {StandaloneActivityStatus,StandaloneControlProvider,readStandaloneCursor} from './standalone-control.tsx';
import {AgentOSComputerViewport} from './agentos-computer-viewport.tsx';
import {SHARED_DESKTOP_DEFAULT_PINS,SHARED_DESKTOP_MAX_EXTENT,SHARED_DESKTOP_MAX_PINS,SHARED_DESKTOP_MAX_SNAPSHOT,assertScreenSharedOperations,fitSharedRectangle,type SharedDesktopDocument,type SharedDesktopOperation} from '@agent-os/contracts/shared-desktop';
import {useSharedDesktop} from './use-shared-desktop.ts';
import {feedScreenOverlay} from './screen-overlay-store.ts';
import {restoreOperations,settleRemoteClose} from './shared-desktop-close.ts';
import {SharedDesktopStatusChip,SharedPeerCursors} from './shared-desktop-presence.tsx';
import './web-shell.css';

const singleWindowQuery='(max-width:1099px)';
const desktopLaunchers=desktopShortcutApplications.filter(app=>app.id!=='resource-monitor'),monitor=application('resource-monitor');
const themes:readonly DesktopTheme[]=['harbor','slate','mist'];
const Health=z.object({ready:z.boolean()});
function windowPath(path:string){const url=new URL(path,window.location.origin);return (url.pathname==='/workspace'||url.pathname==='/openclaw'?'/external-agents':url.pathname)+url.search;}
function browserPath(path:string){return windowPath(path);}
function initialBounds():DesktopBounds{return {width:window.innerWidth,height:Math.max(260,window.innerHeight-112)};}
/** Wide screens: widget lives on the desktop layer (windows pass over it). Compact: persistent top band. */
function useCompactDesktop(){const [compact,setCompact]=useState(()=>window.matchMedia(compactDesktopQuery).matches);useEffect(()=>{const media=window.matchMedia(compactDesktopQuery),update=()=>setCompact(media.matches);media.addEventListener('change',update);return()=>media.removeEventListener('change',update);},[]);return compact;}
type HistoryMode='push'|'replace'|'none';
type SeedOperation=Extract<SharedDesktopOperation,{op:'seed-once-if-absent'}>;
const layoutKey=(ownerId:string)=>'agent-os-desktop-layout:v1:'+ownerId,dockKey=(ownerId:string)=>'agent-os.desktop.dock.v1.'+encodeURIComponent(ownerId),themeKey='agent-os-desktop-theme';
/** Read the retired per-browser layout once. It only seeds an absent server document and is removed after the server answers. */
function legacyDesktop(ownerId:string):{seed:SeedOperation|null;keys:string[]}{
 const keys=[layoutKey(ownerId),dockKey(ownerId),themeKey],seed:SeedOperation={op:'seed-once-if-absent'};
 try{
  const raw=localStorage.getItem(layoutKey(ownerId)),restored=raw?restoreDesktop(raw):null;
  if(restored){const snapshot=serializeDesktop(restored.state,restored.scrolls);if(snapshot.length<=SHARED_DESKTOP_MAX_SNAPSHOT)seed.snapshot=snapshot;}
  const pins=localStorage.getItem(dockKey(ownerId));
  if(pins&&pins.length<=4096){const value:unknown=JSON.parse(pins);if(value&&typeof value==='object'&&'version' in value&&value.version===1&&'pins' in value&&Array.isArray(value.pins))seed.pins=value.pins.filter((pin:unknown):pin is string=>typeof pin==='string'&&pin.length<=64).slice(0,100);}
  const theme=localStorage.getItem(themeKey);if(themes.includes(theme as DesktopTheme))seed.theme=theme as DesktopTheme;
 }catch{/* An unreadable legacy copy is simply not migrated. */}
 return {seed:seed.snapshot!==undefined||seed.pins!==undefined||seed.theme!==undefined?seed:null,keys};
}
/** A typed or linked URL is an explicit open; reload and history restoration show the server state as it is. */
function explicitNavigation(){const entry=performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming|undefined;return !entry||entry.type==='navigate';}
function Clock(){const [now,setNow]=useState(()=>new Date());useEffect(()=>{const timer=setInterval(()=>setNow(new Date()),30000);return()=>clearInterval(timer);},[]);return <time className="desktop-clock" dateTime={now.toISOString()} title={now.toLocaleDateString('ko-KR',{dateStyle:'full'})}>{now.toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false})}</time>;}

interface NavigationProps {id:string;path:string;version:number;onLocation:(id:string,path:string,navigation:'POP'|'PUSH'|'REPLACE')=>void}
function WindowNavigation({id,path,version,onLocation}:NavigationProps){
 const navigate=useNavigate(),location=useLocation(),navigation=useNavigationType(),applied=useRef(version);
 useLayoutEffect(()=>{if(applied.current!==version){applied.current=version;void navigate(path,{replace:true});}},[navigate,path,version]);
 useEffect(()=>{if(location.pathname==='/sign-in'||location.pathname==='/consent'){window.location.assign(location.pathname+location.search);return;}onLocation(id,location.pathname+location.search,navigation);},[id,location.pathname,location.search,navigation,onLocation]);
 return null;
}
interface ContentProps extends NavigationProps {initialPath:string}
const WindowContent=memo(function WindowContent({initialPath,...navigation}:ContentProps){return <MemoryRouter initialEntries={[initialPath]}><WindowNavigation {...navigation}/><AppRoutes/></MemoryRouter>;});
interface Drag {kind:'move'|ResizeEdge;startX:number;startY:number;rectangle:WindowRectangle;latest:WindowRectangle}
interface FrameProps {mobile:boolean;model:DesktopWindowState;active:boolean;hidden:boolean;z:number;bounds:DesktopBounds;dispatch:Dispatch<DesktopAction>;openApp:(id:WebAppId,path?:string)=>void;closeWindow:(id:string)=>void;registerGuard:(id:string,guard:()=>Promise<void>)=>()=>void;onLocation:NavigationProps['onLocation'];scrollPosition:WindowScrollPosition|undefined;onScrollPosition:(id:string,position:WindowScrollPosition)=>void}
/**
 * Windows render at real pixels: the shared rectangle is projected into this workspace and only a local move/resize publishes geometry.
 * On the mobile shell an app has no frame at all (no title bar, window buttons or resize edges): it fills the screen and the tab bar switches and closes apps.
 */
function DesktopWindow({mobile,model,active,hidden,z,bounds,dispatch,openApp,closeWindow,registerGuard,onLocation,scrollPosition,onScrollPosition}:FrameProps){
 const element=useRef<HTMLElement>(null),content=useRef<HTMLDivElement>(null),drag=useRef<Drag|null>(null),definition=application(model.app);
 const localScrollAt=useRef(0),screen=windowFrame(model,bounds);
 const saveScroll=useCallback((position:WindowScrollPosition)=>{localScrollAt.current=Date.now();onScrollPosition(model.id,position);},[model.id,onScrollPosition]);
 const scrollEnabled=!hidden&&!model.closed&&model.closingToken===null&&(bounds.width>=720||active);
 useWindowScroll({element:content,path:model.path,enabled:scrollEnabled,position:scrollPosition,onPosition:saveScroll});
 // Follow another client's scroll for the same route, but never fight this client's own recent scrolling.
 useEffect(()=>{const root=content.current;if(!root||!scrollEnabled||!scrollPosition||scrollPosition.path!==model.path||Date.now()-localScrollAt.current<1000)return;if(Math.abs(root.scrollLeft-scrollPosition.left)<1&&Math.abs(root.scrollTop-scrollPosition.top)<1)return;root.scrollTo({left:scrollPosition.left,top:scrollPosition.top,behavior:'instant'});},[scrollEnabled,model.path,scrollPosition?.path,scrollPosition?.left,scrollPosition?.top]);
 const activate=()=>{if(!active)dispatch({type:'activate',id:model.id});};
 const setTitle=useCallback((title:string)=>dispatch({type:'title',id:model.id,title}),[dispatch,model.id]);
 const registerCloseGuard=useCallback((guard:()=>Promise<void>)=>registerGuard(model.id,guard),[model.id,registerGuard]);
 const acceptingInput=!model.closed&&model.closingToken===null;
 const context=useMemo<WebWindowAPI>(()=>({id:model.id,app:model.app,active:active&&!hidden,acceptingInput,setTitle,registerCloseGuard}),[active,hidden,acceptingInput,model.id,model.app,setTitle,registerCloseGuard]);
 function begin(event:PointerEvent<HTMLElement>,kind:'move'|ResizeEdge){
  if(mobile||drag.current||event.button!==0||model.maximized||window.matchMedia(singleWindowQuery).matches||event.target instanceof Element&&event.target.closest('.desktop-window-controls'))return;
  event.preventDefault();activate();event.currentTarget.setPointerCapture(event.pointerId);drag.current={kind,startX:event.clientX,startY:event.clientY,rectangle:screen,latest:screen};if(element.current)element.current.dataset.interacting='true';
 }
 function move(event:PointerEvent<HTMLElement>){const current=drag.current;if(!current||!event.currentTarget.hasPointerCapture(event.pointerId))return;const dx=event.clientX-current.startX,dy=event.clientY-current.startY;current.latest=current.kind==='move'?projectRectangle({...current.rectangle,x:current.rectangle.x+dx,y:current.rectangle.y+dy},bounds):resizedRectangle(current.rectangle,current.kind,dx,dy,bounds);const style=element.current?.style,next=current.latest;if(style){style.setProperty('--window-x',next.x+'px');style.setProperty('--window-y',next.y+'px');style.setProperty('--window-w',next.width+'px');style.setProperty('--window-h',next.height+'px');}}
 function end(event:PointerEvent<HTMLElement>){if(!drag.current)return;const {rectangle,latest}=drag.current;drag.current=null;if(element.current)element.current.dataset.interacting='false';if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);if(latest.x!==rectangle.x||latest.y!==rectangle.y||latest.width!==rectangle.width||latest.height!==rectangle.height)dispatch({type:'rectangle',id:model.id,rectangle:latest,bounds});}
 function crossApp(event:MouseEvent<HTMLElement>){if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey||event.defaultPrevented)return;const anchor=event.target instanceof Element?event.target.closest('a'):null;if(!anchor||anchor.target&&anchor.target!=='_self'||anchor.hasAttribute('download'))return;const href=anchor.getAttribute('href');if(!href||href.startsWith('#'))return;const url=new URL(href,window.location.origin);if(url.origin!==window.location.origin)return;const app=applicationForPath(url.pathname);if(app&&app!==model.app){event.preventDefault();openApp(app,windowPath(url.pathname+url.search));}}
 const style={'--window-x':screen.x+'px','--window-y':screen.y+'px','--window-w':screen.width+'px','--window-h':screen.height+'px','--window-z':z} as CSSProperties;
 return <WebWindowContext.Provider value={context}><section ref={element} className="desktop-window" style={style} hidden={hidden} data-app={model.app} data-active={active} data-maximized={model.maximized} data-frame={mobile?'none':undefined} tabIndex={mobile?-1:undefined} aria-labelledby={mobile?undefined:'window-title-'+model.id} aria-label={mobile?model.title:undefined} onPointerDownCapture={activate} onFocusCapture={activate} onClickCapture={crossApp}>
  {!mobile&&<header className="desktop-window-titlebar" onPointerDown={event=>begin(event,'move')} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onDoubleClick={event=>{if(!window.matchMedia(singleWindowQuery).matches&&!(event.target instanceof Element&&event.target.closest('button')))dispatch({type:'maximize',id:model.id});}}>
   <div className="desktop-window-title" tabIndex={0} aria-label={model.title+' 창 이동: 방향키'} onKeyDown={event=>{if(!event.key.startsWith('Arrow')||bounds.width<720||model.maximized)return;event.preventDefault();const step=event.shiftKey?32:12;dispatch({type:'rectangle',id:model.id,bounds,rectangle:{...screen,x:screen.x+(event.key==='ArrowLeft'?-step:event.key==='ArrowRight'?step:0),y:screen.y+(event.key==='ArrowUp'?-step:event.key==='ArrowDown'?step:0)}});}}><DesktopIcon name={definition.icon} size={18}/><span id={'window-title-'+model.id}>{model.title}</span></div>
   <div className="desktop-window-controls" aria-label="창 제어"><button type="button" className="desktop-window-close" aria-label={model.title+' 닫기'} title="창 닫기 · 수락된 작업은 계속됩니다" disabled={model.closingToken!==null} onClick={()=>closeWindow(model.id)}><DesktopIcon name="close"/></button><button type="button" className="desktop-window-minimize" aria-label={model.title+' 최소화'} title="최소화" onClick={()=>dispatch({type:'minimize',id:model.id})}><DesktopIcon name="minimize"/></button><button type="button" className="desktop-window-zoom" aria-label={model.title+(model.maximized?' 크기 복원':' 최대화')} title={model.maximized?'크기 복원':'최대화'} onClick={()=>dispatch({type:'maximize',id:model.id})}><DesktopIcon name={model.maximized?'restore':'maximize'}/></button></div>
  </header>}
  {model.closeError&&<p className="desktop-window-error" role="alert">{model.closeError}</p>}
  {model.closingToken&&<p className="desktop-window-error" role="status">연결과 마이크 정지 확인 중…</p>}
  <div ref={content} className="desktop-window-content" inert={!acceptingInput}><WindowContent id={model.id} initialPath={model.initialPath} path={model.requestedPath} version={model.requestVersion} onLocation={onLocation}/></div>
  {!active&&<div className="desktop-iframe-shield" onPointerDown={event=>{event.preventDefault();activate();}}/>}
  {!mobile&&!model.maximized&&resizeEdges.map(edge=><div key={edge} className="desktop-window-resize" data-edge={edge} role={edge==='se'?'separator':undefined} aria-label={edge==='se'?model.title+' 크기 조절':undefined} aria-orientation={edge==='se'?'horizontal':undefined} aria-valuemin={edge==='se'?Math.min(340,bounds.width-16):undefined} aria-valuemax={edge==='se'?bounds.width-16:undefined} aria-valuenow={edge==='se'?Math.round(screen.width):undefined} aria-valuetext={edge==='se'?Math.round(screen.width)+' × '+Math.round(screen.height):undefined} tabIndex={edge==='se'?0:undefined} onPointerDown={event=>begin(event,edge)} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onKeyDown={event=>{if(!event.key.startsWith('Arrow')||bounds.width<720)return;event.preventDefault();dispatch({type:'rectangle',id:model.id,bounds,rectangle:resizedRectangle(screen,edge,event.key==='ArrowLeft'?-16:event.key==='ArrowRight'?16:0,event.key==='ArrowUp'?-16:event.key==='ArrowDown'?16:0,bounds)});}}/>)}
 </section></WebWindowContext.Provider>;
}

/** Mobile top bar: the current app's name in place of the brand ("홈" on the app shortcuts). */
function MobileAppTitle({model}:{model:DesktopWindowState|undefined}){
 const app=model?application(model.app):null;
 return <div className="mobile-app-title">{app?<DesktopIcon name={app.icon} size={20}/>:<DesktopIcon name="desktop" size={20}/>}<span>{app?.title??'홈'}</span></div>;
}
/** The owner's account menu; on the mobile shell it also carries the notification badge and the notification center. */
function ShellAccountMenu({mobile,...props}:DesktopAccountMenuProps&{mobile:boolean}){
 const count=useNotificationCount();
 const notifications=mobile&&count.enabled?{badge:count.badge,label:count.label,panel:<NotificationPanel activity={<StandaloneActivityStatus/>}/>,popoverId:notificationPanelId}:undefined;
 return <DesktopAccountMenu {...props} notifications={notifications}/>;
}

export function WebDesktop(){
 const session=useQuery({queryKey:['shell-session'],queryFn:async()=>{const value=await api<ShellSession>('/api/shell/session');setApiSession(value.csrfToken);return value;},refetchInterval:10000});
 useEffect(()=>{if(session.error instanceof ApiError&&session.error.status===401)window.location.assign('/sign-in');},[session.error]);
 if(!session.data)return <main className="auth"><h1>Agent OS</h1>{session.error?<p role="alert">{session.error instanceof Error?session.error.message:'데스크톱 인증을 확인하지 못했습니다.'}</p>:<p role="status">데스크톱 인증 확인 중…</p>}</main>;
 return <OwnerDesktop key={session.data.principal.id} ownerId={session.data.principal.id} agent={!!session.data.agent}/>;
}
function OwnerDesktop({ownerId,agent}:{ownerId:string;agent:boolean}){
 // NotificationCenter owns its markup; track only its panel here, not its toasts.
 useEffect(()=>{
  let panel:HTMLElement|null=null;
  const toggle=(event:Event)=>{
   const target=event.target;if(!(target instanceof HTMLElement)||target.id!==notificationPanelId||!target.matches('.notification-anchor > .notification-center[popover]'))return;
   if(target.matches(':popover-open')){
    const trigger=target.parentElement?.querySelector<HTMLElement>(':scope > .notification-bell');if(!trigger)return;
    panel=target;trackOverlay(target,trigger,{onHidden:()=>{if(target.matches(':popover-open'))target.hidePopover();}});
   }else{untrackOverlay(target);if(panel===target)panel=null;}
  };
  document.addEventListener('toggle',toggle,true);
  return()=>{document.removeEventListener('toggle',toggle,true);if(panel)untrackOverlay(panel);};
 },[]);
 const [clientId]=useState(()=>crypto.randomUUID()),[legacy]=useState(()=>agent?{seed:null,keys:[] as string[]}:legacyDesktop(ownerId));
 const shared=useSharedDesktop(clientId,{seed:()=>legacy.seed,onSeedSettled:()=>{for(const key of legacy.keys){try{localStorage.removeItem(key);}catch{/* The server document is authoritative either way. */}}},onUnauthorized:()=>window.location.assign('/sign-in'),onEvent:feedScreenOverlay});
 const doc=shared.view.document,submitShared=shared.submit,publishCursor=shared.cursor;
 const [state,dispatch]=useReducer(desktopReducer,emptyDesktop),[bounds,setBounds]=useState(initialBounds),[selected,setSelected]=useState(''),[notice,setNotice]=useState(''),[pinNotice,setPinNotice]=useState('');
 const [keyboardNavigation,setKeyboardNavigation]=useState(false),[loggingOut,setLoggingOut]=useState(false);
 const compact=useCompactDesktop(),mobile=useMobileShell(),theme:DesktopTheme=doc?.theme??'harbor',pins=(doc?.pins??SHARED_DESKTOP_DEFAULT_PINS) as WebAppId[];
 const stateRef=useRef(state),docRef=useRef(doc),pinsRef=useRef(pins),boundsRef=useRef(bounds);stateRef.current=state;docRef.current=doc;pinsRef.current=pins;boundsRef.current=bounds;
 // Windows remotely closed (or whose close failed) stay mounted until their local guards settle.
 const retain=useRef(new Set<string>()),intent=useRef<HistoryMode|null>(null),remoteChange=useRef(false),scrollTimers=useRef(new Map<WebAppId,number>());
 const stage=useRef<HTMLDivElement>(null),guards=useState(()=>new Map<string,Set<()=>Promise<void>>>())[0],historyVersion=useRef(-1),deepLink=useRef(explicitNavigation());
 const health=useQuery({queryKey:['desktop-system-health'],queryFn:async()=>{const response=await fetch('/health/ready',{credentials:'same-origin'});if(response.status!==200&&response.status!==503)throw Error('시스템 상태를 읽지 못했습니다');return Health.parse(await response.json());},enabled:!agent,refetchInterval:agent?false:5000});
 useLayoutEffect(()=>{const node=stage.current;if(!node)return;const observer=new ResizeObserver(()=>setBounds({width:node.clientWidth,height:node.clientHeight}));observer.observe(node);return()=>observer.disconnect();},[]);
 /** Every local intention becomes explicit shared operations; the reconciled document then drives local state. */
 const submit=useCallback((operations:SharedDesktopOperation[],historyMode:HistoryMode='push')=>{
  // Screen navigation stays local: the shared server deliberately returns placeholder routes.
  const allowed:SharedDesktopOperation[]=[];let refused=false;
  for(const operation of operations){
   try{const projected=agent?screenLayoutOperation(operation):operation;if(projected)allowed.push(projected);}
   catch{refused=true;}
  }
  if(refused)setNotice('에이전트 화면은 소유자 전용 창과 외형을 변경할 수 없습니다.');
  if(!allowed.length)return;
  intent.current=historyMode;submitShared(allowed);
 },[agent,submitShared]);
 const reconcile=useCallback((document:SharedDesktopDocument)=>{
  const historyMode=intent.current??'replace';remoteChange.current=intent.current===null;intent.current=null;
  const fresh:Partial<Record<WebAppId,string>>={};for(const window of document.windows)fresh[window.app]=crypto.randomUUID();
  dispatch({type:'shared',document,fresh,retain:new Set(retain.current),historyMode,localRoutes:agent});
 },[agent]);
 /** Put a window that could not settle its close back on the shared display instead of fabricating a shutdown. */
 const restoreShared=useCallback((model:DesktopWindowState)=>submit(restoreOperations(model),'none'),[submit]);
 const remoteClose=useCallback((model:DesktopWindowState)=>settleRemoteClose(model,{
  dispatch,guards:id=>[...(guards.get(id)??[])],notice:setNotice,restore:operations=>submit(operations,'none'),
  release:id=>{retain.current.delete(id);if(docRef.current)reconcile(docRef.current);},
 }),[guards,reconcile,submit]);
 useLayoutEffect(()=>{
  if(!doc)return;
  const present=new Set(doc.windows.map(window=>window.app));
  for(const window of stateRef.current.windows){
   if(window.closed)continue;
   if(retain.current.has(window.id)){if(present.has(window.app)&&window.closingToken===null)retain.current.delete(window.id);continue;}
   if(!present.has(window.app)&&window.closingToken===null){retain.current.add(window.id);void remoteClose(window);}
  }
  reconcile(doc);
 },[doc,reconcile,remoteClose]);
 const openApp=useCallback((app:WebAppId,path?:string,historyMode:HistoryMode='push')=>{
  const route=path===undefined?null:safePath(windowPath(path),app);
  if(app==='tasks'&&route===null){setNotice('작업 상세는 작업 링크에서 열 수 있습니다.');return;}
  const rectangle=fitSharedRectangle(initialRectangle(application(app),docRef.current?.windows.length??0,boundsRef.current));
  if(agent){
   try{assertScreenSharedOperations([{op:'open',app}]);}
   catch{setNotice('에이전트 화면은 소유자 전용 창을 열 수 없습니다.');return;}
   dispatch({type:'open',app,id:crypto.randomUUID(),...route===null?{}:{path:route},bounds:boundsRef.current,historyMode});
  }
  submit([{op:'open',app,...route===null?{}:{path:route},rectangle}],historyMode);
 },[agent,submit]);
 const showDesktop=useCallback(()=>submit([{op:'show-desktop'}]),[submit]);
 const setTheme=useCallback((value:DesktopTheme)=>submit([{op:'theme',theme:value}],'none'),[submit]);
 const togglePin=useCallback((app:WebAppId)=>{
  if(pinsRef.current.includes(app)){setPinNotice('');submit([{op:'unpin',app}],'none');return;}
  if(app==='tasks')return;
  if(pinsRef.current.length>=SHARED_DESKTOP_MAX_PINS){setPinNotice(`Dock에는 최대 ${SHARED_DESKTOP_MAX_PINS}개 앱을 고정할 수 있습니다.`);return;}
  setPinNotice('');submit([{op:'pin',app}],'none');
 },[submit]);
 /** Shared presentation intents (including shell commands) become operations; local bookkeeping stays local. */
 const perform=useCallback((action:DesktopAction)=>{
  const model='id' in action?stateRef.current.windows.find(window=>window.id===action.id):undefined;
  switch(action.type){
   case 'open':openApp(action.app,action.path,action.historyMode);return;
   case 'desktop':submit([{op:'show-desktop'}],action.historyMode??'push');return;
   case 'activate':if(model)submit([{op:'focus',app:model.app}],action.historyMode??'push');return;
   case 'minimize':if(model)submit([{op:'patch',app:model.app,minimized:true}]);return;
   case 'maximize':if(model){const current=docRef.current?.windows.find(window=>window.app===model.app);submit([{op:'patch',app:model.app,maximized:!(current?.maximized??model.maximized)}],'none');}return;
   case 'rectangle':if(model)submit([{op:'patch',app:model.app,rectangle:fitSharedRectangle(projectRectangle(action.rectangle,boundsRef.current))}],'none');return;
   case 'bounds':case 'shared':return;
   default:dispatch(action);
  }
 },[openApp,submit]);
 const registerGuard=useCallback((id:string,guard:()=>Promise<void>)=>{let set=guards.get(id);if(!set){set=new Set();guards.set(id,set);}set.add(guard);return()=>{set!.delete(guard);if(!set!.size)guards.delete(id);};},[guards]);
 const desktop=useMemo<WebDesktopAPI>(()=>({agent,openApp,showDesktop,theme,setTheme,mobile}),[agent,openApp,showDesktop,theme,setTheme,mobile]);
 const closeWindow=useCallback(async(id:string,mayCommit:()=>boolean=()=>true)=>{
  const model=stateRef.current.windows.find(window=>window.id===id);if(!model)return;
  const token=crypto.randomUUID();dispatch({type:'closing',id,token});
  try{await Promise.all([...(guards.get(id)??[])].map(guard=>guard()));if(!mayCommit())throw Error('소유자 입력이 우선하여 창 닫기를 취소했습니다.');}
  catch(error){
   dispatch({type:'close-error',id,token,message:error instanceof Error?error.message:'연결 종료를 확인하지 못해 창을 열어 두었습니다.'});
   // Another client closed it meanwhile: keep it open here and on the shared display.
   if(docRef.current&&!docRef.current.windows.some(window=>window.app===model.app)){retain.current.add(id);restoreShared(model);}
   throw error;
  }
  retain.current.delete(id);dispatch({type:'closed',id,token});submit([{op:'close',app:model.app}]);
 },[guards,restoreShared,submit]);
 const onLocation=useCallback((id:string,path:string,navigation:'POP'|'PUSH'|'REPLACE')=>{
  dispatch({type:'location',id,path,navigation});
  if(agent)return;
  const model=stateRef.current.windows.find(window=>window.id===id),current=model&&docRef.current?.windows.find(window=>window.app===model.app),route=model?safePath(path,model.app):null;
  if(model&&current&&route!==null&&route!==current.path)submit([{op:'patch',app:model.app,path:route}],navigation==='PUSH'?'push':'replace');
 },[agent,submit]);
 const onScrollPosition=useCallback((id:string,position:WindowScrollPosition)=>{
  if(agent)return;
  const model=stateRef.current.windows.find(window=>window.id===id);if(!model)return;
  const app=model.app,current=docRef.current?.windows.find(window=>window.app===app);
  if(!current||safePath(position.path,app)!==current.path)return;
  clearTimeout(scrollTimers.current.get(app));scrollTimers.current.delete(app);
  const left=Math.round(position.left),top=Math.round(position.top),published=current.scroll??{left:0,top:0};
  if(Math.abs(published.left-left)<1&&Math.abs(published.top-top)<1)return;
  scrollTimers.current.set(app,window.setTimeout(()=>{scrollTimers.current.delete(app);submit([{op:'patch',app,scroll:{path:current.path,left,top}}],'none');},350));
 },[agent,submit]);
 useEffect(()=>()=>{for(const timer of scrollTimers.current.values())clearTimeout(timer);scrollTimers.current.clear();},[]);
 useEffect(()=>{
  if(!doc||!deepLink.current)return;deepLink.current=false;
  const path=window.location.pathname+window.location.search,app=applicationForPath(path);if(path==='/'||!app)return;
  const route=safePath(windowPath(path),app);if(route===null||doc.activeApp===app&&doc.windows.some(window=>window.app===app&&window.path===route))return;
  openApp(app,route,'replace');
 },[doc,openApp]);
 useEffect(()=>{if(historyVersion.current===state.historyVersion)return;historyVersion.current=state.historyVersion;if(state.historyMode==='none')return;const active=state.windows.find(window=>window.id===state.activeId),path=state.showingDesktop||!active?'/':browserPath(active.path);if(window.location.pathname+window.location.search!==path)window.history[state.historyMode==='push'?'pushState':'replaceState'](null,'',path);},[state]);
 useEffect(()=>{const pop=()=>{const path=window.location.pathname+window.location.search;if(path==='/'){submit([{op:'show-desktop'}],'none');return;}if(window.location.pathname==='/sign-in'||window.location.pathname==='/consent'){window.location.reload();return;}const app=applicationForPath(path);if(app)openApp(app,windowPath(path),'none');};window.addEventListener('popstate',pop);return()=>window.removeEventListener('popstate',pop);},[openApp,submit]);
 // Another client's focus change must not steal this client's keyboard focus.
 useLayoutEffect(()=>{if(remoteChange.current)return;const frame=stage.current?.querySelector<HTMLElement>('.desktop-window[data-active="true"]:not([hidden])'),focused=document.activeElement;if(frame){if(!frame.contains(focused)||focused instanceof HTMLButtonElement&&focused.disabled||focused instanceof Element&&focused.closest('[inert]'))(frame.querySelector<HTMLElement>('.desktop-window-title')??frame).focus({preventScroll:true});}else document.querySelector<HTMLElement>('.dos-dock-desktop,.mobile-tab-home')?.focus({preventScroll:true});},[state.activeId,state.showingDesktop,state.order,state.windows.find(window=>window.id===state.activeId)?.closingToken,state.windows.find(window=>window.id===state.activeId)?.closeError]);
 const beginLogout=useCallback(async()=>{setLoggingOut(true);try{await Promise.all([...guards.values()].flatMap(set=>[...set]).map(guard=>guard()));}catch(error){setLoggingOut(false);throw error;}return ()=>setLoggingOut(false);},[guards]);
 const shell=useWebShell(state,pins,{state:()=>stateRef.current,dispatch:perform,openApp,closeWindow,pins:()=>pinsRef.current,togglePin,rectangle:(id,rectangle)=>perform({type:'rectangle',id,rectangle,bounds:boundsRef.current})});
 const trackCursor=useCallback((event:PointerEvent<HTMLDivElement>)=>{
  // A full-screen phone app has no shared geometry to point at: the mobile shell neither publishes nor draws cursors.
  if(agent||mobile)return;
  const rect=event.currentTarget.getBoundingClientRect(),x=event.clientX-rect.left,y=event.clientY-rect.top;
  publishCursor(x>=0&&y>=0&&x<=Math.min(rect.width,SHARED_DESKTOP_MAX_EXTENT)&&y<=Math.min(rect.height,SHARED_DESKTOP_MAX_EXTENT)?{x:Math.round(x),y:Math.round(y)}:null);
 },[agent,mobile,publishCursor]);
 useEffect(()=>{if(agent)return;const hide=()=>{if(document.visibilityState==='hidden')publishCursor(null);};document.addEventListener('visibilitychange',hide);window.addEventListener('blur',hide);return()=>{document.removeEventListener('visibilitychange',hide);window.removeEventListener('blur',hide);};},[agent,publishCursor]);
 function shortcut(event:MouseEvent<HTMLButtonElement>,key:string,app:WebAppId,path?:string){setSelected(key);if(event.detail>1||window.matchMedia('(pointer:coarse)').matches)openApp(app,path);}
 const sharedNotice=notice||shared.view.error;
 const activeModel=state.showingDesktop?undefined:state.windows.find(window=>window.id===state.activeId&&!window.closed);
 const openApps={windows:state.windows,activeId:state.showingDesktop?null:state.activeId,activate:(id:string)=>perform({type:'activate',id}),closeWindow:(id:string)=>void closeWindow(id).catch(()=>{})};
 const call=useVoiceCall({onSession:id=>openApp('task-console','/task-console?session='+encodeURIComponent(id))});
 useEffect(()=>{if(ownerId&&!agent)void api('/api/native-agent/voice/live/main',{}).catch(()=>undefined);},[ownerId,agent]);
 useEffect(()=>{if(agent||loggingOut)call.end();},[agent,loggingOut,call.end]);
 return <MainVoiceContext.Provider value={agent?null:call}><WebDesktopContext.Provider value={desktop}><SystemMetricsProvider enabled={!agent}><SystemMemoryProvider enabled={!agent}><NotificationCenterProvider enabled={!agent} ownerId={ownerId} seedCursor={readStandaloneCursor} openApp={openApp}><StandaloneControlProvider enabled={!agent}><MenubarStatusProvider health={health.error?undefined:health.data} healthError={!!health.error} openApp={openApp} mobile={mobile}><div className="web-desktop app-shell" data-theme={theme} data-shell={mobile?'mobile':'desktop'} data-input-mode={keyboardNavigation?'keyboard':'pointer'} onPointerDownCapture={()=>setKeyboardNavigation(false)} onKeyDownCapture={event=>{if(event.key==='Tab'||event.key.startsWith('Arrow'))setKeyboardNavigation(true);}}>
  <AgentOSComputerViewport owner={!agent}/>
  <header className="desktop-topbar">
   <DesktopApplications openApp={openApp} pins={pins} togglePin={togglePin} mobile={mobile?openApps:undefined}/>
   {mobile?<MobileAppTitle model={activeModel}/>:<span className="desktop-brand">Agent OS</span>}
   <DesktopSpotlight openApp={openApp}/>{!agent&&<VoiceCallButton call={call} disabled={loggingOut}/>}{!agent&&<MenubarStatusItems/>}
   {!agent&&<UpdateIndicator openApp={openApp}/>}
   {/* The mobile shell keeps the bar to the app: notifications move into the account button, the shared-screen chip and clock go. */}
   {!agent&&<NotificationBell activity={<StandaloneActivityStatus/>} trigger={!mobile}/>}
   {!mobile&&<SharedDesktopStatusChip status={shared.view.status} pending={shared.view.pending} peers={shared.view.peers.length}/>}{!mobile&&<Clock/>}
   {agent?<span className="shell-agent-principal">에이전트 화면</span>:<ShellAccountMenu mobile={mobile} openSettings={()=>openApp('control-panel','/agent-settings/account')} openSystem={()=>openApp('control-panel','/agent-settings')} beginLogout={beginLogout}/>}
  </header>
  {!agent&&(call.active||call.error||call.note||call.turns.length>0)&&<section className="desktop-main-call" aria-label="메인 통화">
   {call.active&&<VoiceCallBar call={call}/>}
   {call.error&&<p role="alert">{call.error} <button type="button" onClick={call.clearError}>닫기</button></p>}
   {call.note&&<p role="status">{call.note}</p>}
   <VoiceCallDetails call={call}/>
  </section>}
  <div className="shell-action-feedback" role="status" aria-live="polite" aria-atomic="true">{shell.action}</div>
  {shell.error&&<p className="shell-connection-error" role="status">{shell.error}</p>}
  {!agent&&<NotificationToasts/>}
  <div className="desktop-workarea" data-widget-layer={compact?'band':'desktop'} inert={loggingOut}>
  {!agent&&compact&&<DesktopResourceWidget openDetails={()=>openApp('resource-monitor')}/>}
  <div ref={stage} className="desktop-stage" role="region" aria-label="Agent OS 공유 바탕화면" data-shared-canvas="true" onPointerMoveCapture={trackCursor} onPointerLeave={()=>publishCursor(null)}>
   {!agent&&!compact&&<DesktopResourceWidget openDetails={()=>openApp('resource-monitor')}/>}
   <nav className="desktop-shortcuts" aria-label="바탕화면 앱">{desktopLaunchers.map(app=><button type="button" className="desktop-shortcut" key={app.id} aria-pressed={selected===app.id} onClick={event=>shortcut(event,app.id,app.id)} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();openApp(app.id);}}} title={app.title+' · 두 번 클릭하여 열기'}><span className={'desktop-icon tile tone-'+app.tone}><DesktopIcon name={app.icon} size={34}/></span><span className="desktop-shortcut-text"><span>{app.title}</span><small>{app.summary}</small></span></button>)}<button type="button" className="desktop-shortcut" aria-pressed={selected===monitor.id} onClick={event=>shortcut(event,monitor.id,monitor.id)} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();openApp(monitor.id);}}} title={monitor.title+' · 두 번 클릭하여 열기'}><span className={'desktop-icon tile tone-'+monitor.tone}><DesktopIcon name={monitor.icon} size={34}/></span><span className="desktop-shortcut-text"><span>{monitor.title}</span><small>{monitor.summary}</small></span></button></nav>
   {sharedNotice&&<p className="desktop-window-error" role="status">{sharedNotice}</p>}
   {state.windows.map(model=>{const current=doc?.windows.find(window=>window.app===model.app),scroll=current?.scroll&&safePath(model.path,model.app)===current.path?{path:model.path,left:current.scroll.left,top:current.scroll.top}:undefined;return <DesktopWindow key={model.id} mobile={mobile} model={model} active={!state.showingDesktop&&state.activeId===model.id} hidden={model.closed||model.minimized||state.showingDesktop} z={state.order.indexOf(model.id)+1} bounds={bounds} dispatch={perform} openApp={openApp} closeWindow={id=>void closeWindow(id).catch(()=>{})} registerGuard={registerGuard} onLocation={onLocation} scrollPosition={scroll} onScrollPosition={onScrollPosition}/>;})}
   {!mobile&&<SharedPeerCursors peers={shared.view.peers} bounds={bounds}/>}
  </div>
  </div>
  {mobile
   ?<MobileTabBar windows={state.windows} activeId={state.activeId} showingDesktop={state.showingDesktop} activate={openApps.activate} showDesktop={showDesktop} closeWindow={openApps.closeWindow}/>
   :<DesktopDock pins={pins} pinNotice={pinNotice} togglePin={togglePin} windows={state.windows} activeId={state.activeId} showingDesktop={state.showingDesktop} openApp={openApp} activate={id=>perform({type:'activate',id})} minimize={id=>perform({type:'minimize',id})} showDesktop={showDesktop}/>}
  {!agent&&<MenubarStatusPopover/>}
 </div></MenubarStatusProvider></StandaloneControlProvider></NotificationCenterProvider></SystemMemoryProvider></SystemMetricsProvider></WebDesktopContext.Provider></MainVoiceContext.Provider>;
}
