import {fitSharedRectangle,type SharedDesktopOperation} from '@agent-os/contracts/shared-desktop';
import {application} from './web-desktop-apps.ts';
import {safePath} from './web-desktop-persistence.ts';
import type {DesktopAction,DesktopWindowState} from './web-desktop-state.ts';

/** Operations that put a window whose close could not settle back on the shared display. */
export function restoreOperations(model:DesktopWindowState):SharedDesktopOperation[]{
 const path=safePath(model.sharedPath??model.path,model.app),rectangle=fitSharedRectangle(model.rectangle);
 return [{op:'open',app:model.app,...path===null?{}:{path},rectangle},{op:'patch',app:model.app,rectangle,maximized:model.maximized,minimized:model.minimized}];
}

export interface RemoteCloseHost {
 dispatch(action:DesktopAction):void;
 /** Physical close guards registered by the mounted window (connections, uploads, microphone). */
 guards(id:string):readonly (()=>Promise<void>)[];
 /** The guards settled: stop retaining the window and reconcile with the current document. */
 release(id:string):void;
 restore(operations:SharedDesktopOperation[]):void;
 notice(message:string):void;
}

/**
 * Another client closed this window. Its local guards run before unmount;
 * a guard that cannot confirm shutdown keeps the window, explains why and
 * restores it on the shared display instead of fabricating a close.
 */
export async function settleRemoteClose(model:DesktopWindowState,host:RemoteCloseHost,token:string=crypto.randomUUID()):Promise<'closed'|'retained'>{
 host.dispatch({type:'closing',id:model.id,token});
 try{await Promise.all(host.guards(model.id).map(guard=>guard()));}
 catch(error){
  const reason=error instanceof Error?error.message:'연결 종료를 확인하지 못했습니다.';
  host.dispatch({type:'close-error',id:model.id,token,message:reason+' 다른 화면에서 닫은 창을 공유 화면에 다시 열어 두었습니다.'});
  host.notice(application(model.app).title+' 창을 다른 화면에서 닫았지만 이 화면의 연결 종료를 확인하지 못해 창을 유지합니다.');
  host.restore(restoreOperations(model));
  return 'retained';
 }
 host.dispatch({type:'closed',id:model.id,token});
 host.release(model.id);
 return 'closed';
}
