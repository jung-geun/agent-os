import {useMemo,useState,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {NativeStats,nativeStatsRanges,nativeUsageSourceLabels,type NativeStatsRange,type NativeUsageBucket,type NativeUsageError,type NativeUsageErrorKind,type NativeUsageGroup,type NativeUsageRequest,type NativeUsageTotals} from '@agent-os/contracts/native-stats';
import {api} from './api.ts';
import {MacSegmented,MacSourceList,MacWindow} from './mac-app/index.ts';
import {TaskManagerHistory} from './task-manager-prometheus.tsx';
import {DesktopIcon} from './desktop-icons.tsx';
import type {DesktopIconName} from './web-desktop-apps.ts';
import './usage-stats.css';

/*
 * 사용량 통계: tokens and API-equivalent cost of the native agent's model requests per model, provider, account and source, like
 * `omp stats`. Data: GET /api/native-agent/stats (see apps/control/src/native-stats.ts). Charts are plain SVG, no chart library.
 */
type Section='overview'|'models'|'providers'|'costs'|'requests'|'errors'|'history';
type ChartMode='requests'|'tokens'|'cost';
const sections:{key:Section;label:string}[]=[{key:'overview',label:'개요'},{key:'models',label:'모델'},{key:'providers',label:'프로바이더'},{key:'costs',label:'비용'},{key:'requests',label:'요청'},{key:'errors',label:'오류'},{key:'history',label:'기록'}];
const rangeLabels:Record<NativeStatsRange,string>={'1h':'1시간','24h':'24시간','2d':'2일','3d':'3일','7d':'7일','30d':'30일','90d':'90일','all':'전체'};
const chartModes:{key:ChartMode;label:string}[]=[{key:'requests',label:'요청'},{key:'tokens',label:'토큰'},{key:'cost',label:'비용'}];
const tokenParts=[{key:'input',label:'캐시 제외 입력',tone:'input'},{key:'cacheRead',label:'캐시 읽기',tone:'read'},{key:'cacheWrite',label:'캐시 쓰기',tone:'write'},{key:'output',label:'출력',tone:'output'}] as const;
const liveMs=15_000;
const sectionIcons:Record<Section,DesktopIconName>={overview:'grid',models:'provider',providers:'link',costs:'usage-stats',requests:'list',errors:'stop',history:'resource-monitor'};

// ---- formatting ----
const number=new Intl.NumberFormat('ko-KR');
export function formatTokens(value:number){
 if(value<1000)return number.format(value);
 for(const [size,unit] of [[1e9,'B'],[1e6,'M'],[1e3,'K']] as const)if(value>=size){const scaled=value/size;return (scaled>=100?Math.round(scaled):Math.round(scaled*10)/10)+unit;}
 return number.format(value);
}
export function formatCost(value:number){
 if(value===0)return '$0';
 if(value<0.01)return '$'+value.toFixed(4);
 if(value<1000)return '$'+value.toFixed(2);
 return '$'+number.format(Math.round(value));
}
const percent=(value:number|null)=>value===null||!Number.isFinite(value)?'—':value>=0.995||value===0?Math.round(value*100)+'%':(value*100).toFixed(value<0.1?1:0)+'%';
const duration=(ms:number|null)=>ms===null?'—':ms<1000?Math.round(ms)+'ms':(ms/1000).toFixed(ms<10_000?1:0)+'초';
const ratio=(part:number,whole:number)=>whole>0?part/whole:null;
const inputSide=(item:{input:number;cacheRead:number;cacheWrite:number})=>item.input+item.cacheRead+item.cacheWrite;
const allTokens=(item:{input:number;output:number;cacheRead:number;cacheWrite:number})=>inputSide(item)+item.output;
const cacheRate=(item:{input:number;cacheRead:number;cacheWrite:number})=>ratio(item.cacheRead,inputSide(item));
const clock=new Intl.DateTimeFormat('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false});
const dayFormat=new Intl.DateTimeFormat('ko-KR',{month:'numeric',day:'numeric'});
const fullFormat=new Intl.DateTimeFormat('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
const bucketLabel=(start:string,bucket:NativeStats['bucket'])=>bucket==='day'?dayFormat.format(new Date(start)):clock.format(new Date(start));
/** How long before `now` (the server's answer time, so the page reads the same whenever it is drawn). */
export function ago(at:string,now:string){
 const seconds=Math.max(0,(Date.parse(now)-Date.parse(at))/1000);
 if(seconds<60)return '방금';
 if(seconds<3600)return Math.floor(seconds/60)+'분 전';
 if(seconds<86400)return Math.floor(seconds/3600)+'시간 전';
 return Math.floor(seconds/86400)+'일 전';
}

// ---- charts ----
function Sparkline({values,tone}:{values:number[];tone:string}){
 const max=Math.max(...values,0);
 if(values.length<2||max<=0)return <svg className="usage-spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="27" x2="100" y2="27" className={'usage-spark-line tone-'+tone}/></svg>;
 const points=values.map((value,index)=>[index/(values.length-1)*100,27-value/max*24] as const);
 const line=points.map(([x,y],index)=>(index?'L':'M')+x.toFixed(2)+' '+y.toFixed(2)).join(' ');
 return <svg className="usage-spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
  <path d={line+' L100 28 L0 28 Z'} className={'usage-spark-area tone-'+tone}/>
  <path d={line} className={'usage-spark-line tone-'+tone}/>
 </svg>;
}
function Kpi({label,value,detail,values,tone}:{label:string;value:string;detail:ReactNode;values:number[];tone:string}){
 return <div className="usage-kpi">
  <div className="usage-kpi-label">{label}</div>
  <div className="usage-kpi-value">{value}</div>
  <div className="usage-kpi-detail">{detail}</div>
  <Sparkline values={values} tone={tone}/>
 </div>;
}
function Fact({label,value}:{label:string;value:string}){return <div className="usage-fact"><dt>{label}</dt><dd>{value}</dd></div>;}

const stackOf=(bucket:NativeUsageBucket,mode:ChartMode):{tone:string;value:number}[]=>mode==='requests'?[{tone:'ok',value:bucket.requests-bucket.failed},{tone:'failed',value:bucket.failed}]
 :mode==='tokens'?tokenParts.map(part=>({tone:part.tone,value:bucket[part.key]})):[{tone:'cost',value:bucket.cost}];
const modeValue=(value:number,mode:ChartMode)=>mode==='cost'?formatCost(value):mode==='tokens'?formatTokens(value):number.format(value);
function bucketTitle(bucket:NativeUsageBucket,kind:NativeStats['bucket'],mode:ChartMode){
 const when=kind==='day'?dayFormat.format(new Date(bucket.start)):fullFormat.format(new Date(bucket.start));
 if(mode==='requests')return when+' · 요청 '+number.format(bucket.requests)+(bucket.failed?' (실패 '+bucket.failed+')':'');
 if(mode==='tokens')return when+' · '+tokenParts.map(part=>part.label+' '+formatTokens(bucket[part.key])).join(', ');
 return when+' · API 환산 '+formatCost(bucket.cost);
}
function ActivityChart({stats,mode}:{stats:NativeStats;mode:ChartMode}){
 const {series,bucket}=stats;
 const totals=series.map(item=>stackOf(item,mode).reduce((sum,part)=>sum+part.value,0)),max=Math.max(...totals,0);
 const width=series.length*10,label=(mode==='requests'?'요청 수':mode==='tokens'?'토큰':'API 환산 비용')+' 추이, '+(bucket==='day'?'일':bucket==='hour'?'시간':'5분')+' 단위';
 const ticks=[0,Math.floor((series.length-1)/2),series.length-1].filter((value,index,list)=>list.indexOf(value)===index);
 const legend=mode==='requests'?[{tone:'ok',label:'성공'},{tone:'failed',label:'실패'}]:mode==='tokens'?tokenParts.map(part=>({tone:part.tone,label:part.label})):[{tone:'cost',label:'API 환산 비용'}];
 return <figure className="usage-chart" data-mode={mode}>
  <div className="usage-chart-scale"><span>{max>0?modeValue(max,mode):'기록 없음'}</span><span>0</span></div>
  <svg className="usage-chart-plot" viewBox={`0 0 ${width} 100`} preserveAspectRatio="none" role="img" aria-label={label}>
   {[25,50,75].map(y=><line key={y} x1="0" x2={width} y1={y} y2={y} className="usage-chart-grid"/>)}
   {series.map((item,index)=>{
    let top=100;
    return <g key={item.start}><title>{bucketTitle(item,bucket,mode)}</title>
     <rect x={index*10} y="0" width="10" height="100" className="usage-chart-hit"/>
     {max>0&&stackOf(item,mode).map(part=>{if(part.value<=0)return null;const height=part.value/max*96;top-=height;return <rect key={part.tone} x={index*10+1.5} y={top} width="7" height={height} className={'usage-bar tone-'+part.tone}/>;})}
    </g>;
   })}
  </svg>
  <div className="usage-chart-axis" aria-hidden="true">{ticks.map(index=><span key={index} style={{left:((index+0.5)/series.length*100)+'%'}}>{bucketLabel(series[index]!.start,bucket)}</span>)}</div>
  <figcaption className="usage-legend">{legend.map(item=><span key={item.tone}><i className={'usage-swatch tone-'+item.tone}/>{item.label}</span>)}</figcaption>
 </figure>;
}
function TokenMix({totals}:{totals:NativeUsageTotals}){
 const all=allTokens(totals);
 return <div className="usage-mix">
  <div className="usage-mix-bar" role="img" aria-label={'토큰 구성: '+tokenParts.map(part=>part.label+' '+percent(ratio(totals[part.key],all))).join(', ')}>
   {all>0?tokenParts.map(part=>totals[part.key]>0&&<span key={part.key} className={'tone-'+part.tone} style={{flexGrow:totals[part.key]}}/>):<span className="usage-mix-empty"/>}
  </div>
  <dl className="usage-mix-legend">{tokenParts.map(part=><div key={part.key}><dt><i className={'usage-swatch tone-'+part.tone}/>{part.label}</dt><dd>{formatTokens(totals[part.key])} <small>{percent(ratio(totals[part.key],all))}</small></dd></div>)}</dl>
 </div>;
}
function ShareList({groups,total,by}:{groups:NativeUsageGroup[];total:NativeUsageTotals;by:'cost'|'tokens'}){
 const whole=by==='cost'?total.cost:allTokens(total);
 if(!groups.length)return <p className="empty">이 기간에 기록된 요청이 없습니다.</p>;
 return <ul className="usage-share">{groups.map(group=>{const part=by==='cost'?group.cost:allTokens(group),share=ratio(part,whole);return <li key={group.key}>
  <div className="usage-share-head"><span className="usage-share-name">{group.label}{group.detail&&<small>{group.detail}</small>}</span><span className="usage-share-value">{by==='cost'?formatCost(group.cost):formatTokens(part)} <small>{percent(share)}</small></span></div>
  <div className="usage-share-track" aria-hidden="true"><span style={{width:((share??0)*100)+'%'}}/></div>
  <div className="usage-share-meta">요청 {number.format(group.requests)}{group.failed?' · 실패 '+group.failed:''} · 토큰 {formatTokens(allTokens(group))} · API 환산 {formatCost(group.cost)}</div>
 </li>;})}</ul>;
}

// ---- tables ----
function GroupTable({groups,total,caption,nameLabel,accounts}:{groups:NativeUsageGroup[];total:NativeUsageTotals;caption:string;nameLabel:string;accounts?:boolean}){
 if(!groups.length)return <p className="empty">이 기간에 기록된 요청이 없습니다.</p>;
 const whole=total.cost>0?total.cost:allTokens(total),share=(group:NativeUsageGroup)=>ratio(total.cost>0?group.cost:allTokens(group),whole);
 return <div className="table-scroll usage-table"><table className="table-stack-early">
  <caption className="usage-sr-only">{caption}</caption>
  <thead><tr><th scope="col">{nameLabel}</th><th scope="col">요청</th><th scope="col">입력</th><th scope="col">출력</th><th scope="col">캐시 읽기</th><th scope="col">캐시 쓰기</th><th scope="col">캐시율</th><th scope="col">API 환산</th><th scope="col">비중</th></tr></thead>
  <tbody>{groups.map(group=><tr key={group.key}>
   <td className="cell-wide"><span className="cell-title">{group.label}</span>{(group.detail||accounts)&&<small className="usage-cell-detail">{[group.detail,accounts?group.subscription===true?'구독 계정':group.subscription===false?'API 키·기타':'연결 정보 없음':null].filter(Boolean).join(' · ')}</small>}</td>
   <td data-label="요청" className="nowrap">{number.format(group.requests)}{group.failed>0&&<small className="usage-failed"> 실패 {group.failed}</small>}</td>
   <td data-label="입력" className="nowrap">{formatTokens(group.input)}</td>
   <td data-label="출력" className="nowrap">{formatTokens(group.output)}</td>
   <td data-label="캐시 읽기" className="nowrap">{formatTokens(group.cacheRead)}</td>
   <td data-label="캐시 쓰기" className="nowrap">{formatTokens(group.cacheWrite)}</td>
   <td data-label="캐시율" className="nowrap">{percent(cacheRate(group))}</td>
   <td data-label="API 환산" className="nowrap">{formatCost(group.cost)}{group.unpriced>0&&<small className="usage-cell-detail">가격 없음 {group.unpriced}건</small>}</td>
   <td data-label="비중" className="nowrap">{percent(share(group))}</td>
  </tr>)}</tbody>
 </table></div>;
}
const statusLabels:Record<NativeUsageRequest['status'],string>={ok:'완료',error:'실패',aborted:'중단'};
function RequestTable({items,now}:{items:NativeUsageRequest[];now:string}){
 if(!items.length)return <p className="empty">이 기간에 기록된 요청이 없습니다.</p>;
 return <div className="table-scroll usage-table"><table className="table-stack-early">
  <caption className="usage-sr-only">최근 모델 요청</caption>
  <thead><tr><th scope="col">모델</th><th scope="col">출처</th><th scope="col">시각</th><th scope="col">입력 / 출력</th><th scope="col">캐시 읽기</th><th scope="col">API 환산</th><th scope="col">소요</th><th scope="col">상태</th></tr></thead>
  <tbody>{items.map((item,index)=><tr key={item.at+index}>
   <td className="cell-wide"><span className="cell-title">{item.model}</span><small className="usage-cell-detail">{item.provider} · {item.account}</small></td>
   <td data-label="출처" className="nowrap">{nativeUsageSourceLabels[item.source]}</td>
   <td data-label="시각" className="nowrap"><time dateTime={item.at} title={fullFormat.format(new Date(item.at))}>{ago(item.at,now)}</time></td>
   <td data-label="입력 / 출력" className="nowrap">{formatTokens(item.input)} / {formatTokens(item.output)}</td>
   <td data-label="캐시 읽기" className="nowrap">{formatTokens(item.cacheRead)}</td>
   <td data-label="API 환산" className="nowrap">{item.costSource==='none'?'가격 없음':formatCost(item.cost)}</td>
   <td data-label="소요" className="nowrap">{duration(item.durationMs)}{item.ttftMs!==null&&<small className="usage-cell-detail">첫 토큰 {duration(item.ttftMs)}</small>}</td>
   <td data-label="상태"><span className={'usage-status is-'+item.status}>{statusLabels[item.status]}</span></td>
  </tr>)}</tbody>
 </table></div>;
}
function ErrorList({errors,now}:{errors:NativeUsageError[];now:string}){
 if(!errors.length)return <p className="empty">이 기간에 실패한 요청이나 실행이 없습니다.</p>;
 return <ul className="usage-errors">{errors.map((error,index)=><li key={error.at+index}>
  <div className="usage-error-head"><span className={'usage-status is-error'}>{error.kind==='request'?'요청 실패':'실행 실패'}</span><span>{nativeUsageSourceLabels[error.source]}</span>{error.model&&<span>{error.model}</span>}{error.account&&<span>{error.account}</span>}<time dateTime={error.at} title={fullFormat.format(new Date(error.at))}>{ago(error.at,now)}</time></div>
  <p>{error.code&&<code>{error.code}</code>}{error.code?' ':''}{error.message}</p>
 </li>)}</ul>;
}

/** Failed requests of the range by kind (공급자 과부하, 응답 시간 초과, …), so a recurring cause stands out. */
function ErrorKinds({kinds,now}:{kinds:NativeUsageErrorKind[];now:string}){
 if(!kinds.length)return null;
 return <div className="table-scroll usage-table"><table className="table-stack-early">
  <caption className="usage-sr-only">실패한 요청 유형</caption>
  <thead><tr><th scope="col">유형</th><th scope="col">건수</th><th scope="col">상태 코드</th><th scope="col">마지막</th></tr></thead>
  <tbody>{kinds.map(kind=><tr key={kind.code}>
   <td className="cell-wide"><span className="cell-title">{kind.label}</span><small className="usage-cell-detail"><code>{kind.code}</code>{kind.type?' · '+kind.type:''}</small></td>
   <td data-label="건수" className="nowrap">{number.format(kind.count)}</td>
   <td data-label="상태 코드" className="nowrap">{kind.statuses.length?kind.statuses.join(', '):'–'}</td>
   <td data-label="마지막" className="nowrap"><time dateTime={kind.lastAt} title={fullFormat.format(new Date(kind.lastAt))}>{ago(kind.lastAt,now)}</time></td>
  </tr>)}</tbody>
 </table></div>;
}

function Panel({title,children,actions,className}:{title:string;children:ReactNode;actions?:ReactNode;className?:string}){
 return <section className={'usage-panel'+(className?' '+className:'')}><header className="usage-panel-head"><h2>{title}</h2>{actions}</header>{children}</section>;
}
function ChartPanel({stats,title='활동'}:{stats:NativeStats;title?:string}){
 const [mode,setMode]=useState<ChartMode>('requests');
 return <Panel title={title} actions={<MacSegmented label="차트 기준" options={chartModes.map(item=>({value:item.key,label:item.label}))} value={mode} onChange={setMode}/>}>
  <ActivityChart stats={stats} mode={mode}/>
 </Panel>;
}

function Overview({stats}:{stats:NativeStats}){
 const {totals,series}=stats;
 const spark=useMemo(()=>({
  cost:series.map(item=>item.cost),requests:series.map(item=>item.requests),output:series.map(item=>item.output),
  cache:series.map(item=>cacheRate(item)??0),errors:series.map(item=>ratio(item.failed,item.requests)??0),
 }),[series]);
 return <>
  <div className="usage-kpis">
   <Kpi label="API 환산 비용" value={formatCost(totals.cost)} tone="cost" values={spark.cost} detail={totals.unpriced?'가격 없는 요청 '+totals.unpriced+'건 제외':'공개 가격 기준'}/>
   <Kpi label="요청" value={number.format(totals.requests)} tone="ok" values={spark.requests} detail={'실패 '+number.format(totals.failed)+'건'}/>
   <Kpi label="출력 토큰" value={formatTokens(totals.output)} tone="output" values={spark.output} detail={'전체 '+formatTokens(allTokens(totals))+' 토큰'}/>
   <Kpi label="캐시 적중률" value={percent(cacheRate(totals))} tone="read" values={spark.cache} detail={totals.cacheSaved>0?formatCost(totals.cacheSaved)+' 절약 ('+percent(ratio(totals.cacheSaved,totals.cost+totals.cacheSaved))+')':'절약액 없음'}/>
   <Kpi label="오류율" value={percent(ratio(totals.failed,totals.requests))} tone="failed" values={spark.errors} detail={'실패한 실행 '+number.format(stats.failedRuns)+'건'}/>
  </div>
  <dl className="usage-facts">
   <Fact label="캐시 제외 입력" value={formatTokens(totals.input)}/>
   <Fact label="캐시 읽기" value={formatTokens(totals.cacheRead)}/>
   <Fact label="캐시 쓰기" value={formatTokens(totals.cacheWrite)}/>
   <Fact label="출력" value={formatTokens(totals.output)}/>
   <Fact label="출력 속도" value={totals.tokensPerSecond===null?'—':Math.round(totals.tokensPerSecond)+' 토큰/초'}/>
   <Fact label="평균 소요" value={duration(totals.avgLatencyMs)}/>
   <Fact label="평균 첫 토큰" value={duration(totals.avgTtftMs)}/>
   {stats.compaction&&stats.compaction.count+stats.compaction.failed>0&&<Fact label="컨텍스트 압축" value={number.format(stats.compaction.count)+'회'+(stats.compaction.failed?' (실패 '+stats.compaction.failed+')':'')+' · '+formatTokens(stats.compaction.tokens)+' 토큰 · '+formatCost(stats.compaction.cost)}/>}
  </dl>
  <ChartPanel stats={stats}/>
  <div className="usage-columns">
   <Panel title="토큰 구성"><TokenMix totals={totals}/></Panel>
   <Panel title="출처별"><ShareList groups={stats.sources} total={totals} by={totals.cost>0?'cost':'tokens'}/></Panel>
  </div>
  <Panel title="최근 요청"><RequestTable items={stats.latest.slice(0,6)} now={stats.generatedAt}/></Panel>
 </>;
}
function Costs({stats}:{stats:NativeStats}){
 const {totals}=stats;
 return <>
  <dl className="usage-facts">
   <Fact label="API 환산 합계" value={formatCost(totals.cost)}/>
   <Fact label="요청당 평균" value={totals.requests?formatCost(totals.cost/totals.requests):'—'}/>
   <Fact label="캐시로 절약" value={formatCost(totals.cacheSaved)}/>
   <Fact label="가격 없는 요청" value={number.format(totals.unpriced)+'건'}/>
  </dl>
  <div className="usage-columns">
   <Panel title="모델별 비용"><ShareList groups={stats.models} total={totals} by="cost"/></Panel>
   <Panel title="계정별 비용"><ShareList groups={stats.accounts} total={totals} by="cost"/></Panel>
  </div>
  <ChartPanel stats={stats} title="비용 추이"/>
 </>;
}

export function UsageStatsPage(){
 const [range,setRange]=useState<NativeStatsRange>('24h');
 const [section,setSection]=useState<Section>('overview');
 const [live,setLive]=useState(true);
 const query=useQuery({
  queryKey:['native-stats',range],
  queryFn:async()=>NativeStats.parse(await api<unknown>('/api/native-agent/stats?range='+range+'&tzOffset='+new Date().getTimezoneOffset())),
  refetchInterval:live?liveMs:false,
  placeholderData:previous=>previous,
 });
 // While another range loads, the previous answer stays on screen; the status line names the range it shows.
 const stats=query.data;
 const actions=<div className="usage-controls">
  <MacSegmented className="usage-range" label="기간" options={nativeStatsRanges.map(item=>({value:item,label:rangeLabels[item]}))} value={range} onChange={setRange}/>
  <button type="button" className="usage-live" aria-pressed={live} onClick={()=>setLive(value=>!value)} title={live?'15초마다 새로 고칩니다. 누르면 멈춥니다.':'자동 갱신이 멈췄습니다. 누르면 다시 15초마다 새로 고칩니다.'}><i aria-hidden="true"/>실시간</button>
 </div>;
 const counts:Partial<Record<Section,number>>=stats?{models:stats.models.length,providers:stats.providers.length,requests:stats.totals.requests,errors:stats.errors.length}:{};
 const sidebar=<MacSourceList selected={section} onSelect={key=>setSection(key as Section)} groups={[
  {id:'usage',title:'사용량',items:sections.filter(item=>item.key!=='history').map(item=>({id:item.key,label:item.label,icon:<DesktopIcon name={sectionIcons[item.key]} size={16}/>,badge:counts[item.key]!==undefined?number.format(counts[item.key]!):undefined}))},
  {id:'history',title:'장기 추이',items:[{id:'history',label:'기록',icon:<DesktopIcon name="resource-monitor" size={16}/>}]},
 ]}/>;
 return <MacWindow title="사용량 통계" subtitle={sections.find(item=>item.key===section)?.label} toolbar={section==='history'?undefined:actions} sidebar={sidebar} sidebarLabel="통계 구역"><div className="usage-stats">
  {section==='history'?<div className="usage-main"><TaskManagerHistory initialGroup="tokens"/></div>:<div className="usage-main" aria-busy={query.isFetching}>
   <p className="usage-status-line" role="status">{stats?<>{rangeLabels[stats.range]} · {fullFormat.format(new Date(stats.from))} – {fullFormat.format(new Date(stats.to))} · {live?'15초마다 갱신':'자동 갱신 멈춤'}</>:query.isLoading?'사용량을 불러오는 중…':''}</p>
   {query.error&&<div className="usage-notice is-error" role="alert"><strong>사용량을 불러오지 못했습니다.</strong> {query.error.message}{stats?' 아래는 마지막으로 받은 값입니다.':''}</div>}
   {stats&&<>
    {section==='overview'&&<Overview stats={stats}/>}
    {section==='models'&&<Panel title="모델별 사용량"><GroupTable groups={stats.models} total={stats.totals} caption="모델별 사용량" nameLabel="모델"/></Panel>}
    {section==='providers'&&<>
     <Panel title="프로바이더별 사용량"><GroupTable groups={stats.providers} total={stats.totals} caption="프로바이더별 사용량" nameLabel="프로바이더"/></Panel>
     <Panel title="계정별 사용량"><GroupTable groups={stats.accounts} total={stats.totals} caption="계정별 사용량" nameLabel="계정" accounts/></Panel>
    </>}
    {section==='costs'&&<Costs stats={stats}/>}
    {section==='requests'&&<Panel title={'최근 요청 '+stats.latest.length+'건'}><RequestTable items={stats.latest} now={stats.generatedAt}/></Panel>}
    {section==='errors'&&<>
     {!!stats.errorKinds?.length&&<Panel title="실패한 요청 유형"><ErrorKinds kinds={stats.errorKinds} now={stats.generatedAt}/></Panel>}
     <Panel title="오류"><ErrorList errors={stats.errors} now={stats.generatedAt}/></Panel>
    </>}
    <div className="usage-notes">
     <p>API 환산 비용은 각 모델의 공개 가격(100만 토큰당)으로 계산한 값입니다. Claude·ChatGPT 구독 계정은 토큰 단위로 청구되지 않으므로 실제 청구액이 아니라 모델과 계정을 비교하는 기준입니다.</p>
     {stats.totals.unpriced>0&&<p>가격 정보가 없는 요청 {number.format(stats.totals.unpriced)}건은 토큰만 집계하고 비용은 0으로 두었습니다.</p>}
     {stats.unrecorded.runs>0&&<p>요청별 기록을 시작하기 전의 실행 {number.format(stats.unrecorded.runs)}건(토큰 {formatTokens(stats.unrecorded.tokens)})은 모델·프로바이더·비용을 나눌 수 없어 위 집계에서 빠졌습니다.</p>}
     <p>요청 기록은 {stats.retentionDays}일 동안 보관됩니다{stats.since?' (가장 오래된 기록: '+fullFormat.format(new Date(stats.since))+')':''}. 지연·첫 토큰·출력 속도는 측정된 요청만으로 계산합니다.</p>
    </div>
   </>}
  </div>}
 </div></MacWindow>;
}
