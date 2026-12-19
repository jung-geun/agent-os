import {useState,type ReactNode} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {DesktopIcon} from './desktop-icons.tsx';
import {metricBytes,metricPercent,metricWatts} from './system-metrics-query.tsx';
import {memoryPressureLabel} from './system-metrics-state.ts';
import {MemoryUsageBar} from './memory-usage-bar.tsx';
import {NetworkGraph,PercentGraph,StackedPercentGraph,UsageRing,WattsGraph} from './metric-charts.tsx';
import {acceleratorDetail,acceleratorHeading,acceleratorLabel,acceleratorMissing,acceleratorPeakUsage,acceleratorReadout,acceleratorStateLabel,acceleratorTotalWatts,acceleratorWatts} from './accelerator-state.ts';
import {StandaloneStatus} from './standalone-control.tsx';
import {diskUsedPercent,hasHistory,hostConnectionSummary,memoryUsedPercent,menubarMonitorTab,metricsSampling,readinessLabel,refreshSeconds,type HostConnectionInput,type MenubarItemId,type MetricsView,type SystemItemId,type Readiness} from './menubar-state.ts';
import type {MetricTabKey} from './system-metrics-tabs.ts';
import {collectorStatusKey,setCollectorEnabled} from './metrics-collector.ts';
import {historyOffNote,type MetricsSource} from './system-metrics-source.ts';
import type {WebAppId} from './web-desktop-context.tsx';
import type {DesktopIconName} from './web-desktop-apps.ts';
import './system-metrics.css';

