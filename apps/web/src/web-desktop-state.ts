import {assertScreenSharedOperations,type SharedDesktopDocument,type SharedDesktopOperation} from '@agent-os/contracts/shared-desktop';
import {application,type WebApplication} from './web-desktop-apps.ts';
import {safePath} from './web-desktop-persistence.ts';
import type {WebAppId} from './web-desktop-context.tsx';
export interface DesktopBounds {width:number;height:number}
export interface WindowRectangle {x:number;y:number;width:number;height:number}
export interface DesktopWindowState {
 id:string;app:WebAppId;title:string;initialPath:string;path:string;requestedPath:string;requestVersion:number;
 rectangle:WindowRectangle;maximized:boolean;minimized:boolean;closed:boolean;closingToken:string|null;closeError:string|null;
 /** Last route received from the shared document; local navigation it cannot represent is kept. */
 sharedPath?:string;
}
export interface WebDesktopState {windows:DesktopWindowState[];order:string[];activeId:string|null;showingDesktop:boolean;historyVersion:number;historyMode:'push'|'replace'|'none'}
export const emptyDesktop:WebDesktopState={windows:[],order:[],activeId:null,showingDesktop:true,historyVersion:0,historyMode:'none'};
/**
 * Project a shared rectangle into this browser's measured workspace at scale 1: at least the minimum window size
 * when it fits, never larger than the workspace minus its inset, and never positioned off-screen. Rendering uses the
 * projection only; it is published back solely when the owner moves or resizes the window here.
 */
export function projectRectangle(rectangle:WindowRectangle,bounds:DesktopBounds):WindowRectangle{
 const width=Math.min(Math.max(340,rectangle.width),Math.max(0,bounds.width-16));
 const height=Math.min(Math.max(260,rectangle.height),Math.max(0,bounds.height-16));
 return {width,height,x:Math.min(Math.max(8,rectangle.x),Math.max(8,bounds.width-width-8)),y:Math.min(Math.max(8,rectangle.y),Math.max(8,bounds.height-height-8))};
}
/** A peer pointer drawn at the same workspace pixel, kept inside this browser's workspace. */
export function projectPoint(point:{x:number;y:number},bounds:DesktopBounds){return {x:Math.min(Math.max(0,point.x),Math.max(0,bounds.width)),y:Math.min(Math.max(0,point.y),Math.max(0,bounds.height))};}
/** The frame a window occupies here: a maximized window fills the whole workspace, otherwise its projected rectangle. */
export function windowFrame(window:{rectangle:WindowRectangle;maximized:boolean},bounds:DesktopBounds):WindowRectangle{return window.maximized?{x:0,y:0,width:Math.max(0,bounds.width),height:Math.max(0,bounds.height)}:projectRectangle(window.rectangle,bounds);}
export function initialRectangle(app:WebApplication,index:number,bounds:DesktopBounds):WindowRectangle{const rectangle={x:140+(index%4)*28,y:30+(index%4)*24,width:app.width,height:app.height};return bounds.width<720?rectangle:projectRectangle(rectangle,bounds);}
export type DesktopAction=
 |{type:'open';app:WebAppId;id:string;path?:string;bounds:DesktopBounds;historyMode?:'push'|'replace'|'none'}
 |{type:'minimize';id:string}
 |{type:'maximize';id:string}
 |{type:'activate';id:string;historyMode?:'push'|'replace'|'none'}
 |{type:'rectangle';id:string;rectangle:WindowRectangle;bounds:DesktopBounds}
 |{type:'bounds';bounds:DesktopBounds}
 |{type:'location';id:string;path:string;navigation:'POP'|'PUSH'|'REPLACE'}
 |{type:'title';id:string;title:string}
 |{type:'desktop';historyMode?:'push'|'replace'|'none'}
 |{type:'closing';id:string;token:string}
 |{type:'closed';id:string;token:string}
 |{type:'close-error';id:string;token:string;message:string}
 |{type:'shared';document:SharedDesktopDocument;fresh:Readonly<Partial<Record<WebAppId,string>>>;retain:ReadonlySet<string>;historyMode:'push'|'replace'|'none';localRoutes?:boolean};
