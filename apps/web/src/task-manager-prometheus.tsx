import {useEffect,useId,useMemo,useState,type FormEvent} from 'react';
import {useQueries,useQuery,useQueryClient} from '@tanstack/react-query';
import type {CollectorPhase,CollectorStatus,PromQueryResult} from '@agent-os/contracts/metrics-collector';
import {api,ApiError} from './api.ts';
import {metricBytes} from './system-metrics-query.tsx';
import {ChartPlot,type Line,type Unit} from './metrics-history.tsx';
import {MacButton,MacGroup,MacGroupItem,MacSegmented,MacToggleRow,MacValueRow} from './mac-app/index.ts';
import {diskFilter,fsFilter,memoryTotalExpr,memoryUsedExpr,nicFilter} from './task-manager-promql.ts';
import './task-manager-prometheus.css';

/*
 * 작업 관리자 ↔ the background collector (apps/control/src/prometheus-service.ts): the 기록 tab shows the collector (on/off, processes,
 * targets, storage) and charts PromQL range queries through Control's owner-only proxy (system, processes, tokens and cost, agent
 * activity, tools, the collector itself, and a free PromQL box) for 1 hour to 7 days; 사용량 통계 > 기록 shows the same charts opened on
 * 토큰·비용. There is no other history: the built-in SQLite history was retired (0.1.28) — without Prometheus the tab explains how to
 * turn the collector on.
 */
const statusPath='/api/system/task-manager/prometheus';
export const collectorStatusKey=['task-manager','prometheus','status'] as const;
export function useCollectorStatus(enabled=true){
 return useQuery({queryKey:collectorStatusKey,queryFn:()=>api<CollectorStatus>(statusPath),enabled,retry:false,refetchOnWindowFocus:false,
  refetchInterval:query=>!enabled?false:query.state.data?.phase==='installing'||query.state.data?.phase==='starting'?3000:15_000});
}
const phaseLabel:Record<CollectorPhase,string>={disabled:'꺼짐',unsupported:'지원하지 않는 플랫폼',installing:'설치 중',starting:'시작 중',running:'수집 중',error:'오류',standby:'다른 세대가 관리 중'};
const numberFormat=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
const kindName={prometheus:'Prometheus',node_exporter:'node_exporter'} as const;
const jobName:Record<string,string>={node:'OS(node_exporter)',agentos:'AgentOS',prometheus:'Prometheus'};
const when=(ms:number|null)=>ms?new Date(ms).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}):'—';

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

