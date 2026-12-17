import {useEffect,useId,useMemo,useState,type ReactNode} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import type {CollectorStatus} from '@agent-os/contracts/metrics-collector';
import type {TaskResources} from '@agent-os/contracts/task-manager';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import {MacButton,MacSegmented} from './mac-app/index.ts';
import {MemoryUsageBar} from './memory-usage-bar.tsx';
import {SystemMemoryControls} from './system-memory-controls.tsx';
import {metricUptime,memoryPressureLabel} from './system-metrics-state.ts';
import {pendingMetricTab,subscribeMetricTabRequests} from './system-metrics-tabs.ts';
import {acceleratorDetail,acceleratorLabel,acceleratorReadout,acceleratorStateLabel} from './accelerator-state.ts';
import {collectorStatusKey,setCollectorEnabled} from './task-manager-prometheus.tsx';
import type {PerfData} from './task-manager-live.tsx';
import {diskMounts,formatBits,formatGiB,formatPercentValue,formatRateValue,formatUnit,formatWatts,graphMax,itemForMetricTab,resourceItems,stripItems,type GraphLine,type ResourceItem,type StripKey} from './task-manager-perf-model.ts';
import {lastValue,type Point} from './task-manager-promql.ts';
import {metricBytes} from './system-metrics-query.tsx';
import './task-manager-perf.css';

/*
 * The 작업 관리자's resource views: the graph strip above the process table (CPU · 메모리 · 디스크 · 네트워크 · GPU, the last minute,
 * the current value in large type; the strip key of the selected tab is highlighted) and the 모니터 tab laid out like Windows 작업 관리자 >
 * 성능 (a list of resources with sparklines on the left, the selected one's large graph and figures on the right, CPU per logical processor).
 * Data: PerfData (task-manager-live.tsx) — Prometheus, or Control's live samples kept in browser memory only.
 */
const sizes={width:600};

/** Splits a series where samples are further apart than `gapMs` (a missed scrape, a paused stream): no invented line. */
export function runs(points:readonly Point[],from:number,gapMs:number):Point[][]{
 const out:Point[][]=[];let current:Point[]=[];
 for(const point of points){
  if(point[0]<from-gapMs)continue;
  if(current.length&&point[0]-current.at(-1)![0]>gapMs){out.push(current);current=[];}
  current.push(point);
 }
 if(current.length)out.push(current);
 return out;
}

/** A time graph: grid, one or two lines with an area, fixed or automatic top. Labels are HTML around it (PerfGraphFrame). */
export function PerfGraph({lines,from,to,max,height,gapMs,label,grid=true}:{lines:readonly GraphLine[];from:number;to:number;max:number;height:number;gapMs:number;label:string;grid?:boolean}){
 const width=sizes.width,span=Math.max(1,to-from),top=max>0?max:1;
 const x=(at:number)=>Math.max(0,Math.min(width,(at-from)/span*width)),y=(value:number)=>height-Math.max(0,Math.min(top,value))/top*(height-1);
 return <svg className="tm-graph" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={label} style={{height}}>
  {grid&&<g className="tm-graph-grid">
   {Array.from({length:9},(_,index)=><line key={'v'+index} x1={(index+1)*width/10} x2={(index+1)*width/10} y1={0} y2={height}/>)}
   {Array.from({length:3},(_,index)=><line key={'h'+index} x1={0} x2={width} y1={(index+1)*height/4} y2={(index+1)*height/4}/>)}
  </g>}
  {lines.map(line=><g key={line.key} className="tm-graph-series" data-tone={line.tone} data-alt={line.alt?'true':undefined}>
   {runs(line.points,from,gapMs).map((run,index)=>run.length===1
    ?<circle key={index} cx={x(run[0]![0])} cy={y(run[0]![1])} r={2}/>
    :<g key={index}>
     {!line.alt&&<path className="tm-graph-area" d={'M'+x(run[0]![0]).toFixed(1)+' '+height+run.map(([at,value])=>'L'+x(at).toFixed(1)+' '+y(value).toFixed(1)).join('')+'L'+x(run.at(-1)![0]).toFixed(1)+' '+height+'Z'}/>}
     <path className="tm-graph-line" d={run.map(([at,value],j)=>(j?'L':'M')+x(at).toFixed(1)+' '+y(value).toFixed(1)).join('')}/>
    </g>)}
  </g>)}
 </svg>;
}
function windowLabel(seconds:number){return seconds>=60?Math.round(seconds/60)+'분':seconds+'초';}
const gapFor=(perf:PerfData)=>perf.source==='prometheus'?perf.scrapeSec*2500:16_000;

