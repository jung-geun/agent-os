import {useEffect,useId,useMemo,useRef,useState,type ReactNode} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {TaskNetwork,TaskProcess,TaskProcessDetail,TaskProcessList,TaskResources} from '@agent-os/contracts/task-manager';
import {api} from './api.ts';
import {useSystemMetrics} from './system-metrics-query.tsx';
import {ResourceMonitorView} from './system-metrics.tsx';
import {CollectorPanel,TaskManagerHistory} from './task-manager-prometheus.tsx';
import {pendingMetricTab} from './system-metrics-tabs.ts';
import {memoryPressureLabel,metricSampleFresh} from './system-metrics-state.ts';
import {NetworkGraph,PercentGraph,StackedPercentGraph,WattsGraph} from './metric-charts.tsx';
import {acceleratorDetail,acceleratorHeading,acceleratorLabel,acceleratorMissing,acceleratorPeakUsage,acceleratorReadout,acceleratorStateLabel,acceleratorTotalWatts,acceleratorWatts} from './accelerator-state.ts';
import type {MetricPoint} from './metric-history.ts';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {EventsDialog,LaunchDialog,SignalDialog} from './task-manager-dialogs.tsx';
import {NetworkConnections} from './task-manager-network.tsx';
import {appendProcessHistory,appendRates,compareProcesses,filterProcesses,formatBytes,formatCpuTime,formatNumber,formatPercent,formatRate,formatTime,processScopes,processTree,stateLabel,taskTabs,type ProcessSample,type ProcessScope,type RateSample,type SortState,type TaskTab} from './task-manager-model.ts';
import {MacButton,MacEmptyState,MacGroup,MacGroupItem,MacIconButton,MacSearchField,MacSegmented,MacSourceList,MacTable,MacValueRow,MacWindow,type MacColumn,type MacSourceGroup} from './mac-app/index.ts';
import './task-manager.css';
import './usage-stats.css';

/*
 * 작업 관리자 (replaces 리소스 모니터 under the same app id and /system/metrics path): a kit window (mac-app/) — the sidebar lists the
 * views, the toolbar holds stop/signal, info, launch, history, pause and search, the process table (list or tree) sits in the content with
 * the process inspector at the right, and per-tab summary graphs below. 모니터 embeds the former resource monitor (memory cleanup, Docker VM budget, sensors, public IP)
 * and the background collector's state; 기록 charts Prometheus (task-manager-prometheus.tsx) or, without it, the built-in recorded history.
 */
const tabRequestEvent='agent-os:resource-monitor-tab';
type Column={key:string;label:string;text?:boolean;fill?:boolean;render:(row:TaskProcess)=>ReactNode};
const col={
 pid:{key:'pid',label:'PID',render:row=>row.pid},
 user:{key:'user',label:'사용자',text:true,render:row=>row.user??'—'},
 cpu:{key:'cpu',label:'% CPU',render:row=>formatPercent(row.cpuPercent)},
 cpuTime:{key:'cpuTime',label:'CPU 시간',render:row=>formatCpuTime(row.cpuTimeSeconds)},
 threads:{key:'threads',label:'스레드',render:row=>formatNumber(row.threads)},
 rss:{key:'rss',label:'메모리',render:row=>formatBytes(row.rssBytes)},
 state:{key:'state',label:'상태',text:true,render:row=>stateLabel(row.state)},
 started:{key:'started',label:'시작',text:true,render:row=>formatTime(row.startedAt)},
 ppid:{key:'ppid',label:'부모 PID',render:row=>row.ppid},
 read:{key:'read',label:'읽기/s',render:row=>formatRate(row.disk?.readBytesPerSecond)},
 write:{key:'write',label:'쓰기/s',render:row=>formatRate(row.disk?.writtenBytesPerSecond)},
 rx:{key:'rx',label:'수신/s',render:row=>formatRate(row.network?.receivedBytesPerSecond)},
 tx:{key:'tx',label:'송신/s',render:row=>formatRate(row.network?.sentBytesPerSecond)},
 command:{key:'command',label:'명령줄',text:true,fill:true,render:row=><span className="tm-command" title={row.command}>{row.command}</span>},
} satisfies Record<string,Column>;
const tabColumns:Record<'cpu'|'memory'|'disk'|'network',Column[]>={
 cpu:[col.cpu,col.cpuTime,col.threads,col.pid,col.user,col.state,col.started,col.ppid,col.command],
 memory:[col.rss,col.threads,col.pid,col.user,col.state,col.ppid,col.command],
 disk:[col.read,col.write,col.pid,col.user,col.state,col.command],
 network:[col.rx,col.tx,col.pid,col.user,col.state,col.command],
};
const defaultSort:Record<'cpu'|'memory'|'disk'|'network',string>={cpu:'cpu',memory:'rss',disk:'read',network:'rx'};