/** The collector's state and switch (기록 tab, 사용량 통계 > 기록). */
export function CollectorPanel({compact=false}:{compact?:boolean}){
 const status=useCollectorStatus(),cache=useQueryClient(),data=status.data;
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 async function toggle(value:boolean){
  setBusy(true);setError('');
  try{if(await setCollectorEnabled(value))await cache.invalidateQueries({queryKey:collectorStatusKey});}
  catch(caught){setError(caught instanceof Error?caught.message:'설정을 바꾸지 못했습니다.');}
  finally{setBusy(false);}
 }
 const progress=data?.progress;
 const footer=<>Prometheus(LTS)와 node_exporter 공식 바이너리를 <code>&lt;home&gt;/runtime/prometheus</code>에 두고 127.0.0.1에서만 실행합니다. 설정 <code>metrics.prometheus.*</code>(보관 기간·용량·간격·메모리 목표·포트)는 설정 앱·CLI·채팅에서 바꿉니다.</>;
 return <MacGroup title="백그라운드 수집기 (Prometheus)" footer={compact?undefined:footer} className="tmp-panel">
  {status.error&&<MacGroupItem><p className="tm-error" role="alert">수집기 상태를 읽지 못했습니다: {status.error.message}</p></MacGroupItem>}
  <MacToggleRow label="수집기 켜기" description={data?.enabled?'켜져 있습니다. 끄면 프로세스를 멈추고 쌓인 데이터는 남기며, 작업 관리자는 실시간 표본만 보여 줍니다.':'켜면 약 115 MB를 백그라운드로 내려받고 메모리 약 50~100 MB를 씁니다. 작업 관리자의 그래프와 기록이 Prometheus로 바뀝니다.'} checked={Boolean(data?.enabled)} onChange={value=>void toggle(value)} disabled={busy||!data}/>
  {error&&<MacGroupItem><p className="tm-error" role="alert">{error}</p></MacGroupItem>}
  {data&&<>
   <MacValueRow label="상태"><span className="tmp-phase" data-phase={data.phase}>{phaseLabel[data.phase]}</span>{data.message?' · '+data.message:''}{progress?' · '+metricBytes(progress.receivedBytes)+(progress.totalBytes?' / '+metricBytes(progress.totalBytes):''):''}</MacValueRow>
   {data.lastError&&<MacGroupItem><p className="tm-error" role="alert">{data.lastError}</p></MacGroupItem>}
   {data.enabled&&data.processes.map(item=><MacValueRow key={item.kind} label={kindName[item.kind]+' '+item.version}>
    {item.running?<>실행 중 · PID {item.pid} · 메모리 {item.rssBytes===null?'—':(item.rssApproximate?'약 ':'')+metricBytes(item.rssBytes)} · 127.0.0.1:{item.port}</>:item.installed?'멈춤':'설치 안 됨'}
   </MacValueRow>)}
   {data.enabled&&!!data.targets.length&&<MacValueRow label="수집 대상"><span className="tmp-targets">{data.targets.map(target=><span key={target.job} data-health={target.health} title={target.lastError??(target.lastScrapeAt?'마지막 수집 '+when(target.lastScrapeAt):'')}>{jobName[target.job]??target.job} {target.health==='up'?'정상':target.health==='down'?'실패':'대기'}</span>)}</span></MacValueRow>}
   {data.enabled&&<MacValueRow label="저장소">{data.storage.bytes===null?'—':metricBytes(data.storage.bytes)} / 상한 {numberFormat.format(data.settings.maxMB/1024)} GB · {data.settings.retentionDays}일 보관{data.storage.headSeries!==null?' · 시리즈 '+data.storage.headSeries.toLocaleString('ko-KR')+'개':''}{data.storage.oldestAt?' · '+when(data.storage.oldestAt)+'부터':''}</MacValueRow>}
   {data.enabled&&!compact&&<MacValueRow label="수집 간격">{data.settings.scrapeIntervalSec}초 · 메모리 목표 {data.settings.memoryLimitMB} MB</MacValueRow>}
  </>}
 </MacGroup>;
}