/** The graph with Windows-style labels: what it shows (top left), the top of the scale (top right), the window (bottom left), 0. */
function PerfGraphFrame({item,perf,from,height,caption}:{item:ResourceItem;perf:PerfData;from:number;height:number;caption:string}){
 const max=graphMax(item,from);
 return <figure className="tm-graph-frame" data-tone={item.kind}>
  <figcaption className="tm-graph-head"><span>{caption}</span><span>{formatUnit(item.unit,max)}</span></figcaption>
  <PerfGraph lines={item.lines} from={from} to={perf.to} max={max} height={height} gapMs={gapFor(perf)} label={item.title+' '+caption+' 최근 '+windowLabel(Math.round((perf.to-from)/1000))+', 현재 '+item.readout}/>
  <div className="tm-graph-foot" aria-hidden="true"><span>{windowLabel(Math.round((perf.to-from)/1000))}</span><span>0</span></div>
 </figure>;
}

// ---- Graph strip (main screen) ---------------------------------------------------------------------------------------------------
export function ResourceStrip({perf,selected,onSelect,context}:{perf:PerfData;selected:StripKey|null;onSelect:(key:StripKey)=>void;context:{resources?:TaskResources;snapshot?:SystemMetrics}}){
 const items=useMemo(()=>stripItems(perf,context),[perf,context.resources,context.snapshot]);
 const from=perf.to-60_000;
 return <div className="tm-strip" role="group" aria-label="리소스 그래프 (최근 1분)">
  {items.map(item=><button key={item.strip} type="button" className="tm-tile mac-bare" data-tone={item.kind} aria-pressed={selected===item.strip} onClick={()=>onSelect(item.strip)} title={item.title+' · '+item.readout+' — 누르면 이 기준으로 프로세스를 정렬합니다'}>
   <span className="tm-tile-head"><span className="tm-tile-title">{item.title}</span><strong className="tm-tile-value">{tileValue(item)}</strong></span>
   <PerfGraph lines={item.lines} from={from} to={perf.to} max={graphMax(item,from)} height={40} gapMs={gapFor(perf)} label={item.title+' 최근 1분, 현재 '+item.readout} grid={false}/>
   <span className="tm-tile-sub">{tileSub(item)}</span>
  </button>)}
 </div>;
}
function tileValue(item:ResourceItem){
 if(item.kind==='memory'){const match=/\((.+)\)$/.exec(item.readout);return match?match[1]:item.readout;}
 if(item.kind==='network')return formatBits(sumLast(item.lines));
 if(item.kind==='disk'&&item.unit==='bytesPerSecond')return formatRateValue(sumLast(item.lines));
 return item.readout.split(' ')[0]??item.readout;
}
function tileSub(item:ResourceItem){
 if(item.kind==='memory')return item.readout.replace(/\s*\(.+\)$/,'');
 if(item.kind==='network')return item.readout;
 if(item.kind==='disk')return item.unit==='percent'?'활성 시간':'읽기 + 쓰기';
 if(item.kind==='cpu')return item.readout.includes('GHz')?item.readout.split(' ').slice(1).join(' '):'사용률';
 return '사용률';
}
const sumLast=(lines:readonly GraphLine[])=>lines.some(line=>line.points.length)?lines.reduce((sum,line)=>sum+(lastValue(line.points)??0),0):null;

