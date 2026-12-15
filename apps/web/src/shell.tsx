import {useEffect,type ReactNode} from 'react';
import {Navigate} from 'react-router';
import {useQuery} from '@tanstack/react-query';
import {api,ApiError} from './api.ts';
import {useWebDesktop,useWebWindow} from './web-desktop-context.tsx';
/**
 * The owner check every app window shares: the window title follows `title`, a signed-out owner goes to the sign-in page, and the
 * content waits for the owner check. Shell (the plain page) and MacWindow (mac-app/, toolbar + sidebar) both render through it.
 */
export function useOwnerGate(title:string){
 const frame=useWebWindow(),setTitle=frame?.setTitle,agent=useWebDesktop()?.agent??false;
 const me=useQuery({queryKey:['me'],queryFn:()=>api<{id:string}>('/api/me'),enabled:!agent});
 useEffect(()=>setTitle?.(title),[setTitle,title]);
 const signedOut=!agent&&me.error instanceof ApiError&&me.error.status===401;
 const gate=(children:ReactNode):ReactNode=><>{!agent&&me.error&&me.data&&<p className="muted" role="status">소유자 인증 상태를 다시 확인하고 있습니다. 기존 작업 화면은 유지합니다.</p>}{agent||me.data?children:me.isPending?<p role="status">소유자 인증 확인 중…</p>:<p role="alert" className="error">{me.error?.message??'소유자 인증을 확인하지 못했습니다.'}</p>}</>;
 return {signedOut,gate};
}
export function Shell({title,children,actions}:{title:string;children:ReactNode;actions?:ReactNode}){
 const {signedOut,gate}=useOwnerGate(title);
 if(signedOut)return <Navigate to="/sign-in" replace/>;
 return <div className="window-page"><main className="workspace"><header className="page-header"><h1>{title}</h1><div className="page-actions">{actions}</div></header>{gate(children)}</main></div>;
}
