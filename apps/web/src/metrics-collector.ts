import {useQuery} from '@tanstack/react-query';
import type {CollectorStatus} from '@agent-os/contracts/metrics-collector';
import {api,ApiError} from './api.ts';

/*
 * The background collector (apps/control/src/prometheus-service.ts) as the web console reads it: its status, the switch that turns it
 * on (the settings catalogue, the owner only) and the URLs of Control's owner-only PromQL proxy. Shared by the 작업 관리자
 * (task-manager-live.tsx, task-manager-prometheus.tsx) and the desktop's status surfaces (system-metrics-query.tsx), so both read one
 * status query (one React Query key) and never pull each other's views in.
 */
export const collectorStatusPath='/api/system/task-manager/prometheus';
export const collectorStatusKey=['task-manager','prometheus','status'] as const;
export const promRangeUrl=(query:string,start:number,end:number,step:number)=>collectorStatusPath+'/query_range?query='+encodeURIComponent(query)+'&start='+start+'&end='+end+'&step='+step;
export const promInstantUrl=(query:string)=>collectorStatusPath+'/query?query='+encodeURIComponent(query);

export function useCollectorStatus(enabled=true){
 return useQuery({queryKey:collectorStatusKey,queryFn:()=>api<CollectorStatus>(collectorStatusPath),enabled,retry:false,refetchOnWindowFocus:false,
  refetchInterval:query=>!enabled?false:query.state.data?.phase==='installing'||query.state.data?.phase==='starting'?3000:15_000});
}

/** Turns the collector on or off through the settings catalogue (metrics.prometheus.enabled, the owner only; turning on asks first). */
export async function setCollectorEnabled(value:boolean):Promise<boolean>{
 const path='/api/agentos-settings/'+encodeURIComponent('metrics.prometheus.enabled');
 try{await api(path,{value},'PUT');return true;}
 catch(caught){
  if(!(caught instanceof ApiError&&caught.code==='confirmation_required'))throw caught;
  if(!window.confirm(caught.message+'\n\n계속할까요?'))return false;
  await api(path,{value,confirm:true},'PUT');return true;
 }
}