// ---- Source notice -----------------------------------------------------------------------------------------------------------------
/** Where the graphs come from; on the live fallback the reason and (when off) a switch to turn the collector on. */
export function PerfSourceNote({perf,status}:{perf:PerfData;status:CollectorStatus|undefined}){
 const cache=useQueryClient();
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 if(perf.source==='prometheus')return <p className="tm-source" role="status"><span className="tm-source-dot" data-source="prometheus" aria-hidden="true"/>Prometheus · {perf.scrapeSec}초 간격{status?.storage.oldestAt?' · '+new Date(status.storage.oldestAt).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false})+'부터 기록':''}</p>;
 if(!perf.reason)return <p className="tm-source" role="status"><span className="tm-source-dot" aria-hidden="true"/>Prometheus에서 불러오는 중…</p>;
 const progress=status?.progress;
 async function turnOn(){setBusy(true);setError('');try{if(await setCollectorEnabled(true))await cache.invalidateQueries({queryKey:collectorStatusKey});}catch(caught){setError(caught instanceof Error?caught.message:'수집기를 켜지 못했습니다.');}finally{setBusy(false);}}
 return <div className="tm-source-fallback" role="status">
  <p><span className="tm-source-dot" data-source="live" aria-hidden="true"/>{perf.reason}{progress?' ('+metricBytes(progress.receivedBytes)+(progress.totalBytes?' / '+metricBytes(progress.totalBytes):'')+')':''}</p>
  {progress?.totalBytes?<progress max={progress.totalBytes} value={progress.receivedBytes} aria-label="수집기 내려받기 진행"/>:null}
  {status&&!status.enabled&&<MacButton small role="secondary" onClick={()=>void turnOn()} disabled={busy}>{busy?'켜는 중…':'Prometheus 수집기 켜기'}</MacButton>}
  {error&&<p className="tm-error" role="alert">{error}</p>}
 </div>;
}

// ---- 모니터 (Windows 성능 탭) -------------------------------------------------------------------------------------------------------
const ranges=[{value:'60',label:'1분'},{value:'300',label:'5분'},{value:'900',label:'15분'}] as const;
interface Stat {label:string;value:ReactNode;title?:string}
function Info({text}:{text:string}){return <span className="tm-info" tabIndex={0} role="note" aria-label={text} title={text}>ⓘ</span>;}

