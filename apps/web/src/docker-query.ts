import {useEffect,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api,ApiError} from './api.ts';
import {useWebWindow} from './web-desktop-context.tsx';

export const dockerAuthError=(error:unknown)=>error instanceof ApiError&&[401,403].includes(error.status);
export const dockerError=(error:unknown)=>error instanceof Error?error.message:'Docker 응답을 확인하지 못했습니다.';

export function useDockerVisibility(){
 const frame=useWebWindow();
 const [visible,setVisible]=useState(()=>document.visibilityState!=='hidden');
 useEffect(()=>{const update=()=>setVisible(document.visibilityState!=='hidden');document.addEventListener('visibilitychange',update);return()=>document.removeEventListener('visibilitychange',update);},[]);
 return visible&&(!frame||(frame.active&&frame.acceptingInput));
}

export function useDockerQuery<T>(key:readonly string[],path:string,visible:boolean,poll=true,schema?:{safeParse:(value:unknown)=>{success:true;data:T}|{success:false}}){
 return useQuery({queryKey:key,queryFn:async()=>{const value=await api<T>(path);if(!schema)return value;const result=schema.safeParse(value);if(!result.success)throw new Error('Docker 응답 형식이 계약과 맞지 않습니다. 서버 연결과 버전을 확인한 뒤 새로 고침하세요.');return result.data;},enabled:query=>visible&&!dockerAuthError(query.state.error),retry:false,refetchOnWindowFocus:false,refetchOnReconnect:false,refetchInterval:query=>visible&&poll&&!query.state.error?5000:false,refetchIntervalInBackground:false});
}
