import type {SystemMetrics} from '@agent-os/contracts/system-metrics';

export type ProcessCategory='cpu'|'memory'|'disk'|'network';
export type MetricIssue=SystemMetrics['issues'][number];
export interface MetricTab{key:string;label:string;process:ProcessCategory|null;issues:readonly MetricIssue[]}
/** One registry owns the resource-monitor categories: each process view and unavailable sensor belongs to exactly one tab. */
export const metricTabs=[
 {key:'overview',label:'개요',process:null,issues:[]},
 {key:'cpu',label:'CPU',process:'cpu',issues:[]},
 {key:'memory',label:'메모리',process:'memory',issues:['host_memory_breakdown_unavailable']},
 {key:'disk',label:'디스크',process:'disk',issues:['host_disk_unavailable','host_disk_capacity_unavailable']},
 {key:'network',label:'네트워크',process:'network',issues:['host_network_unavailable']},
 {key:'sensors',label:'센서·GPU',process:null,issues:['host_gpu_unavailable','host_power_unavailable']},
 {key:'compute',label:'Docker VM',process:null,issues:['compute_unavailable']},
] as const satisfies readonly MetricTab[];
export type MetricTabKey=typeof metricTabs[number]['key'];
export const metricTabIssues=(tab:MetricTab,issues:readonly MetricIssue[])=>tab.issues.filter(issue=>issues.includes(issue));
/** Arrow/Home/End target for a horizontal automatic-activation tablist, or null for other keys. */
export function tabKeyTarget(key:string,index:number,count:number):number|null{
 return key==='ArrowRight'?(index+1)%count:key==='ArrowLeft'?(index+count-1)%count:key==='Home'?0:key==='End'?count-1:null;
}

/** Same-document deep link (e.g. from a menu bar popover): never a route or URL state. An open monitor switches on the event; a monitor mounting within 10 s starts on the pending tab. */
const tabRequestEvent='agent-os:resource-monitor-tab',tabRequestTtlMs=10_000;
let pendingTab:{key:MetricTabKey;at:number}|null=null;
export function requestMetricTab(key:MetricTabKey){pendingTab={key,at:performance.now()};window.dispatchEvent(new CustomEvent<MetricTabKey>(tabRequestEvent,{detail:key}));}
export function pendingMetricTab():MetricTabKey|null{return pendingTab&&performance.now()-pendingTab.at<=tabRequestTtlMs?pendingTab.key:null;}
export function subscribeMetricTabRequests(listener:(key:MetricTabKey)=>void){
 pendingTab=null;
 const handle=(event:Event)=>{const key=event instanceof CustomEvent?event.detail:null;const tab=metricTabs.find(entry=>entry.key===key);if(tab){pendingTab=null;listener(tab.key);}};
 window.addEventListener(tabRequestEvent,handle);
 return ()=>window.removeEventListener(tabRequestEvent,handle);
}
