import {useEffect,useMemo,useState,type PointerEvent} from 'react';
import {useQueries,useQuery} from '@tanstack/react-query';
import {api} from './api.ts';
import {metricBytes} from './system-metrics-query.tsx';
import './metrics-history.css';

/*
 * 사용량 통계 > 기록: charts of the metrics Control records into its own SQLite file (GET /api/metrics/query, see
 * apps/control/src/metrics-history.ts). Four groups (시스템, 토큰·비용, 에이전트 활동, 도구), a period of 1 hour to 90 days; plain SVG.
 */
export type HistoryRange='1h'|'6h'|'24h'|'7d'|'30d'|'90d';
export const historyRanges:{key:HistoryRange;label:string;seconds:number}[]=[{key:'1h',label:'1시간',seconds:3600},{key:'6h',label:'6시간',seconds:6*3600},{key:'24h',label:'24시간',seconds:86400},{key:'7d',label:'7일',seconds:7*86400},{key:'30d',label:'30일',seconds:30*86400},{key:'90d',label:'90일',seconds:90*86400}];
type Group='system'|'tokens'|'agents'|'tools';
const groups:{key:Group;label:string}[]=[{key:'system',label:'시스템'},{key:'tokens',label:'토큰·비용'},{key:'agents',label:'에이전트 활동'},{key:'tools',label:'도구'}];
export type Unit='percent'|'bytes'|'bytesPerSecond'|'count'|'perMinute'|'perHour'|'usd'|'seconds'|'watts'|'load'|'celsius';
export interface LineDef {expr:string;agg?:'avg'|'max'|'sum'|'rate';by?:string[];scale?:number;label?:string;labelKey?:string;/** Divide by this series (same agg and grouping), e.g. a latency sum by its count. */over?:string;top?:number}
export interface ChartDef {id:string;title:string;unit:Unit;lines:LineDef[];fixedMax?:number;note?:string}
const perMinute=60,perHour=3600;
const charts:Record<Group,ChartDef[]>={
 system:[
  {id:'cpu',title:'CPU 사용률',unit:'percent',fixedMax:100,lines:[{expr:'agentos_cpu_usage_ratio',scale:100,label:'전체(코어 평균)'}]},
  {id:'load',title:'로드 평균',unit:'load',lines:[{expr:'agentos_load_average',by:['window'],labelKey:'window'}]},
  {id:'memory',title:'메모리 사용량',unit:'bytes',lines:[{expr:'agentos_memory_used_bytes',label:'사용 중'},{expr:'agentos_memory_available_bytes',label:'사용 가능'}]},
  {id:'pressure',title:'메모리 압력',unit:'count',fixedMax:2,note:'0 정상 · 1 주의 · 2 위험',lines:[{expr:'agentos_memory_pressure_level',agg:'max',label:'압력 단계'}]},
  {id:'disk',title:'디스크 사용률',unit:'percent',fixedMax:100,lines:[{expr:'agentos_disk_used_ratio',scale:100,label:'사용률'}]},
  {id:'disk-free',title:'디스크 여유',unit:'bytes',lines:[{expr:'agentos_disk_free_bytes',label:'여유 공간'}]},
  {id:'network',title:'네트워크 속도',unit:'bytesPerSecond',lines:[{expr:'agentos_network_receive_bytes_per_second',label:'수신'},{expr:'agentos_network_transmit_bytes_per_second',label:'송신'}]},
  {id:'process-cpu',title:'AgentOS 프로세스 CPU',unit:'percent',note:'논리 코어 1개 = 100%',lines:[{expr:'agentos_process_cpu_percent',by:['process'],labelKey:'process'}]},
  {id:'process-rss',title:'AgentOS 프로세스 메모리(RSS)',unit:'bytes',lines:[{expr:'agentos_process_rss_bytes',by:['process'],labelKey:'process'}]},
  {id:'sensors',title:'전력(W)',unit:'watts',lines:[{expr:'agentos_power_watts',label:'시스템 전력'}]},
  {id:'gpu',title:'GPU 사용률',unit:'percent',fixedMax:100,lines:[{expr:'agentos_gpu_usage_ratio',scale:100,label:'GPU'}]},
  {id:'npu',title:'Neural Engine·NPU 전력(W)',unit:'watts',note:'에너지 카운터 기준 · 0 W는 전원 꺼짐(유휴)',lines:[{expr:'agentos_npu_power_watts',label:'Neural Engine·NPU'}]},
  {id:'npu-usage',title:'NPU 사용률',unit:'percent',fixedMax:100,note:'사용 시간 카운터가 있는 장치만(Intel NPU). Apple Neural Engine은 사용률 지표를 공개하지 않습니다.',lines:[{expr:'agentos_npu_usage_ratio',scale:100,label:'NPU'}]},
 ],
 tokens:[
  {id:'tokens',title:'토큰 (분당)',unit:'perMinute',lines:[{expr:'agentos_model_tokens_total',agg:'rate',by:['kind'],scale:perMinute,labelKey:'kind'}]},
  {id:'tokens-model',title:'모델별 출력 토큰 (분당)',unit:'perMinute',lines:[{expr:'agentos_model_tokens_total{kind="output"}',agg:'rate',by:['model'],scale:perMinute,labelKey:'model',top:6}]},
  {id:'requests',title:'모델 요청 (분당)',unit:'perMinute',lines:[{expr:'agentos_model_requests_total',agg:'rate',by:['outcome'],scale:perMinute,labelKey:'outcome'}]},
  {id:'errors',title:'모델 오류 (시간당, 종류별)',unit:'perHour',lines:[{expr:'agentos_model_errors_total',agg:'rate',by:['kind'],scale:perHour,labelKey:'kind',top:6}]},
  {id:'cost',title:'API 환산 비용 (시간당)',unit:'usd',note:'공개 가격 기준 환산액이며 실제 청구액이 아닙니다.',lines:[{expr:'agentos_model_cost_usd_total',agg:'rate',by:['model'],scale:perHour,labelKey:'model',top:6}]},
  {id:'latency',title:'평균 응답 시간',unit:'seconds',lines:[{expr:'agentos_model_request_duration_seconds_sum',agg:'rate',by:[],over:'agentos_model_request_duration_seconds_count',label:'전체'},{expr:'agentos_model_ttft_seconds_sum',agg:'rate',by:[],over:'agentos_model_ttft_seconds_count',label:'첫 토큰'}]},
  {id:'quota',title:'쿼터 사용률 (5시간·주간 창)',unit:'percent',fixedMax:100,lines:[{expr:'agentos_quota_used_ratio',agg:'max',scale:100,by:['provider','window'],labelKey:'window'}]},
 ],
 agents:[
  {id:'runs-role',title:'실행 중인 런 (역할별)',unit:'count',lines:[{expr:'agentos_runs_active_by_role{state="running"}',agg:'max',by:['role'],labelKey:'role'}]},
  {id:'runs-channel',title:'실행 중인 런 (채널별)',unit:'count',lines:[{expr:'agentos_runs_active_by_channel{state="running"}',agg:'max',by:['channel'],labelKey:'channel'}]},
  {id:'queue',title:'대기 큐 · 하위 에이전트 · 활성 세션',unit:'count',lines:[{expr:'agentos_runs_queued',agg:'max',label:'대기 중인 런'},{expr:'agentos_subagents_active',agg:'max',label:'하위 에이전트'},{expr:'agentos_sessions_active',agg:'max',label:'활성 세션'}]},
  {id:'runs-flow',title:'런 시작·완료·실패 (시간당)',unit:'perHour',lines:[{expr:'agentos_runs_started_total',agg:'rate',scale:perHour,label:'시작'},{expr:'agentos_runs_state_total{state="succeeded"}',agg:'rate',scale:perHour,label:'완료'},{expr:'agentos_runs_state_total{state="failed"}',agg:'rate',scale:perHour,label:'실패'}]},
 ],
 tools:[
  {id:'tool-calls',title:'도구 호출 (분당, 상위 8개)',unit:'perMinute',lines:[{expr:'agentos_tool_calls_total',agg:'rate',by:['tool'],scale:perMinute,labelKey:'tool',top:8}]},
  {id:'tool-errors',title:'도구 오류 (시간당)',unit:'perHour',lines:[{expr:'agentos_tool_calls_total{outcome="error"}',agg:'rate',by:['tool'],scale:perHour,labelKey:'tool',top:8}]},
  {id:'tool-outcome',title:'도구 호출 결과 (분당)',unit:'perMinute',lines:[{expr:'agentos_tool_calls_total',agg:'rate',by:['outcome'],scale:perMinute,labelKey:'outcome'}]},
 ],
};

