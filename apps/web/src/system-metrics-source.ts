import type {CollectorStatus} from '@agent-os/contracts/metrics-collector';
import type {SystemMetrics} from '@agent-os/contracts/system-metrics';

/*
 * Where the desktop's status surfaces (menu bar items and popovers, 시스템 리소스 widget) get their numbers: pure rules, tested without
 * a browser (tests/integration/system-metrics-source.test.ts).
 *
 * - With a queryable collector: every number Prometheus has (node_exporter and AgentOS's own GET /metrics series, statusbarExpressions
 *   in task-manager-promql.ts) comes from one shared query and its graphs from the same query over the graph window; Control's
 *   /api/system/metrics snapshot (read every 30 s then) only fills what is not a time series: the public IP, the Neural Engine's
 *   description and state, the interface count, the unavailable-sensor issues, and any value Prometheus did not return.
 * - Without one (off, installing, failed, unsupported, not the owner, a failing query): the snapshot every 5 s, current values only;
 *   the graph places say how to get history, like the 작업 관리자 (fallbackReason in task-manager-live.tsx).
 */
export type CollectorState='off'|'installing'|'starting'|'error'|'unsupported'|'checking'|'unavailable'|'query-failed';
export type MetricsSource={kind:'prometheus';scrapeSec:number}|{kind:'snapshot';collector:CollectorState};

export function collectorState(status:CollectorStatus|undefined,statusError:Error|null,queryError:Error|null):CollectorState{
 if(statusError)return 'unavailable';
 if(!status)return 'checking';
 if(!status.enabled)return 'off';
 if(status.phase==='installing')return 'installing';
 if(status.phase==='unsupported')return 'unsupported';
 if(status.phase==='error')return 'error';
 if(queryError)return 'query-failed';
 return status.queryable?'checking':'starting';
}
const collectorLabel:Record<CollectorState,string>={off:'수집기 꺼짐',installing:'수집기 설치 중',starting:'수집기 시작 중',error:'수집기 오류',unsupported:'수집기 미지원',checking:'수집기 확인 중',unavailable:'수집기 확인 불가','query-failed':'수집기 질의 실패'};
/** The source line under a popover and in the widget: "Prometheus · 5초 수집" or "수집기 꺼짐 · 현재 값만". */
export function sourceLabel(source:MetricsSource):string{
 return source.kind==='prometheus'?'Prometheus · '+source.scrapeSec+'초 수집':collectorLabel[source.collector]+' · 현재 값만';
}
/** The one line shown where a graph would be when there is no collector history. */
export function historyOffNote(collector:CollectorState):string{
 switch(collector){
  case 'off':return '수집기를 켜면 기록이 보입니다.';
  case 'installing':return '수집기 설치가 끝나면 기록이 보입니다.';
  case 'starting':return '수집기가 시작되면 기록이 보입니다.';
  case 'checking':return '수집기를 확인하는 중입니다.';
  case 'unsupported':return '이 플랫폼은 수집기를 지원하지 않아 기록이 없습니다.';
  case 'unavailable':return '수집기 상태를 읽지 못해 기록이 없습니다.';
  case 'error':case 'query-failed':return '수집기 문제로 기록을 불러오지 못했습니다.';
 }
}

/** The newest scrape older than this reads as stale (a collector that stopped scraping), whatever the query returned. */
export const promStaleSec=(scrapeSec:number)=>Math.max(15,3*scrapeSec);
const finite=(value:number|undefined):value is number=>value!==undefined&&Number.isFinite(value);
const bytes=(value:number|undefined)=>finite(value)&&value>=0?Math.round(value):undefined;
const pressure=['normal','warning','critical'] as const;

/** The stand-in for fields Prometheus has no series for while the first snapshot has not arrived. */
function emptySnapshot(at:number):SystemMetrics{
 return {sampledAt:at,reportedAt:at,host:{platform:'',architecture:'',uptimeSeconds:0,publicIp:null,cpu:{logicalCores:1,usagePercent:null,userPercent:null,systemPercent:null,loadAverage:[0,0,0]},
  memory:{totalBytes:0,freeBytes:0,breakdown:null},memoryPressure:null,processes:null,disk:null,gpu:null,accelerators:null,network:null,power:null},
  control:{rssBytes:0,uptimeSeconds:0},compute:null,issues:[]};
}

