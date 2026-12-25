import {useEffect,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {NativeStatusbar} from '@agent-os/contracts/native-statusbar';
import {api,ApiError} from './api.ts';
import type {AgentBarView} from './statusbar-agent-state.ts';

/** The bar polls once a minute (Control caches each part; quota readings refresh only when 10 minutes old). */
export const statusbarPollMs=60_000;
export const statusbarQueryKey=['native-agent','statusbar'] as const;
/** Owner only: a 401 (signed out) or 403 (not the owner) stops polling instead of retrying every minute. */
const refused=(error:unknown)=>error instanceof ApiError&&(error.status===401||error.status===403);

/** One query for the three agent items of the menu bar; paused while the document is hidden. */
export function useAgentBar(enabled:boolean):AgentBarView{
 const [visible,setVisible]=useState(()=>typeof document==='undefined'||document.visibilityState!=='hidden');
 useEffect(()=>{const update=()=>setVisible(document.visibilityState!=='hidden');document.addEventListener('visibilitychange',update);return()=>document.removeEventListener('visibilitychange',update);},[]);
 const query=useQuery({
  queryKey:statusbarQueryKey,
  queryFn:async()=>{
   const parsed=NativeStatusbar.safeParse(await api<unknown>('/api/native-agent/statusbar?background=1&storedQuota=1&waitReasons=1&tzOffset='+new Date().getTimezoneOffset()));
   if(!parsed.success)throw Error('에이전트 상태 응답 형식을 확인하지 못했습니다.');
   return parsed.data;
  },
  enabled:query=>enabled&&visible&&!refused(query.state.error),
  refetchInterval:query=>enabled&&visible&&!refused(query.state.error)?statusbarPollMs:false,
  refetchIntervalInBackground:false,refetchOnWindowFocus:false,retry:false,staleTime:statusbarPollMs/2,
 });
 return {data:query.data,error:query.error,authorized:!refused(query.error),fetching:query.isFetching};
}

/** A clock for elapsed times that ticks only while something is shown (`active`). */
export function useTicker(active:boolean,ms=15_000){
 const [now,setNow]=useState(()=>Date.now());
 useEffect(()=>{if(!active)return;setNow(Date.now());const timer=setInterval(()=>setNow(Date.now()),ms);return()=>clearInterval(timer);},[active,ms]);
 return now;
}