// ---- Charts ---------------------------------------------------------------------------------------------------------------------
interface Ctx {/** rate window */w:string;/** whole range */range:string}
interface PromLine {query:(ctx:Ctx)=>string;label?:string;labelKeys?:string[];top?:number}
interface PromChart {id:string;title:string;unit:Unit;fixedMax?:number;note?:string;lines:PromLine[]}
export type Group='system'|'processes'|'tokens'|'agents'|'tools'|'collector'|'query';
const groups:{value:Group;label:string}[]=[{value:'system',label:'시스템'},{value:'processes',label:'프로세스'},{value:'tokens',label:'토큰·비용'},{value:'agents',label:'에이전트 활동'},{value:'tools',label:'도구'},{value:'collector',label:'수집기'},{value:'query',label:'PromQL'}];
type Range='1h'|'6h'|'24h'|'7d';
const ranges:{value:Range;label:string;seconds:number}[]=[{value:'1h',label:'1시간',seconds:3600},{value:'6h',label:'6시간',seconds:6*3600},{value:'24h',label:'24시간',seconds:86400},{value:'7d',label:'7일',seconds:7*86400}];
const charts:Record<Exclude<Group,'query'>,PromChart[]>={
 system:[
  {id:'cpu',title:'CPU 사용률',unit:'percent',fixedMax:100,lines:[{query:c=>`100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[${c.w}])))`,label:'전체'},{query:c=>`100 * sum by (mode) (rate(node_cpu_seconds_total{mode=~"user|system|iowait"}[${c.w}])) / scalar(count(count by (cpu) (node_cpu_seconds_total)))`,labelKeys:['mode']}]},
  {id:'load',title:'로드 평균',unit:'load',lines:[{query:()=>'node_load1',label:'1분'},{query:()=>'node_load5',label:'5분'},{query:()=>'node_load15',label:'15분'}]},
  {id:'memory',title:'메모리',unit:'bytes',note:'macOS: 앱 메모리 + 와이어드 + 압축 (활성 상태 보기와 같은 기준)',lines:[
   {query:()=>memoryUsedExpr,label:'사용 중'},
   {query:()=>memoryTotalExpr,label:'전체'},
   {query:()=>'max(node_memory_swap_used_bytes or (node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes))',label:'스왑 사용'}]},
  {id:'pressure',title:'메모리 압력',unit:'count',fixedMax:2,note:'0 정상 · 1 주의 · 2 위험 (AgentOS 센서)',lines:[{query:()=>'agentos_memory_pressure_level',label:'압력 단계'}]},
  {id:'disk',title:'디스크 사용률',unit:'percent',fixedMax:100,lines:[{query:()=>`100 * (1 - node_filesystem_avail_bytes{${fsFilter}} / node_filesystem_size_bytes{${fsFilter}})`,labelKeys:['mountpoint'],top:6}]},
  {id:'disk-io',title:'디스크 I/O',unit:'bytesPerSecond',lines:[{query:c=>`sum(rate(node_disk_read_bytes_total{${diskFilter}}[${c.w}]))`,label:'읽기'},{query:c=>`sum(rate(node_disk_written_bytes_total{${diskFilter}}[${c.w}]))`,label:'쓰기'}]},
  {id:'network',title:'네트워크',unit:'bytesPerSecond',note:'루프백·가상 인터페이스 제외',lines:[{query:c=>`sum(rate(node_network_receive_bytes_total{${nicFilter}}[${c.w}]))`,label:'수신'},{query:c=>`sum(rate(node_network_transmit_bytes_total{${nicFilter}}[${c.w}]))`,label:'송신'}]},
  {id:'temperature',title:'온도',unit:'celsius',note:'node_exporter가 읽을 수 있는 센서 중 가장 높은 값',lines:[{query:()=>'max(node_hwmon_temp_celsius) or max(node_thermal_zone_temp) or max(node_thermal_temperature_celsius)',label:'최고 온도'}]},
  {id:'gpu',title:'GPU 사용률',unit:'percent',fixedMax:100,note:'AgentOS 센서 (node_exporter는 GPU를 읽지 않습니다)',lines:[{query:()=>'100 * agentos_gpu_usage_ratio',label:'GPU'}]},
  {id:'power',title:'전력',unit:'watts',note:'AgentOS 센서 (지원하는 Mac만)',lines:[{query:()=>'agentos_power_watts',label:'시스템 전력'}]},
  {id:'npu',title:'Neural Engine·NPU',unit:'watts',note:'AgentOS 센서 · 에너지 카운터 기준 전력, 0 W는 전원 꺼짐',lines:[{query:()=>'sum(agentos_npu_power_watts)',label:'전력'}]},
 ],
 processes:[
  {id:'top-cpu',title:'CPU 상위 프로세스',unit:'percent',note:'이름별 합계, 코어 1개 = 100%. 기간 평균 상위 8개',lines:[{query:c=>`agentos_host_process_cpu_percent and on(process) topk(8, avg_over_time(agentos_host_process_cpu_percent[${c.range}] @ end()))`,labelKeys:['process']}]},
  {id:'top-memory',title:'메모리 상위 프로세스',unit:'bytes',note:'이름별 상주 메모리 합계. 기간 평균 상위 8개',lines:[{query:c=>`agentos_host_process_resident_bytes and on(process) topk(8, avg_over_time(agentos_host_process_resident_bytes[${c.range}] @ end()))`,labelKeys:['process']}]},
  {id:'agentos-cpu',title:'AgentOS 프로세스 CPU',unit:'percent',note:'논리 코어 1개 = 100%',lines:[{query:()=>'max by (process) (agentos_process_cpu_percent)',labelKeys:['process']}]},
  {id:'agentos-processes',title:'AgentOS·수집기 메모리',unit:'bytes',note:'Prometheus는 macOS에서 Go 런타임 합계로 표시됩니다.',lines:[{query:()=>'agentos_process_resident_memory_bytes',label:'Control'},{query:()=>'max(agentos_process_rss_bytes{process="host-bridge"})',label:'host-bridge'},{query:()=>'process_resident_memory_bytes{job="node"}',label:'node_exporter'},{query:()=>'process_resident_memory_bytes{job="prometheus"} or go_memstats_sys_bytes{job="prometheus"}',label:'Prometheus'}]},
  {id:'process-count',title:'프로세스 수',unit:'count',lines:[{query:()=>'agentos_host_processes',label:'프로세스'}]},
 ],
 tokens:[
  {id:'tokens',title:'토큰 (분당)',unit:'perMinute',lines:[{query:c=>`60 * sum by (kind) (rate(agentos_model_tokens_total[${c.w}]))`,labelKeys:['kind']}]},
  {id:'tokens-model',title:'모델별 출력 토큰 (분당)',unit:'perMinute',lines:[{query:c=>`60 * sum by (model) (rate(agentos_model_tokens_total{kind="output"}[${c.w}]))`,labelKeys:['model'],top:6}]},
  {id:'requests',title:'모델 요청 (분당)',unit:'perMinute',lines:[{query:c=>`60 * sum by (outcome) (rate(agentos_model_requests_total[${c.w}]))`,labelKeys:['outcome']}]},
  {id:'errors',title:'모델 오류 (시간당, 종류별)',unit:'perHour',lines:[{query:c=>`3600 * sum by (kind) (rate(agentos_model_errors_total[${c.w}]))`,labelKeys:['kind'],top:6}]},
  {id:'cost',title:'API 환산 비용 (시간당)',unit:'usd',note:'공개 가격 기준 환산액이며 실제 청구액이 아닙니다.',lines:[{query:c=>`3600 * sum by (model) (rate(agentos_model_cost_usd_total[${c.w}]))`,labelKeys:['model'],top:6}]},
  {id:'latency',title:'평균 응답 시간',unit:'seconds',lines:[{query:c=>`sum(rate(agentos_model_request_duration_seconds_sum[${c.w}])) / sum(rate(agentos_model_request_duration_seconds_count[${c.w}]))`,label:'전체'},{query:c=>`sum(rate(agentos_model_ttft_seconds_sum[${c.w}])) / sum(rate(agentos_model_ttft_seconds_count[${c.w}]))`,label:'첫 토큰'}]},
  {id:'quota',title:'쿼터 사용률 (5시간·주간 창)',unit:'percent',fixedMax:100,lines:[{query:()=>'100 * max by (provider, window) (agentos_quota_used_ratio)',labelKeys:['provider','window']}]},
 ],
 agents:[
  {id:'runs',title:'실행·대기 중인 런',unit:'count',lines:[{query:()=>'sum(agentos_runs_active)',label:'런'}]},
  {id:'runs-role',title:'실행 중인 런 (역할별)',unit:'count',lines:[{query:()=>'max by (role) (agentos_runs_active_by_role{state="running"})',labelKeys:['role']}]},
  {id:'runs-channel',title:'실행 중인 런 (채널별)',unit:'count',lines:[{query:()=>'max by (channel) (agentos_runs_active_by_channel{state="running"})',labelKeys:['channel']}]},
  {id:'queue',title:'대기 큐 · 하위 에이전트 · 활성 세션',unit:'count',lines:[{query:()=>'max(agentos_runs_queued)',label:'대기 중인 런'},{query:()=>'max(agentos_subagents_active)',label:'하위 에이전트'},{query:()=>'max(agentos_sessions_active)',label:'활성 세션'}]},
  {id:'runs-flow',title:'런 시작·완료·실패 (시간당)',unit:'perHour',lines:[{query:c=>`3600 * sum(rate(agentos_runs_started_total[${c.w}]))`,label:'시작'},{query:c=>`3600 * sum(rate(agentos_runs_state_total{state="succeeded"}[${c.w}]))`,label:'완료'},{query:c=>`3600 * sum(rate(agentos_runs_state_total{state="failed"}[${c.w}]))`,label:'실패'}]},
  {id:'projects',title:'프로젝트 비용 (오늘)',unit:'usd',note:'API 가격 환산, 상위 6개 프로젝트',lines:[{query:()=>'max by (project) (agentos_project_cost_usd{window="today"})',labelKeys:['project'],top:6}]},
 ],
 tools:[
  {id:'tool-calls',title:'도구 호출 (분당, 상위 8개)',unit:'perMinute',lines:[{query:c=>`60 * sum by (tool) (rate(agentos_tool_calls_total[${c.w}]))`,labelKeys:['tool'],top:8}]},
  {id:'tool-errors',title:'도구 오류 (시간당)',unit:'perHour',lines:[{query:c=>`3600 * sum by (tool) (rate(agentos_tool_calls_total{outcome="error"}[${c.w}]))`,labelKeys:['tool'],top:8}]},
  {id:'tool-outcome',title:'도구 호출 결과 (분당)',unit:'perMinute',lines:[{query:c=>`60 * sum by (outcome) (rate(agentos_tool_calls_total[${c.w}]))`,labelKeys:['outcome']}]},
 ],
 collector:[
  {id:'up',title:'수집 대상 상태',unit:'count',fixedMax:1,note:'1 정상 · 0 실패',lines:[{query:()=>'up',labelKeys:['job']}]},
  {id:'scrape',title:'수집 소요 시간',unit:'seconds',lines:[{query:()=>'scrape_duration_seconds',labelKeys:['job']}]},
  {id:'series',title:'활성 시리즈',unit:'count',lines:[{query:()=>'prometheus_tsdb_head_series',label:'시리즈'}]},
  {id:'storage',title:'저장소 크기',unit:'bytes',lines:[{query:()=>'prometheus_tsdb_storage_blocks_bytes',label:'블록'},{query:()=>'prometheus_tsdb_wal_storage_size_bytes',label:'WAL'}]},
 ],
};