/**
 * The snapshot shape the status views draw, with every value Prometheus returned (newest point per key, statusbarExpressions) in place
 * of the snapshot's: a value Prometheus did not return keeps the snapshot's (its current value only; there is no history for it).
 */
export function mergePrometheus(base:SystemMetrics|undefined,values:Record<string,number>,at:number):SystemMetrics{
 const snapshot=base??emptySnapshot(at),host=snapshot.host,v=values;
 const percent=(value:number|undefined)=>finite(value)?Math.min(100,Math.max(0,value)):undefined;
 const cpuUsage=percent(v.cpu),cpuUser=percent(v.cpuUser),cpuSystem=percent(v.cpuSystem);
 const loads=[v.load1,v.load5,v.load15];
 const cpu={
  logicalCores:finite(v.cpuCount)&&v.cpuCount>=1?Math.round(v.cpuCount):host.cpu.logicalCores,
  usagePercent:cpuUsage??host.cpu.usagePercent,userPercent:cpuUser??host.cpu.userPercent,systemPercent:cpuSystem??host.cpu.systemPercent,
  loadAverage:loads.every(value=>finite(value)&&value>=0)?loads as number[]:host.cpu.loadAverage,
 };
 // The memory bar needs a partition: used ⊇ wired + compressed, available = cached + free, used + available ≤ total.
 const total=bytes(v.memTotal),used=bytes(v.memUsed),wired=bytes(v.memWired),compressed=bytes(v.memCompressed),cached=bytes(v.memCached),free=bytes(v.memFree);
 let memory=host.memory;
 if(total!==undefined&&total>0){
  const breakdown=used!==undefined&&wired!==undefined&&compressed!==undefined&&cached!==undefined&&free!==undefined&&used>=wired+compressed&&used+cached+free<=total
   ?{usedBytes:used,availableBytes:cached+free,cachedBytes:cached,freeBytes:free,wiredBytes:wired,compressedBytes:compressed}:null;
  memory={totalBytes:total,freeBytes:free??Math.min(host.memory.freeBytes,total),breakdown:breakdown??(host.memory.totalBytes===total?host.memory.breakdown:null)};
 }
 // The "회수 포함" availability: the collector's series, else Control's (a Control without that series, or before its first scrape).
 const diskTotal=bytes(v.diskTotal),diskFree=bytes(v.diskFree);
 const fits=(value:number|null|undefined):value is number=>value!=null&&diskTotal!==undefined&&diskFree!==undefined&&value>=diskFree&&value<=diskTotal;
 const important=[bytes(v.diskImportant),host.disk?.availableImportantBytes].find(fits)??null;
 const disk=diskTotal!==undefined&&diskFree!==undefined&&diskFree<=diskTotal?{totalBytes:diskTotal,availableBytes:diskFree,availableImportantBytes:important}:host.disk;
 const gpu=percent(v.gpu);
 const network=finite(v.rx)&&finite(v.tx)&&v.rx>=0&&v.tx>=0?{receivedBytesPerSecond:v.rx,sentBytesPerSecond:v.tx,interfaceCount:host.network?.interfaceCount??1}:host.network;
 const power=finite(v.power)&&v.power>0?{totalWatts:v.power,scope:'system' as const}:host.power;
 // One accelerator (the usual Apple Neural Engine): its interval power/usage from Prometheus, its description and state from Control.
 const accelerators=host.accelerators?.length===1&&host.accelerators[0]!.source!=='presence'&&host.accelerators[0]!.source!=='power-state'
  ?[{...host.accelerators[0]!,...finite(v.npuPower)&&v.npuPower>=0?{powerWatts:v.npuPower}:{},...percent(v.npuUsage)!==undefined?{usagePercent:percent(v.npuUsage)!}:{}}]:host.accelerators;
 const level=finite(v.memPressure)?pressure[Math.round(v.memPressure)]:undefined;
 return {...snapshot,sampledAt:Math.round(at),reportedAt:Math.round(at),host:{...host,cpu,memory,disk,network,power,accelerators,
  gpu:gpu!==undefined?{usagePercent:gpu}:host.gpu,memoryPressure:level??host.memoryPressure,
  uptimeSeconds:finite(v.uptime)&&v.uptime>=0?v.uptime:host.uptimeSeconds}};
}
