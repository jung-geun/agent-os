import {useState,type ReactNode} from 'react';
import {DesktopIcon} from './desktop-icons.tsx';
import {metricBytes,metricPercent,metricWatts} from './system-metrics-query.tsx';
import {metricUptime,memoryPressureLabel} from './system-metrics-state.ts';
import {useSystemMemory,systemMemoryLabel} from './system-memory-query.tsx';
import {MemoryUsageBar} from './memory-usage-bar.tsx';
import {CpuReadout,NetworkGraph,PercentGraph,StackedPercentGraph,UsageRing} from './metric-charts.tsx';
import {diskUsedPercent,memoryUsedPercent,metricsSampling} from './menubar-state.ts';
import {useMetricsView} from './menubar.tsx';
import './system-metrics.css';

/** Label with a small current value on one line; the graph carries the trend. */
function GraphMetric({id,label,value,note,children}:{id:string;label:string;value:ReactNode;note?:string;children:ReactNode}){
 return <div className="desktop-resource-metric desktop-resource-graph-metric" data-metric={id}><dt><span>{label}</span><span className="desktop-resource-value">{value}</span></dt><dd>{children}{note&&<small>{note}</small>}</dd></div>;
}
function ResourceMetric({id,label,value,note}:{id:string;label:string;value:ReactNode;note:string}){
 return <div className="desktop-resource-metric" data-metric={id}><dt>{label}</dt><dd><strong>{value}</strong><small>{note}</small></dd></div>;
}
export function DesktopResourceWidget({openDetails}:{openDetails:()=>void}){
 const [expanded,setExpanded]=useState(false);
 const view=useMetricsView(),{snapshot:data,stale,authorized,history,error}=view,host=data?.host;
 const {status:memoryStatus}=useSystemMemory(),operation=memoryStatus.data?.operation;
 const memory=host?.memory,memoryPercent=memoryUsedPercent(memory);
 const disk=host?.disk,diskPercent=diskUsedPercent(disk)??undefined;
 const pressureFresh=!!data&&!stale;
 const power=host?.power;
 const missing=data?'측정 불가':'측정 대기';
 return <aside className="desktop-resource-widget" aria-labelledby="desktop-resource-heading" data-stale={stale} data-authenticated={authorized} data-expanded={expanded}>
  <header className="desktop-resource-heading"><h2 id="desktop-resource-heading">시스템 리소스</h2><button type="button" className="desktop-monitor-button" onClick={openDetails} aria-label="작업 관리자에서 상세 보기" title="작업 관리자에서 상세 보기"><DesktopIcon name="resource-monitor" size={15}/><span>상세</span></button></header>
  <button type="button" className="desktop-resource-toggle" aria-expanded={expanded} aria-controls="desktop-resource-grid" onClick={()=>setExpanded(value=>!value)}>{expanded?'간단히':'더 보기'}</button>
  <div className="desktop-resource-sampling" role="status">{metricsSampling(view)}</div>
  <div className="desktop-resource-uptime">호스트 가동 시간 · {host?metricUptime(host.uptimeSeconds):missing}{stale?' · 마지막 표본':''}</div>
  <div className="desktop-resource-public-ip">호스트 공인 IP · <bdi className="resource-public-ip">{host?host.publicIp??'확인 불가':missing}</bdi>{stale?' · 마지막 표본':''}</div>
  <dl id="desktop-resource-grid" className="desktop-resource-grid">
   <GraphMetric id="cpu" label="CPU" value={host?.cpu.usagePercent!=null?metricPercent(host.cpu.usagePercent):missing}><CpuReadout user={host?.cpu.userPercent} system={host?.cpu.systemPercent}/><StackedPercentGraph history={history} kind="cpu"/></GraphMetric>
   <GraphMetric id="gpu" label="GPU" value={host?.gpu?metricPercent(host.gpu.usagePercent):missing}><PercentGraph history={history} series="gpu" label="GPU 사용률"/></GraphMetric>
   <GraphMetric id="ram" label="RAM" value={memoryPercent!=null?metricPercent(memoryPercent):missing}><StackedPercentGraph history={history} kind="memory"/><MemoryUsageBar memory={memory} compact/><small className="resource-memory-pressure" data-pressure={pressureFresh?host?.memoryPressure??'unknown':'unknown'}>메모리 압력: {memoryPressureLabel(host?.memoryPressure,pressureFresh)}</small></GraphMetric>
   <div className="desktop-resource-metric" data-metric="disk"><dt className="dos-sr-only">디스크 사용 추정</dt><dd className="metric-ring-row"><UsageRing percent={diskPercent} label="디스크 사용 추정"/><div><span className="desktop-resource-ring-title">디스크 사용 추정</span><small>{disk?.availableImportantBytes!=null?metricBytes(disk.availableImportantBytes)+' 가용 · 회수 포함':'macOS 회수 가능 공간 포함'}</small></div></dd></div>
   <GraphMetric id="network" label="네트워크" value={null}>{host?.network?<span className="metric-readout"><span data-direction="rx">{metricBytes(host.network.receivedBytesPerSecond)}/s</span><span data-direction="tx">{metricBytes(host.network.sentBytesPerSecond)}/s</span></span>:<span className="metric-readout">{missing}</span>}<NetworkGraph history={history}/></GraphMetric>
   <ResourceMetric id="power" label="전력" value={power?metricWatts(power.totalWatts):missing} note="시스템 센서 · 벽전력 아님"/>
  </dl>
  {operation&&<button type="button" className="desktop-memory-operation" data-state={operation.state} onClick={openDetails} aria-label={'호스트 작업 상세 열기: '+systemMemoryLabel(operation)}><span role="status" aria-live="polite">{operation.action==='cleanup'?'디스크 캐시 삭제':operation.action==='purge'?'메모리 캐시 정리':'디스크 동기화'} · {systemMemoryLabel(operation)}</span>{memoryStatus.error&&<small>상태 연결 오류 · 마지막 확인 결과</small>}</button>}
  {error&&<p className="desktop-resource-error" title={error.message}>연결을 확인하세요. {authorized?'5초마다 재시도합니다.':'다시 로그인하세요.'}</p>}
 </aside>;
}
