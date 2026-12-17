import {useEffect,useId,useMemo,useState,type ReactNode} from 'react';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {metricTabIssues,metricTabs,pendingMetricTab,subscribeMetricTabRequests,tabKeyTarget,type MetricTabKey,type ProcessCategory} from './system-metrics-tabs.ts';
import {useSystemMetrics,metricBytes as bytes,metricPercent as percent,metricWatts} from './system-metrics-query.tsx';
import {SystemMemoryControls} from './system-memory-controls.tsx';
import {Shell} from './shell.tsx';
import {DesktopIcon} from './desktop-icons.tsx';
import {useWebWindow} from './web-desktop-context.tsx';
import {metricSampleFresh,metricUptime as duration,memoryPressureLabel} from './system-metrics-state.ts';
import {MemoryUsageBar} from './memory-usage-bar.tsx';
import {CpuReadout,NetworkGraph,PercentGraph,StackedPercentGraph,UsageRing,WattsGraph} from './metric-charts.tsx';
import {acceleratorDetail,acceleratorHeading,acceleratorLabel,acceleratorMissing,acceleratorReadout,acceleratorStateLabel} from './accelerator-state.ts';
import type {MetricPoint} from './metric-history.ts';
import './system-metrics.css';

const numbers=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
const metricIssueLabels={host_disk_unavailable:'홈 파일시스템 측정 불가',host_disk_capacity_unavailable:'APFS 회수 포함 가용량 측정 불가 · 즉시 여유와 별도',compute_unavailable:'Docker VM 실행 예산 측정 불가',host_gpu_unavailable:'GPU 센서 측정 불가',host_network_unavailable:'물리 네트워크 전송률 측정 불가 · 유효한 연속 표본 필요',host_power_unavailable:'전력 센서 측정 불가',host_memory_breakdown_unavailable:'메모리 사용·가용·캐시·여유 분해 측정 불가'};
function SampleTime({timestamp}:{timestamp:number}){return <time>{new Date(timestamp).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})}</time>;}
function MetricRow({label,value,children}:{label:string;value:ReactNode;children?:ReactNode}){return <div className="resource-metric-row"><dt>{label}</dt><dd><strong>{value}</strong>{children}</dd></div>;}