interface QuerySeries {name:string;labels:Record<string,string>;points:[number,number][]}
interface QueryResponse {from:number;to:number;results:{expr:string;step:number;tier:string;series:QuerySeries[];truncated:boolean}[]}
interface HistoryStatus {enabled:boolean;path:string;sizeBytes:number;series:number;samples:number;lastRecordAt:number|null;lastError:string|null;intervalSec:number;maxMB:number}
export interface Line {key:string;label:string;points:[number,number][]}

export const palette=['#2368ad','#2f8a64','#d08a1e','#6b4fb0','#c24e68','#258c83','#8a6d3b','#5b6f82'];
const numberFormat=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1}),smallFormat=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:3});
export function formatValue(unit:Unit,value:number):string{
 switch(unit){
  case 'percent':return numberFormat.format(value)+'%';
  case 'bytes':return metricBytes(value);
  case 'bytesPerSecond':return metricBytes(value)+'/s';
  case 'usd':return '$'+(Math.abs(value)<1?smallFormat.format(value):numberFormat.format(value));
  case 'seconds':return value<1?Math.round(value*1000)+'ms':numberFormat.format(value)+'초';
  case 'watts':return numberFormat.format(value)+' W';
  case 'celsius':return numberFormat.format(value)+'°C';
  case 'perMinute':return numberFormat.format(value)+'/분';
  case 'perHour':return numberFormat.format(value)+'/시간';
  case 'load':return smallFormat.format(value);
  default:return numberFormat.format(value);
 }
}
const clock=(ms:number,rangeSeconds:number)=>{const date=new Date(ms);return rangeSeconds<=2*86400?date.toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false}):date.toLocaleDateString('ko-KR',{month:'numeric',day:'numeric'})+(rangeSeconds<=14*86400?' '+date.toLocaleTimeString('ko-KR',{hour:'2-digit',hour12:false})+'시':'');};
/** Splits a line where two points are further apart than 2.5 steps (recording gap), so the chart does not invent a connection. */
export function segments(points:[number,number][],stepMs:number):[number,number][][]{
 const out:[number,number][][]=[];let run:[number,number][]=[];
 for(const point of points){if(run.length&&point[0]-run.at(-1)![0]>stepMs*2.5){out.push(run);run=[];}run.push(point);}
 if(run.length)out.push(run);return out;
}
/** Joins the points of `a` with `b` at the same time (a/b); a zero or missing divisor drops the point. */
export function divideSeries(a:[number,number][],b:[number,number][]):[number,number][]{
 const divisor=new Map(b);const out:[number,number][]=[];
 for(const [t,value] of a){const d=divisor.get(t);if(d!==undefined&&d>0)out.push([t,value/d]);}
 return out;
}
export function toLines(line:LineDef,main:QuerySeries[],over?:QuerySeries[]):Line[]{
 const scale=line.scale??1;
 let lines:Line[]=main.map(series=>{
  const key=JSON.stringify(series.labels);
  const divisor=over?.find(item=>JSON.stringify(item.labels)===key);
  const points=over?(divisor?divideSeries(series.points,divisor.points):[]):series.points;
  const label=line.label??(line.labelKey?series.labels[line.labelKey]:undefined)??Object.values(series.labels).join(' · ')??series.name;
  return {key:line.label??key,label:label||series.name,points:points.map(([t,v])=>[t,v*scale] as [number,number])};
 }).filter(item=>item.points.length>0);
 if(line.top&&lines.length>line.top){const weight=(item:Line)=>item.points.reduce((sum,[,v])=>sum+v,0);lines=lines.sort((x,y)=>weight(y)-weight(x)).slice(0,line.top);}
 return lines;
}

