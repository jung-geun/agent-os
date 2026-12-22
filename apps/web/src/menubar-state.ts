import {decimal1} from './format.ts';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';
import type {MetricPoint} from './metric-history.ts';
import {acceleratorHeading,acceleratorReadout,acceleratorStateLabel} from './accelerator-state.ts';
import type {MetricTabKey} from './system-metrics-tabs.ts';
import {sourceLabel,type MetricsSource} from './system-metrics-source.ts';

/** The system items (one shared metrics sample) and the agent items (GET /api/native-agent/statusbar, statusbar-agent-*.tsx). */
export type SystemItemId='cpu'|'memory'|'network'|'disk'|'sensors'|'host';
export type AgentItemId='agent'|'quota'|'tokens';
export type MenubarItemId=SystemItemId|AgentItemId;
export const menubarItemIds:readonly SystemItemId[]=['cpu','memory','network','disk','sensors','host'];
export const agentItemIds:readonly AgentItemId[]=['agent','quota','tokens'];
export const isAgentItem=(id:MenubarItemId):id is AgentItemId=>(agentItemIds as readonly string[]).includes(id);
/** The items one phone-layout button opens (with a segmented control inside its popover). */
export const menubarGroupOf=(id:MenubarItemId):readonly MenubarItemId[]=>isAgentItem(id)?agentItemIds:menubarItemIds;
/** Each metric item opens the resource monitor on the tab that owns the same measurement. */
export const menubarMonitorTab:Record<Exclude<SystemItemId,'host'>,MetricTabKey>={cpu:'cpu',memory:'memory',network:'network',disk:'disk',sensors:'sensors'};

/** One compact threshold for the desktop: the widget band and icon-only menu bar items switch together. */
export const compactDesktopQuery='(max-width:983px),(max-height:760px)';
export function isCompactDesktop(width:number,height:number){return width<984||height<761;}
export type MenubarLayout='full'|'icons'|'single';
/** Full readouts on wide screens, icon-only 44px items when compact, and one status button on phones where six targets cannot fit. */
export function menubarLayout(width:number,height:number):MenubarLayout{return width<600?'single':isCompactDesktop(width,height)?'icons':'full';}

/**
 * The three agent items get their own readouts only where the bar has room for them beside the six system items (full layout and
 * at least 1440px wide (measured: the expanded bar needs about 1380px); narrower, they fold into one 에이전트 button whose popover switches between them. Keep in step with the
 * brand rule in menubar.css.
 */
export const agentItemsMinWidth=1440;
export function agentItemsExpanded(width:number,height:number){return menubarLayout(width,height)==='full'&&width>=agentItemsMinWidth;}

/** Clamps a popover centred under its item so it stays fully inside the viewport. */
export function popoverLeft(anchorCenter:number,width:number,viewport:number,margin=8){
 return Math.max(margin,Math.min(anchorCenter-width/2,viewport-width-margin));
}

/** Menu bar numbers: a missing reading is a dash, never 0. */
export function menubarPercent(value:number|null|undefined){return value==null||!Number.isFinite(value)?'—':Math.round(value)+'%';}
const rateUnits=['K','M','G'];
/** Short menu bar rate (binary units, like the monitor's KiB/MiB): 117K/s, 1.4M/s. */
export function menubarRate(bytesPerSecond:number|null|undefined){
 if(bytesPerSecond==null||!Number.isFinite(bytesPerSecond)||bytesPerSecond<0)return '—';
 if(bytesPerSecond<1024)return Math.round(bytesPerSecond)+'B/s';
 let size=bytesPerSecond/1024,index=0;
 while(size>=1024&&index<rateUnits.length-1){size/=1024;index++;}
 return (size<10?Math.round(size*10)/10:Math.round(size))+rateUnits[index]!+'/s';
}

/**
 * What every status surface needs from the one shared metrics query (system-metrics-query.tsx): the current values, where they come
 * from (Prometheus, or Control's snapshot without the collector) and the graph history (Prometheus only; `gapMs` breaks its lines).
 */
export interface MetricsView {snapshot:SystemMetrics|undefined;stale:boolean;authorized:boolean;error:Error|null;history:readonly MetricPoint[];source:MetricsSource;gapMs:number}
/** The source line: "Prometheus · 5초 수집", "수집기 꺼짐 · 현재 값만", or why the values are not current. */
export function metricsSampling(view:Pick<MetricsView,'snapshot'|'stale'|'authorized'|'error'|'source'>){
 return !view.authorized?'인증 만료 · 갱신 중지':view.error?view.snapshot?'연결 오류 · 마지막 표본':'연결 오류 · 측정 불가':!view.snapshot?'표본 대기':view.stale?'오래된 표본 · 현재 값 아님':sourceLabel(view.source);
}
/** Whether the graphs have a history to draw (the collector); otherwise their place says how to get one. */
export const hasHistory=(view:Pick<MetricsView,'source'>)=>view.source.kind==='prometheus';
/** How often the values refresh, for the "다시 시도" hint: the scrape interval with the collector, Control's 5 s sample without. */
export const refreshSeconds=(view:Pick<MetricsView,'source'>)=>view.source.kind==='prometheus'?Math.max(5,view.source.scrapeSec):5;
type Host=SystemMetrics['host'];
const knownCapacity=(used:number|null|undefined,total:number):used is number=>used!=null&&Number.isFinite(used)&&Number.isFinite(total)&&total>0&&used>=0&&used<=total;
function memoryUsedBytes(memory:Host['memory']|undefined){return memory&&knownCapacity(memory.breakdown?.usedBytes,memory.totalBytes)?memory.breakdown!.usedBytes:null;}
/** APFS-aware use estimate: "important" availability includes purgeable space macOS can reclaim. */
function diskUsedBytes(disk:Host['disk']|undefined){return disk&&knownCapacity(disk.availableImportantBytes,disk.totalBytes)?disk.totalBytes-disk.availableImportantBytes:null;}
export function memoryUsedPercent(memory:Host['memory']|undefined){const used=memoryUsedBytes(memory);return used===null?null:used/memory!.totalBytes*100;}
export function diskUsedPercent(disk:Host['disk']|undefined){const used=diskUsedBytes(disk);return used===null?null:used/disk!.totalBytes*100;}
export const diskEstimateNote='APFS 회수 가능 공간을 반영한 디스크 사용 추정';
/** Binary capacity, like 작업 관리자 (GB/TB) and the popover (GiB/TiB). Use one common unit for the pair. */
export function menubarCapacity(used:number|null,total:number,digits=1){
 if(!knownCapacity(used,total))return '—';
 const big=total>=1024**4,unit=big?1024**4:1024**3,format=big||digits===1?decimal1:integer;
 return `${format.format(used/unit)} / ${format.format(total/unit)} ${big?'TB':'GB'}`;
}
const integer=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:0});