const numbers=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
const glyphPaths:Record<MenubarItemId,ReactNode>={
 cpu:<><rect x="4.5" y="4.5" width="7" height="7" rx="1.4"/><path d="M6.5 2v2.5M9.5 2v2.5M6.5 11.5V14M9.5 11.5V14M2 6.5h2.5M2 9.5h2.5M11.5 6.5H14M11.5 9.5H14"/></>,
 memory:<><rect x="1.8" y="4.5" width="12.4" height="6" rx="1.2"/><path d="M4.5 10.5v2M7 10.5v2M9.5 10.5v2M12 10.5v2M4.5 6.6v1.8M7 6.6v1.8M9.5 6.6v1.8M12 6.6v1.8"/></>,
 network:<path d="M5 13V3.2M2.6 5.6 5 3.2l2.4 2.4M11 3v9.8M8.6 10.4l2.4 2.4 2.4-2.4"/>,
 disk:<><ellipse cx="8" cy="4.4" rx="5.6" ry="2.1"/><path d="M2.4 4.4v7.2c0 1.2 2.5 2.1 5.6 2.1s5.6-.9 5.6-2.1V4.4M2.4 8c0 1.2 2.5 2.1 5.6 2.1s5.6-.9 5.6-2.1"/></>,
 sensors:<><path d="M2.4 11.6a5.6 5.6 0 1 1 11.2 0"/><path d="M8 11.6 10.6 7"/><circle cx="8" cy="11.6" r="1.1" fill="currentColor"/></>,
 host:<><rect x="1.8" y="2.6" width="12.4" height="8.2" rx="1.4"/><path d="M5.5 13.6h5M8 10.8v2.8M5 7.2l1.8 1.6L11 5"/></>,
 agent:<><rect x="2.6" y="5" width="10.8" height="8.2" rx="2.2"/><path d="M8 2.2V5M1 8.4v2.2M15 8.4v2.2"/><circle cx="6" cy="9.1" r=".9" fill="currentColor"/><circle cx="10" cy="9.1" r=".9" fill="currentColor"/></>,
 quota:<><rect x="1.6" y="4.6" width="11.4" height="6.8" rx="1.6"/><path d="M14.4 7v2"/><path d="M3.8 6.8v2.4M6 6.8v2.4M8.2 6.8v2.4"/></>,
 tokens:<path d="M2.4 13.4h11.2M3.8 13.4V9M6.6 13.4V4.6M9.4 13.4V7.2M12.2 13.4V2.8"/>,
};
/** 16px line glyphs drawn for the menu bar; the popover reuses them on a tinted app tile. */
export function MenubarGlyph({item,size=16}:{item:MenubarItemId;size?:number}){
 return <svg className="menubar-glyph" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{glyphPaths[item]}</svg>;
}
function GearGlyph(){return <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.6v1.8M8 12.6v1.8M1.6 8h1.8M12.6 8h1.8M3.5 3.5l1.3 1.3M11.2 11.2l1.3 1.3M3.5 12.5l1.3-1.3M11.2 4.8l1.3-1.3"/></svg>;}

/** `chat` opens a conversation (or a sub-agent's sub-session) in the agent chat. */
export interface MenubarActions {monitor:(tab:MetricTabKey)=>void;app:(id:WebAppId,path?:string)=>void;chat?:(sessionId:string)=>void}
export interface MenubarPanelProps {item:SystemItemId;titleId:string;view:MetricsView;connection:HostConnectionInput;health:Readiness;healthError:boolean;actions:MenubarActions}

/** Big right-aligned hero value: a number with a small unit, or a quiet unavailable label. */
function HeroValue({value,unit,note}:{value:number|null|undefined;unit:string;note:string}){
 return value==null?<strong className="menubar-hero-value" data-unavailable="true">{note}</strong>:<strong className="menubar-hero-value">{Math.round(value)}<small>{unit}</small></strong>;
}
export function Hero({item,titleId,title,subtitle,children}:{item:MenubarItemId;titleId:string;title:string;subtitle:ReactNode;children:ReactNode}){
 return <header className="menubar-card menubar-hero"><span className="menubar-app-icon" data-item={item}><MenubarGlyph item={item} size={18}/></span><div className="menubar-hero-text"><h2 id={titleId}>{title}</h2><p>{subtitle}</p></div>{children}</header>;
}
export function Row({label,children}:{label:ReactNode;children:ReactNode}){return <div className="menubar-row"><dt>{label}</dt><dd>{children}</dd></div>;}
function Legend({items}:{items:readonly {id:string;label:string;value:string}[]}){
 return <ul className="menubar-legend">{items.map(entry=><li key={entry.id} data-legend={entry.id}><i aria-hidden="true"/><span>{entry.label}</span><b>{entry.value}</b></li>)}</ul>;
}
export function Footer({label,icon,onOpen,onSettings}:{label:string;icon:DesktopIconName;onOpen:()=>void;onSettings:()=>void}){
 return <footer className="menubar-footer"><button type="button" className="menubar-open" onClick={onOpen}><DesktopIcon name={icon} size={15}/><span>{label}</span></button><button type="button" className="menubar-gear" onClick={onSettings} aria-label="설정 열기" title="설정 열기"><GearGlyph/></button></footer>;
}
function Sampling({view}:{view:MetricsView}){
 const fresh=!!view.snapshot&&!view.stale&&view.authorized&&!view.error;
 return <p className="menubar-sampling" data-fresh={fresh} data-source={view.source.kind}>{metricsSampling(view)}{view.error&&<> · {view.authorized?refreshSeconds(view)+'초마다 재시도':'다시 로그인하세요'}</>}</p>;
}
/**
 * Where a graph would be without the collector's history: one line, and while the collector is off the 작업 관리자's switch to turn it
 * on (the settings catalogue asks for confirmation first). Nothing is kept in the browser meanwhile.
 */
export function CollectorHistoryNote({source}:{source:MetricsSource}){
 const cache=useQueryClient(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 if(source.kind==='prometheus')return null;
 async function turnOn(){
  setBusy(true);setError('');
  try{if(await setCollectorEnabled(true))await cache.invalidateQueries({queryKey:collectorStatusKey});}
  catch(caught){setError(caught instanceof Error?caught.message:'수집기를 켜지 못했습니다.');}
  finally{setBusy(false);}
 }
 return <div className="metric-history-off" data-collector={source.collector}>
  <p>{historyOffNote(source.collector)}</p>
  {source.collector==='off'&&<button type="button" className="metric-history-enable" onClick={()=>void turnOn()} disabled={busy}>{busy?'켜는 중…':'수집기 켜기'}</button>}
  {error&&<p className="metric-history-error" role="alert">{error}</p>}
 </div>;
}

/** One popover body per status item. Every value comes from the shared metrics (system-metrics-query.tsx); unavailable stays explicit. */
export function MenubarPanel({item,titleId,view,connection,health,healthError,actions}:MenubarPanelProps){
 const host=view.snapshot?.host,missing=view.snapshot?'측정 불가':'측정 대기',settings=()=>actions.app('control-panel','/settings');
 const monitorFooter=item==='host'?null:<><Sampling view={view}/><Footer label="작업 관리자 열기" icon="resource-monitor" onOpen={()=>actions.monitor(menubarMonitorTab[item])} onSettings={settings}/></>;
 const percent=(value:number|null|undefined)=>value==null?'—':metricPercent(value),history=hasHistory(view);
 switch(item){
  case 'cpu':{
   const cpu=host?.cpu,idle=cpu?.usagePercent==null?null:Math.max(0,100-cpu.usagePercent);
   return <>
    <Hero item="cpu" titleId={titleId} title="CPU" subtitle={cpu?cpu.logicalCores+'코어 전체 = 100%':missing}><HeroValue value={cpu?.usagePercent} unit="%" note={missing}/></Hero>
    <section className="menubar-card" aria-label="CPU 최근 기록">{history?<StackedPercentGraph history={view.history} gapMs={view.gapMs} kind="cpu" height={56}/>:<CollectorHistoryNote source={view.source}/>}<Legend items={[{id:'user',label:'유저',value:percent(cpu?.userPercent)},{id:'system',label:'시스템',value:percent(cpu?.systemPercent)},{id:'idle',label:'유휴',value:percent(idle)}]}/></section>
    <dl className="menubar-card menubar-rows">
     <Row label="부하 평균">{cpu?cpu.loadAverage.map(value=>numbers.format(value)).join(' / '):missing}<small>1 · 5 · 15분</small></Row>
     <Row label="메모리">{host?.memory.breakdown?metricBytes(host.memory.breakdown.usedBytes)+' / '+metricBytes(host.memory.totalBytes):missing}</Row>
     <Row label="네트워크">{host?.network?<span className="metric-readout"><span data-direction="rx">{metricBytes(host.network.receivedBytesPerSecond)}/s</span><span data-direction="tx">{metricBytes(host.network.sentBytesPerSecond)}/s</span></span>:missing}</Row>
    </dl>
    {monitorFooter}
   </>;
  }
  case 'memory':{
   const memory=host?.memory,fresh=!!view.snapshot&&!view.stale;
   return <>
    <Hero item="memory" titleId={titleId} title="메모리" subtitle={memory?'전체 '+metricBytes(memory.totalBytes):missing}><HeroValue value={memoryUsedPercent(memory)} unit="%" note={missing}/></Hero>
    <section className="menubar-card" aria-label="메모리 구성">{history?<StackedPercentGraph history={view.history} gapMs={view.gapMs} kind="memory" height={44}/>:<CollectorHistoryNote source={view.source}/>}<MemoryUsageBar memory={memory} compact/></section>
    <dl className="menubar-card menubar-rows">
     <Row label="메모리 압력"><span className="resource-memory-pressure" data-pressure={fresh?host?.memoryPressure??'unknown':'unknown'}>{memoryPressureLabel(host?.memoryPressure,fresh)}</span></Row>
     <Row label="가용 추정">{memory?.breakdown?metricBytes(memory.breakdown.availableBytes):missing}<small>캐시 + 여유 · 즉시 확보 보장 아님</small></Row>
    </dl>
    {monitorFooter}
   </>;
  }
  case 'network':{
   const network=host?.network;
   return <>
    <Hero item="network" titleId={titleId} title="네트워크" subtitle={network?'물리 en* · 인터페이스 '+network.interfaceCount+'개':'물리 en*'}>{network?<strong className="menubar-hero-value menubar-hero-rates"><span data-direction="rx">↓ {metricBytes(network.receivedBytesPerSecond)}/s</span><span data-direction="tx">↑ {metricBytes(network.sentBytesPerSecond)}/s</span></strong>:<strong className="menubar-hero-value" data-unavailable="true">{missing}</strong>}</Hero>
    <section className="menubar-card" aria-label="네트워크 최근 기록">{history?<NetworkGraph history={view.history} gapMs={view.gapMs} height={56}/>:<CollectorHistoryNote source={view.source}/>}<Legend items={[{id:'rx',label:'수신',value:network?metricBytes(network.receivedBytesPerSecond)+'/s':'—'},{id:'tx',label:'송신',value:network?metricBytes(network.sentBytesPerSecond)+'/s':'—'}]}/></section>
    <dl className="menubar-card menubar-rows">
     <Row label="공인 IP"><bdi className="resource-public-ip">{host?host.publicIp??'확인 불가':missing}</bdi>{host&&view.stale&&<small>마지막 표본의 주소</small>}</Row>
     <Row label="측정 범위">물리 en*<small>루프백·VM·VPN 제외</small></Row>
    </dl>
    {monitorFooter}
   </>;
  }
  case 'disk':{
   const disk=host?.disk,used=diskUsedPercent(disk);
   return <>
    <Hero item="disk" titleId={titleId} title="디스크" subtitle="홈 데이터 파일시스템"><HeroValue value={used} unit="%" note={missing}/></Hero>
    <section className="menubar-card menubar-disk" aria-label="디스크 사용 추정"><UsageRing size={64} percent={used??undefined} label="APFS 회수 가능 공간을 반영한 디스크 사용 추정"/><dl className="menubar-rows">
     <Row label="가용 추정">{disk?.availableImportantBytes!=null?metricBytes(disk.availableImportantBytes):missing}</Row>
     <Row label="즉시 여유">{disk?metricBytes(disk.availableBytes):missing}</Row>
     <Row label="전체">{disk?metricBytes(disk.totalBytes):missing}</Row>
    </dl></section>
    <p className="menubar-note">가용 추정은 macOS가 회수할 수 있는 공간을 포함하며 즉시 확보를 보장하지 않습니다.</p>
    {monitorFooter}
   </>;
  }
  case 'sensors':{
   const gpu=host?.gpu,power=host?.power,accelerators=host?.accelerators,heading=acceleratorHeading(accelerators),npuMissing=acceleratorMissing(accelerators,!!view.snapshot);
   const npuWatts=acceleratorTotalWatts(accelerators),npuUsage=acceleratorPeakUsage(accelerators),graphed=accelerators?.some(item=>item.source!=='presence'&&item.source!=='power-state');
   return <>
    <Hero item="sensors" titleId={titleId} title={'GPU · '+heading} subtitle="실제 호스트 센서"><HeroValue value={gpu?.usagePercent} unit="%" note={missing}/></Hero>
    <section className="menubar-card" aria-label="GPU 최근 기록">{history?<PercentGraph history={view.history} gapMs={view.gapMs} series="gpu" label="호스트 GPU 사용률" height={48}/>:<CollectorHistoryNote source={view.source}/>}</section>
    {graphed&&<section className="menubar-card" aria-label={heading+' 최근 기록'}>
     {!history?null:npuUsage!==null&&npuWatts===null?<PercentGraph history={view.history} gapMs={view.gapMs} series="npuUsage" label={heading+' 사용률'} height={28}/>:<WattsGraph history={view.history} gapMs={view.gapMs} label={heading+' 전력'} height={28}/>}
     <Legend items={[{id:'npu',label:heading,value:npuWatts!==null?acceleratorWatts(npuWatts):npuUsage!==null?metricPercent(npuUsage):'—'}]}/>
    </section>}
    <dl className="menubar-card menubar-rows">
     <Row label="GPU 사용률">{gpu?metricPercent(gpu.usagePercent):missing}</Row>
     {accelerators?.map((item,index)=><Row key={index} label={acceleratorLabel(item)}><span className="menubar-npu" data-state={item.state??'unknown'}>{acceleratorReadout(item)}{item.state&&<small>{acceleratorStateLabel[item.state]}</small>}</span><small>{acceleratorDetail(item)}</small></Row>)}
     {npuMissing&&<Row label={heading}><span data-unavailable="true">{npuMissing}</span></Row>}
     <Row label="시스템 전력">{power?metricWatts(power.totalWatts):missing}<small>SMC 시스템 센서 · 벽전력 아님</small></Row>
    </dl>
    {monitorFooter}
   </>;
  }
  case 'host':{
   const summary=hostConnectionSummary(connection),readiness=healthError?undefined:health;
   return <>
    <Hero item="host" titleId={titleId} title="호스트 연결" subtitle={'AgentOS '+readinessLabel(readiness)}><strong className="menubar-hero-value menubar-hero-text-value" data-state={summary.state}>{summary.value}</strong></Hero>
    {summary.extras.length>0&&<p className="menubar-note" data-attention={summary.attention}>{summary.extras.join(' · ')}</p>}
    <div className="menubar-card menubar-standalone"><StandaloneStatus compact/></div>
    <dl className="menubar-card menubar-rows">
     <Row label="AgentOS"><span className="menubar-readiness" data-ready={readiness?String(readiness.ready):'unknown'}>{readinessLabel(readiness)}</span></Row>
    </dl>
    {healthError&&<p className="menubar-alert" role="alert">상태 연결을 다시 확인하세요. 이전 표본은 현재 상태가 아닙니다.</p>}
    <div className="menubar-card menubar-trust"><p>호스트 에이전트 · 원본 시스템의 계정·권한<br/>macOS VM · Apple Virtualization 격리<br/>위임 작업 · OpenShell 격리</p><p>호스트 서버 접속과 에이전트의 AgentOS 도구 접근은 별도 승인입니다. 계정·설정·저장소를 합치지 않습니다.</p></div>
    <Footer label="호스트 연결 · 도구 접근 보기" icon="external-agents" onOpen={()=>actions.app('external-agents')} onSettings={settings}/>
   </>;
  }
 }
}