export function ChartPlot({def,lines,from,to,stepMs,rangeSeconds}:{def:Pick<ChartDef,'title'|'unit'|'fixedMax'>;lines:Line[];from:number;to:number;stepMs:number;rangeSeconds:number}){
 const [hover,setHover]=useState<number|null>(null);
 const width=600,height=150;
 const peak=Math.max(def.fixedMax??0,...lines.flatMap(line=>line.points.map(point=>point[1])));
 const top=def.fixedMax??(peak>0?peak*1.1:1);
 const x=(t:number)=>Math.max(0,Math.min(width,(t-from)/Math.max(1,to-from)*width));
 const y=(v:number)=>height-1-Math.max(0,Math.min(top,v))/top*(height-2);
 const nearest=(line:Line,t:number)=>line.points.reduce<[number,number]|null>((best,point)=>!best||Math.abs(point[0]-t)<Math.abs(best[0]-t)?point:best,null);
 const move=(event:PointerEvent<SVGSVGElement>)=>{const rect=event.currentTarget.getBoundingClientRect();if(rect.width>0)setHover(from+(event.clientX-rect.left)/rect.width*(to-from));};
 const readout=hover===null?null:lines.map(line=>{const point=nearest(line,hover);return point&&Math.abs(point[0]-hover)<=stepMs*2?{line,value:point[1],at:point[0]}:null;}).filter(item=>item!==null);
 const summary=def.title+': '+(lines.length?lines.map(line=>{const last=line.points.at(-1)![1];return line.label+' 최근 '+formatValue(def.unit,last);}).join(', '):'기록 없음');
 return <div className="mh-plot">
  <div className="mh-plot-body">
   <span className="mh-scale mh-scale-top" aria-hidden="true">{formatValue(def.unit,top)}</span>
   <svg viewBox={'0 0 '+width+' '+height} preserveAspectRatio="none" role="img" aria-label={summary} onPointerMove={move} onPointerLeave={()=>setHover(null)}>
    {[0.25,0.5,0.75].map(f=><line key={f} className="mh-grid" x1={0} x2={width} y1={height*f} y2={height*f}/>)}
    {lines.map((line,index)=><g key={line.key} style={{color:palette[index%palette.length]}}>{segments(line.points,stepMs).map((run,i)=>run.length===1
     ?<circle key={i} className="mh-dot" cx={x(run[0]![0])} cy={y(run[0]![1])} r={1.6}/>
     :<path key={i} className="mh-line" d={run.map((p,j)=>(j?'L':'M')+x(p[0]).toFixed(1)+' '+y(p[1]).toFixed(1)).join('')}/>)}</g>)}
    {hover!==null&&<line className="mh-cursor" x1={x(hover)} x2={x(hover)} y1={0} y2={height}/>}
   </svg>
  </div>
  <div className="mh-axis" aria-hidden="true"><span>{clock(from,rangeSeconds)}</span><span>{clock(to,rangeSeconds)}</span></div>
  <ul className="mh-legend">
   {lines.map((line,index)=>{const hit=readout?.find(item=>item.line===line);const last=line.points.at(-1)![1];
    return <li key={line.key}><i style={{background:palette[index%palette.length]}}/><span className="mh-legend-name" title={line.label}>{line.label}</span><b>{hit?formatValue(def.unit,hit.value):formatValue(def.unit,last)}</b></li>;})}
  </ul>
  {readout&&hover!==null&&<p className="mh-hover" aria-hidden="true">{new Date(hover).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})}</p>}
 </div>;
}

