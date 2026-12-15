import {normalizeSharedPresentation,safeSharedPath} from '@agent-os/contracts/shared-desktop';
import {application,webApplications} from './web-desktop-apps.ts';
import type {WebAppId} from './web-desktop-context.tsx';
import type {DesktopWindowState,WebDesktopState,WindowRectangle} from './web-desktop-state.ts';

export type WindowScrollPosition={path:string;left:number;top:number};
export type DesktopScrollPositions=Record<string,WindowScrollPosition>;
type SavedWindow={app:WebAppId;path:string;rectangle:WindowRectangle;maximized:boolean;minimized:boolean;scroll?:WindowScrollPosition};
type Snapshot={version:1;windows:SavedWindow[];order:WebAppId[];activeApp:WebAppId|null;showingDesktop:boolean};
const maximumDocumentLength=256*1024,maximumCoordinate=32768,maximumScroll=10_000_000;
const appIds=new Set<string>(webApplications.map(app=>app.id));
function record(value:unknown):value is Record<string,unknown>{return value!==null&&typeof value==='object'&&!Array.isArray(value);}
function appId(value:unknown):value is WebAppId{return typeof value==='string'&&appIds.has(value);}
function boundedNumber(value:unknown,min:number,max:number):value is number{return typeof value==='number'&&Number.isFinite(value)&&value>=min&&value<=max;}
function rectangle(value:unknown):value is WindowRectangle{
 return record(value)&&boundedNumber(value.x,0,maximumCoordinate)&&boundedNumber(value.y,0,maximumCoordinate)&&boundedNumber(value.width,1,maximumCoordinate)&&boundedNumber(value.height,1,maximumCoordinate);
}
function copyRectangle(value:WindowRectangle):WindowRectangle{return {x:value.x,y:value.y,width:value.width,height:value.height};}
/** Presentation routes only: the shared display contract owns the single rule. */
export function safePath(value:unknown,app:WebAppId):string|null{return safeSharedPath(value,app);}
function scrollPosition(value:unknown,app:WebAppId,path:string):WindowScrollPosition|null{
 if(!record(value)||!boundedNumber(value.left,0,maximumScroll)||!boundedNumber(value.top,0,maximumScroll)||safePath(value.path,app)!==path)return null;
 return {path,left:value.left,top:value.top};
}

export function serializeDesktop(state:WebDesktopState,scrolls:DesktopScrollPositions):string{
 const windows:SavedWindow[]=[],byId=new Map<string,SavedWindow>(),seen=new Set<WebAppId>();
 for(const window of state.windows){
  if(window.closed||window.closingToken!==null||!appId(window.app)||seen.has(window.app)||!rectangle(window.rectangle)||typeof window.maximized!=='boolean'||typeof window.minimized!=='boolean')continue;
  const path=safePath(window.path,window.app);if(path===null)continue;
  const saved:SavedWindow={app:window.app,path,rectangle:copyRectangle(window.rectangle),maximized:window.maximized,minimized:window.minimized};
  const scroll=scrollPosition(scrolls[window.id],window.app,path);if(scroll)saved.scroll=scroll;
  windows.push(saved);byId.set(window.id,saved);seen.add(window.app);
 }
 const order:WebAppId[]=[];
 for(const id of state.order){const saved=byId.get(id);if(saved&&!order.includes(saved.app))order.push(saved.app);}
 for(const saved of windows)if(!order.includes(saved.app))order.push(saved.app);
 const activeApp=[...order].reverse().find(app=>!windows.find(window=>window.app===app)!.minimized)??null;
 const showingDesktop=state.showingDesktop||activeApp===null;
 const snapshot:Snapshot={version:1,windows,order,activeApp:showingDesktop?null:activeApp,showingDesktop};
 return JSON.stringify(snapshot);
}

export function restoreDesktop(raw:string):{state:WebDesktopState;scrolls:DesktopScrollPositions}|null{
 if(typeof raw!=='string'||raw.length===0||raw.length>maximumDocumentLength)return null;
 let value:unknown;try{value=normalizeSharedPresentation(JSON.parse(raw));}catch{return null;}
 if(!record(value)||value.version!==1||!Array.isArray(value.windows)||value.windows.length>webApplications.length||!Array.isArray(value.order)||value.order.length!==value.windows.length||typeof value.showingDesktop!=='boolean')return null;
 const savedWindows:SavedWindow[]=[],seen=new Set<WebAppId>();
 for(const window of value.windows){
  if(!record(window)||!appId(window.app)||seen.has(window.app)||!rectangle(window.rectangle)||typeof window.maximized!=='boolean'||typeof window.minimized!=='boolean')return null;
  const path=safePath(window.path,window.app);if(path===null)return null;
  const saved:SavedWindow={app:window.app,path,rectangle:copyRectangle(window.rectangle),maximized:window.maximized,minimized:window.minimized};
  if(window.scroll!==undefined){const scroll=scrollPosition(window.scroll,window.app,path);if(!scroll)return null;saved.scroll=scroll;}
  savedWindows.push(saved);seen.add(window.app);
 }
 const order:WebAppId[]=[];
 for(const app of value.order){if(!appId(app)||!seen.has(app)||order.includes(app))return null;order.push(app);}
 const topApp=[...order].reverse().find(app=>!savedWindows.find(window=>window.app===app)!.minimized)??null;
 if(value.showingDesktop?value.activeApp!==null:value.activeApp===null||value.activeApp!==topApp)return null;
 const windows:DesktopWindowState[]=[],ids=new Map<WebAppId,string>(),scrolls:DesktopScrollPositions={};
 for(const saved of savedWindows){
  const id=crypto.randomUUID();ids.set(saved.app,id);
  windows.push({id,app:saved.app,title:application(saved.app).title,initialPath:saved.path,path:saved.path,requestedPath:saved.path,requestVersion:0,rectangle:saved.rectangle,maximized:saved.maximized,minimized:saved.minimized,closed:false,closingToken:null,closeError:null});
  if(saved.scroll)scrolls[id]=saved.scroll;
 }
 return {state:{windows,order:order.map(app=>ids.get(app)!),activeId:value.showingDesktop?null:ids.get(topApp!)!,showingDesktop:value.showingDesktop,historyVersion:0,historyMode:'replace'},scrolls};
}