function stepFor(seconds:number,scrape:number){return Math.max(scrape,Math.ceil(seconds/240/scrape)*scrape);}
function useWindow(range:{seconds:number},scrape:number,live:boolean){
 const step=stepFor(range.seconds,scrape);
 const [anchor,setAnchor]=useState(()=>Date.now());
 useEffect(()=>{if(!live)return;setAnchor(Date.now());const timer=setInterval(()=>setAnchor(Date.now()),30_000);return()=>clearInterval(timer);},[live]);
 const end=Math.ceil(anchor/1000/step)*step,start=end-range.seconds;
 return {step,start,end,ctx:{w:Math.max(4*scrape,2*step)+'s',range:range.seconds+'s'}};
}
const rangeUrl=(query:string,start:number,end:number,step:number)=>statusPath+'/query_range?query='+encodeURIComponent(query)+'&start='+start+'&end='+end+'&step='+step;
function toLines(line:PromLine,result:PromQueryResult|undefined,index:number):Line[]{
 if(!result)return [];
 let lines=result.series.filter(series=>series.points.length).map((series,position)=>{
  const named=line.labelKeys?.map(key=>series.labels[key]).filter(Boolean).join(' · ');
  const label=line.label&&result.series.length===1?line.label:named||line.label||Object.entries(series.labels).filter(([key])=>key!=='__name__').map(([,value])=>value).join(' · ')||series.labels.__name__||'값';
  return {key:index+':'+position+':'+JSON.stringify(series.labels),label,points:series.points};
 });
 if(line.top&&lines.length>line.top){const weight=(item:Line)=>item.points.reduce((sum,[,value])=>sum+value,0)/item.points.length;lines=[...lines].sort((a,b)=>weight(b)-weight(a)).slice(0,line.top);}
 return lines;
}

