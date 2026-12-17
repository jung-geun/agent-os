import {Component,useEffect,useState,type ErrorInfo,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import type {PluginApp,PluginListItem,PluginListResponse} from '@agent-os/contracts/plugin';
import {api} from './api.ts';
import {appNameOf,loadPluginWebEntry,type PluginAppComponents} from './plugin-registry.ts';
import {recoverFromStaleChunk,staleChunkMessage} from './stale-chunk.ts';
import {webApplications,type DesktopIconName} from './web-desktop-apps.ts';

/*
 * Plugin apps in the desktop. usePluginApps() turns the active plugins of GET /api/plugins into app definitions shaped like
 * WebApplication (web-desktop-apps.ts) but with a string id (`plugin.<id>[.<name>]`); PluginAppView renders the component inside the
 * window and keeps a plugin's failure inside an error boundary.
 */
export interface PluginDesktopApp{id:string;title:string;path:string;icon:DesktopIconName;tone:string;group:string;width:number;height:number;launcher:boolean;summary:string;aliases:string[];pluginId:string;pluginName:string}
export const pluginsQueryKey=['plugins'] as const;
export const pluginListQuery=()=>({queryKey:pluginsQueryKey,queryFn:()=>api<PluginListResponse>('/api/plugins'),staleTime:15_000});
export const pluginIconName:DesktopIconName='wrench';
/**
 * A migrated built-in app (legacy app id such as `docker`, `agent-vault`) keeps its built-in definition: the same icon, title, path,
 * tone, group and window size as before the move. Only apps new with a plugin get the generic plugin icon and the manifest values.
 */
export function builtinAppFor(appId:string){return webApplications.find(app=>app.id===appId)??null;}
export function pluginIconFor(appId:string):DesktopIconName{return builtinAppFor(appId)?.icon??pluginIconName;}

export function pluginIsLive(item:PluginListItem):boolean{return item.enabled&&item.state==='active';}
export function pluginAppToDesktop(item:PluginListItem,app:PluginApp):PluginDesktopApp{
 const builtin=builtinAppFor(app.id);
 const base={id:app.id,title:app.title,path:app.path,icon:pluginIconName,tone:app.tone??'slate',group:app.group??'플러그인',width:app.width??900,height:app.height??640,
  launcher:app.launcher??true,summary:app.summary??(item.description??item.name),aliases:app.aliases??[],pluginId:item.id,pluginName:item.name};
 return builtin?{...base,title:builtin.title,path:builtin.path,icon:builtin.icon,tone:builtin.tone,group:builtin.group,width:builtin.width,height:builtin.height,launcher:builtin.launcher,summary:builtin.summary}:base;
}
/** Whether a plugin app is a migrated built-in one (shown by the built-in desktop entry, not as a second plugin app). */
export function isBuiltinPluginApp(appId:string):boolean{return builtinAppFor(appId)!==null;}
/** Apps of enabled, active plugins only; a duplicate app id keeps its first definition. */
export function pluginDesktopApps(list:PluginListResponse|undefined):PluginDesktopApp[]{
 const seen=new Set<string>(),out:PluginDesktopApp[]=[];
 for(const item of list?.items??[]){
  if(!pluginIsLive(item))continue;
  for(const app of item.apps){if(seen.has(app.id))continue;seen.add(app.id);out.push(pluginAppToDesktop(item,app));}
 }
 return out;
}
export function usePluginApps():{apps:PluginDesktopApp[];loading:boolean;error:unknown}{
 const query=useQuery(pluginListQuery());
 return {apps:pluginDesktopApps(query.data),loading:query.isLoading,error:query.error};
}
/** Maps an in-app path to a plugin app id (path or alias, query ignored), like applicationForPath. */
export function pluginAppForPath(apps:readonly PluginDesktopApp[],path:string):PluginDesktopApp|null{
 const pathname=path.split('?')[0]!;
 const hit=(base:string)=>pathname===base||pathname.startsWith(base+'/')?base.length:-1;
 let best:PluginDesktopApp|null=null,bestLength=-1;
 for(const app of apps){const length=Math.max(hit(app.path),...app.aliases.map(hit));if(length>bestLength){best=app;bestLength=length;}}
 return best;
}

export type PluginAppAvailability={kind:'loading'}|{kind:'missing'}|{kind:'off';name:string}|{kind:'failed';name:string;error:string|null}|{kind:'blocked';name:string;error:string|null}|{kind:'ready';plugin:PluginListItem};
export function pluginAppAvailability(list:PluginListResponse|undefined,appId:string):PluginAppAvailability{
 if(!list)return {kind:'loading'};
 const item=list.items.find(plugin=>plugin.apps.some(app=>app.id===appId));
 if(!item)return {kind:'missing'};
 if(item.state==='failed')return {kind:'failed',name:item.name,error:item.error};
 if(item.state==='blocked')return {kind:'blocked',name:item.name,error:item.error};
 if(!item.enabled||item.state!=='active')return {kind:'off',name:item.name};
 return {kind:'ready',plugin:item};
}

interface BoundaryProps{name:string;children?:ReactNode}
interface BoundaryState{error:Error|null}
export class PluginErrorBoundary extends Component<BoundaryProps,BoundaryState>{
 state:BoundaryState={error:null};
 static getDerivedStateFromError(error:unknown):BoundaryState{return {error:error instanceof Error?error:new Error(String(error))};}
 componentDidCatch(error:Error,info:ErrorInfo){console.error('플러그인 앱 오류',this.props.name,error,info.componentStack);}
 render(){
  if(this.state.error)return <PluginNotice title={this.props.name+' 앱에서 오류가 났습니다'} text={this.state.error.message||'알 수 없는 오류'} action={<button type="button" onClick={()=>this.setState({error:null})}>다시 시도</button>}/>;
  return this.props.children;
 }
}
function PluginNotice({title,text,action}:{title:string;text:string;action?:ReactNode}){
 return <div className="plugin-notice" role="status"><h2>{title}</h2><p>{text}</p>{action}</div>;
}
type Loaded={state:'loading'}|{state:'none'}|{state:'error';message:string}|{state:'updating'}|{state:'ready';components:PluginAppComponents};
export function PluginAppView({appId}:{appId:string}){
 const query=useQuery(pluginListQuery());
 const availability=pluginAppAvailability(query.data,appId);
 const pluginId=availability.kind==='ready'?availability.plugin.id:null;
 const [loaded,setLoaded]=useState<Loaded>({state:'loading'});
 const [attempt,setAttempt]=useState(0);
 useEffect(()=>{
  if(!pluginId)return;
  let alive=true;setLoaded({state:'loading'});
  loadPluginWebEntry(pluginId).then(entry=>{if(alive)setLoaded(entry?{state:'ready',components:entry.apps}:{state:'none'});},error=>{const fail=()=>{if(alive)setLoaded({state:'error',message:error instanceof Error?error.message:String(error)});};void recoverFromStaleChunk(error).then(r=>{if(r==='reloading'){if(alive)setLoaded({state:'updating'});}else fail();},fail);});
  return ()=>{alive=false;};
 },[pluginId,attempt]);
 if(query.error&&!query.data)return <PluginNotice title="플러그인 목록을 불러오지 못했습니다" text={query.error instanceof Error?query.error.message:'요청을 처리하지 못했습니다.'} action={<button type="button" onClick={()=>void query.refetch()}>다시 불러오기</button>}/>;
 switch(availability.kind){
  case 'loading':return <PluginNotice title="플러그인을 불러오는 중입니다" text="잠시만 기다려 주세요."/>;
  case 'missing':return <PluginNotice title="찾을 수 없는 플러그인 앱입니다" text="이 앱을 제공하던 플러그인이 설치되어 있지 않습니다. 창을 닫아 주세요."/>;
  case 'off':return <PluginNotice title={availability.name+' 플러그인이 꺼져 있습니다'} text="설정 앱의 플러그인 화면에서 켜면 이 앱을 다시 쓸 수 있습니다."/>;
  case 'failed':return <PluginNotice title={availability.name+' 플러그인이 실패했습니다'} text={availability.error??'플러그인을 시작하지 못했습니다.'}/>;
  case 'blocked':return <PluginNotice title={availability.name+' 플러그인을 쓸 수 없습니다'} text={availability.error??'이 환경에서는 불러오지 않는 플러그인입니다.'}/>;
  case 'ready':break;
 }
 const plugin=availability.plugin;
 if(loaded.state==='loading')return <PluginNotice title={plugin.name+' 앱을 불러오는 중입니다'} text="잠시만 기다려 주세요."/>;
 if(loaded.state==='none')return <PluginNotice title={plugin.name+' 앱의 화면이 이 빌드에 없습니다'} text="이 플러그인은 웹 화면을 포함하지 않거나 아직 빌드에 들어 있지 않습니다."/>;
 if(loaded.state==='updating')return <PluginNotice title={staleChunkMessage} text="잠시만 기다려 주세요."/>;
 if(loaded.state==='error')return <PluginNotice title={plugin.name+' 앱을 불러오지 못했습니다'} text={loaded.message} action={<button type="button" onClick={()=>setAttempt(n=>n+1)}>다시 시도</button>}/>;
 const View=loaded.components[appNameOf(plugin.id,appId)];
 if(!View)return <PluginNotice title={plugin.name+' 앱의 화면을 찾지 못했습니다'} text={'앱 이름 "'+appNameOf(plugin.id,appId)+'"을(를) 내보내는 컴포넌트가 없습니다.'}/>;
 return <PluginErrorBoundary name={plugin.name} key={plugin.id+appId}><View/></PluginErrorBoundary>;
}