function useDocumentVisible(){
 const [visible,setVisible]=useState(()=>typeof document==='undefined'||document.visibilityState!=='hidden');
 useEffect(()=>{const update=()=>setVisible(document.visibilityState!=='hidden');document.addEventListener('visibilitychange',update);return()=>document.removeEventListener('visibilitychange',update);},[]);
 return visible;
}
function useTaskQuery<T>(key:string,path:string,interval:number,enabled:boolean){
 return useQuery({queryKey:['task-manager',key],queryFn:()=>api<T>(path),enabled,refetchInterval:enabled?interval:false,refetchIntervalInBackground:false,refetchOnWindowFocus:false});
}

/** A small line chart of recent samples; nulls break the line. */
export function Sparkline({values,max,label,height=36,tone='cpu'}:{values:readonly (number|null)[];max?:number;label:string;height?:number;tone?:string}){
 const width=200,peak=max??Math.max(1,...values.map(value=>value??0));
 const points=values.map((value,index)=>value===null?null:[values.length<2?width:index/(values.length-1)*width,height-2-Math.min(1,value/peak)*(height-4)] as const);
 const runs:string[]=[];let current:string[]=[];
 for(const point of points){if(!point){if(current.length)runs.push(current.join(' '));current=[];}else current.push(point[0].toFixed(1)+','+point[1].toFixed(1));}
 if(current.length)runs.push(current.join(' '));
 return <svg className="tm-spark" data-tone={tone} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={label} height={height}>
  <line x1="0" x2={width} y1={height-1} y2={height-1} className="tm-spark-base"/>
  {runs.map((run,index)=>run.includes(' ')?<polyline key={index} points={run}/>:<circle key={index} cx={run.split(',')[0]} cy={run.split(',')[1]} r="1.5"/>)}
 </svg>;
}

interface ProcessEntry{row:TaskProcess;depth:number;hasChildren:boolean}

function ProcessTable({rows,columns,sort,onSort,tree,selected,onSelect,onOpen,collapsed,onToggle}:{rows:TaskProcess[];columns:Column[];sort:SortState;onSort:(key:string)=>void;tree:boolean;selected:number|null;onSelect:(pid:number)=>void;onOpen:(pid:number)=>void;collapsed:ReadonlySet<number>;onToggle:(pid:number)=>void}){
 const [limit,setLimit]=useState(300);
 const ordered=useMemo<ProcessEntry[]>(()=>tree?processTree(rows,sort,collapsed):[...rows].sort(compareProcesses(sort)).map(row=>({row,depth:0,hasChildren:false})),[rows,sort,tree,collapsed]);
 const all=useMemo<MacColumn<ProcessEntry>[]>(()=>[
  {key:'name',label:'프로세스 이름',sortable:true,nowrap:true,className:'tm-name',render:({row,depth,hasChildren})=><span className="tm-name-cell" style={{paddingInlineStart:depth*14}}>
   {tree&&(hasChildren?<button type="button" className="tm-disclosure mac-bare" aria-expanded={!collapsed.has(row.pid)} aria-label={(collapsed.has(row.pid)?'펼치기: ':'접기: ')+row.name} onClick={event=>{event.stopPropagation();onToggle(row.pid);}}>{collapsed.has(row.pid)?'▸':'▾'}</button>:<span className="tm-disclosure-space" aria-hidden="true"/>)}
   <span className="tm-process-name">{row.name}</span>
   {row.agentos&&<span className="tm-badge" data-kind="agentos">AgentOS</span>}
   {row.protection.level!=='ok'&&<span className="tm-badge" data-kind={row.protection.level} title={row.protection.reasons.join('\n')}>{row.protection.level==='deny'?'보호':'주의'}</span>}
  </span>},
  ...columns.map((column):MacColumn<ProcessEntry>=>({key:column.key,label:column.label,sortable:true,align:column.text?undefined:'end',nowrap:!column.fill,className:column.fill?'tm-fill':undefined,render:entry=>column.render(entry.row)})),
 ],[columns,tree,collapsed,onToggle]);
 return <>
  <MacTable caption="프로세스 표" className="tm-process-table" columns={all} rows={ordered.slice(0,limit)} rowKey={entry=>String(entry.row.pid)} selected={selected===null?null:String(selected)}
   onSelect={(_key,entry)=>onSelect(entry.row.pid)} onOpen={entry=>onOpen(entry.row.pid)} sort={sort} onSortChange={onSort}
   empty={<MacEmptyState icon="list" title="표시할 프로세스가 없습니다">검색어나 범위를 바꿔 보세요.</MacEmptyState>}/>
  {ordered.length>limit&&<MacButton role="secondary" small className="tm-more" onClick={()=>setLimit(value=>value+300)}>{Math.min(300,ordered.length-limit)}개 더 보기 ({ordered.length-limit}개 남음)</MacButton>}
 </>;
}

