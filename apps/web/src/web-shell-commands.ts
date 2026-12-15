import type {ShellCommand} from '@agent-os/contracts/shell';
import {application,applicationForPath,webApplications} from './web-desktop-apps.ts';
import type {WebAppId} from './web-desktop-context.tsx';
import type {DesktopAction,WebDesktopState,WindowRectangle} from './web-desktop-state.ts';
import {safePath as presentationPath} from './web-desktop-persistence.ts';

export interface ShellCommandHost {
 state():WebDesktopState;
 dispatch(action:DesktopAction):void;
 openApp(app:WebAppId,path?:string):void;
 closeWindow(id:string,mayCommit:()=>boolean):Promise<void>;
 pins():readonly WebAppId[];
 togglePin(app:WebAppId):void;
 rectangle(id:string,rectangle:WindowRectangle):void;
}
export type ShellAck={id:string;status:'applied'|'rejected';reason?:string};
export interface ShellInputFence {revision:number;lastInputAt:number;busy:boolean}
function appId(value:unknown):WebAppId {if(typeof value!=='string'||!webApplications.some(app=>app.id===value))throw Error('알 수 없는 앱입니다.');return value as WebAppId;}
function safePath(value:unknown,app:WebAppId):string {
 if(typeof value!=='string'||value.length>4096||!value.startsWith('/')||value.startsWith('//')||/[\\\u0000-\u0020\u007f]/.test(value))throw Error('앱 내부 경로만 열 수 있습니다.');
 const url=new URL(value,'https://shell.invalid');
 if(url.origin!=='https://shell.invalid'||url.hash||applicationForPath(url.pathname)!==app)throw Error('이 앱의 내부 경로만 열 수 있습니다.');
 return url.pathname+url.search;
}
/** One command at a time. Owner input fences both queued commands and asynchronous close settlement. */
export async function applyShellCommand(command:ShellCommand,host:ShellCommandHost,context:{targetId:string;now:()=>number;input:()=>ShellInputFence;receivedRevision?:number;cancelled?:()=>boolean}):Promise<ShellAck> {
 const reject=(reason:string):ShellAck=>({id:command.id,status:'rejected',reason:reason.slice(0,500)});
 const input=context.input(),revision=context.receivedRevision??input.revision;
 const ownerWins=()=>{const current=context.input();return current.revision!==revision||current.busy;};
 if(command.targetId!==context.targetId)return reject('다른 데스크톱 대상입니다.');
 if(Date.parse(command.expiresAt)<=context.now())return reject('명령이 만료되었습니다.');
 if(context.cancelled?.())return reject('에이전트 실행이 취소되었습니다.');
 if(ownerWins()||context.now()-input.lastInputAt<1200)return reject('소유자 입력이 우선합니다.');
 try {
  const args=command.args;
  if(command.kind==='open-app'){const app=appId(args.app);if(host.state().windows.some(window=>window.app===app&&window.closingToken!==null))throw Error('창 종료 확인 중입니다.');host.openApp(app,args.path===undefined?undefined:safePath(args.path,app));}
  else if(command.kind==='show-desktop')host.dispatch({type:'desktop'});
  else if(command.kind==='pin'||command.kind==='unpin'){
   const app=appId(args.app);if(!webApplications.find(item=>item.id===app)!.launcher)throw Error('이 앱은 Dock에 고정할 수 없습니다.');
   if(host.pins().includes(app)!==(command.kind==='pin'))host.togglePin(app);
  }else {
   const target=host.state().windows.find(window=>window.id===args.windowId&&!window.closed);
   if(!target||target.closingToken!==null)throw Error('열린 창을 찾지 못했거나 종료 확인 중입니다.');
   switch(command.kind){
    case 'focus':host.dispatch({type:'activate',id:target.id});break;
    case 'close':await host.closeWindow(target.id,()=>!context.cancelled?.()&&!ownerWins()&&Date.parse(command.expiresAt)>context.now());break;
    case 'minimize':if(!target.minimized)host.dispatch({type:'minimize',id:target.id});break;
    case 'maximize':if(!target.maximized)host.dispatch({type:'maximize',id:target.id});host.dispatch({type:'activate',id:target.id});break;
    case 'restore':if(target.maximized)host.dispatch({type:'maximize',id:target.id});host.dispatch({type:'activate',id:target.id});break;
    case 'navigate':host.openApp(target.app,safePath(args.path,target.app));break;
    case 'move-resize':{
     const rectangle=args.rectangle;
     if(!rectangle||typeof rectangle!=='object'||Array.isArray(rectangle)||!['x','y','width','height'].every(key=>typeof rectangle[key]==='number'&&Number.isFinite(rectangle[key]))||Number(rectangle.width)<=0||Number(rectangle.height)<=0)throw Error('창 위치와 크기를 확인하세요.');
     if(target.maximized)throw Error('먼저 창 크기를 복원하세요.');
     host.rectangle(target.id,rectangle as unknown as WindowRectangle);break;
    }
   }
  }
  return {id:command.id,status:'applied'};
 }catch(error){return reject(error instanceof Error?error.message:'셸 명령을 적용하지 못했습니다.');}
}
export function shellWindows(state:WebDesktopState){return state.windows.filter(window=>!window.closed).map(window=>({id:window.id,app:window.app,path:presentationPath(window.path,window.app)??application(window.app).path,title:window.title,rectangle:window.rectangle,minimized:window.minimized,maximized:window.maximized,active:!state.showingDesktop&&state.activeId===window.id,z:Math.max(0,state.order.indexOf(window.id))}));}
