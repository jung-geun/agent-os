import {useQuery} from '@tanstack/react-query';
import {NativeStats} from '@agent-os/contracts/native-stats';
import {api} from './api.ts';
import {formatCost,formatTokens,tokenTotal} from './statusbar-agent-state.ts';

/** Reuses owner-only, cached stats; only mounts on the settings card or in the open quota popover. */
export function ApiAccountUsage({connectionId,compact=false}:{connectionId:string;compact?:boolean}){
 const tz=new Date().getTimezoneOffset();
 const query=useQuery({queryKey:['native-agent','api-account-usage','24h',tz],queryFn:async()=>NativeStats.parse(await api('/api/native-agent/stats?range=24h&tzOffset='+tz)).accounts,staleTime:60_000,retry:false,refetchOnWindowFocus:false});
 const row=query.data?.find(item=>item.key===connectionId);
 return <div className={compact?'statusbar-empty':'muted provider-quota-note'}>
  <strong>API 사용량 · 최근 24시간</strong>{' · '}
  {row?<><span title={`입력 ${row.input.toLocaleString()} · 출력 ${row.output.toLocaleString()} · 캐시 읽기 ${row.cacheRead.toLocaleString()} · 캐시 쓰기 ${row.cacheWrite.toLocaleString()}`}>{formatTokens(tokenTotal(row))} 토큰</span> · <span>추정 비용 {row.unpriced===row.requests?'확인 불가':formatCost(row.cost)}</span>{row.unpriced>0&&row.unpriced<row.requests&&<span> · 단가 미확인 {row.unpriced}건 제외</span>}</>:query.isPending?'집계 확인 중':query.isError?'집계 조회 불가':'기록된 사용량 없음'}
  {!compact&&<div>이 AgentOS가 기록한 요청 기준입니다. 공급자 청구액이나 크레딧 잔액과는 다를 수 있습니다.</div>}
 </div>;
}
