import {useQuery} from '@tanstack/react-query';
import {NativeStats,type NativeUsageGroup} from '@agent-os/contracts/native-stats';
import type {ConnectionKindId} from '@agent-os/contracts/model-connection-guide';
import {api} from './api.ts';
import {formatCost,formatTokens,tokenTotal} from './statusbar-agent-state.ts';

/*
 * Tokens and estimated cost of each account from the requests this AgentOS recorded (GET /api/native-agent/stats, owner only). It is not
 * the provider's bill: the providers' own reports stay in their separate panels below the table. "Nothing recorded", "the provider did
 * not report tokens" and "could not be read" are three different answers, and none of them is shown as 0.
 */
type Range='24h'|'7d';
export type AccountUsage=
 |{state:'loading'|'error'|'none'}
 /** Requests were recorded without a token count (a CLI run, only failed requests). */
 |{state:'unreported';requests:number}
 |{state:'ok';tokens:number;row:NativeUsageGroup;bucket:NativeStats['bucket'];bars:{start:string;tokens:number}[]|null};
export interface UsageReading {data?:NativeStats|undefined;error?:unknown}
export function accountUsage(reading:UsageReading,connectionId:string):AccountUsage{
 const {data,error}=reading;
 if(!data)return {state:error?'error':'loading'};
 const row=data.accounts.find(item=>item.key===connectionId);
 if(!row||!row.requests)return {state:'none'};
 const tokens=tokenTotal(row);
 if(!tokens)return {state:'unreported',requests:row.requests};
 const series=data.accountSeries?.find(item=>item.key===connectionId)?.tokens;
 return {state:'ok',tokens,row,bucket:data.bucket,bars:series?.length===data.series.length?data.series.map((bucket,index)=>({start:bucket.start,tokens:series[index]!})):null};
}
export function useUsageReading(range:Range):UsageReading{
 const tz=new Date().getTimezoneOffset();
 return useQuery({queryKey:['native-agent','account-usage',range,tz],queryFn:async()=>NativeStats.parse(await api('/api/native-agent/stats?range='+range+'&tzOffset='+tz+'&accountSeries=1')),staleTime:60_000,retry:false,refetchOnWindowFocus:false});
}

export function usageText(usage:AccountUsage):string{
 return usage.state==='ok'?formatTokens(usage.tokens):usage.state==='none'?'기록 없음':usage.state==='loading'?'확인 중':'알 수 없음';
}
const usageReason=(usage:AccountUsage)=>usage.state==='unreported'?'요청 '+usage.requests+'건 · 토큰 수 보고 없음':usage.state==='error'?'집계를 읽지 못함':'';
/** What the tokens cost. Only a metered key has an amount; a plan's use is never written as money. */
export function costText(kind:ConnectionKindId,usage:AccountUsage):string{
 if(kind==='subscription')return '구독 한도로 사용 · 청구액 아님';
 if(kind==='local')return '로컬 실행 · 과금 없음';
 if(usage.state!=='ok')return '추정 비용 '+(usage.state==='none'?'기록 없음':usage.state==='loading'?'확인 중':'알 수 없음');
 const {row}=usage;
 return '추정 비용 '+(row.unpriced>=row.requests?'알 수 없음 (단가 미확인)':formatCost(row.cost)+(row.unpriced?' · 단가 미확인 '+row.unpriced+'건 제외':''));
}

const label=(start:string,bucket:NativeStats['bucket'])=>new Date(start).toLocaleString('ko-KR',bucket==='day'?{month:'numeric',day:'numeric'}:{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
/** One bar per hour or day. A bucket without requests is only the baseline. */
export function TokenChart({usage,title,compact=false}:{usage:AccountUsage;title:string;compact?:boolean}){
 if(usage.state!=='ok'||!usage.bars)return null;
 const {bars,bucket}=usage,height=compact?26:72,step=compact?6:12,peak=Math.max(...bars.map(bar=>bar.tokens),1),top=bars.reduce((most,bar)=>bar.tokens>most.tokens?bar:most);
 const summary=title+' 토큰 '+formatTokens(usage.tokens)+', 가장 많은 구간 '+label(top.start,bucket)+' '+formatTokens(top.tokens);
 return <figure className="provider-token-chart" data-compact={compact||undefined}>
  <svg role="img" aria-label={summary} viewBox={`0 0 ${bars.length*step} ${height}`} preserveAspectRatio="none">
   <line x1="0" x2={bars.length*step} y1={height-.5} y2={height-.5}/>
   {bars.map((bar,index)=>{const size=bar.tokens?Math.max(2,bar.tokens/peak*(height-2)):0;return <rect key={bar.start} x={index*step+step*.14} width={step*.72} y={height-size} height={size}><title>{label(bar.start,bucket)+' · '+formatTokens(bar.tokens)+' 토큰'}</title></rect>;})}
  </svg>
  {!compact&&<figcaption><span>{label(bars[0]!.start,bucket)}</span><span>최대 {formatTokens(top.tokens)} / {bucket==='day'?'일':'시간'}</span><span>{label(bars.at(-1)!.start,bucket)}</span></figcaption>}
 </figure>;
}
/** The table cell: 24-hour and 7-day totals, a small 7-day chart, and what they mean in money for this kind of account. */
export function UsageCell({day,week,kind}:{day:AccountUsage;week:AccountUsage;kind:ConnectionKindId}){
 const reason=usageReason(week)||usageReason(day);
 return <div className="provider-usage">
  <span><small>24시간</small> <strong>{usageText(day)}</strong></span>
  <span><small>7일</small> <strong>{usageText(week)}</strong></span>
  <TokenChart usage={week} title="최근 7일" compact/>
  {reason&&<small>{reason}</small>}
  <small>{costText(kind,week)}{(kind==='api'||kind==='other')&&week.state==='ok'&&' (7일)'}</small>
 </div>;
}
/** The expanded row: both ranges as full charts with the token parts. */
export function UsageDetail({day,week,kind}:{day:AccountUsage;week:AccountUsage;kind:ConnectionKindId}){
 return <section className="provider-usage-detail" aria-label="토큰 사용량">
  <h4>토큰 사용량 <small>이 AgentOS가 기록한 요청 기준</small></h4>
  <div>{([['최근 24시간',day],['최근 7일',week]] as const).map(([title,usage])=><div key={title}>
   <p><strong>{title}</strong> {usageText(usage)}{usage.state==='ok'&&' 토큰 · 요청 '+usage.row.requests.toLocaleString('ko-KR')+'건'}</p>
   <TokenChart usage={usage} title={title}/>
   {usage.state==='ok'&&<small>입력 {formatTokens(usage.row.input)} · 출력 {formatTokens(usage.row.output)} · 캐시 읽기 {formatTokens(usage.row.cacheRead)} · 캐시 쓰기 {formatTokens(usage.row.cacheWrite)}</small>}
   {usageReason(usage)&&<small>{usageReason(usage)}</small>}
   <small>{costText(kind,usage)}</small>
  </div>)}</div>
 </section>;
}