function nextActive(windows:DesktopWindowState[],order:string[]){return [...order].reverse().find(id=>windows.some(window=>window.id===id&&!window.closed&&!window.minimized))??null;}
function updateWindow(state:WebDesktopState,id:string,update:(window:DesktopWindowState)=>DesktopWindowState){return state.windows.map(window=>window.id===id?update(window):window);}
export function desktopReducer(state:WebDesktopState,action:DesktopAction):WebDesktopState{
 if(action.type==='open'){
  const existing=state.windows.find(window=>window.app===action.app),definition=application(action.app),path=action.path??existing?.path??definition.path;
  const window:DesktopWindowState=existing?{...existing,path,closed:false,minimized:false,closingToken:null,closeError:null,...path!==existing.path?{requestedPath:path,requestVersion:existing.requestVersion+1}:{}}:{id:action.id,app:action.app,title:definition.title,initialPath:path,path,requestedPath:path,requestVersion:0,rectangle:initialRectangle(definition,state.windows.length,action.bounds),maximized:false,minimized:false,closed:false,closingToken:null,closeError:null};
  return {...state,windows:existing?updateWindow(state,existing.id,()=>window):[...state.windows,window],order:[...state.order.filter(id=>id!==window.id),window.id],activeId:window.id,showingDesktop:false,historyVersion:state.historyVersion+1,historyMode:action.historyMode??'push'};
 }
 if(action.type==='desktop')return {...state,showingDesktop:true,activeId:null,historyVersion:state.historyVersion+1,historyMode:action.historyMode??'push'};
 if(action.type==='shared')return applySharedDocument(state,action.document,action);
 const target=state.windows.find(window=>'id' in action&&window.id===action.id);
 if(action.type==='bounds')return action.bounds.width<720?state:{...state,windows:state.windows.map(window=>({...window,rectangle:projectRectangle(window.rectangle,action.bounds)}))};
 if(!target)return state;
 if(action.type==='activate')return {...state,windows:updateWindow(state,target.id,window=>({...window,minimized:false,closed:false})),order:[...state.order.filter(id=>id!==target.id),target.id],activeId:target.id,showingDesktop:false,historyVersion:state.historyVersion+1,historyMode:action.historyMode??'push'};
 if(action.type==='title')return target.title===action.title?state:{...state,windows:updateWindow(state,target.id,window=>({...window,title:action.title.slice(0,200)}))};
 if(action.type==='location'){
  if(target.path===action.path)return state;
  return {...state,windows:updateWindow(state,target.id,window=>({...window,path:action.path})),historyVersion:state.historyVersion+(state.activeId===target.id?1:0),historyMode:state.activeId===target.id?(action.navigation==='PUSH'?'push':'replace'):state.historyMode};
 }
 if(action.type==='rectangle')return {...state,windows:updateWindow(state,target.id,window=>({...window,rectangle:projectRectangle(action.rectangle,action.bounds)}))};
 if(action.type==='maximize')return {...state,windows:updateWindow(state,target.id,window=>({...window,maximized:!window.maximized}))};
 if(action.type==='minimize'){
  const windows=updateWindow(state,target.id,window=>({...window,minimized:true})),activeId=nextActive(windows,state.order);
  return {...state,windows,activeId,showingDesktop:activeId===null,historyVersion:state.historyVersion+1,historyMode:'push'};
 }
 if(action.type==='closing')return {...state,windows:updateWindow(state,target.id,window=>({...window,closingToken:action.token,closeError:null}))};
 if(target.closingToken!==action.token)return state;
 if(action.type==='close-error')return {...state,windows:updateWindow(state,target.id,window=>({...window,closingToken:null,closeError:action.message}))};
 const windows=state.windows.filter(window=>window.id!==target.id),order=state.order.filter(id=>id!==target.id),activeId=nextActive(windows,order);
 return {...state,windows,order,activeId,showingDesktop:activeId===null,historyVersion:state.historyVersion+1,historyMode:'push'};
}