function stepFor(seconds:number){return Math.max(Math.ceil(seconds/240),seconds>=7*86400?3600:1);}
function queryUrl(expr:string,line:LineDef,from:number,to:number,step:number){
 const agg=line.agg?'&agg='+line.agg:'';
 return '/api/metrics/query?series='+encodeURIComponent(expr)+'&from='+from+'&to='+to+'&step='+step+agg+(line.by?'&by='+encodeURIComponent(line.by.join(',')):'');
}

function Chart({def,range,live}:{def:ChartDef;range:{key:HistoryRange;seconds:number};live:boolean}){
 // The window is fixed per fetch (rounded to the step) so a refetch only shifts it when the data refreshes.
 const step=stepFor(range.seconds);
 const [anchor,setAnchor]=useState(()=>Date.now());
 useEffect(()=>{if(!live)return;const timer=setInterval(()=>setAnchor(Date.now()),30_000);return()=>clearInterval(timer);},[live]);
 const to=Math.ceil(anchor/1000/step)*step*1000;
 const from=to-range.seconds*1000;
 const queries=useQueries({queries:def.lines.flatMap(line=>[line.expr,...(line.over?[line.over]:[])].map(expr=>({
  queryKey:['metrics-history','query',expr,line.agg,line.by?.join(','),range.key,to],
  queryFn:()=>api<QueryResponse>(queryUrl(expr,line,from,to,step)),
  placeholderData:(previous:QueryResponse|undefined)=>previous,staleTime:15_000,
 })))});
 const failed=queries.find(query=>query.error);
 const loading=queries.some(query=>query.isPending);
 const lines=useMemo(()=>{
  const out:Line[]=[];let index=0;
  for(const line of def.lines){
   const main=queries[index++]?.data?.results[0],over=line.over?queries[index++]?.data?.results[0]:undefined;
   if(main)out.push(...toLines(line,main.series,over?.series));
  }
  return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
 },[queries.map(query=>query.dataUpdatedAt).join(','),def]);
 const resultStep=queries.find(query=>query.data)?.data?.results[0]?.step??step;
 const tier=queries.find(query=>query.data)?.data?.results[0]?.tier;
 return <section className="usage-panel mh-chart" aria-label={def.title}>
  <header className="usage-panel-head"><h2>{def.title}</h2>{tier&&<small className="mh-tier" title="조회에 쓴 저장 계층">{tier==='raw'?'원본':tier==='minute'?'1분':'1시간'} 계층 · {resultStep>=3600?Math.round(resultStep/3600)+'시간':resultStep>=60?Math.round(resultStep/60)+'분':resultStep+'초'} 단위</small>}</header>
  {failed?<p className="usage-notice is-error" role="alert">{(failed.error as Error).message}</p>
   :loading&&!lines.length?<p className="empty" role="status">불러오는 중…</p>
   :lines.length?<ChartPlot def={def} lines={lines} from={from} to={to} stepMs={resultStep*1000} rangeSeconds={range.seconds}/>
   :<p className="empty">이 기간에 기록이 없습니다.</p>}
  {def.note&&<p className="mh-note">{def.note}</p>}
 </section>;
}

