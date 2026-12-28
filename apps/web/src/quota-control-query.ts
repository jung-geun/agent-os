import {useEffect,useState} from 'react';
import {useIsMutating,useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {QuotaControlOverview,type FirstView} from '@agent-os/contracts/quota-control';
import {api,isAuthError} from './api.ts';

/*
 * 먼저 쓰기 and 5시간 창 미리 열기 (docs/quota-control.md) on the web: one reading of /api/quota-control, shared by 설정 › AI 프로바이더, the statusbar quota popover,
 * and the chat's /usages card. Every change answers with the whole state. The state of the chosen account is the server's; nothing is worked out here.
 */
export const quotaControlKey=['quota-control'] as const;
const pollMs=60_000;
/** `poll`: keeps the state fresh while the screen is open (one place per screen), and reads again when a choice ends or a quota resets. */
export function useQuotaControl({poll=false,enabled=true}:{poll?:boolean;enabled?:boolean}={}){
 return useQuery({queryKey:quotaControlKey,enabled,queryFn:async()=>QuotaControlOverview.parse(await api('/api/quota-control')),retry:false,refetchOnWindowFocus:poll,
  // Not the owner (401, 403): nothing to show and nothing to ask again.
  refetchInterval:query=>{
   if(!poll||isAuthError(query.state.error))return false;
   const now=Date.now(),ends=(query.state.data?.first??[]).flatMap(first=>[first.until,first.recoverAt].flatMap(at=>at&&Date.parse(at)>now?[Date.parse(at)-now+1000]:[]));
   return Math.max(1000,Math.min(pollMs,...ends));
  }});
}
/** The time, moving on every half minute: a window that ends while the screen is open stops being offered. */
export function useNow(everyMs=30_000):number{
 const [now,setNow]=useState(()=>Date.now());
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),everyMs);return ()=>clearInterval(timer);},[everyMs]);
 return now;
}
/** The choices still in force: one that ended since the last reading is not shown as in use. */
export const liveFirsts=(overview:QuotaControlOverview|undefined,now:number):FirstView[]=>(overview?.first??[]).filter(first=>!first.until||Date.parse(first.until)>now);

export interface QuotaChange {busy:boolean;error:string;clearError:()=>void;/** Sends one change; false when the server refused it (`error` says why). */change:(path:string,body:unknown)=>Promise<boolean>}
/** One change at a time over the whole screen; what the server answered is shown at once. */
export function useQuotaChange():QuotaChange{
 const cache=useQueryClient(),busy=useIsMutating({mutationKey:quotaControlKey})>0,[error,setError]=useState('');
 const mutation=useMutation({mutationKey:quotaControlKey,
  mutationFn:async({path,body}:{path:string;body:unknown})=>QuotaControlOverview.parse(await api('/api/quota-control'+path,body)),
  // A reading asked before the change must not put the old state back.
  onMutate:()=>cache.cancelQueries({queryKey:quotaControlKey}),
  onSuccess:overview=>{cache.setQueryData(quotaControlKey,overview);},
  onError:()=>{void cache.invalidateQueries({queryKey:quotaControlKey});}});
 return {busy,error,clearError:()=>setError(''),change:async(path,body)=>{
  if(cache.isMutating({mutationKey:quotaControlKey}))return false;
  setError('');
  try{await mutation.mutateAsync({path,body});return true;}
  catch(reason){setError(reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.');return false;}
 }};
}