type ProcessRow=NonNullable<SystemMetrics['host']['processes']>['rows'][number];
const processLabels:Record<ProcessCategory,string>={cpu:'CPU',memory:'메모리',disk:'디스크',network:'네트워크'};
type ProcessColumn={key:string;label:string;value:(row:ProcessRow)=>number|string|null;format?:(value:number)=>string;text?:boolean};
const processName:ProcessColumn={key:'name',label:'프로세스 이름',value:row=>row.name,text:true};
const processPid:ProcessColumn={key:'pid',label:'PID',value:row=>row.pid,format:value=>String(value)};
const processUser:ProcessColumn={key:'user',label:'사용자 / UID',value:row=>row.user,text:true};
const processThreads:ProcessColumn={key:'threads',label:'스레드',value:row=>row.threadCount,format:value=>numbers.format(value)};
const processRate=(value:number)=>bytes(value)+'/s';
function processCpuTime(value:number){
 const tenths=Math.floor(value*10),hours=Math.floor(tenths/36000),minutes=Math.floor(tenths%36000/600),seconds=(tenths%600/10).toFixed(1).padStart(4,'0');
 return (hours>0?hours+':'+String(minutes).padStart(2,'0'):String(minutes))+':'+seconds;
}
const processColumns:Record<ProcessCategory,readonly ProcessColumn[]>={
 cpu:[processName,processPid,{key:'cpu',label:'CPU %',value:row=>row.cpuPercent,format:percent},{key:'cpuTime',label:'CPU 시간',value:row=>row.cpuTimeSeconds,format:processCpuTime},processThreads,processUser],
 memory:[processName,processPid,{key:'rss',label:'메모리 · RSS',value:row=>row.rssBytes,format:bytes},processThreads,processUser],
 disk:[processName,processPid,{key:'readRate',label:'읽기 /s',value:row=>row.disk?.readBytesPerSecond??null,format:processRate},{key:'writeRate',label:'쓰기 /s',value:row=>row.disk?.writtenBytesPerSecond??null,format:processRate},{key:'readTotal',label:'읽은 바이트',value:row=>row.diskTotals?.readBytes??null,format:bytes},{key:'writeTotal',label:'쓴 바이트',value:row=>row.diskTotals?.writtenBytes??null,format:bytes},processUser],
 network:[processName,processPid,{key:'rxRate',label:'수신 /s',value:row=>row.network?.receivedBytesPerSecond??null,format:processRate},{key:'txRate',label:'송신 /s',value:row=>row.network?.sentBytesPerSecond??null,format:processRate},{key:'rxTotal',label:'받은 바이트',value:row=>row.networkTotals?.receivedBytes??null,format:bytes},{key:'txTotal',label:'보낸 바이트',value:row=>row.networkTotals?.sentBytes??null,format:bytes},{key:'rxPackets',label:'받은 패킷',value:row=>row.networkTotals?.receivedPackets??null,format:value=>numbers.format(value)},{key:'txPackets',label:'보낸 패킷',value:row=>row.networkTotals?.sentPackets??null,format:value=>numbers.format(value)},processUser],
};
const processDefaults:Record<ProcessCategory,string>={cpu:'cpu',memory:'rss',disk:'readRate',network:'rxRate'};
const processCategoryNotes:Record<ProcessCategory,string>={
 cpu:'CPU는 논리 코어 1개 = 100%이며 여러 코어를 쓰면 100%를 넘습니다. CPU 시간은 누적 유저 + 시스템 시간입니다.',
 memory:'RSS는 현재 물리 메모리에 상주하는 크기입니다. 공유 메모리가 겹칠 수 있어 프로세스 RSS 합계는 호스트 메모리 사용량과 다릅니다.',
 disk:'macOS 커널이 프로세스에 귀속한 디스크 I/O입니다. 누적 카운터와 표본 사이 전송률이며 파일 크기·호스트 전체 디스크 I/O가 아닙니다.',
 network:'nettop이 관측한 소켓의 귀속량입니다. 물리 en* 호스트 그래프나 프로세스 전체 수명 합계가 아니며, 관측 누적값은 소켓 종료·카운터 초기화로 줄거나 사라질 수 있습니다.',
};
function ProcessValue({column,row}:{column:ProcessColumn;row:ProcessRow}){
 const value=column.value(row);
 if(value==null)return <span className="resource-process-unavailable" aria-label="측정 불가" title="측정 불가">—</span>;
 return typeof value==='number'?(column.format??numbers.format)(value):<bdi title={value}>{value}</bdi>;
}
function ProcessMetrics({sample,stale,category,search,onSearch}:{sample:SystemMetrics['host']['processes'];stale:boolean;category:ProcessCategory;search:string;onSearch:(value:string)=>void}){
 const id=useId();
 const [sort,setSort]=useState({key:processDefaults[category],direction:'descending' as 'ascending'|'descending'}),[limit,setLimit]=useState(50);
 const columns=processColumns[category],sortColumn=columns.find(column=>column.key===sort.key)??columns[2]!;
 const rows=useMemo(()=>{
  const query=search.trim().toLocaleLowerCase('ko-KR');
  return (sample?.rows??[]).filter(row=>!query||row.name.toLocaleLowerCase('ko-KR').includes(query)||String(row.pid).includes(query)||row.user?.toLocaleLowerCase('ko-KR').includes(query)).sort((a,b)=>{
   const left=sortColumn.value(a),right=sortColumn.value(b);
   if(left==null)return right==null?a.pid-b.pid:1;
   if(right==null)return -1;
   const order=typeof left==='number'&&typeof right==='number'?left-right:String(left).localeCompare(String(right),'ko-KR',{numeric:true});
   return (sort.direction==='ascending'?order:-order)||a.pid-b.pid;
  });
 },[sample,search,sortColumn,sort.direction]);
 return <section className="resource-domain resource-processes" aria-labelledby={id+'-heading'}>
  <header className="resource-domain-heading"><h2 id={id+'-heading'}>{processLabels[category]} · 호스트 프로세스</h2><span>{stale?'마지막 표본 · 현재 값 아님':'현재 표본'} · 소유자 전용</span></header>
  <div className="resource-process-toolbar">
   <p className="resource-process-context" id={id+'-scope'}>{processCategoryNotes[category]}</p>
   <label className="resource-process-search" htmlFor={id+'-search'}><span className="resource-sr-only">프로세스 이름, PID 또는 사용자 / UID 검색</span><input id={id+'-search'} type="search" value={search} placeholder="이름 · PID · 사용자/UID 검색" onChange={event=>{onSearch(event.target.value);setLimit(50);}}/></label>
  </div>
  <div>
   <div className="resource-process-meta"><span>{sample?`${rows.length}개 중 ${Math.min(limit,rows.length)}개 표시 · 수집 ${sample.rows.length}개`:'프로세스 표본 없음'}</span><span>— 측정 불가 · 열 제목으로 정렬</span></div>
   <div className="resource-process-table" tabIndex={0} role="region" aria-label={processLabels[category]+' 프로세스 표 · 가로·세로 스크롤 가능'} aria-describedby={id+'-scope'}>
    <table>
     <caption className="resource-sr-only">macOS 호스트 프로세스 · {sortColumn.label} {sort.direction==='descending'?'내림차순':'오름차순'} · 측정 불가 값은 마지막</caption>
     <thead><tr>{columns.map(column=><th key={column.key} scope="col" className={column.text?'is-text':''} aria-sort={column.key===sort.key?sort.direction:'none'}><button type="button" onClick={()=>setSort(current=>({key:column.key,direction:current.key===column.key&&current.direction==='descending'?'ascending':current.key===column.key?'descending':column.text||column.key==='pid'?'ascending':'descending'}))} aria-label={column.label+' 정렬 · '+(column.key===sort.key?(sort.direction==='descending'?'현재 내림차순, 오름차순으로 변경':'현재 오름차순, 내림차순으로 변경'):(column.text||column.key==='pid'?'오름차순으로 변경':'내림차순으로 변경'))}>{column.label}<svg className="resource-sort-icon" data-direction={column.key===sort.key?sort.direction:'none'} viewBox="0 0 12 14" width="12" height="14" aria-hidden="true"><path d="m3 5 3-3 3 3"/><path d="m3 9 3 3 3-3"/></svg></button></th>)}</tr></thead>
     <tbody>{rows.slice(0,limit).map(row=><tr key={row.pid}>{columns.map(column=>column.key==='name'?<th key={column.key} scope="row" className="is-text resource-process-name"><ProcessValue column={column} row={row}/></th>:<td key={column.key} className={column.text?'is-text':''}><ProcessValue column={column} row={row}/></td>)}</tr>)}
      {rows.length===0&&<tr><td colSpan={columns.length} className="resource-process-empty">{!sample?'프로세스 측정 불가. 권한·OS 지원·센서 상태를 확인하세요.':search.trim()?'일치하는 프로세스가 없습니다. 이름·PID·사용자를 다시 검색하세요.':'표본에 표시할 프로세스가 없습니다. 다음 표본 또는 새로고침으로 확인하세요.'}</td></tr>}
     </tbody>
    </table>
   </div>
   {rows.length>limit&&<button type="button" className="secondary resource-process-more" onClick={()=>setLimit(value=>value+50)}>다음 {Math.min(50,rows.length-limit)}개 더 보기</button>}
  </div>
  <details className="resource-process-details"><summary>측정 범위 및 제한{sample&&sample.omittedCount>0?' · 제외 '+sample.omittedCount+'개':''}</summary><p>macOS libproc와 nettop의 실제 관측값입니다. 첫 표본·새 프로세스·PID 재사용·카운터 초기화·nettop 미귀속·접근 거부 때 전송률은 측정 불가일 수 있으며, 누적값은 별도로 표시합니다. 측정 불가 값을 0으로 바꾸거나 호스트 합계를 프로세스에 배분하지 않습니다. 사용자 열은 센서가 제공한 UID를 표시하며 계정 이름을 추정하지 않습니다. 명령 인자·파일 경로·연결 주소는 수집하지 않습니다.{sample&&sample.omittedCount>0?' 권한 제한·종료·수집 한도로 제외된 프로세스: '+sample.omittedCount+'개.':''}</p></details>
 </section>;
}

