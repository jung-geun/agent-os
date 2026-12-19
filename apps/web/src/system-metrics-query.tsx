import {createContext,useCallback,useContext,useEffect,useMemo,useState,type ReactNode} from 'react';
import {useQuery,type UseQueryResult} from '@tanstack/react-query';
import {SystemMetrics} from '@agent-os/contracts/system-metrics';
import type {CollectorStatus,PromQueryResult} from '@agent-os/contracts/metrics-collector';
import {api,ApiError} from './api.ts';
import {appendHistory,clearStoredHistory,historyFromPrometheus,historyGapFor,historyGapMs,historyWindowMs,metricPoint,type MetricPoint} from './metric-history.ts';
import {bySummaryKey,latestByKey,liveRate,liveWindow,statusbarQuery} from './task-manager-promql.ts';
import {promInstantUrl,promRangeUrl,useCollectorStatus} from './metrics-collector.ts';
import {collectorState,mergePrometheus,promStaleSec,type MetricsSource} from './system-metrics-source.ts';
import {metricSampleFresh} from './system-metrics-state.ts';

/*
 * The desktop's one owner of system metrics (menu bar items and popovers, the 시스템 리소스 widget, the 작업 관리자's GPU tab and live
 * fallback). Requests, whatever is on screen:
 * - the collector's status (shared React Query key with the 작업 관리자, every 15 s);
 * - with a queryable collector, ONE Prometheus query per scrape interval (statusbarExpressions): an instant query while only the menu bar
 *   items show numbers, the same expression as a range query over the graph window while a popover with graphs, the widget or the GPU
 *   tab is on screen (useMetricsDemand('history')). Items, popovers and widget read the same request;
 * - Control's /api/system/metrics snapshot: every 5 s without the collector (and while the 작업 관리자 asks for it), every 30 s with it
 *   (it then only fills what Prometheus has no series for).
 * Everything stops while the tab is hidden. Nothing is stored in the browser: the graph history is Prometheus's; without the collector
 * the snapshots are kept in memory for the 작업 관리자's live fallback only.
 */
interface MetricSample {snapshot:SystemMetrics;requestedAt:number}
interface PromSample {mode:PromMode;result:PromQueryResult;requestedAt:number}
type PromMode='instant'|'range';
/** history: a surface draws graphs (range query); live: a surface needs Control's snapshot every 5 s (the 작업 관리자). */
export type MetricsDemand='history'|'live';
export interface SharedMetrics {
 /** Control's snapshot query (/api/system/metrics) as received. */
 query:UseQueryResult<MetricSample,Error>;
 documentVisible:boolean;authorized:boolean;now:number;
 /** What the status views draw: the snapshot with Prometheus's values in place, or the snapshot alone without the collector. */
 snapshot:SystemMetrics|undefined;stale:boolean;error:Error|null;
 source:MetricsSource;collector:CollectorStatus|undefined;
 /** Graph points: Prometheus's range while a surface asks for history; without the collector the in-memory samples. */
 history:readonly MetricPoint[];gapMs:number;
 /** Control's snapshots kept in memory (never stored), for the 작업 관리자's live fallback. */
 sampleHistory:readonly MetricPoint[];
 demand:(kind:MetricsDemand)=>()=>void;
 refetch:()=>Promise<unknown>;
}
export const systemMetricsQueryKey=['system-metrics'] as const;
export const promMetricsQueryKey=(mode:PromMode,scrapeSec:number)=>['system-metrics','prometheus',mode,scrapeSec] as const;
async function querySystemMetrics(){
 const requestedAt=performance.now(),parsed=SystemMetrics.safeParse(await api<unknown>('/api/system/metrics'));
 if(!parsed.success)throw Error('측정 응답 형식을 확인하지 못했습니다. 다시 새로고침하세요.');
 return {snapshot:parsed.data,requestedAt};
}
function unauthorized(error:unknown):error is ApiError{return error instanceof ApiError&&error.status===401;}
export const snapshotIntervalMs={live:5000,withCollector:30_000} as const;

function useDocumentVisible(){
 const [visible,setVisible]=useState(()=>document.visibilityState!=='hidden');
 useEffect(()=>{const update=()=>setVisible(document.visibilityState!=='hidden');document.addEventListener('visibilitychange',update);return()=>document.removeEventListener('visibilitychange',update);},[]);
 return visible;
}