function PromChartView({def,range,scrape,live}:{def:PromChart;range:{value:Range;seconds:number};scrape:number;live:boolean}){
 const {step,start,end,ctx}=useWindow(range,scrape,live);
 const queries=useQueries({queries:def.lines.map(line=>{const query=line.query(ctx);return {
  queryKey:['task-manager','prometheus','range',query,start,end,step],queryFn:()=>api<PromQueryResult>(rangeUrl(query,start,end,step)),
  placeholderData:(previous:PromQueryResult|undefined)=>previous,staleTime:15_000,retry:false,refetchOnWindowFocus:false,
 };})});
 const failed=queries.find(query=>query.error),loading=queries.some(query=>query.isPending);
 const stamp=queries.map(query=>query.dataUpdatedAt).join(',');
 // eslint-disable-next-line react-hooks/exhaustive-deps
 const lines=useMemo(()=>def.lines.flatMap((line,index)=>toLines(line,queries[index]?.data,index)),[stamp,def]);
 return <section className="usage-panel mh-chart" aria-label={def.title}>
  <header className="usage-panel-head"><h2>{def.title}</h2><small className="mh-tier">Prometheus · {step>=3600?Math.round(step/3600)+'시간':step>=60?Math.round(step/60)+'분':step+'초'} 단위</small></header>
  {failed?<p className="usage-notice is-error" role="alert">{(failed.error as Error).message}</p>
   :loading&&!lines.length?<p className="empty" role="status">불러오는 중…</p>
   :lines.length?<ChartPlot def={def} lines={lines} from={start*1000} to={end*1000} stepMs={step*1000} rangeSeconds={range.seconds}/>
   :<p className="empty">이 기간에 값이 없습니다.</p>}
  {def.note&&<small className="mh-note">{def.note}</small>}
 </section>;
}