function SystemSummary({host,history,stale}:{host:SystemMetrics['host'];history:readonly MetricPoint[];stale:boolean}){
 return <section className="resource-summary" aria-label={'macOS 호스트 요약 · '+(stale?'마지막 표본':'현재 표본')}>
  <div className="resource-summary-item"><div className="resource-summary-readout"><h2>CPU</h2><strong>{host.cpu.usagePercent===null?'측정 불가':percent(host.cpu.usagePercent)}</strong></div><StackedPercentGraph history={history} kind="cpu" height={34}/><small>{host.cpu.logicalCores}코어 전체 = 100%</small></div>
  <div className="resource-summary-item"><div className="resource-summary-readout"><h2>GPU</h2><strong>{host.gpu?percent(host.gpu.usagePercent):'측정 불가'}</strong></div><PercentGraph history={history} series="gpu" label="호스트 GPU 사용률" height={34}/><small>실제 호스트 센서</small></div>
  <div className="resource-summary-item"><div className="resource-summary-readout"><h2>메모리</h2><strong>{host.memory.breakdown?bytes(host.memory.breakdown.usedBytes)+' 사용':'사용량 측정 불가'}</strong></div><StackedPercentGraph history={history} kind="memory" height={34}/><small>전체 {bytes(host.memory.totalBytes)} · 압력 {memoryPressureLabel(host.memoryPressure,!stale)}</small></div>
  <div className="resource-summary-item"><div className="resource-summary-readout"><h2>네트워크</h2><strong>물리 en*</strong></div><NetworkGraph history={history} height={34}/><small>{host.network?'수신 '+processRate(host.network.receivedBytesPerSecond)+' · 송신 '+processRate(host.network.sentBytesPerSecond):'전송률 측정 불가'}</small></div>
 </section>;
}
function MetricDomain({title,meta,children}:{title:string;meta?:ReactNode;children:ReactNode}){
 const id=useId();
 return <section className="resource-domain" aria-labelledby={id}><header className="resource-domain-heading"><h2 id={id}>{title}</h2>{meta}</header>{children}</section>;
}

