import {useEffect,type ReactNode} from 'react';
import {Navigate} from 'react-router';
import {useQuery} from '@tanstack/react-query';
import {api,ApiError} from './api.ts';
import {useWebDesktop,useWebWindow} from './web-desktop-context.tsx';
export function Shell({title,children,actions}:{title:string;children:ReactNode;actions?:ReactNode}){
 const frame=useWebWindow(),setTitle=frame?.setTitle,agent=useWebDesktop()?.agent??false;
 const me=useQuery({queryKey:['me'],queryFn:()=>api<{id:string}>('/api/me'),enabled:!agent});
 useEffect(()=>setTitle?.(title),[setTitle,title]);
 if(!agent&&me.error instanceof ApiError&&me.error.status===401)return <Navigate to="/sign-in" replace/>;
 return <div className="window-page"><main className="workspace"><header className="page-header"><h1>{title}</h1><div className="page-actions">{actions}</div></header>{!agent&&me.error&&me.data&&<p className="muted" role="status">소유자 인증 상태를 다시 확인하고 있습니다. 기존 작업 화면은 유지합니다.</p>}{agent||me.data?children:me.isPending?<p role="status">소유자 인증 확인 중…</p>:<p role="alert" className="error">{me.error?.message??'소유자 인증을 확인하지 못했습니다.'}</p>}</main></div>;
}