export interface HostConnectionInput {items:readonly {status:'unseen'|'online'|'stale'}[]|undefined;error:unknown;active:number;uncertain:number;earlierUncertain:boolean}
export type HostConnectionState='error'|'loading'|'online'|'stale'|'unregistered';
/** Control-connection honesty: unread state is never online, and in-flight or unconfirmed tool use stays visible. */
export function hostConnectionSummary({items,error,active,uncertain,earlierUncertain}:HostConnectionInput){
 const online=items?.filter(item=>item.status==='online').length??0;
 const state:HostConnectionState=error?'error':!items?'loading':online?'online':items.length?'stale':'unregistered';
 const value=state==='error'?'확인 실패':state==='loading'?'확인 중':state==='online'?online+'개 온라인':state==='stale'?'응답 대기':'미등록';
 const extras=[...active>0?['도구 '+active+'개 진행']:[],...uncertain>0?['결과 미확인 '+uncertain+'개']:[],...earlierUncertain?['이전 미확인 기록']:[]];
 return {state,online,value,extras,attention:state==='error'||uncertain>0||earlierUncertain};
}
export type Readiness={ready:boolean}|undefined;
export function readinessLabel(health:Readiness){return !health?'확인 중':health.ready?'작업 접수 가능':'작업 접수 확인 필요';}

export type ItemState='ok'|'stale'|'unavailable'|'attention';
/** `tone` colours an agent item's value (the quota left: green, amber, red). */
export interface MenubarItemSummary {id:MenubarItemId;label:string;value:string;secondary?:string;accessibleName:string;state:ItemState;tone?:'ok'|'warn'|'bad'}
/** Menu bar readouts from the shared sample only. Names include the value; unavailable readings say so instead of 0. */
export function menubarSummaries(view:MetricsView,host:HostConnectionInput,health:Readiness):MenubarItemSummary[]{
 const h=view.snapshot?.host,stale=!!view.snapshot&&view.stale,suffix=stale?', 최신 표본 아님':'';
 const missing=view.snapshot?'측정 불가':'측정 대기';
 const metric=(id:MenubarItemId,label:string,name:string,value:string):MenubarItemSummary=>({id,label,value,accessibleName:name+' '+(value==='—'?missing:value)+suffix,state:value==='—'?'unavailable':stale?'stale':'ok'});
 const rx=menubarRate(h?.network?.receivedBytesPerSecond),tx=menubarRate(h?.network?.sentBytesPerSecond);
 const gpu=menubarPercent(h?.gpu?.usagePercent),power=h?.power?Math.round(h.power.totalWatts*10)/10+' W':missing;
 const npuItems=h?.accelerators??[],npu=npuItems.length?', '+acceleratorHeading(npuItems)+' '+acceleratorReadout(npuItems[0]!)+(npuItems[0]!.state?' '+acceleratorStateLabel[npuItems[0]!.state]:''):'';
 const memory=menubarCapacity(memoryUsedBytes(h?.memory),h?.memory.totalBytes??0),disk=menubarCapacity(diskUsedBytes(h?.disk),h?.disk?.totalBytes??0,0);
 const connection=hostConnectionSummary(host);
 return [
  metric('cpu','CPU','CPU',menubarPercent(h?.cpu.usagePercent)),
  metric('memory','메모리','메모리',memory==='—'?memory:menubarPercent(memoryUsedPercent(h?.memory))+' · '+memory),
  h?.network?{id:'network',label:'네트워크',value:'↓'+rx,secondary:'↑'+tx,accessibleName:'네트워크 수신 '+rx+', 송신 '+tx+suffix,state:stale?'stale':'ok'}:metric('network','네트워크','네트워크','—'),
  metric('disk','디스크',diskEstimateNote,disk),
  {...metric('sensors','GPU','센서 GPU',gpu),accessibleName:'센서 GPU '+(gpu==='—'?missing:gpu)+npu+', 전력 '+power+suffix,state:!h?.gpu&&!h?.power?'unavailable':stale?'stale':'ok'},
  {id:'host',label:'호스트',value:connection.value,accessibleName:'호스트 연결 · 제어 연결 '+connection.value+(connection.extras.length?' · '+connection.extras.join(' · '):'')+' · AgentOS '+readinessLabel(health),state:connection.attention||health?.ready===false?'attention':connection.state==='loading'?'stale':'ok'},
 ];
}