function Inspector({pid,list,history,enabled,onClose,onSignal}:{pid:number;list:TaskProcess|undefined;history:ProcessSample[];enabled:boolean;onClose:()=>void;onSignal:(row:TaskProcess)=>void}){
 const detail=useQuery({queryKey:['task-manager','process',pid],queryFn:()=>api<TaskProcessDetail>('/api/system/task-manager/processes/'+pid),enabled,refetchInterval:enabled?4000:false,refetchOnWindowFocus:false,retry:false});
 const row:TaskProcess|undefined=detail.data??list,heading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{heading.current?.focus();},[pid]);
 return <div className="tm-inspector">
  <header><h2 ref={heading} tabIndex={-1}>{row?.name??'PID '+pid}</h2><MacButton role="secondary" small onClick={onClose}>닫기</MacButton></header>
  {detail.error&&!list&&<p className="tm-error" role="alert">{detail.error.message}</p>}
  {detail.error&&list&&<p className="tm-notice" role="status">상세 정보를 다시 읽지 못했습니다: {detail.error.message}</p>}
  {row&&<>
   <MacGroup title="정보">
    <MacValueRow label="PID">{row.pid}</MacValueRow><MacValueRow label="부모">{row.ppid}{detail.data?.parentName?' · '+detail.data.parentName:''}</MacValueRow>
    <MacValueRow label="사용자">{row.user??'—'}{row.uid!==null?' (UID '+row.uid+')':''}</MacValueRow><MacValueRow label="상태">{stateLabel(row.state)} <small>{row.state}</small></MacValueRow>
    <MacValueRow label="시작">{formatTime(row.startedAt)}</MacValueRow><MacValueRow label="CPU">{formatPercent(row.cpuPercent)} · {formatCpuTime(row.cpuTimeSeconds)}</MacValueRow>
    <MacValueRow label="메모리">{formatBytes(row.rssBytes)}</MacValueRow><MacValueRow label="스레드">{formatNumber(row.threads)}</MacValueRow>
    <MacValueRow label="열린 파일">{detail.data?formatNumber(detail.data.openFiles):'…'}</MacValueRow><MacValueRow label="하위 프로세스">{detail.data?detail.data.children:'…'}</MacValueRow>
   </MacGroup>
   <div className="tm-inspector-graphs">
    <figure><figcaption>CPU {formatPercent(row.cpuPercent)}</figcaption><Sparkline values={history.map(sample=>sample.cpu)} label={row.name+' CPU 추이'} max={Math.max(100,...history.map(sample=>sample.cpu??0))}/></figure>
    <figure><figcaption>메모리 {formatBytes(row.rssBytes)}</figcaption><Sparkline values={history.map(sample=>sample.rss)} label={row.name+' 메모리 추이'} tone="memory"/></figure>
   </div>
   <h3>명령줄</h3>
   <pre className="tm-output tm-commandline" tabIndex={0} aria-label="전체 명령줄">{detail.data?.commandFull??row.command}</pre>
   <small className="tm-help">비밀값처럼 보이는 부분은 가려서 보여 줍니다. 환경 변수는 읽지 않습니다.</small>
   <h3>포트·소켓 {detail.data?<small>{detail.data.sockets.length}개</small>:null}</h3>
   {detail.data&&(detail.data.sockets.length?<ul className="tm-sockets">{detail.data.sockets.slice(0,60).map((socket,index)=><li key={index}><code>{socket.protocol.toUpperCase()}</code> <span className="tm-mono">{socket.localAddress}:{socket.localPort??'*'}</span>{socket.remoteAddress&&<> → <span className="tm-mono">{socket.remoteAddress}:{socket.remotePort??'*'}</span></>} <small>{socket.state??(socket.listening?'바인드':'')}</small></li>)}</ul>:<p className="tm-muted">열린 네트워크 소켓이 없거나 읽을 권한이 없습니다.</p>)}
   {row.protection.level!=='ok'&&<div className="tm-protection" data-level={row.protection.level}><strong>{row.protection.level==='deny'?'보호됨':'주의'}</strong><ul>{row.protection.reasons.map(reason=><li key={reason}>{reason}</li>)}</ul></div>}
   <div className="tm-dialog-actions"><MacButton role="destructive" onClick={()=>onSignal(row)} disabled={row.protection.level==='deny'}>신호 보내기…</MacButton></div>
  </>}
 </div>;
}