/** The 리소스 모니터 page on its own route (kept for direct use); the 작업 관리자 embeds the same view in its 모니터 tab. */
export function SystemMetricsPage(){return <ResourceMonitorView/>;}
/** The whole resource monitor (summary, CPU, memory with cleanup, disk, network and public IP, sensors, Docker VM budget). */
export function ResourceMonitorView({embedded=false}:{embedded?:boolean}){
 const frame=useWebWindow(),id=useId();
 const [tab,setTab]=useState<MetricTabKey>(()=>pendingMetricTab()??'overview'),[processSearch,setProcessSearch]=useState('');
 // Panels mount on first visit and then stay mounted while hidden, so in-progress memory confirmations and process sort survive tab switches.
 const [visited,setVisited]=useState<ReadonlySet<MetricTabKey>>(()=>new Set(['overview',tab]));
 const selectTab=(next:MetricTabKey)=>{setTab(next);setVisited(current=>current.has(next)?current:new Set([...current,next]));};
 // Menu bar deep links: consumes the pending request on mount and follows later requests while open (selectTab only uses stable setters).
 useEffect(()=>subscribeMetricTabRequests(selectTab),[]);
 const {query,documentVisible,authorized,now,history:liveHistory}=useSystemMetrics();
 const [paused,setPaused]=useState(false),[held,setHeld]=useState({data:query.data,error:query.error,history:liveHistory});
 const history=paused?held.history:liveHistory;
 const visible=(frame?.active??true)&&(frame?.acceptingInput??true)&&documentVisible;
 const observed=paused?held:query,data=observed.data?.snapshot,requestedAt=observed.data?.requestedAt??now,error=query.error??observed.error;
 const stale=!!data&&(!!error||!metricSampleFresh(data.sampledAt,data.reportedAt,requestedAt,now));
 const compute=data?.compute,metric=compute?.metric;
 const computeFresh=!!data&&!!compute&&!!metric&&compute.fresh&&metricSampleFresh(metric.sampledAt,data.reportedAt,requestedAt,now)&&!stale;
 const remaining=compute&&metric?Math.max(0,metric.capacityBytes-compute.reservedBytes):null;
 const processes=(category:ProcessCategory)=>data?<ProcessMetrics sample={data.host.processes} stale={stale} category={category} search={processSearch} onSearch={setProcessSearch}/>:null;
 // One shared sample feeds every tab; panels only render it, so tabs never add metric requests.
 const panels:Record<MetricTabKey,ReactNode>|null=data?{
  overview:<>
   <SystemSummary host={data.host} history={history} stale={stale}/>
   <MetricDomain title="macOS 호스트" meta={<span>{data.host.platform} · {data.host.architecture} · 가동 {duration(data.host.uptimeSeconds)}</span>}><dl className="resource-metrics">
     <MetricRow label="Control 프로세스 RSS" value={bytes(data.control.rssBytes)}><small>현재 Control 프로세스의 상주 메모리 · 가동 {duration(data.control.uptimeSeconds)}. 호스트 에이전트·모델·전체 프로세스의 합계가 아닙니다.</small></MetricRow>
   </dl></MetricDomain>
  </>,
  cpu:<>
   <MetricDomain title="CPU" meta={<span>{data.host.cpu.logicalCores}개 논리 코어 = 100%</span>}><dl className="resource-metrics">
     <MetricRow label="CPU 사용률" value={data.host.cpu.usagePercent===null?'측정 불가 · 표본 준비 중':percent(data.host.cpu.usagePercent)}><CpuReadout user={data.host.cpu.userPercent} system={data.host.cpu.systemPercent}/><StackedPercentGraph history={history} kind="cpu" height={64}/><small>최근 6분 · 유저(사용자 프로세스) + 시스템(커널) = 전체 사용률 · {data.host.cpu.logicalCores}개 코어를 합쳐 100% 기준</small></MetricRow>
     <MetricRow label="CPU 부하 평균" value={data.host.cpu.loadAverage.map(value=>numbers.format(value)).join(' / ')}><small>1분 / 5분 / 15분 · 사용률(%)이 아닌 실행 대기 부하</small></MetricRow>
   </dl></MetricDomain>
   {processes('cpu')}
  </>,
  memory:<>
   <MetricDomain title="메모리" meta={<span>전체 {bytes(data.host.memory.totalBytes)}</span>}><dl className="resource-metrics">
     <div className="resource-metric-row"><dt>호스트 메모리 구성</dt><dd><StackedPercentGraph history={history} kind="memory" height={96}/><MemoryUsageBar memory={data.host.memory}/><small>macOS 메모리 압력: <span className="resource-memory-pressure" data-pressure={!stale?data.host.memoryPressure??'unknown':'unknown'}>{memoryPressureLabel(data.host.memoryPressure,!stale)}</span> · 커널의 실제 녹색/노란색/빨간색 상태이며 사용량이나 캐시 비율로 추정하지 않습니다. Docker 실행 예산과 독립적으로 측정합니다. 그래프는 최근 6분의 전체 메모리 구성입니다.</small></dd></div>
   </dl></MetricDomain>
   <SystemMemoryControls/>
   {processes('memory')}
  </>,
  disk:<>
   <MetricDomain title="디스크"><dl className="resource-metrics">
     <MetricRow label="홈 데이터 파일시스템" value={data.host.disk?.availableImportantBytes!=null?bytes(data.host.disk.availableImportantBytes)+' 가용 추정 (회수 포함)':'가용 추정 측정 불가'}>{data.host.disk?<><div className="metric-ring-row"><UsageRing size={72} label="APFS 회수 가능 공간을 반영한 디스크 사용 추정" percent={data.host.disk.availableImportantBytes!=null&&data.host.disk.totalBytes>0?(data.host.disk.totalBytes-data.host.disk.availableImportantBytes)/data.host.disk.totalBytes*100:undefined}/><span className="resource-breakdown"><span>전체 {bytes(data.host.disk.totalBytes)}</span><span>즉시 여유 {bytes(data.host.disk.availableBytes)}</span><span>추가 회수 가능 추정 {data.host.disk.availableImportantBytes!=null?bytes(data.host.disk.availableImportantBytes-data.host.disk.availableBytes):'측정 불가'}</span></span></div><small>가용 추정은 macOS Foundation의 중요 작업용 가용량이며 APFS 회수 가능 공간을 포함합니다. 즉시 여유는 statfs 기준입니다. 두 값의 차이는 추가 회수 가능 추정으로, 즉시 확보나 정리 성공을 보장하지 않습니다. 위젯의 사용 추정은 이 회수 포함 가용량을 반영하며 이를 측정하지 못하면 즉시 여유 비율로 대신하지 않습니다. RAM 캐시 비우기는 APFS 디스크 정리가 아니며 Docker VM 데이터 디스크 여유와도 별개입니다.</small></>:<small>파일시스템 측정값을 받지 못했습니다. Docker 디스크 값으로 대신하지 않습니다.</small>}</MetricRow>
   </dl></MetricDomain>
   {processes('disk')}
  </>,
  network:<>
   <MetricDomain title="네트워크"><dl className="resource-metrics">
     <div className="resource-metric-row"><dt>네트워크 수신 / 송신</dt><dd>{data.host.network?<span className="metric-readout"><span data-direction="rx">수신 <b>{bytes(data.host.network.receivedBytesPerSecond)}/s</b></span><span data-direction="tx">송신 <b>{bytes(data.host.network.sentBytesPerSecond)}/s</b></span></span>:<strong>측정 불가</strong>}<NetworkGraph history={history} height={96}/><small>최근 6분 · 위는 수신, 아래는 송신. 활성 물리 en* 인터페이스의 실제 바이트 카운터 변화량{data.host.network?' · '+data.host.network.interfaceCount+'개 인터페이스':''}. 루프백·VM·VPN을 합산하지 않습니다. 첫 표본·카운터 초기화·인터페이스 변경 시 유효한 다음 표본까지 측정 불가입니다.</small></dd></div>
     <MetricRow label="호스트 공인 IP" value={<bdi className="resource-public-ip">{data.host.publicIp??'확인 불가'}</bdi>}><small>{data.host.publicIp===null?'공인 IP를 확인하지 못했습니다.':stale?'마지막 표본의 주소이며 현재 주소가 아닐 수 있습니다.':'호스트의 외부 연결에서 확인한 주소입니다.'} 확인하지 못한 주소는 로컬 IP로 대신 표시하지 않습니다.</small></MetricRow>
   </dl></MetricDomain>
   {processes('network')}
  </>,
  sensors:<>
   <MetricDomain title={"센서 · GPU · "+acceleratorHeading(data.host.accelerators)}><dl className="resource-metrics">
     <MetricRow label="GPU 사용률" value={data.host.gpu?percent(data.host.gpu.usagePercent):'측정 불가'}><PercentGraph history={history} series="gpu" label="호스트 GPU 사용률" height={64}/><small>최근 6분 · 실제 호스트 GPU 센서 사용률입니다. 센서가 없으면 CPU 값이나 0으로 대신하지 않습니다.</small></MetricRow>
     {data.host.accelerators?.length?data.host.accelerators.map((item,index)=><MetricRow key={index} label={acceleratorLabel(item)} value={acceleratorReadout(item)+(item.state?' · '+acceleratorStateLabel[item.state]:'')}>{index===0&&item.source!=='presence'&&item.source!=='power-state'&&(item.usagePercent!==null&&item.powerWatts===null?<PercentGraph history={history} series="npuUsage" label={acceleratorLabel(item)+' 사용률'} height={48}/>:<WattsGraph history={history} label={acceleratorLabel(item)+' 전력'} height={48}/>)}<small>{acceleratorDetail(item)}{item.kind==='ane'?'. 에너지 카운터의 5초 간격 변화량이며, Apple은 ANE 사용률(%)을 공개하지 않습니다.':''}</small></MetricRow>)
      :<MetricRow label={acceleratorHeading(data.host.accelerators)} value={acceleratorMissing(data.host.accelerators,true)!}><small>NPU가 없거나 센서가 정보를 제공하지 않으면 다른 값으로 대신하지 않습니다.</small></MetricRow>}
     <MetricRow label="시스템 센서 전력" value={data.host.power?metricWatts(data.host.power.totalWatts):'측정 불가'}><small>실제 SMC 시스템 전력 센서(PSTR)의 합계입니다. CPU·GPU 분해값은 제공되지 않습니다(Neural Engine 전력은 위 행). 벽 콘센트 소비전력이 아니며, 센서를 읽지 못하면 추정하지 않습니다.</small></MetricRow>
   </dl></MetricDomain>
  </>,
  compute:<>
   <section className="resource-domain" aria-labelledby="resource-compute-heading">
    <header className="resource-domain-heading"><h2 id="resource-compute-heading">Docker VM · 실행 예산</h2><span className={'resource-freshness'+(!computeFresh?' is-stale':'')}>{!metric?'표본 없음':computeFresh?'최신 표본':'오래된 표본'}</span></header>
    <p className="resource-domain-note">macOS 메모리와 별도 범위입니다. 예약은 실행을 위한 한도이며 실제 메모리 사용량(RSS)이 아닙니다.</p>
    {!compute?<p className="resource-notice">실행 예산을 조회하지 못했습니다. 호스트 메모리에서 Docker 값을 추정하지 않습니다.</p>:<>
     {metric?<>
      <div className="resource-compute-state"><span>VM 측정 <SampleTime timestamp={metric.sampledAt}/></span><strong className={metric.hostPressure?'resource-pressure':''}>호스트 압력 {metric.hostPressure?'감지됨':'감지 안 됨'}</strong></div>
      {!computeFresh&&<p className="resource-notice">실행 예산 표본이 오래되었거나 갱신을 확인하지 못했습니다. 아래는 마지막 관측값이며 신규 실행 가능 여부를 보장하지 않습니다.</p>}
      {metric.hostPressure&&<p className="resource-notice is-error">표본에서 호스트 메모리 압력이 감지되었습니다. 남은 예산이 있어도 실행이 제한될 수 있습니다.</p>}
      <dl className="resource-metrics">
       <MetricRow label="Docker VM 전체 메모리" value={bytes(metric.dockerMemTotal)}><small>Docker 데몬이 보고한 VM 메모리. macOS 물리 메모리 전체와 다릅니다.</small></MetricRow>
       <MetricRow label="관리 외 컨테이너 RSS" value={bytes(metric.unmanagedRss)}><small>예산 관리 대상이 아닌 실행 컨테이너의 관측 RSS. macOS 앱이나 VM 전체 RSS가 아닙니다.</small></MetricRow>
       <MetricRow label="관리 대상 실행 용량" value={bytes(metric.capacityBytes)}><small>VM 전체에서 안전 여유와 관리 외 RSS를 이미 반영한 예약 가능 용량입니다.</small></MetricRow>
       <MetricRow label="유지 중인 예약" value={bytes(compute.reservedBytes)}><small>desktop·sandbox의 held 예약 합계. 실제 사용 RSS 또는 실행 중 작업 수가 아닙니다.</small></MetricRow>
       <MetricRow label="추가 예약 가능 예산" value={remaining===null?'측정 불가':bytes(remaining)}><small>관리 대상 실행 용량 − 유지 중인 예약 (최소 0). 관리 외 RSS를 다시 빼지 않습니다.{compute.reservedBytes>metric.capacityBytes?' 현재 예약이 관측 실행 용량을 초과했습니다.':''}</small></MetricRow>
      </dl>
     </>:<><p className="resource-notice">Docker VM 표본이 없습니다. 전체 메모리·관리 외 RSS·남은 예산·호스트 압력은 확인할 수 없습니다.</p><dl className="resource-metrics"><MetricRow label="유지 중인 예약" value={bytes(compute.reservedBytes)}><small>held 예약 합계만 조회되었습니다. 실제 RSS는 아닙니다.</small></MetricRow></dl></>}
    </>}
   </section>
  </>,
 }:null;
 const refreshControls=<div className="resource-controls"><button type="button" className="secondary" aria-pressed={paused} onClick={()=>{setHeld({data:query.data,error:query.error,history:liveHistory});setPaused(value=>!value);}} disabled={!visible}>{paused?'화면 자동 갱신 재개':'화면 자동 갱신 일시정지'}</button><button type="button" className="secondary" disabled={!visible||!authorized||query.isFetching} onClick={()=>{void query.refetch().then(result=>setHeld({data:result.data,error:result.error,history:liveHistory}));}}><DesktopIcon name="refresh" size={16}/>{query.isFetching?'확인 중…':'새로고침'}</button></div>;
 const body=<div className={'resource-monitor'+(embedded?' is-embedded':'')}>
  {embedded&&refreshControls}
  <div className="resource-sampling" role="status"><span className={'resource-freshness'+(stale?' is-stale':'')}>{!data?'표본 대기':stale?'오래된 표본':'최신 표본'}</span><span>{!authorized?'인증 만료 · 갱신 중지':paused?'이 화면만 일시정지 · 데스크톱은 계속 갱신':!documentVisible?'문서가 보이면 갱신':'데스크톱과 공유 · 5초마다 갱신'}</span>{data&&<span>호스트 측정 <SampleTime timestamp={data.sampledAt}/></span>}</div>
  <p className="resource-intro">macOS 호스트와 Docker VM의 측정 범위는 다릅니다. 리소스 조회는 컴퓨터·모델·마이크를 시작하지 않습니다. 메모리 정리 작업은 메모리 탭의 관리 영역에서 직접 확인한 경우에만 실행합니다.</p>
  {error&&<div className="resource-notice is-error" role="alert"><strong>메트릭을 새로 불러오지 못했습니다.</strong><p>{error.message}</p><p>{data?'아래는 마지막으로 받은 표본입니다. 현재 상태가 아닐 수 있습니다.':'아직 표시할 측정값이 없습니다.'} {authorized?'새로고침으로 다시 확인하세요.':'다시 로그인하세요.'}</p></div>}
  {!data&&!error&&<p className="resource-empty" role="status">{query.isFetching?'실제 시스템 메트릭을 불러오는 중…':paused?'이 화면의 자동 갱신이 일시정지되었습니다. 새로고침하거나 자동 갱신을 재개하세요.':'실제 시스템 메트릭 표본을 기다립니다.'}</p>}
  {panels&&data&&<>
   {stale&&!error&&<p className="resource-notice" role="status">호스트 표본이 15초보다 오래되었거나 서버 측정 시각을 확인할 수 없습니다. 현재 수치로 간주하지 마세요. 연결을 확인한 뒤 새로고침하세요.</p>}
   {data.issues.length>0&&<div className="resource-notice" role="status"><strong>일부 측정 불가</strong><ul>{data.issues.map(issue=><li key={issue}>{metricIssueLabels[issue]}</li>)}</ul><p>읽지 못한 센서는 0이나 다른 범위의 값으로 대신하지 않습니다.</p></div>}
   <div className="resource-process-tabs resource-category-tabs" role="tablist" aria-label="리소스 분류">
    {metricTabs.map((entry,index)=>{const issues=metricTabIssues(entry,data.issues);return <button key={entry.key} id={id+'-tab-'+entry.key} type="button" role="tab" aria-selected={tab===entry.key} aria-controls={id+'-panel-'+entry.key} tabIndex={tab===entry.key?0:-1} onClick={()=>selectTab(entry.key)} onKeyDown={event=>{
     const next=tabKeyTarget(event.key,index,metricTabs.length);
     if(next===null)return;
     event.preventDefault();selectTab(metricTabs[next]!.key);
     event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    }}>{entry.label}{issues.length>0&&<><span className="resource-tab-issue" aria-hidden="true">!</span><span className="resource-sr-only"> · 일부 측정 불가</span></>}</button>;})}
   </div>
   {metricTabs.map(entry=><div key={entry.key} id={id+'-panel-'+entry.key} role="tabpanel" aria-labelledby={id+'-tab-'+entry.key} tabIndex={0} hidden={tab!==entry.key} className="resource-panel">{visited.has(entry.key)&&panels[entry.key]}</div>)}
   <p className="resource-footnote">최신 표본 표시는 해당 측정 시각이 15초 이내이고 최근 조회가 성공했음을 뜻합니다. 서로 다른 범위의 값은 합산하지 않습니다.</p>
  </>}
 </div>;
 return embedded?body:<Shell title="리소스 모니터" actions={refreshControls}>{body}</Shell>;
}
