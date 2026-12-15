import {createContext,useContext,useEffect,useState,type ReactNode} from 'react';
import {useQuery,type UseQueryResult} from '@tanstack/react-query';
import {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {api,ApiError} from './api.ts';
import {appendHistory,metricPoint,parseHistory,type MetricPoint} from './metric-history.ts';

interface MetricSample {snapshot:SystemMetrics;requestedAt:number}
interface SharedMetrics {query:UseQueryResult<MetricSample,Error>;documentVisible:boolean;authorized:boolean;now:number;history:readonly MetricPoint[]}
const metricsQueryKey=['system-metrics'] as const;
async function querySystemMetrics(){
 const requestedAt=performance.now(),parsed=SystemMetrics.safeParse(await api<unknown>('/api/system/metrics'));
 if(!parsed.success)throw Error('측정 응답 형식을 확인하지 못했습니다. 다시 새로고침하세요.');
 return {snapshot:parsed.data,requestedAt};
}
function unauthorized(error:unknown):error is ApiError{return error instanceof ApiError&&error.status===401;}
const historyStorageKey='agent-os.system-metrics.history.v1';
function useSharedMetricsQuery(enabled:boolean){
 const [documentVisible,setDocumentVisible]=useState(()=>document.visibilityState!=='hidden'),[,tick]=useState(0);
 useEffect(()=>{const update=()=>setDocumentVisible(document.visibilityState!=='hidden');document.addEventListener('visibilitychange',update);return()=>document.removeEventListener('visibilitychange',update);},[]);
 const query=useQuery({queryKey:metricsQueryKey,queryFn:querySystemMetrics,enabled:query=>enabled&&documentVisible&&!unauthorized(query.state.error),refetchInterval:query=>enabled&&documentVisible&&!unauthorized(query.state.error)?5000:false,refetchIntervalInBackground:false,refetchOnWindowFocus:false,retry:false});
 useEffect(()=>{if(!enabled||!documentVisible)return;const timer=setInterval(()=>tick(value=>value+1),1000);return()=>clearInterval(timer);},[enabled,documentVisible]);
 const [history,setHistory]=useState<readonly MetricPoint[]>(()=>{try{return parseHistory(sessionStorage.getItem(historyStorageKey));}catch{return [];}});
 const snapshot=query.data?.snapshot;
 useEffect(()=>{if(snapshot)setHistory(current=>appendHistory(current,metricPoint(snapshot)));},[snapshot]);
 // Graphs survive a reload in this tab only; samples are host telemetry already shown on screen, never credentials.
 useEffect(()=>{try{sessionStorage.setItem(historyStorageKey,JSON.stringify(history));}catch{/* storage disabled or full: keep in memory */}},[history]);
 return {query,documentVisible,authorized:!unauthorized(query.error),now:performance.now(),history};
}
const MetricsContext=createContext<SharedMetrics|null>(null);
/** One observer owns polling; pausing a monitor never changes the desktop's subscription. */
export function SystemMetricsProvider({enabled,children}:{enabled:boolean;children:ReactNode}){const value=useSharedMetricsQuery(enabled);return <MetricsContext.Provider value={value}>{children}</MetricsContext.Provider>;}
export function useSystemMetrics(){const value=useContext(MetricsContext);if(!value)throw Error('시스템 메트릭 공급자가 필요합니다.');return value;}

const numbers=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
export function metricBytes(value:number){if(value<1024)return numbers.format(value)+' B';const units=['KiB','MiB','GiB','TiB'];let size=value/1024,index=0;while(size>=1024&&index<units.length-1){size/=1024;index++;}return numbers.format(size)+' '+units[index];}
export function metricPercent(value:number){return numbers.format(value)+'%';}
export function metricWatts(value:number){return numbers.format(value)+' W';}