const gpuColumns:MacColumn<TaskResources['gpus'][number]>[]=[
 {key:'name',label:'이름',render:gpu=>gpu.name},{key:'usage',label:'사용률',align:'end',render:gpu=>formatPercent(gpu.usagePercent)},{key:'used',label:'사용 중 메모리',align:'end',render:gpu=>formatBytes(gpu.memoryUsedBytes)},
 {key:'total',label:'전체 메모리',align:'end',render:gpu=>gpu.memoryTotalBytes===null?'—':formatBytes(gpu.memoryTotalBytes)},{key:'source',label:'출처',render:gpu=>gpu.source},
];
const interfaceColumns:MacColumn<TaskResources['interfaces'][number]>[]=[
 {key:'name',label:'이름',nowrap:true,render:item=><>{item.name}{!item.up&&<small> · 꺼짐</small>}</>},
 {key:'addresses',label:'주소',className:'tm-fill',render:item=><span className="tm-command" title={item.addresses.join(', ')}>{item.addresses.slice(0,3).join(', ')||'—'}</span>},
 {key:'rx',label:'수신/s',align:'end',nowrap:true,render:item=>formatRate(item.receivedBytesPerSecond)},{key:'tx',label:'송신/s',align:'end',nowrap:true,render:item=>formatRate(item.sentBytesPerSecond)},
 {key:'rxTotal',label:'누적 수신',align:'end',nowrap:true,render:item=>formatBytes(item.receivedBytes)},{key:'txTotal',label:'누적 송신',align:'end',nowrap:true,render:item=>formatBytes(item.sentBytes)},
];

