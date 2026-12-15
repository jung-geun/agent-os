import {useEffect,useId,useMemo,useRef,useState,type ReactNode} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import type {TaskNetwork,TaskProcess,TaskProcessDetail,TaskProcessList,TaskResources} from '@agent-os/contracts/task-manager';
import {api} from './api.ts';
import {Shell} from './shell.tsx';
import {useSystemMetrics} from './system-metrics-query.tsx';
import {ResourceMonitorView} from './system-metrics.tsx';
import {MetricsHistory} from './metrics-history.tsx';
import {pendingMetricTab} from './system-metrics-tabs.ts';
import {memoryPressureLabel,metricSampleFresh} from './system-metrics-state.ts';
import {NetworkGraph,PercentGraph,StackedPercentGraph} from './metric-charts.tsx';
import {EventsDialog,LaunchDialog,SignalDialog} from './task-manager-dialogs.tsx';
import {NetworkConnections} from './task-manager-network.tsx';
import {appendProcessHistory,appendRates,compareProcesses,filterProcesses,formatBytes,formatCpuTime,formatNumber,formatPercent,formatRate,formatTime,processScopes,processTree,stateLabel,taskTabs,type ProcessSample,type ProcessScope,type RateSample,type SortState,type TaskTab} from './task-manager-model.ts';
import './task-manager.css';
import './usage-stats.css';