function QueryBox({range,scrape,live}:{range:{value:Range;seconds:number};scrape:number;live:boolean}){
 const id=useId();
 const [text,setText]=useState('sum by (job) (up)'),[query,setQuery]=useState('sum by (job) (up)');
 const def=useMemo<PromChart>(()=>({id:'custom',title:'질의 결과',unit:'count',lines:[{query:()=>query}]}),[query]);
 const submit=(event:FormEvent)=>{event.preventDefault();if(text.trim())setQuery(text.trim());};
 return <div className="tmp-query">
  <form className="tmp-query-form" onSubmit={submit}>
   <label htmlFor={id}>PromQL</label>
   <input id={id} className="tmp-query-input" value={text} onChange={event=>setText(event.target.value)} spellCheck={false} autoComplete="off" placeholder='예: rate(node_network_receive_bytes_total[5m])'/>
   <MacButton type="submit" small>실행</MacButton>
  </form>
  <p className="tmp-help">읽기 전용 질의입니다. 범위 함수에 기간 대신 <code>$__rate</code>를 쓰면 지금 간격에 맞는 값으로 바뀝니다(예: <code>rate(node_cpu_seconds_total[$__rate])</code>).</p>
  <PromChartView key={query+range.value} def={{...def,lines:[{query:ctx=>query.replaceAll('$__rate',ctx.w).replaceAll('$__range',ctx.range)}]}} range={range} scrape={scrape} live={live}/>
 </div>;
}

export function PrometheusCharts({status,initialGroup='system'}:{status:CollectorStatus;initialGroup?:Group}){
 const [group,setGroup]=useState<Group>(initialGroup),[rangeKey,setRangeKey]=useState<Range>('6h'),[live,setLive]=useState(true);
 const range=ranges.find(item=>item.value===rangeKey)!,scrape=status.settings.scrapeIntervalSec;
 return <div className="tmp-charts">
  <div className="tmp-controls">
   <MacSegmented label="기록 구역" value={group} onChange={setGroup} options={groups}/>
   <MacSegmented label="기록 기간" value={rangeKey} onChange={setRangeKey} options={ranges.map(item=>({value:item.value,label:item.label}))}/>
   <MacButton role="secondary" small aria-pressed={live} onClick={()=>setLive(value=>!value)} title={live?'30초마다 새로 고칩니다. 누르면 멈춥니다.':'자동 갱신이 멈췄습니다.'}>{live?'실시간':'멈춤'}</MacButton>
  </div>
  {group==='query'?<QueryBox range={range} scrape={scrape} live={live}/>
   :<div className="mh-grid-charts">{charts[group].map(def=><PromChartView key={def.id+range.value} def={def} range={range} scrape={scrape} live={live}/>)}</div>}
 </div>;
}

/**
 * 기록 tab (and 사용량 통계 > 기록): Prometheus charts, with the collector panel; without a queryable Prometheus, why and how to turn it on.
 * There is no SQLite fallback any more (retired in 0.1.28).
 */
export function TaskManagerHistory({initialGroup='system'}:{initialGroup?:Group}){
 const status=useCollectorStatus(),data=status.data;
 const reason=!data?null:!data.enabled?'Prometheus 수집기가 꺼져 있습니다. 켜면 시스템·토큰·에이전트 지표가 쌓이고 여기에 기간 그래프가 보입니다(이전 기록은 없습니다).'
  :data.phase==='installing'?'Prometheus 수집기를 내려받는 중입니다. 설치가 끝나고 몇 분 지나면 그래프가 보입니다.'
  :data.phase==='unsupported'?'이 플랫폼에서는 Prometheus 수집기를 실행할 수 없어 기록을 보여 줄 수 없습니다.'
  :!data.queryable?'Prometheus가 아직 응답하지 않습니다('+phaseLabel[data.phase]+'). 잠시 뒤 다시 확인합니다.':null;
 return <div className="tmp-history">
  {data&&<p className="tmp-source-status" role="status"><span className="tmp-phase" data-phase={data.phase}>{phaseLabel[data.phase]}</span>{data.queryable&&data.storage.headSeries!==null?' · 시리즈 '+data.storage.headSeries.toLocaleString('ko-KR')+'개':''}{data.queryable&&data.storage.bytes!==null?' · 저장소 '+metricBytes(data.storage.bytes):''}</p>}
  {status.isPending&&<p className="empty" role="status">수집기 상태를 불러오는 중…</p>}
  {data?.queryable?<PrometheusCharts status={data} initialGroup={initialGroup}/>:reason&&<p className="tmp-notice" role="status">{reason}</p>}
  <CollectorPanel compact={!!data?.queryable}/>
 </div>;
}