function Summary({tab,resources,diskRates,netRates}:{tab:TaskTab;resources:TaskResources|undefined;diskRates:RateSample[];netRates:RateSample[]}){
 const {query,history,now}=useSystemMetrics(),data=query.data?.snapshot;
 const fresh=!!data&&metricSampleFresh(data.sampledAt,data.reportedAt,query.data?.requestedAt??now,now);
 const host=data?.host;
 if(tab==='cpu')return <section className="tm-summary" aria-label="CPU 요약">
  <MacGroup title="CPU 부하"><MacGroupItem><StackedPercentGraph history={history} kind="cpu" height={72}/><div className="tm-legend"><span data-tone="user">사용자 {formatPercent(host?.cpu.userPercent)}</span><span data-tone="system">시스템 {formatPercent(host?.cpu.systemPercent)}</span><span>유휴 {host?.cpu.usagePercent!=null?formatPercent(100-host.cpu.usagePercent):'—'}</span></div></MacGroupItem></MacGroup>
  <MacGroup title={<>코어별 <small>{resources?.cpu.model??''}</small></>}><MacGroupItem>
   <div className="tm-cores">{(resources?.cpu.cores??[]).map((core,index)=>{const total=core.userPercent===null||core.systemPercent===null?null:core.userPercent+core.systemPercent;return <div key={index} className="tm-core" title={'코어 '+(index+1)+' · '+formatPercent(total)}><span style={{blockSize:(total??0)+'%'}} data-known={total!==null}/><small>{index+1}</small></div>;})}</div>
   <div className="tm-legend"><span>부하 평균 {host?host.cpu.loadAverage.map(value=>formatNumber(value)).join(' / '):'—'}</span><span>{host?.cpu.logicalCores??'—'}개 논리 코어 · 프로세스 % CPU는 코어 1개 = 100%</span></div></MacGroupItem></MacGroup>
 </section>;
 if(tab==='memory'){
  const breakdown=host?.memory.breakdown;
  return <section className="tm-summary" aria-label="메모리 요약">
   <MacGroup title={<>메모리 압력 <span className="tm-pressure" data-pressure={fresh?host?.memoryPressure??'unknown':'unknown'}>{memoryPressureLabel(host?.memoryPressure,fresh)}</span></>}><MacGroupItem><StackedPercentGraph history={history} kind="memory" height={72}/></MacGroupItem></MacGroup>
   <MacGroup title="구성" footer="메모리 정리(캐시 비우기)는 모니터 탭의 메모리 항목에 있습니다.">
    <MacValueRow label="물리 메모리">{formatBytes(resources?.memory.totalBytes??host?.memory.totalBytes)}</MacValueRow>
    <MacValueRow label="사용">{formatBytes(breakdown?.usedBytes)}</MacValueRow><MacValueRow label="와이어드">{formatBytes(breakdown?.wiredBytes)}</MacValueRow>
    <MacValueRow label="압축">{formatBytes(breakdown?.compressedBytes)}</MacValueRow><MacValueRow label="캐시된 파일">{formatBytes(breakdown?.cachedBytes)}</MacValueRow>
    <MacValueRow label="스왑 사용">{resources?.memory.swap?formatBytes(resources.memory.swap.usedBytes)+' / '+formatBytes(resources.memory.swap.totalBytes):'—'}</MacValueRow>
    {!!resources?.memory.details.length&&<MacGroupItem><details className="tm-details"><summary>커널 세부 값</summary>{resources.memory.details.map(item=><MacValueRow key={item.label} label={item.label}>{formatBytes(item.bytes)}</MacValueRow>)}</details></MacGroupItem>}
   </MacGroup>
  </section>;
 }
 if(tab==='gpu')return <section className="tm-summary tm-summary-wide" aria-label="GPU">
  <MacGroup title={<>GPU 사용률 {host?.gpu?formatPercent(host.gpu.usagePercent):''}</>}><MacGroupItem><PercentGraph history={history} series="gpu" label="GPU 사용률 추이" height={96}/></MacGroupItem></MacGroup>
  <AcceleratorGroup host={host} history={history} sampled={!!host}/>
  <MacGroup title="장치" footer={<>{resources?.gpuNote&&<span className="tm-help">{resources.gpuNote}</span>}<span className="tm-help">프로세스별 GPU 사용량은 운영체제가 공개 인터페이스로 제공하지 않아 표시하지 않습니다.</span></>}>
   {resources?.gpus.length?<MacTable caption="GPU 장치 표" columns={gpuColumns} rows={resources.gpus} rowKey={gpu=>gpu.name+gpu.source}/>:<MacGroupItem><p className="tm-muted">{resources?'GPU 정보: 알 수 없음':'불러오는 중…'}</p></MacGroupItem>}
  </MacGroup>
 </section>;
 if(tab==='disk'){
  const io=resources?.diskIo;
  return <section className="tm-summary" aria-label="디스크 요약">
   <MacGroup title="디스크 I/O"><MacGroupItem>
    <Sparkline values={diskRates.map(sample=>sample.values[0]??null)} label="읽기 속도 추이" tone="read" height={44}/><Sparkline values={diskRates.map(sample=>sample.values[1]??null)} label="쓰기 속도 추이" tone="write" height={44}/>
    <div className="tm-legend"><span data-tone="read">읽기 {formatRate(io?.readBytesPerSecond)}</span><span data-tone="write">쓰기 {formatRate(io?.writtenBytesPerSecond)}</span><span>읽기 {formatNumber(io?.readOpsPerSecond)}회/s · 쓰기 {formatNumber(io?.writeOpsPerSecond)}회/s</span></div>
    {!io&&<p className="tm-muted">{resources?'디스크 I/O 카운터를 읽지 못했습니다.':'불러오는 중…'}</p>}</MacGroupItem></MacGroup>
   <MacGroup title="볼륨" footer="사용량 = 전체 − 남은 공간(APFS는 볼륨이 공간을 공유합니다). 프로세스별 디스크 I/O는 위 표의 읽기/쓰기 열입니다.">
    <MacGroupItem>{resources?.volumes.length?<ul className="tm-volumes">{resources.volumes.map(volume=><li key={volume.device+volume.mount}><div><strong title={volume.device}>{volume.mount}</strong><small>{formatBytes(volume.availableBytes)} 남음 / {formatBytes(volume.totalBytes)}</small></div><meter min={0} max={volume.totalBytes} value={volume.totalBytes-volume.availableBytes} aria-label={volume.mount+' 사용량'}/></li>)}</ul>:<p className="tm-muted">{resources?'볼륨 정보를 읽지 못했습니다.':'불러오는 중…'}</p>}</MacGroupItem>
   </MacGroup>
  </section>;
 }
 if(tab==='network'){
  const active=(resources?.interfaces??[]).filter(item=>(item.receivedBytes??0)>0||(item.sentBytes??0)>0||item.addresses.length>0);
  return <section className="tm-summary" aria-label="네트워크 요약">
   <MacGroup title={<>전체 송수신 <small>물리 인터페이스</small></>}><MacGroupItem><NetworkGraph history={history} height={72}/>
    <div className="tm-legend"><span data-tone="rx">수신 {formatRate(host?.network?.receivedBytesPerSecond)}</span><span data-tone="tx">송신 {formatRate(host?.network?.sentBytesPerSecond)}</span><span>모든 인터페이스 합 수신 {formatRate(netRates.at(-1)?.values[0])}</span></div></MacGroupItem></MacGroup>
   <MacGroup title="인터페이스" footer="연결·열린 포트·원격 IP는 연결 탭에서 봅니다.">
    {active.length?<MacTable caption="네트워크 인터페이스 표" columns={interfaceColumns} rows={active} rowKey={item=>item.name}/>:<MacGroupItem><p className="tm-muted">{resources?'인터페이스 정보가 없습니다.':'불러오는 중…'}</p></MacGroupItem>}
   </MacGroup>
  </section>;
 }
 return null;
}