/*
 * 작업 관리자 (replaces 리소스 모니터 under the same app id and /system/metrics path): an Activity Monitor-style window — toolbar
 * (stop/signal, info, launch, history, tab segments, search), the process table (list or tree) with an inspector, and per-tab summary
 * graphs below. 모니터 embeds the former resource monitor (memory cleanup, Docker VM budget, sensors, public IP); 기록 the recorded history.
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

function Icon({name}:{name:'stop'|'info'|'play'|'list'|'tree'}){
 const paths={stop:<><circle cx="10" cy="10" r="7.5"/><path d="m7 7 6 6M13 7l-6 6"/></>,info:<><circle cx="10" cy="10" r="7.5"/><path d="M10 9v5M10 6.2v.1"/></>,play:<><circle cx="10" cy="10" r="7.5"/><path d="m8.2 6.8 5 3.2-5 3.2z"/></>,list:<path d="M4 6h12M4 10h12M4 14h12"/>,tree:<path d="M5 4v12M5 8h5M5 14h5M12 6h4M12 12h4"/>};
 return <svg className="tm-icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">{paths[name]}</svg>;
}

function ProcessTable({rows,columns,sort,onSort,tree,selected,onSelect,onOpen,collapsed,onToggle}:{rows:TaskProcess[];columns:Column[];sort:SortState;onSort:(key:string)=>void;tree:boolean;selected:number|null;onSelect:(pid:number)=>void;onOpen:(pid:number)=>void;collapsed:ReadonlySet<number>;onToggle:(pid:number)=>void}){
 const [limit,setLimit]=useState(300);
 const ordered=useMemo(()=>tree?processTree(rows,sort,collapsed):[...rows].sort(compareProcesses(sort)).map(row=>({row,depth:0,hasChildren:false})),[rows,sort,tree,collapsed]);
 const all=[{key:'name',label:'프로세스 이름',text:true,render:(row:TaskProcess)=>row.name} as Column,...columns];
 const sortButton=(column:Column)=><button type="button" onClick={()=>onSort(column.key)} aria-label={column.label+' 기준 정렬'}>{column.label}<span className="tm-sort" aria-hidden="true">{sort.key===column.key?(sort.direction==='descending'?'▼':'▲'):''}</span></button>;
 return <>
  <div className="tm-table-wrap" tabIndex={0} role="region" aria-label="프로세스 표 · 가로·세로 스크롤 가능">
   <table className="tm-table tm-process-table" aria-rowcount={ordered.length}>
    <thead><tr>{all.map(column=><th key={column.key} data-col={column.key} scope="col" className={column.text?'is-text':''} aria-sort={sort.key===column.key?sort.direction:'none'}>{sortButton(column)}</th>)}</tr></thead>
    <tbody>{ordered.slice(0,limit).map(({row,depth,hasChildren})=><tr key={row.pid} aria-selected={selected===row.pid} data-protection={row.protection.level} onClick={()=>onSelect(row.pid)} onDoubleClick={()=>onOpen(row.pid)}>
     <th scope="row" className="is-text tm-name" style={{paddingInlineStart:8+depth*14}}>
      {tree&&(hasChildren?<button type="button" className="tm-disclosure" aria-expanded={!collapsed.has(row.pid)} aria-label={(collapsed.has(row.pid)?'펼치기: ':'접기: ')+row.name} onClick={event=>{event.stopPropagation();onToggle(row.pid);}}>{collapsed.has(row.pid)?'▸':'▾'}</button>:<span className="tm-disclosure-space" aria-hidden="true"/>)}
      <button type="button" className="tm-row-select" aria-pressed={selected===row.pid} onClick={event=>{event.stopPropagation();onSelect(row.pid);}} onKeyDown={event=>{if(event.key==='Enter'&&selected===row.pid){event.preventDefault();onOpen(row.pid);}}}>{row.name}</button>
      {row.agentos&&<span className="tm-badge" data-kind="agentos">AgentOS</span>}
      {row.protection.level!=='ok'&&<span className="tm-badge" data-kind={row.protection.level} title={row.protection.reasons.join('\n')}>{row.protection.level==='deny'?'보호':'주의'}</span>}
     </th>
     {columns.map(column=><td key={column.key} data-col={column.key} className={(column.text?'is-text':'')+(column.fill?' tm-fill':'')}>{column.render(row)}</td>)}
    </tr>)}
    {!ordered.length&&<tr><td colSpan={all.length} className="tm-empty">표시할 프로세스가 없습니다. 검색어나 범위를 바꿔 보세요.</td></tr>}
    </tbody>
   </table>
  </div>
  {ordered.length>limit&&<button type="button" className="secondary tm-more" onClick={()=>setLimit(value=>value+300)}>{Math.min(300,ordered.length-limit)}개 더 보기 ({ordered.length-limit}개 남음)</button>}
 </>;
}

function Inspector({pid,list,history,enabled,onClose,onSignal}:{pid:number;list:TaskProcess|undefined;history:ProcessSample[];enabled:boolean;onClose:()=>void;onSignal:(row:TaskProcess)=>void}){
 const detail=useQuery({queryKey:['task-manager','process',pid],queryFn:()=>api<TaskProcessDetail>('/api/system/task-manager/processes/'+pid),enabled,refetchInterval:enabled?4000:false,refetchOnWindowFocus:false,retry:false});
 const row:TaskProcess|undefined=detail.data??list,heading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{heading.current?.focus();},[pid]);
 return <aside className="tm-inspector" aria-label="프로세스 정보">
  <header><h2 ref={heading} tabIndex={-1}>{row?.name??'PID '+pid}</h2><button type="button" className="secondary tm-small" onClick={onClose}>닫기</button></header>
  {detail.error&&!list&&<p className="tm-error" role="alert">{detail.error.message}</p>}
  {detail.error&&list&&<p className="tm-notice" role="status">상세 정보를 다시 읽지 못했습니다: {detail.error.message}</p>}
  {row&&<>
   <dl className="tm-facts">
    <div><dt>PID</dt><dd>{row.pid}</dd></div><div><dt>부모</dt><dd>{row.ppid}{detail.data?.parentName?' · '+detail.data.parentName:''}</dd></div>
    <div><dt>사용자</dt><dd>{row.user??'—'}{row.uid!==null?' (UID '+row.uid+')':''}</dd></div><div><dt>상태</dt><dd>{stateLabel(row.state)} <small>{row.state}</small></dd></div>
    <div><dt>시작</dt><dd>{formatTime(row.startedAt)}</dd></div><div><dt>CPU</dt><dd>{formatPercent(row.cpuPercent)} · {formatCpuTime(row.cpuTimeSeconds)}</dd></div>
    <div><dt>메모리</dt><dd>{formatBytes(row.rssBytes)}</dd></div><div><dt>스레드</dt><dd>{formatNumber(row.threads)}</dd></div>
    <div><dt>열린 파일</dt><dd>{detail.data?formatNumber(detail.data.openFiles):'…'}</dd></div><div><dt>하위 프로세스</dt><dd>{detail.data?detail.data.children:'…'}</dd></div>
   </dl>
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
   <div className="tm-dialog-actions"><button type="button" className="tm-danger" onClick={()=>onSignal(row)} disabled={row.protection.level==='deny'}>신호 보내기…</button></div>
  </>}
 </aside>;
}

function Summary({tab,resources,diskRates,netRates}:{tab:TaskTab;resources:TaskResources|undefined;diskRates:RateSample[];netRates:RateSample[]}){
 const {query,history,now}=useSystemMetrics(),data=query.data?.snapshot;
 const fresh=!!data&&metricSampleFresh(data.sampledAt,data.reportedAt,query.data?.requestedAt??now,now);
 const host=data?.host;
 if(tab==='cpu')return <section className="tm-summary" aria-label="CPU 요약">
  <div className="tm-summary-block"><h2>CPU 부하</h2><StackedPercentGraph history={history} kind="cpu" height={72}/><div className="tm-legend"><span data-tone="user">사용자 {formatPercent(host?.cpu.userPercent)}</span><span data-tone="system">시스템 {formatPercent(host?.cpu.systemPercent)}</span><span>유휴 {host?.cpu.usagePercent!=null?formatPercent(100-host.cpu.usagePercent):'—'}</span></div></div>
  <div className="tm-summary-block"><h2>코어별 <small>{resources?.cpu.model??''}</small></h2>
   <div className="tm-cores">{(resources?.cpu.cores??[]).map((core,index)=>{const total=core.userPercent===null||core.systemPercent===null?null:core.userPercent+core.systemPercent;return <div key={index} className="tm-core" title={'코어 '+(index+1)+' · '+formatPercent(total)}><span style={{blockSize:(total??0)+'%'}} data-known={total!==null}/><small>{index+1}</small></div>;})}</div>
   <div className="tm-legend"><span>부하 평균 {host?host.cpu.loadAverage.map(value=>formatNumber(value)).join(' / '):'—'}</span><span>{host?.cpu.logicalCores??'—'}개 논리 코어 · 프로세스 % CPU는 코어 1개 = 100%</span></div></div>
 </section>;
 if(tab==='memory'){
  const breakdown=host?.memory.breakdown;
  return <section className="tm-summary" aria-label="메모리 요약">
   <div className="tm-summary-block"><h2>메모리 압력 <span className="tm-pressure" data-pressure={fresh?host?.memoryPressure??'unknown':'unknown'}>{memoryPressureLabel(host?.memoryPressure,fresh)}</span></h2><StackedPercentGraph history={history} kind="memory" height={72}/></div>
   <div className="tm-summary-block"><h2>구성</h2><dl className="tm-facts tm-facts-compact">
    <div><dt>물리 메모리</dt><dd>{formatBytes(resources?.memory.totalBytes??host?.memory.totalBytes)}</dd></div>
    <div><dt>사용</dt><dd>{formatBytes(breakdown?.usedBytes)}</dd></div><div><dt>와이어드</dt><dd>{formatBytes(breakdown?.wiredBytes)}</dd></div>
    <div><dt>압축</dt><dd>{formatBytes(breakdown?.compressedBytes)}</dd></div><div><dt>캐시된 파일</dt><dd>{formatBytes(breakdown?.cachedBytes)}</dd></div>
    <div><dt>스왑 사용</dt><dd>{resources?.memory.swap?formatBytes(resources.memory.swap.usedBytes)+' / '+formatBytes(resources.memory.swap.totalBytes):'—'}</dd></div>
   </dl>
   {!!resources?.memory.details.length&&<details className="tm-details"><summary>커널 세부 값</summary><dl className="tm-facts tm-facts-compact">{resources.memory.details.map(item=><div key={item.label}><dt>{item.label}</dt><dd>{formatBytes(item.bytes)}</dd></div>)}</dl></details>}
   <small className="tm-help">메모리 정리(캐시 비우기)는 모니터 탭의 메모리 항목에 있습니다.</small></div>
  </section>;
 }
 if(tab==='gpu')return <section className="tm-summary tm-summary-wide" aria-label="GPU">
  <div className="tm-summary-block"><h2>GPU 사용률 {host?.gpu?formatPercent(host.gpu.usagePercent):''}</h2><PercentGraph history={history} series="gpu" label="GPU 사용률 추이" height={96}/></div>
  <div className="tm-summary-block"><h2>장치</h2>
   {resources?.gpus.length?<div className="tm-table-wrap" tabIndex={0} role="region" aria-label="GPU 장치 표"><table className="tm-table"><thead><tr><th scope="col" className="is-text">이름</th><th scope="col">사용률</th><th scope="col">사용 중 메모리</th><th scope="col">전체 메모리</th><th scope="col" className="is-text">출처</th></tr></thead>
    <tbody>{resources.gpus.map((gpu,index)=><tr key={index}><td className="is-text">{gpu.name}</td><td>{formatPercent(gpu.usagePercent)}</td><td>{formatBytes(gpu.memoryUsedBytes)}</td><td>{gpu.memoryTotalBytes===null?'—':formatBytes(gpu.memoryTotalBytes)}</td><td className="is-text">{gpu.source}</td></tr>)}</tbody></table></div>
   :<p className="tm-muted">{resources?'GPU 정보: 알 수 없음':'불러오는 중…'}</p>}
   {resources?.gpuNote&&<small className="tm-help">{resources.gpuNote}</small>}
   <small className="tm-help">프로세스별 GPU 사용량은 운영체제가 공개 인터페이스로 제공하지 않아 표시하지 않습니다.</small></div>
 </section>;
 if(tab==='disk'){
  const io=resources?.diskIo;
  return <section className="tm-summary" aria-label="디스크 요약">
   <div className="tm-summary-block"><h2>디스크 I/O</h2>
    <Sparkline values={diskRates.map(sample=>sample.values[0]??null)} label="읽기 속도 추이" tone="read" height={44}/><Sparkline values={diskRates.map(sample=>sample.values[1]??null)} label="쓰기 속도 추이" tone="write" height={44}/>
    <div className="tm-legend"><span data-tone="read">읽기 {formatRate(io?.readBytesPerSecond)}</span><span data-tone="write">쓰기 {formatRate(io?.writtenBytesPerSecond)}</span><span>읽기 {formatNumber(io?.readOpsPerSecond)}회/s · 쓰기 {formatNumber(io?.writeOpsPerSecond)}회/s</span></div>
    {!io&&<p className="tm-muted">{resources?'디스크 I/O 카운터를 읽지 못했습니다.':'불러오는 중…'}</p>}</div>
   <div className="tm-summary-block"><h2>볼륨</h2>
    {resources?.volumes.length?<ul className="tm-volumes">{resources.volumes.map(volume=><li key={volume.device+volume.mount}><div><strong title={volume.device}>{volume.mount}</strong><small>{formatBytes(volume.availableBytes)} 남음 / {formatBytes(volume.totalBytes)}</small></div><meter min={0} max={volume.totalBytes} value={volume.totalBytes-volume.availableBytes} aria-label={volume.mount+' 사용량'}/></li>)}</ul>:<p className="tm-muted">{resources?'볼륨 정보를 읽지 못했습니다.':'불러오는 중…'}</p>}
    <small className="tm-help">사용량 = 전체 − 남은 공간(APFS는 볼륨이 공간을 공유합니다). 프로세스별 디스크 I/O는 위 표의 읽기/쓰기 열입니다.</small></div>
  </section>;
 }
 if(tab==='network'){
  const active=(resources?.interfaces??[]).filter(item=>(item.receivedBytes??0)>0||(item.sentBytes??0)>0||item.addresses.length>0);
  return <section className="tm-summary" aria-label="네트워크 요약">
   <div className="tm-summary-block"><h2>전체 송수신 <small>물리 인터페이스</small></h2><NetworkGraph history={history} height={72}/>
    <div className="tm-legend"><span data-tone="rx">수신 {formatRate(host?.network?.receivedBytesPerSecond)}</span><span data-tone="tx">송신 {formatRate(host?.network?.sentBytesPerSecond)}</span><span>모든 인터페이스 합 수신 {formatRate(netRates.at(-1)?.values[0])}</span></div></div>
   <div className="tm-summary-block"><h2>인터페이스</h2>
    <div className="tm-table-wrap" tabIndex={0} role="region" aria-label="네트워크 인터페이스 표"><table className="tm-table"><thead><tr><th scope="col" className="is-text">이름</th><th scope="col" className="is-text">주소</th><th scope="col">수신/s</th><th scope="col">송신/s</th><th scope="col">누적 수신</th><th scope="col">누적 송신</th></tr></thead>
     <tbody>{active.map(item=><tr key={item.name} data-down={!item.up}><td className="is-text">{item.name}{!item.up&&<small> · 꺼짐</small>}</td><td className="is-text tm-mono tm-fill"><span className="tm-command" title={item.addresses.join(', ')}>{item.addresses.slice(0,3).join(', ')||'—'}</span></td><td>{formatRate(item.receivedBytesPerSecond)}</td><td>{formatRate(item.sentBytesPerSecond)}</td><td>{formatBytes(item.receivedBytes)}</td><td>{formatBytes(item.sentBytes)}</td></tr>)}
     {!active.length&&<tr><td colSpan={6} className="tm-empty">{resources?'인터페이스 정보가 없습니다.':'불러오는 중…'}</td></tr>}</tbody></table></div>
    <small className="tm-help">연결·열린 포트·원격 IP는 연결 탭에서 봅니다.</small></div>
  </section>;
 }
 return null;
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
 return <Shell title="작업 관리자" actions={<div className="tm-header-actions"><button type="button" className="secondary" aria-pressed={paused} onClick={()=>setPaused(value=>!value)}>{paused?'갱신 재개':'갱신 일시정지'}</button></div>}>
  <div className="tm" data-tab={tab}>
   <div className="tm-toolbar" role="toolbar" aria-label="작업 관리자 도구">
    <div className="tm-tools">
     <button type="button" className="tm-tool" onClick={()=>selectedRow&&setSignalTarget(selectedRow)} disabled={!selectedRow||selectedRow.protection.level==='deny'} title={selectedRow?selectedRow.protection.level==='deny'?'보호된 프로세스':'선택한 프로세스에 신호 보내기':'먼저 프로세스를 선택하세요'}><Icon name="stop"/><span>중지</span></button>
     <button type="button" className="tm-tool" aria-pressed={inspector&&selected!==null} onClick={()=>setInspector(value=>!value)} disabled={selected===null} title="선택한 프로세스 정보"><Icon name="info"/><span>정보</span></button>
     <button type="button" className="tm-tool" onClick={()=>setDialog('launch')} title="새 프로세스 실행"><Icon name="play"/><span>실행</span></button>
     <button type="button" className="tm-tool" onClick={()=>setDialog('events')} title="보낸 신호와 실행 기록"><Icon name="list"/><span>기록</span></button>
    </div>
    <div className="tm-tabs" role="tablist" aria-label="작업 관리자 보기">{taskTabs.map(item=><button key={item.key} id={id+'-tab-'+item.key} type="button" role="tab" aria-selected={tab===item.key} aria-controls={id+'-panel'} tabIndex={tab===item.key?0:-1} data-group={item.group} onClick={()=>selectTab(item.key)} onKeyDown={event=>{
     const index=taskTabs.findIndex(entry=>entry.key===item.key),next=event.key==='ArrowRight'?(index+1)%taskTabs.length:event.key==='ArrowLeft'?(index+taskTabs.length-1)%taskTabs.length:null;
     if(next===null)return;event.preventDefault();selectTab(taskTabs[next]!.key);event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    }}>{item.label}</button>)}</div>
    {(processTab||tab==='connections')&&<label className="tm-search" htmlFor={id+'-search'}><span className="tm-sr-only">{searchLabel}</span><input id={id+'-search'} type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="검색"/></label>}
   </div>
   {notice&&<p className="tm-notice" role="status">{notice} <button type="button" className="tm-link" onClick={()=>setNotice('')}>닫기</button></p>}
   <div id={id+'-panel'} role="tabpanel" aria-labelledby={id+'-tab-'+tab} className="tm-panel">
    {processTab&&<>
     <div className="tm-filters">
      <div className="tm-segment" role="group" aria-label="프로세스 범위">{processScopes.map(item=><button key={item.key} type="button" aria-pressed={scope===item.key} onClick={()=>setScope(item.key)}>{item.label}</button>)}</div>
      <div className="tm-segment" role="group" aria-label="표 보기"><button type="button" aria-pressed={!tree} onClick={()=>setTree(false)}><Icon name="list"/>목록</button><button type="button" aria-pressed={tree} onClick={()=>setTree(true)}><Icon name="tree"/>트리</button></div>
      <span className="tm-count" role="status">{processes.data?`${visible.length}개 표시 · 전체 ${rows.length}개 · ${processes.data.source} · ${formatTime(processes.data.sampledAt,false)}`:processes.isFetching?'불러오는 중…':'대기'}{paused?' · 일시정지':''}</span>
     </div>
     {dataError&&<p className="tm-error" role="alert">프로세스 목록을 불러오지 못했습니다: {dataError.message}</p>}
     {processes.data?.source==='host-sensors'&&<p className="tm-notice" role="status">ps를 실행할 수 없어 센서 표본으로 대신 표시합니다. 부모 PID·상태·명령줄은 알 수 없습니다.</p>}
     <div className={'tm-main'+(inspector&&selected!==null?' has-inspector':'')}>
      <div className="tm-main-table"><ProcessTable rows={visible} columns={tabColumns[tab]} sort={sort} onSort={onSort} tree={tree} selected={selected} onSelect={setSelected} onOpen={pid=>{setSelected(pid);setInspector(true);}} collapsed={collapsed} onToggle={pid=>setCollapsed(current=>{const next=new Set(current);if(next.has(pid))next.delete(pid);else next.add(pid);return next;})}/></div>
      {inspector&&selected!==null&&<Inspector pid={selected} list={selectedRow} history={selectedRow?history.get(selectedRow.pid+':'+selectedRow.startIdentity)??[]:[]} enabled={live} onClose={()=>setInspector(false)} onSignal={setSignalTarget}/>}
     </div>
     <Summary tab={tab} resources={resources.data} diskRates={diskRates} netRates={netRates}/>
    </>}
    {tab==='gpu'&&<Summary tab="gpu" resources={resources.data} diskRates={diskRates} netRates={netRates}/>}
    {tab==='connections'&&<NetworkConnections data={network.data} error={network.error} search={search} onSelectPid={selectPid}/>}
    {visited.has('monitor')&&<div hidden={tab!=='monitor'}><ResourceMonitorView embedded/></div>}
    {visited.has('history')&&<div hidden={tab!=='history'}><MetricsHistory/></div>}
   </div>
   {signalTarget&&<SignalDialog process={signalTarget} onClose={()=>setSignalTarget(null)} onDone={done}/>}
   {dialog==='launch'&&<LaunchDialog onClose={()=>setDialog(null)} onSelectPid={selectPid}/>}
   {dialog==='events'&&<EventsDialog onClose={()=>setDialog(null)}/>}
  </div>
 </Shell>;
}
