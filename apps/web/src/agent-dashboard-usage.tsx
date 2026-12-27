import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {DashboardUsage,type DashboardUsagePeriod,type UsageRow} from '@agent-os/contracts/native-dashboard';
import {api} from './api.ts';

const periods={'24h':'24시간','7d':'7일','30d':'30일'} as const;
const groups={providers:'프로바이더',models:'모델',tools:'도구'} as const;
const labels={requests:'요청',success:'성공',failure:'실패',refused:'권한 거절',input:'입력',cached:'캐시',output:'출력',tokens:'전체 토큰',averageMs:'평균 (ms)',p95Ms:'p95 (ms)',cost:'비용 추정'} as const;
const reasonLabels:Record<string,string>={permission_refused:'권한 거절',tool_error:'도구 오류',error:'오류',aborted:'중단',length:'출력 길이 한도'};
const number=(value:number|null)=>value===null?'—':value.toLocaleString('ko-KR',{maximumFractionDigits:6});
type Group=keyof typeof groups;
type Column=keyof typeof labels;
const modelColumns:Column[]=['requests','success','failure','input','cached','output','tokens','averageMs','p95Ms','cost'];
const toolColumns:Column[]=['requests','success','failure','refused','averageMs'];
const nameOf=(group:Group,key:string|undefined,rows:UsageRow[])=>key===undefined?null:rows.find(row=>row.key===key)?.label??(group==='models'&&key?String((JSON.parse(key) as string[])[1]):key||'모델 기록 없음');

export function DashboardUsageCard(){
 const [period,setPeriod]=useState<DashboardUsagePeriod>('24h'),[group,setGroup]=useState<Group>('providers');
 const [provider,setProvider]=useState<string>(),[model,setModel]=useState<string>(),[tool,setTool]=useState<string>();
 const [sort,setSort]=useState<{by:Column;ascending:boolean}>({by:'requests',ascending:false});
 const params=new URLSearchParams({period,tzOffset:String(new Date().getTimezoneOffset())});
 if(provider!==undefined)params.set('provider',provider);
 if(model!==undefined)params.set('model',model);
 if(tool!==undefined)params.set('tool',tool);
 const query=useQuery({queryKey:['native-agent','dashboard-usage',params.toString()],queryFn:async()=>DashboardUsage.parse(await api('/api/native-agent/dashboard/usage?'+params)),retry:false,staleTime:15_000,refetchInterval:30_000,refetchIntervalInBackground:false});
 const data=query.data,rows=data?.[group]??[],columns=group==='tools'?toolColumns:modelColumns;
 const visible=rows.filter(row=>group==='tools'?tool===undefined||tool===row.key:(group==='providers'?provider===undefined||provider===row.key:model===undefined||model===row.key));
 const by=columns.includes(sort.by)?sort.by:'requests';
 visible.sort((a,b)=>a[by]===b[by]?a.label.localeCompare(b.label):a[by]===null?1:b[by]===null?-1:(a[by]-b[by])*(sort.ascending?1:-1));
 const cells=(row:UsageRow)=>columns.map(key=><td key={key}>{number(row[key])}{key==='failure'&&row.reasons.length>0&&<small className="dash-usage-reasons">{row.reasons.map(({reason,count})=>(reasonLabels[reason]??reason)+' '+count).join(' · ')}</small>}</td>);
 const total=group==='tools'?data?.toolTotal:data?.total;
 const trendName=(period==='24h'?'시간별 ':'날짜별 ')+(group==='tools'?'도구 호출':'모델 요청');
 const trend=data?.trend.map(point=>({label:point.date.includes('T')?point.date.slice(5).replace('-','/').replace('T',' '):point.date,count:group==='tools'?point.toolCalls:point.requests}))??[];
 const peak=Math.max(1,...trend.map(point=>point.count));
 return <article className="dash-card dash-wide" aria-label="사용량">
  <h3>사용량</h3>
  <div className="dash-controls" role="group" aria-label="사용량 기간">{Object.entries(periods).map(([key,label])=><button className="chat-icon-button" type="button" key={key} aria-pressed={period===key} onClick={()=>setPeriod(key as DashboardUsagePeriod)}>{label}</button>)}</div>
  <div className="dash-controls" role="group" aria-label="사용량 분류">{Object.entries(groups).map(([key,label])=><button className="chat-icon-button" type="button" key={key} aria-pressed={group===key} onClick={()=>setGroup(key as Group)}>{label}</button>)}</div>
  {(provider!==undefined||model!==undefined||tool!==undefined)&&<div className="dash-controls" aria-label="사용량 필터">
   {provider!==undefined&&<button type="button" className="chat-icon-button" onClick={()=>setProvider(undefined)}>{nameOf('providers',provider,data?.providers??[])} 필터 해제</button>}
   {model!==undefined&&<button type="button" className="chat-icon-button" onClick={()=>setModel(undefined)}>{nameOf('models',model,data?.models??[])} 필터 해제</button>}
   {tool!==undefined&&<button type="button" className="chat-icon-button" onClick={()=>setTool(undefined)}>{tool||'도구 기록 없음'} 필터 해제</button>}
   {tool!==undefined||group==='tools'&&(provider!==undefined||model!==undefined)?<small>같은 실행에서 기록된 모델·도구를 표시합니다.</small>:null}
  </div>}
  {query.isError&&<p role="alert">사용량을 불러오지 못했습니다.</p>}
  {query.isPending&&<p role="status">불러오는 중…</p>}
  {data?.backfilling&&<p role="status">이전 사용량을 집계 중입니다. 아직 일부 기록이 빠져 있습니다.</p>}
  {data&&<>
   {trend.length>0&&<figure className="dash-usage-trend"><figcaption>{trendName} · {trend[0]?.label} ~ {trend.at(-1)?.label}</figcaption><ol aria-label={trendName}>{trend.map(({label,count})=><li key={label} title={`${label}: ${count}회`}><span className="dash-usage-bar" style={{height:Math.max(2,count/peak*100)+'%'}}/><span className="chat-sr">{label}: {count}회</span></li>)}</ol></figure>}
   <div className="dash-table-scroll" tabIndex={0} role="region" aria-label={`${groups[group]} 사용량 표`}><table className="dash-table dash-usage-table">
    <thead><tr><th scope="col">{groups[group]}</th>{columns.map(key=><th key={key} scope="col" aria-sort={key===by?(sort.ascending?'ascending':'descending'):undefined}><button type="button" className="chat-icon-button" onClick={()=>setSort({by:key,ascending:by===key&&!sort.ascending})}>{key==='requests'&&group==='tools'?'호출':labels[key]}{key===by?(sort.ascending?' ↑':' ↓'):''}</button></th>)}</tr></thead>
    <tbody>{visible.map(row=><tr key={row.key}><th scope="row">{<button type="button" className="chat-link-button" onClick={()=>{if(group==='providers'){setProvider(row.key);setGroup('models');}else if(group==='models'){setModel(row.key);setGroup('providers');}else{setTool(row.key);setGroup('models');}}}>{row.label}</button>}</th>{cells(row)}</tr>)}</tbody>
    {total&&<tfoot><tr><th scope="row">합계</th>{cells(total)}</tr></tfoot>}
   </table></div>
   {!visible.length&&<p className="dash-muted">이 기간의 기록이 없습니다.</p>}
   <p className="dash-muted">캐시는 읽은 토큰입니다. 비용(USD)은 가격이 있는 요청만 더한 추정치입니다. 구독 플랜의 청구액이 아닙니다.</p>
  </>}
 </article>;
}