function useSharedMetrics(enabled:boolean):SharedMetrics{
 const documentVisible=useDocumentVisible(),[,tick]=useState(0);
 const [demands,setDemands]=useState({history:0,live:0});
 const demand=useCallback((kind:MetricsDemand)=>{setDemands(current=>({...current,[kind]:current[kind]+1}));return()=>setDemands(current=>({...current,[kind]:current[kind]-1}));},[]);
 useEffect(()=>clearStoredHistory(),[]);
 const active=enabled&&documentVisible;
 const status=useCollectorStatus(active);
 const scrapeSec=Math.max(1,status.data?.settings.scrapeIntervalSec??5),intervalMs=Math.max(5,scrapeSec)*1000;
 const mode:PromMode=demands.history>0?'range':'instant';
 const [snapshotDenied,setSnapshotDenied]=useState(false);
 const queryable=!!status.data?.queryable&&!status.error;
 const promEnabled=active&&queryable&&!snapshotDenied;
 const prom=useQuery({
  queryKey:promMetricsQueryKey(mode,scrapeSec),
  queryFn:async():Promise<PromSample>=>{
   const requestedAt=performance.now(),expression=statusbarQuery(liveRate(scrapeSec));
   if(mode==='instant')return {mode,result:await api<PromQueryResult>(promInstantUrl(expression)),requestedAt};
   const {start,end,step}=liveWindow(Date.now(),historyWindowMs/1000,scrapeSec);
   return {mode,result:await api<PromQueryResult>(promRangeUrl(expression,start,end,step)),requestedAt};
  },
  enabled:query=>promEnabled&&!unauthorized(query.state.error),
  refetchInterval:query=>promEnabled&&!unauthorized(query.state.error)?intervalMs:false,
  refetchIntervalInBackground:false,refetchOnWindowFocus:false,retry:false,
  // Opening a popover switches instant → range: keep showing the numbers until the range arrives.
  placeholderData:previous=>previous,
 });
 const byKey=useMemo(()=>prom.data?bySummaryKey(prom.data.result):{},[prom.data]);
 const latest=useMemo(()=>latestByKey(byKey),[byKey]);
 const usePrometheus=queryable&&!prom.error&&!!prom.data&&latest.at!==null;
 const snapshotInterval=usePrometheus&&demands.live===0?snapshotIntervalMs.withCollector:snapshotIntervalMs.live;
 const query=useQuery({queryKey:systemMetricsQueryKey,queryFn:querySystemMetrics,enabled:query=>active&&!unauthorized(query.state.error),refetchInterval:query=>active&&!unauthorized(query.state.error)?snapshotInterval:false,refetchIntervalInBackground:false,refetchOnWindowFocus:false,retry:false});
 useEffect(()=>setSnapshotDenied(unauthorized(query.error)),[query.error]);
 useEffect(()=>{if(!active)return;const timer=setInterval(()=>tick(value=>value+1),1000);return()=>clearInterval(timer);},[active]);
 const [sampleHistory,setSampleHistory]=useState<readonly MetricPoint[]>([]);
 const raw=query.data?.snapshot;
 useEffect(()=>{if(raw)setSampleHistory(current=>appendHistory(current,metricPoint(raw)));},[raw]);
 const promHistory=useMemo(()=>prom.data?.mode==='range'?historyFromPrometheus(byKey):[],[prom.data,byKey]);
 const now=performance.now();
 const snapshot=useMemo(()=>usePrometheus?mergePrometheus(raw,latest.values,latest.at!):raw,[usePrometheus,raw,latest]);
 let stale:boolean;
 if(usePrometheus){
  const age=latest.values.age,elapsed=(now-prom.data!.requestedAt)/1000;
  stale=(Number.isFinite(age)?age!:0)+elapsed>promStaleSec(scrapeSec)+intervalMs/1000;
 }else stale=!!raw&&(!!query.error||!metricSampleFresh(raw.sampledAt,raw.reportedAt,query.data!.requestedAt,now));
 const source:MetricsSource=usePrometheus?{kind:'prometheus',scrapeSec}:{kind:'snapshot',collector:collectorState(status.data,status.error,prom.error)};
 const promRefetch=prom.refetch,snapshotRefetch=query.refetch;
 const refetch=useCallback(()=>Promise.all([snapshotRefetch(),...usePrometheus?[promRefetch()]:[]]),[snapshotRefetch,promRefetch,usePrometheus]);
 return {query,documentVisible,authorized:!unauthorized(query.error)&&!unauthorized(prom.error),now,
  snapshot,stale,error:usePrometheus?null:query.error,source,collector:status.data,
  history:usePrometheus?promHistory:sampleHistory,gapMs:usePrometheus?historyGapFor(scrapeSec):historyGapMs,sampleHistory,demand,refetch};
}
const MetricsContext=createContext<SharedMetrics|null>(null);
/** One observer owns polling; pausing a monitor never changes the desktop's subscription. */
export function SystemMetricsProvider({enabled,children}:{enabled:boolean;children:ReactNode}){const value=useSharedMetrics(enabled);return <MetricsContext.Provider value={value}>{children}</MetricsContext.Provider>;}
export function useSystemMetrics(){const value=useContext(MetricsContext);if(!value)throw Error('시스템 메트릭 공급자가 필요합니다.');return value;}
/** Registers what a mounted surface needs while `active`: graph history (the range query) or Control's snapshot every 5 s. */
export function useMetricsDemand(kind:MetricsDemand,active=true){
 const register=useContext(MetricsContext)?.demand;
 useEffect(()=>{if(!active||!register)return;return register(kind);},[active,kind,register]);
}

const numbers=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
export function metricBytes(value:number){if(value<1024)return numbers.format(value)+' B';const units=['KiB','MiB','GiB','TiB'];let size=value/1024,index=0;while(size>=1024&&index<units.length-1){size/=1024;index++;}return numbers.format(size)+' '+units[index];}
export function metricPercent(value:number){return numbers.format(value)+'%';}
export function metricWatts(value:number){return numbers.format(value)+' W';}