/** Screen routes and scroll paths are private; only permitted layout edits leave the browser. */
export function screenLayoutOperation(operation:SharedDesktopOperation):SharedDesktopOperation|null{
 assertScreenSharedOperations([operation]);
 if(operation.op==='open')return {op:'open',app:operation.app,...operation.rectangle===undefined?{}:{rectangle:operation.rectangle}};
 if(operation.op!=='patch')return operation;
 const patch:Extract<SharedDesktopOperation,{op:'patch'}>={op:'patch',app:operation.app};
 if(operation.rectangle!==undefined)patch.rectangle=operation.rectangle;
 if(operation.maximized!==undefined)patch.maximized=operation.maximized;
 if(operation.minimized!==undefined)patch.minimized=operation.minimized;
 return Object.keys(patch).length>2?patch:null;
}
/**
 * Reconcile the server-authoritative shared document into local state.
 * Mounted window and router identities are kept by app; local titles and
 * close-guard bookkeeping survive. A window is navigated only when the
 * shared route itself changed and the window is not already showing it, so
 * local routes that cannot be shared are never reverted. Windows in `retain`
 * or with a pending close guard stay mounted even when the document lacks
 * them, so their physical close guards settle before unmount.
 */
export function applySharedDocument(local:WebDesktopState,remote:SharedDesktopDocument,options:{fresh:Readonly<Partial<Record<WebAppId,string>>>;retain:ReadonlySet<string>;historyMode:'push'|'replace'|'none';localRoutes?:boolean}):WebDesktopState{
 const byApp=new Map<WebAppId,DesktopWindowState>();
 for(const window of local.windows)if(!window.closed&&!byApp.has(window.app))byApp.set(window.app,window);
 const windows:DesktopWindowState[]=[],ids=new Map<WebAppId,string>();
 for(const shared of remote.windows){
  const app=shared.app,existing=byApp.get(app),rectangle={x:shared.rectangle.x,y:shared.rectangle.y,width:shared.rectangle.width,height:shared.rectangle.height};
  if(!existing){
   const id=options.fresh[app]??crypto.randomUUID();
   windows.push({id,app,title:application(app).title,initialPath:shared.path,path:shared.path,sharedPath:shared.path,requestedPath:shared.path,requestVersion:0,rectangle,maximized:shared.maximized,minimized:shared.minimized,closed:false,closingToken:null,closeError:null});
   ids.set(app,id);continue;
  }
  // Screen snapshots deliberately redact every route to its placeholder. They are never navigation authority.
  const navigate=!options.localRoutes&&existing.sharedPath!==shared.path&&(safePath(existing.path,app)??existing.path)!==shared.path;
  windows.push({...existing,sharedPath:shared.path,...navigate?{path:shared.path,requestedPath:shared.path,requestVersion:existing.requestVersion+1}:{},rectangle,maximized:shared.maximized,minimized:shared.minimized});
  ids.set(app,existing.id);
 }
 const retained=local.windows.filter(window=>!window.closed&&(options.retain.has(window.id)||window.closingToken!==null)&&!windows.some(candidate=>candidate.id===window.id));
 windows.push(...retained);
 const order:string[]=[];
 for(const app of remote.order){const id=ids.get(app);if(id!==undefined&&!order.includes(id))order.push(id);}
 for(const id of local.order)if(retained.some(window=>window.id===id))order.push(id);
 for(const window of windows)if(!order.includes(window.id))order.push(window.id);
 const activeId=remote.showingDesktop||remote.activeApp===null?null:ids.get(remote.activeApp)??null;
 return {windows,order,activeId,showingDesktop:remote.showingDesktop||activeId===null,historyVersion:local.historyVersion+1,historyMode:options.historyMode};
}