export function PerformanceView({perf,status,rangeSec,onRange,context,processCount,threadCount}:{perf:PerfData;status:CollectorStatus|undefined;rangeSec:number;onRange:(seconds:number)=>void;context:{resources?:TaskResources;snapshot?:SystemMetrics};processCount:number|null;threadCount:number|null}){
 const id=useId();
 const items=useMemo(()=>resourceItems(perf,context),[perf,context.resources,context.snapshot]);
 const [selected,setSelected]=useState<string>(()=>{const pending=pendingMetricTab();return pending?itemForMetricTab(pending,items):'cpu';});
 const [step,setStep]=useState<'list'|'detail'>(()=>pendingMetricTab()?'detail':'list');
 const [perCore,setPerCore]=useState(false);
 // Menu bar deep links (requestMetricTab) pick an item while the 모니터 is open.
 useEffect(()=>subscribeMetricTabRequests(key=>{setSelected(itemForMetricTab(key,items));setStep('detail');}),[items]);
 const item=items.find(entry=>entry.id===selected)??items[0]!;
 const choose=(next:string)=>{setSelected(next);setStep('detail');};
 return <div className="tm-perf" data-step={step}>
  <div className="tm-perf-list" role="tablist" aria-label="성능 항목" aria-orientation="vertical">
   {items.map((entry,index)=><button key={entry.id} id={id+'-'+entry.id} type="button" role="tab" className="tm-perf-item mac-bare" data-tone={entry.kind} aria-selected={entry.id===item.id} aria-controls={id+'-detail'} tabIndex={entry.id===item.id?0:-1}
    onClick={()=>choose(entry.id)} onKeyDown={event=>{
     const next=event.key==='ArrowDown'?index+1:event.key==='ArrowUp'?index-1:event.key==='Home'?0:event.key==='End'?items.length-1:-1;
     if(next<0||next>=items.length)return;event.preventDefault();setSelected(items[next]!.id);(event.currentTarget.parentElement?.children[next] as HTMLElement|undefined)?.focus();
    }}>
    <span className="tm-perf-spark">{entry.lines.length?<PerfGraph lines={entry.lines} from={perf.to-60_000} to={perf.to} max={graphMax(entry,perf.to-60_000)} height={34} gapMs={gapFor(perf)} label={entry.title+' 추이'} grid={false}/>:<span className="tm-perf-spark-empty" aria-hidden="true"/>}</span>
    <span className="tm-perf-text"><span className="tm-perf-title">{entry.title}</span><span className="tm-perf-readout">{entry.readout}</span></span>
   </button>)}
  </div>
  <section id={id+'-detail'} className="tm-perf-detail" role="tabpanel" aria-labelledby={id+'-'+item.id}>
   <header className="tm-perf-head">
    <button type="button" className="tm-perf-back mac-bare" onClick={()=>setStep('list')}>‹ 성능</button>
    <h2>{item.title}</h2>
    <span className="tm-perf-model" title={deviceName(item,context)}>{deviceName(item,context)}</span>
   </header>
   <div className="tm-perf-tools">
    {item.lines.length>0&&<MacSegmented label="그래프 기간" value={String(rangeSec)} onChange={value=>onRange(Number(value))} options={ranges.map(range=>({value:range.value,label:range.label}))}/>}
    {item.kind==='cpu'&&perf.cores.length>0&&<MacSegmented label="CPU 그래프" value={perCore?'cores':'total'} onChange={value=>setPerCore(value==='cores')} options={[{value:'total',label:'전체 사용률'},{value:'cores',label:'논리 프로세서별'}]}/>}
   </div>
   {item.kind==='cpu'&&perCore?<CoreGrid perf={perf}/>
    :item.lines.length>0&&<PerfGraphFrame item={item} perf={perf} from={perf.from} height={item.kind==='disk'&&item.unit==='percent'?150:200} caption={captionOf(item)}/>}
   {item.kind==='disk'&&item.unit==='percent'&&<DiskRateGraph item={item} perf={perf}/>}
   {item.kind==='network'&&<p className="tm-legend-line"><span data-tone="network">받기</span><span data-tone="network" data-alt="true">보내기</span></p>}
   <Details item={item} perf={perf} context={context} processCount={processCount} threadCount={threadCount}/>
   <PerfSourceNote perf={perf} status={status}/>
  </section>
 </div>;
}
function captionOf(item:ResourceItem){
 switch(item.kind){
  case 'cpu':return '% 사용률';case 'memory':return '메모리 사용량';case 'disk':return item.unit==='percent'?'활성 시간':'디스크 전송 속도';
  case 'network':return '처리량';case 'gpu':return '% 사용률';case 'npu':return '전력';default:return '';
 }
}
function deviceName(item:ResourceItem,context:{resources?:TaskResources;snapshot?:SystemMetrics}):string{
 if(item.kind==='cpu')return context.resources?.cpu.model??'';
 if(item.kind==='memory')return formatGiB(context.snapshot?.host.memory.totalBytes??context.resources?.memory.totalBytes??null,0);
 if(item.kind==='gpu')return context.resources?.gpus[0]?.name??'';
 if(item.kind==='npu')return context.snapshot?.host.accelerators?.[0]?acceleratorLabel(context.snapshot.host.accelerators[0]):'';
 return item.device??'';
}

function CoreGrid({perf}:{perf:PerfData}){
 return <div className="tm-cores-grid" role="group" aria-label={'논리 프로세서 '+perf.cores.length+'개의 사용률'}>
  {perf.cores.map(core=>{const value=lastValue(core.points);return <figure key={core.cpu} className="tm-core-cell" data-tone="cpu">
   <PerfGraph lines={[{key:'c',label:'CPU '+core.cpu,points:core.points,tone:'cpu'}]} from={perf.from} to={perf.to} max={100} height={64} gapMs={gapFor(perf)} label={'CPU '+core.cpu+' 사용률 '+formatPercentValue(value)}/>
   <figcaption><span>CPU {core.cpu}</span><span>{formatPercentValue(value)}</span></figcaption>
  </figure>;})}
 </div>;
}
function DiskRateGraph({item,perf}:{item:ResourceItem;perf:PerfData}){
 const disk=perf.disks.find(entry=>entry.device===item.device);
 if(!disk)return null;
 const rate:ResourceItem={...item,lines:[{key:'read',label:'읽기',points:disk.read,tone:'disk'},{key:'write',label:'쓰기',points:disk.write,tone:'disk',alt:true}],max:null,unit:'bytesPerSecond',readout:'읽기 '+formatRateValue(lastValue(disk.read))+' · 쓰기 '+formatRateValue(lastValue(disk.write))};
 return <>
  <PerfGraphFrame item={rate} perf={perf} from={perf.from} height={90} caption="디스크 전송 속도"/>
  <p className="tm-legend-line"><span data-tone="disk">읽기</span><span data-tone="disk" data-alt="true">쓰기</span></p>
 </>;
}

