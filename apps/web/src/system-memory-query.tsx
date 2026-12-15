import {createContext,useContext,useEffect,useRef,type ReactNode} from 'react';
import {useQuery,type UseQueryResult} from '@tanstack/react-query';
import {api,ApiError} from './api.ts';
import {useSystemMetrics} from './system-metrics-query.tsx';

export type SystemMemoryAction = 'sync' | 'purge' | 'cleanup';
export type SystemMemoryOutcome = 'running' | 'completed' | 'declined' | 'failed' | 'uncertain';
export interface DiskCleanupPreview {id:string;createdAt:string;expiresAt:string;scope:string;path:string;selectedFiles:number;selectedBytes:number;selectedLogicalBytes:number;immediateAvailableBytes:number;preserved:string[];note:string}
export interface DiskCleanupResult {selectedFiles:number;selectedBytes:number;removedFiles:number;removedAllocatedBytes:number;skippedFiles:number;failedFiles:number;retainedFiles?:number;quarantinePath?:string|null;retainedEntries?:{entry:string;originalRelativePath:string}[];immediateAvailableBeforeBytes:number;immediateAvailableAfterBytes:number;observedAvailableDeltaBytes:number;note:string}
export interface SystemMemoryStatus {
  platform: string;
  scope: 'control-host';
  busy: boolean;
  legacyCleanupBlock?:string|null;
  actions: {action:SystemMemoryAction;available:boolean;requiresHostAdministrator:boolean;unavailableReason:string|null}[];
  operation: {id:string;action:SystemMemoryAction;state:SystemMemoryOutcome;startedAt:string;finishedAt?:string;acknowledgedAt?:string;message:string;disk?:DiskCleanupResult;selection?:{previewId:string;path:string;selectedFiles:number;selectedBytes:number;quarantinePath?:string;recoveryUrl?:string}}|null;
}
export const systemMemoryQueryKey = ['system-memory-controls'] as const;
const labels:Record<SystemMemoryOutcome,string> = {
  running:'실행 요청 전송됨 · 결과 대기',
  completed:'작업 성공 · 명령 완료',
  declined:'작업 실패 · 관리자 승인 취소',
  failed:'작업 실패',
  uncertain:'결과 불확실 · 호스트 확인 필요',
};
export function systemMemoryLabel(operation:NonNullable<SystemMemoryStatus['operation']>) {
  return operation.acknowledgedAt ? '결과 불확실 · 소유자 인지 기록됨' : labels[operation.state];
}
interface SharedMemory {
  status:UseQueryResult<SystemMemoryStatus,Error>;
  authorized:boolean;
  refetchMetrics:ReturnType<typeof useSystemMetrics>['query']['refetch'];
}
const MemoryContext = createContext<SharedMemory|null>(null);
/** The desktop, not a detail window, owns settlement polling. No command is retried. */
export function SystemMemoryProvider({children,enabled=true}:{children:ReactNode;enabled?:boolean}) {
  const {query:metrics,documentVisible,authorized} = useSystemMetrics();
  const status = useQuery({
    queryKey:systemMemoryQueryKey,queryFn:()=>api<SystemMemoryStatus>('/api/system/memory'),
    enabled:query=>enabled&&documentVisible&&authorized&&!(query.state.error instanceof ApiError&&query.state.error.status===401),
    retry:false,refetchOnWindowFocus:true,
    refetchInterval:query=>enabled&&documentVisible&&authorized&&!(query.state.error instanceof ApiError&&query.state.error.status===401)&&query.state.data?.operation?.state==='running'?1000:false,
    refetchIntervalInBackground:false,
  });
  const operation=status.data?.operation,previousRunning=useRef<string|null>(null),refetchMetrics=metrics.refetch;
  useEffect(()=>{
    if(operation?.state==='running')previousRunning.current=operation.id;
    else if(operation&&previousRunning.current===operation.id){previousRunning.current=null;void refetchMetrics();}
  },[operation,refetchMetrics]);
  const memoryAuthorized=authorized&&!(status.error instanceof ApiError&&status.error.status===401);
  return <MemoryContext.Provider value={{status,authorized:memoryAuthorized,refetchMetrics}}>{children}</MemoryContext.Provider>;
}
export function useSystemMemory(){const value=useContext(MemoryContext);if(!value)throw Error('시스템 메모리 공급자가 필요합니다.');return value;}