/** Neural Engine / NPU card of the GPU tab: power (and usage when the device reports it) with its 6-minute history. */
function AcceleratorGroup({host,history,sampled}:{host:SystemMetrics['host']|undefined;history:readonly MetricPoint[];sampled:boolean}){
 const accelerators=host?.accelerators,heading=acceleratorHeading(accelerators),missing=acceleratorMissing(accelerators,sampled);
 const watts=acceleratorTotalWatts(accelerators),usage=acceleratorPeakUsage(accelerators),graphed=accelerators?.some(item=>item.source!=='presence'&&item.source!=='power-state');
 return <MacGroup title={<>{heading} {watts!==null?acceleratorWatts(watts):usage!==null?formatPercent(usage):''}</>}
  footer={<span className="tm-help">{accelerators?.some(item=>item.kind==='ane')?'Apple Neural Engine 전력은 IOReport 에너지 카운터(관리자 권한 불필요)의 5초 간격 변화량입니다. Apple은 ANE 사용률(%)을 공개하지 않아 전력과 작동 여부로 표시합니다. 프로세스별 사용량은 알 수 없습니다.':'NPU 사용률은 드라이버가 사용 시간 카운터를 공개할 때만 표시합니다(Intel NPU). 다른 NPU는 존재만 확인합니다.'}</span>}>
  {missing?<MacGroupItem><p className="tm-muted">{missing}</p></MacGroupItem>:<>
   {graphed&&<MacGroupItem>{usage!==null&&watts===null?<PercentGraph history={history} series="npuUsage" label={heading+' 사용률 추이'} height={72}/>:<WattsGraph history={history} label={heading+' 전력 추이'} height={72}/>}</MacGroupItem>}
   {accelerators!.map((item,index)=><MacValueRow key={index} label={acceleratorLabel(item)} description={acceleratorDetail(item)}>{acceleratorReadout(item)}{item.state&&<> · <span className="tm-npu-state" data-state={item.state}>{acceleratorStateLabel[item.state]}</span></>}</MacValueRow>)}
  </>}
 </MacGroup>;
}