function StatGrid({primary,secondary}:{primary:Stat[];secondary:Stat[]}){
 return <div className="tm-stats">
  <dl className="tm-stats-primary">{primary.map(stat=><div key={stat.label} title={stat.title}><dt>{stat.label}</dt><dd>{stat.value}</dd></div>)}</dl>
  {secondary.length>0&&<dl className="tm-stats-secondary">{secondary.map(stat=><div key={stat.label} title={stat.title}><dt>{stat.label}</dt><dd>{stat.value}</dd></div>)}</dl>}
 </div>;
}
const known=(stats:(Stat|null|false|undefined|0|'')[])=>stats.filter((stat):stat is Stat=>!!stat&&stat.value!==null&&stat.value!=='—'&&stat.value!=='');

function Details({item,perf,context,processCount,threadCount}:{item:ResourceItem;perf:PerfData;context:{resources?:TaskResources;snapshot?:SystemMetrics};processCount:number|null;threadCount:number|null}){
 const s=perf.summary,host=context.snapshot?.host,resources=context.resources,v=(key:string)=>lastValue(s[key]);
 const [showIp,setShowIp]=useState(false);
 switch(item.kind){
  case 'cpu':{
   const hz=v('cpuHz'),uptime=v('uptime'),processes=v('processes')??processCount,temperature=v('temperature'),power=v('power');
   return <StatGrid primary={known([
    {label:'사용률',value:formatPercentValue(v('cpu'))},hz&&{label:'속도',value:(hz/1e9).toFixed(2)+' GHz'},
    processes!==null&&{label:'프로세스',value:Math.round(processes).toLocaleString('ko-KR')},threadCount!==null&&{label:'스레드',value:threadCount.toLocaleString('ko-KR')},
    uptime!==null&&{label:'작동 시간',value:metricUptime(uptime)},
   ])} secondary={known([
    {label:'논리 프로세서',value:String(v('cpuCount')??host?.cpu.logicalCores??resources?.cpu.cores.length??'—')},
    {label:'사용자 / 시스템',value:v('cpuUser')===null?'—':formatPercentValue(v('cpuUser'))+' / '+formatPercentValue(v('cpuSystem'))},
    {label:'부하 평균 (1·5·15분)',value:v('load1')===null?'—':[v('load1'),v('load5'),v('load15')].map(value=>value===null?'—':value.toFixed(2)).join(' · '),title:'실행 대기 중인 작업 수 (사용률이 아닙니다)'},
    temperature!==null&&{label:'온도',value:temperature.toFixed(1)+' °C',title:'node_exporter가 읽을 수 있는 센서 중 가장 높은 값'},
    power!==null&&{label:'시스템 전력',value:formatWatts(power),title:'SMC 시스템 전력 센서 (벽 콘센트 소비전력이 아닙니다)'},
    resources?.cpu.model&&{label:'모델',value:resources.cpu.model},
   ])}/>;
  }
  case 'memory':{
   const used=v('memUsed'),total=v('memTotal'),swapUsed=v('swapUsed'),swapTotal=v('swapTotal'),pressure=v('memPressure');
   const pressureKey=pressure===null?null:(['normal','warning','critical'] as const)[Math.round(pressure)]??null;
   return <>
    <StatGrid primary={known([
     {label:'사용 중 (압축)',value:formatGiB(used)+(v('memCompressed')!==null?' ('+formatGiB(v('memCompressed'))+')':'')},
     {label:'사용 가능',value:formatGiB(v('memAvailable')??(used!==null&&total!==null?total-used:null))},
     {label:'스왑 (사용/전체)',value:swapUsed===null?'—':formatGiB(swapUsed)+' / '+formatGiB(swapTotal)},
     {label:'캐시됨',value:formatGiB(v('memCached'))},
    ])} secondary={known([
     {label:'전체',value:formatGiB(total,0)},{label:'와이어드',value:formatGiB(v('memWired'))},
     {label:'메모리 압력',value:pressureKey?<span className="tm-pressure" data-pressure={pressureKey}>{memoryPressureLabel(pressureKey,true)}</span>:'—',title:'macOS 커널의 녹색/노란색/빨간색 상태 (사용률로 추정하지 않습니다)'},
    ])}/>
    {host?.memory.breakdown&&<div className="tm-perf-block"><h3>구성 <Info text="Control의 5초 표본. 사용 중 = 앱·익명 + Wired + 압축, 가용 추정 = 캐시 + 여유. 기타는 전체 물리 메모리에서 이 분류를 뺀 영역이며, 가용 추정이 즉시 확보를 보장하지는 않습니다."/></h3><MemoryUsageBar memory={host.memory}/></div>}
    <div className="tm-perf-block"><SystemMemoryControls/></div>
   </>;
  }
  case 'disk':{
   const disk=perf.disks.find(entry=>entry.device===item.device),mounts=new Set(diskMounts(item.device??'',perf)),volumes=perf.volumes.filter(volume=>mounts.has(volume.mount));
   const latency=lastValue(disk?.latency);
   return <>
    <StatGrid primary={known([
     disk?.active.length?{label:'활성 시간',value:formatPercentValue(lastValue(disk.active)),title:'macOS는 읽기·쓰기에 걸린 시간의 합으로 근사합니다 (최대 100%)'}:null,
     latency!==null&&{label:'평균 응답 시간',value:latency<0.001?(latency*1e6).toFixed(0)+' µs':(latency*1000).toFixed(1)+' ms'},
     {label:'읽기 속도',value:formatRateValue(lastValue(disk?.read))},{label:'쓰기 속도',value:formatRateValue(lastValue(disk?.write))},
    ])} secondary={known([{label:'장치',value:item.device??'—'}])}/>
    {volumes.length>0&&<div className="tm-perf-block"><h3>볼륨 <Info text="APFS는 같은 컨테이너의 볼륨이 공간을 공유해 한 번만 표시합니다."/></h3>
     <ul className="tm-volumes">{volumes.map(volume=>{const usedBytes=volume.availBytes===null?null:volume.sizeBytes-volume.availBytes;return <li key={volume.device+volume.mount}>
      <div><strong title={volume.device}>{volume.mount}</strong><small>{volume.fstype?volume.fstype.toUpperCase()+' · ':''}{volume.availBytes===null?'':formatGiB(volume.availBytes,0)+' 남음 / '}{formatGiB(volume.sizeBytes,0)}</small></div>
      {usedBytes!==null&&<meter min={0} max={volume.sizeBytes} value={usedBytes} aria-label={volume.mount+' 사용량 '+formatPercentValue(usedBytes/volume.sizeBytes*100)}/>}
     </li>;})}</ul></div>}
   </>;
  }
  case 'network':{
   const nic=perf.networks.find(entry=>entry.device===item.device),info=resources?.interfaces.find(entry=>entry.name===item.device);
   const v4=info?.addresses.filter(address=>!address.includes(':'))??[],v6=info?.addresses.filter(address=>address.includes(':'))??[];
   const publicIp=host?.publicIp;
   return <StatGrid primary={known([{label:'보내기',value:formatBits(lastValue(nic?.tx))},{label:'받기',value:formatBits(lastValue(nic?.rx))}])}
    secondary={known([
     {label:'어댑터 이름',value:item.device??'—'},
     info&&{label:'상태',value:info.up?'연결됨':'꺼짐'},
     v4.length>0&&{label:'IPv4 주소',value:v4.join(', ')},v6.length>0&&{label:'IPv6 주소',value:<span className="tm-mono" title={v6.join('\n')}>{v6[0]}{v6.length>1?' 외 '+(v6.length-1)+'개':''}</span>},
     info?.receivedBytes!=null&&{label:'누적 받기 / 보내기',value:metricBytes(info.receivedBytes)+' / '+metricBytes(info.sentBytes??0)},
     publicIp&&item.id===perfFirstNetwork(perf)&&{label:'공인 IP',value:<span className="tm-ip">{showIp?<bdi>{publicIp}</bdi>:<span aria-label="가려진 공인 IP">{maskIp(publicIp)}</span>} <button type="button" className="tm-link" onClick={()=>setShowIp(value=>!value)}>{showIp?'가리기':'보기'}</button></span>},
    ])}/>;
  }
  case 'gpu':{
   const gpu=resources?.gpus[0];
   return <StatGrid primary={known([{label:'사용률',value:formatPercentValue(v('gpu'))},gpu?.memoryUsedBytes!=null&&{label:'GPU 메모리',value:metricBytes(gpu.memoryUsedBytes)+(gpu.memoryTotalBytes?' / '+metricBytes(gpu.memoryTotalBytes):'')}])}
    secondary={known([gpu&&{label:'이름',value:gpu.name},gpu&&{label:'출처',value:gpu.source},{label:'참고',value:<>프로세스별 GPU 사용량은 제공되지 않습니다 <Info text="운영체제가 공개 인터페이스로 프로세스별 GPU 사용량을 주지 않습니다. 시스템 전체 사용률은 AgentOS 센서 값입니다."/></>}])}/>;
  }
  case 'npu':{
   const accelerators=host?.accelerators??[],active=v('npuActive');
   return <StatGrid primary={known([{label:'전력',value:formatWatts(v('npuPower'))},{label:'상태',value:active===null?(accelerators[0]?.state?acceleratorStateLabel[accelerators[0].state]:'—'):active>0?'작동 중':'유휴·전원 꺼짐'}])}
    secondary={known([...accelerators.map(entry=>({label:acceleratorLabel(entry),value:acceleratorReadout(entry),title:acceleratorDetail(entry)})),
     {label:'참고',value:<>Apple은 사용률(%)을 공개하지 않습니다 <Info text="IOReport 에너지 카운터의 변화량을 전력으로 보여 줍니다. 0 W는 전원이 꺼진 상태입니다."/></>}])}/>;
  }
  case 'docker':{
   const compute=context.snapshot?.compute,metric=compute?.metric;
   if(!compute||!metric)return <p className="tm-muted">Docker VM 표본이 없습니다.</p>;
   const remaining=Math.max(0,metric.capacityBytes-compute.reservedBytes);
   return <><StatGrid primary={known([{label:'추가 예약 가능',value:formatGiB(remaining)},{label:'유지 중인 예약',value:formatGiB(compute.reservedBytes),title:'실행 중 작업의 예약 합계 (실제 RSS가 아닙니다)'},{label:'관리 대상 용량',value:formatGiB(metric.capacityBytes)}])}
    secondary={known([{label:'VM 전체 메모리',value:formatGiB(metric.dockerMemTotal)},{label:'관리 외 컨테이너 RSS',value:formatGiB(metric.unmanagedRss)},{label:'호스트 압력',value:metric.hostPressure?'감지됨':'감지 안 됨'},{label:'표본',value:new Date(metric.sampledAt).toLocaleTimeString('ko-KR',{hour12:false})}])}/>
    <div className="tm-perf-block"><meter className="tm-budget" min={0} max={metric.capacityBytes} value={Math.min(metric.capacityBytes,compute.reservedBytes)} aria-label={'Docker VM 예약 '+formatPercentValue(metric.capacityBytes?compute.reservedBytes/metric.capacityBytes*100:0)}/></div></>;
  }
 }
}
const perfFirstNetwork=(perf:PerfData)=>perf.networks[0]?'net:'+perf.networks[0].device:null;
/** 203.0.113.42 → 203.0.•••.••; IPv6 keeps the first two groups. */
export function maskIp(address:string){
 if(address.includes(':'))return address.split(':').slice(0,2).join(':')+':••••';
 const parts=address.split('.');return parts.length===4?parts[0]+'.'+parts[1]+'.•••.•••':'•••';
}