function Status({status}:{status:HistoryStatus|undefined}){
 if(!status)return <p className="usage-status-line" role="status">기록 상태를 불러오는 중…</p>;
 const size=metricBytes(status.sizeBytes);
 return <>
  <p className="usage-status-line" role="status">{status.enabled?'기록 중':'기록 꺼짐'} · 시리즈 {numberFormat.format(status.series)}개 · 파일 {size} / 상한 {numberFormat.format(status.maxMB)} MB · {status.lastRecordAt?'마지막 기록 '+new Date(status.lastRecordAt).toLocaleTimeString('ko-KR',{hour12:false}):'아직 기록 없음'} · {status.intervalSec}초 간격</p>
  {!status.enabled&&<div className="usage-notice" role="status">지표 기록이 꺼져 있습니다. 설정 <code>metrics.history.enabled</code>를 켜면 다시 기록합니다. 이미 쌓인 기록은 그대로 보입니다.</div>}
  {status.lastError&&<div className="usage-notice is-error" role="alert">마지막 기록 시도가 실패했습니다: {status.lastError}</div>}
 </>;
}

export function MetricsHistory(){
 const [range,setRange]=useState<HistoryRange>('24h');
 const [group,setGroup]=useState<Group>('system');
 const [live,setLive]=useState(true);
 const status=useQuery({queryKey:['metrics-history','status'],queryFn:()=>api<HistoryStatus>('/api/metrics/history/status'),refetchInterval:live?30_000:false});
 const selected=historyRanges.find(item=>item.key===range)!;
 return <div className="mh">
  <div className="mh-controls">
   <div className="usage-segment" role="group" aria-label="기록 구역">{groups.map(item=><button key={item.key} type="button" aria-pressed={group===item.key} onClick={()=>setGroup(item.key)}>{item.label}</button>)}</div>
   <div className="usage-segment" role="group" aria-label="기록 기간">{historyRanges.map(item=><button key={item.key} type="button" aria-pressed={range===item.key} onClick={()=>setRange(item.key)}>{item.label}</button>)}</div>
   <button type="button" className="usage-live" aria-pressed={live} onClick={()=>setLive(value=>!value)} title={live?'30초마다 새로 고칩니다. 누르면 멈춥니다.':'자동 갱신이 멈췄습니다.'}><i aria-hidden="true"/>실시간</button>
  </div>
  {status.error?<div className="usage-notice is-error" role="alert"><strong>기록 상태를 불러오지 못했습니다.</strong> {status.error.message}</div>:<Status status={status.data}/>}
  <div className="mh-grid-charts">{charts[group].map(def=><Chart key={def.id+range} def={def} range={selected} live={live}/>)}</div>
  <div className="usage-notes"><p>기록은 이 Mac의 전용 SQLite 파일에만 저장됩니다(원본 {'48시간'} → 1분 단위 14일 → 1시간 단위 400일이 기본값이며 설정 <code>metrics.history.retention</code>으로 바꿉니다). 프롬프트·비밀·이메일·파일 경로는 기록하지 않습니다.</p></div>
 </div>;
}