export function TaskManagerPage(){
 const id=useId(),cache=useQueryClient(),documentVisible=useDocumentVisible();
 const [tab,setTab]=useState<TaskTab>(()=>pendingMetricTab()?'monitor':'cpu');
 const [visited,setVisited]=useState<ReadonlySet<TaskTab>>(()=>new Set([tab]));
 const [scope,setScope]=useState<ProcessScope>('all'),[search,setSearch]=useState(''),[tree,setTree]=useState(false),[paused,setPaused]=useState(false);
 const [sorts,setSorts]=useState<Record<string,SortState>>({});
 const [selected,setSelected]=useState<number|null>(null),[inspector,setInspector]=useState(false),[collapsed,setCollapsed]=useState<ReadonlySet<number>>(new Set());
 const [signalTarget,setSignalTarget]=useState<TaskProcess|null>(null),[dialog,setDialog]=useState<'launch'|'events'|null>(null),[notice,setNotice]=useState('');
 const [history,setHistory]=useState<ReadonlyMap<string,ProcessSample[]>>(new Map()),[diskRates,setDiskRates]=useState<RateSample[]>([]),[netRates,setNetRates]=useState<RateSample[]>([]);
 const selectTab=(next:TaskTab)=>{setTab(next);setVisited(current=>current.has(next)?current:new Set([...current,next]));};
 // Menu bar deep links (requestMetricTab) open the embedded monitor, which then picks its own tab from the pending request.
 useEffect(()=>{const handle=()=>selectTab('monitor');window.addEventListener(tabRequestEvent,handle);return()=>window.removeEventListener(tabRequestEvent,handle);},[]);
 const processTab=tab==='cpu'||tab==='memory'||tab==='disk'||tab==='network';
 const live=documentVisible&&!paused;
 const processes=useTaskQuery<TaskProcessList>('processes','/api/system/task-manager/processes',2000,live&&(processTab||inspector));
 const resources=useTaskQuery<TaskResources>('resources','/api/system/task-manager/resources',2000,live&&tab!=='monitor'&&tab!=='history'&&tab!=='connections');
 const network=useTaskQuery<TaskNetwork>('network','/api/system/task-manager/network',5000,live&&tab==='connections');
 useEffect(()=>{const data=processes.data;if(data)setHistory(current=>appendProcessHistory(current,data.rows,data.sampledAt));},[processes.data]);
 useEffect(()=>{const data=resources.data;if(!data)return;
  setDiskRates(current=>appendRates(current,{at:data.sampledAt,values:[data.diskIo?.readBytesPerSecond??null,data.diskIo?.writtenBytesPerSecond??null]}));
  const sum=(key:'receivedBytesPerSecond'|'sentBytesPerSecond')=>data.interfaces.some(item=>item[key]!==null)?data.interfaces.reduce((total,item)=>total+(item.name.startsWith('lo')?0:item[key]??0),0):null;
  setNetRates(current=>appendRates(current,{at:data.sampledAt,values:[sum('receivedBytesPerSecond'),sum('sentBytesPerSecond')]}));
 },[resources.data]);
 const rows=processes.data?.rows??[];
 const visible=useMemo(()=>filterProcesses(rows,scope,search),[rows,scope,search]);
 const sortKey=processTab?tab:'cpu',sort=sorts[sortKey]??{key:defaultSort[sortKey as 'cpu'],direction:'descending'};
 const onSort=(key:string)=>setSorts(current=>({...current,[sortKey]:{key,direction:sort.key===key&&sort.direction==='descending'?'ascending':sort.key===key?'descending':key==='name'||key==='user'||key==='command'||key==='pid'||key==='state'||key==='started'||key==='ppid'?'ascending':'descending'}}));
 const selectedRow=selected===null?undefined:rows.find(row=>row.pid===selected);
 const selectPid=(pid:number)=>{setSelected(pid);setInspector(true);setScope('all');setSearch('');if(!processTab)selectTab('cpu');};
 const done=(message:string)=>{setSignalTarget(null);setNotice(message);void cache.invalidateQueries({queryKey:['task-manager']});};
 const searchLabel=tab==='connections'?'연결 검색 (프로세스·주소·포트·상태)':'프로세스 검색 (이름·PID·사용자·명령줄)';
 const dataError=processes.error??(processTab?processes.data?.error?new Error(processes.data.error):null:null);
 const showInspector=processTab&&inspector&&selected!==null;
 const sidebarGroups:MacSourceGroup[]=[{id:'process',title:'프로세스',items:taskTabs.filter(item=>item.group==='process').map(item=>({id:item.key,label:item.label}))},{id:'system',title:'시스템',items:taskTabs.filter(item=>item.group==='other').map(item=>({id:item.key,label:item.label}))}];
 const toolbar=<>
  <MacIconButton icon="quit" label="중지" onClick={()=>selectedRow&&setSignalTarget(selectedRow)} disabled={!selectedRow||selectedRow.protection.level==='deny'} title={selectedRow?selectedRow.protection.level==='deny'?'보호된 프로세스':'선택한 프로세스에 신호 보내기':'먼저 프로세스를 선택하세요'}/>
  <MacIconButton icon="info" label="정보" pressed={inspector&&selected!==null} onClick={()=>setInspector(value=>!value)} disabled={selected===null} title="선택한 프로세스 정보"/>
  <MacIconButton icon="play" label="실행" onClick={()=>setDialog('launch')} title="새 프로세스 실행"/>
  <MacIconButton icon="list" label="기록" onClick={()=>setDialog('events')} title="보낸 신호와 실행 기록"/>
  {(processTab||tab==='connections')&&<MacSearchField id={id+'-search'} label={searchLabel} value={search} onChange={setSearch}/>}
  <MacButton role="secondary" small aria-pressed={paused} onClick={()=>setPaused(value=>!value)}>{paused?'갱신 재개':'갱신 일시정지'}</MacButton>
 </>;
 return <MacWindow title="작업 관리자" toolbar={toolbar} sidebar={<MacSourceList label="작업 관리자 보기" groups={sidebarGroups} selected={tab} onSelect={key=>selectTab(key as TaskTab)} tabs={{id:key=>id+'-tab-'+key,panel:()=>id+'-panel'}}/>} sidebarLabel="작업 관리자 보기" foldInspector
  inspector={showInspector?<Inspector pid={selected} list={selectedRow} history={selectedRow?history.get(selectedRow.pid+':'+selectedRow.startIdentity)??[]:[]} enabled={live} onClose={()=>setInspector(false)} onSignal={setSignalTarget}/>:undefined} inspectorLabel="프로세스 정보">
  <div className="tm" data-tab={tab}>
   {notice&&<p className="tm-notice" role="status">{notice} <button type="button" className="tm-link" onClick={()=>setNotice('')}>닫기</button></p>}
   <div id={id+'-panel'} role="tabpanel" aria-labelledby={id+'-tab-'+tab} className="tm-panel">
    {processTab&&<>
     <div className="tm-filters">
      <MacSegmented label="프로세스 범위" value={scope} onChange={setScope} options={processScopes.map(item=>({value:item.key,label:item.label}))}/>
      <MacSegmented label="표 보기" value={tree?'tree':'list'} onChange={value=>setTree(value==='tree')} options={[{value:'list',label:'목록'},{value:'tree',label:'트리'}]}/>
      <span className="tm-count" role="status">{processes.data?`${visible.length}개 표시 · 전체 ${rows.length}개 · ${processes.data.source} · ${formatTime(processes.data.sampledAt,false)}`:processes.isFetching?'불러오는 중…':'대기'}{paused?' · 일시정지':''}</span>
     </div>
     {dataError&&<p className="tm-error" role="alert">프로세스 목록을 불러오지 못했습니다: {dataError.message}</p>}
     {processes.data?.source==='host-sensors'&&<p className="tm-notice" role="status">ps를 실행할 수 없어 센서 표본으로 대신 표시합니다. 부모 PID·상태·명령줄은 알 수 없습니다.</p>}
     <ProcessTable rows={visible} columns={tabColumns[tab]} sort={sort} onSort={onSort} tree={tree} selected={selected} onSelect={setSelected} onOpen={pid=>{setSelected(pid);setInspector(true);}} collapsed={collapsed} onToggle={pid=>setCollapsed(current=>{const next=new Set(current);if(next.has(pid))next.delete(pid);else next.add(pid);return next;})}/>
     <Summary tab={tab} resources={resources.data} diskRates={diskRates} netRates={netRates}/>
    </>}
    {tab==='gpu'&&<Summary tab="gpu" resources={resources.data} diskRates={diskRates} netRates={netRates}/>}
    {tab==='connections'&&<NetworkConnections data={network.data} error={network.error} search={search} onSelectPid={selectPid}/>}
    {visited.has('monitor')&&<div hidden={tab!=='monitor'}><ResourceMonitorView embedded/><div className="tmp-monitor"><CollectorPanel/></div></div>}
    {visited.has('history')&&<div hidden={tab!=='history'}><TaskManagerHistory/></div>}
   </div>
   {signalTarget&&<SignalDialog process={signalTarget} onClose={()=>setSignalTarget(null)} onDone={done}/>}
   {dialog==='launch'&&<LaunchDialog onClose={()=>setDialog(null)} onSelectPid={selectPid}/>}
   {dialog==='events'&&<EventsDialog onClose={()=>setDialog(null)}/>}
  </div>
 </MacWindow>;
}
