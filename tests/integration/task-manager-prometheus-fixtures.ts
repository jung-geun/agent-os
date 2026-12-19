// A stand-in for Control's Prometheus proxy (/api/system/task-manager/prometheus{,/query,/query_range}) for the UI audit and the
// screenshots: the collector's status and plausible series for every query the 작업 관리자 sends (task-manager-promql.ts), shaped by
// what the query asks for (k="…" labels, by cpu/device/mountpoint). Not a PromQL engine — it recognises the task manager's queries.
import type {CollectorStatus,PromQueryResult,PromSeries} from '@agent-os/contracts/metrics-collector';
import {statusbarExpressions,summaryExpressions} from '../../apps/web/src/task-manager-promql.ts';

const gib=1024**3;
export function collectorStatus(state:'running'|'disabled'|'installing'='running'):CollectorStatus{
 const enabled=state!=='disabled';
 return {enabled,phase:state,queryable:state==='running',message:state==='installing'?'Prometheus 3.13.7 내려받는 중':null,lastError:null,
  progress:state==='installing'?{kind:'prometheus',receivedBytes:61*1024**2,totalBytes:118*1024**2}:null,
  settings:{scrapeIntervalSec:5,retentionDays:15,maxMB:2048,memoryLimitMB:256,prometheusPort:39090,exporterPort:39100},
  processes:enabled?[{kind:'prometheus',version:'3.13.7',installed:state==='running',running:state==='running',pid:state==='running'?48211:null,port:39090,rssBytes:state==='running'?46*1024**2:null,startedAt:Date.now()-3*86400_000},{kind:'node_exporter',version:'1.13.1',installed:state==='running',running:state==='running',pid:state==='running'?48207:null,port:39100,rssBytes:state==='running'?21*1024**2:null,startedAt:Date.now()-3*86400_000}]:[],
  targets:state==='running'?[{job:'node',health:'up',lastScrapeAt:Date.now()-2000,lastScrapeSeconds:0.02,lastError:null},{job:'agentos',health:'up',lastScrapeAt:Date.now()-6000,lastScrapeSeconds:0.08,lastError:null},{job:'prometheus',health:'up',lastScrapeAt:Date.now()-9000,lastScrapeSeconds:0.01,lastError:null}]:[],
  storage:{path:'/Users/owner/Library/Application Support/AgentOS/runtime/prometheus/data',bytes:state==='running'?184*1024**2:null,headSeries:state==='running'?1607:null,oldestAt:state==='running'?Date.now()-3*86400_000:null},
  leader:true,platform:'darwin-arm64'};
}
/** A smooth, repeatable wave (no randomness: screenshots and audits stay stable). */
const wave=(seed:number,base:number,spread:number)=>(t:number)=>Math.max(0,base+spread*(Math.sin(t/37+seed)*0.6+Math.sin(t/11+seed*3)*0.3+Math.sin(t/5+seed*7)*0.1));
function points(start:number,end:number,step:number,value:(t:number)=>number):[number,number][]{
 const out:[number,number][]=[];
 for(let t=start;t<=end;t+=step)out.push([t*1000,value(t)]);
 return out;
}
const summaryValues:Record<string,(t:number)=>number>={
 cpu:wave(1,28,18),cpuUser:wave(1,19,12),cpuSystem:wave(1,9,6),cpuCount:()=>10,cpuHz:()=>3.49e9,load1:wave(2,4.2,1.5),load5:()=>3.8,load15:()=>3.5,uptime:t=>259_200+t%1000,
 memUsed:wave(3,22.4*gib,0.6*gib),memTotal:()=>32*gib,memAvailable:wave(3,9.1*gib,0.5*gib),memCompressed:()=>3.1*gib,memWired:()=>4.2*gib,memCached:()=>7.8*gib,swapUsed:()=>2.9*gib,swapTotal:()=>4*gib,memPressure:()=>0,
 gpu:wave(4,18,14),npuPower:t=>Math.max(0,Math.sin(t/23)*0.9),npuActive:()=>1,power:wave(5,11.4,4),temperature:wave(6,52,4),processes:()=>612,
};
/** The desktop status surfaces' query (statusbarExpressions): the shared numbers plus AgentOS's memory composition, disk and network. */
const statusbarValues:Record<string,(t:number)=>number>={
 ...summaryValues,memWired:()=>4.2*gib,memCompressed:()=>3.1*gib,memCached:()=>7.8*gib,memFree:()=>1.0*gib,
 rx:wave(50,160_000,120_000),tx:wave(60,42_000,30_000),diskTotal:()=>994*gib,diskFree:()=>212*gib,diskImportant:()=>261*gib,age:()=>2,
 // The Neural Engine draw of Control's sample (ui-window-audit-fixtures.ts), so its description and the collector's value agree.
 npuPower:()=>0.96,
};
const statusbarKeys=Object.keys(statusbarExpressions({fn:'irate',window:'20s'}));
/** Whether a query is the status surfaces' (it alone carries the `age` key). */
export const isStatusbarQuery=(expr:string)=>expr.includes('"k", "age"');
function series(labels:Record<string,string>,start:number,end:number,step:number,value:(t:number)=>number):PromSeries{return {labels,points:points(start,end,step,value)};}
function result(list:PromSeries[]):PromQueryResult{return {resultType:'matrix',series:list,truncated:false,warnings:[]};}

/** query_range: the task manager's live queries by shape, the 기록 charts with one or a few labelled lines. */
export function prometheusRange(query:URLSearchParams):PromQueryResult{
 const expr=query.get('query')??'',end=Number(query.get('end')??Date.now()/1000),start=Number(query.get('start')??end-3600),step=Math.max(1,Number(query.get('step')??15));
 const keys=[...expr.matchAll(/"k", "([a-zA-Z0-9]+)"/g)].map(match=>match[1]!);
 if(isStatusbarQuery(expr))return result(keys.filter(key=>statusbarKeys.includes(key)&&statusbarValues[key]).map(key=>series({k:key},start,end,step,statusbarValues[key]!)));
 // the summary query (k= one per summary key)
 if(keys.length&&keys.every(key=>key in summaryExpressions({fn:'irate',window:'20s'})))
  return result(keys.filter(key=>summaryValues[key]).map(key=>series({k:key},start,end,step,summaryValues[key]!)));
 if(expr.startsWith('100 * (1 - avg by (cpu)'))return result(Array.from({length:10},(_,cpu)=>series({cpu:String(cpu)},start,end,step,wave(cpu+10,cpu<4?40:18,cpu<4?25:12))));
 if(keys.includes('active'))return result(['disk0','disk4'].flatMap((device,index)=>[
  series({device,k:'read'},start,end,step,wave(20+index,index?400_000:2_400_000,index?300_000:1_800_000)),series({device,k:'write'},start,end,step,wave(30+index,index?90_000:600_000,index?60_000:500_000)),
  series({device,k:'active'},start,end,step,wave(40+index,index?2:6,index?1.5:5)),series({device,k:'latency'},start,end,step,()=>0.00031)]));
 if(keys.includes('rx'))return result(['en0','en1'].flatMap((device,index)=>[
  series({device,k:'rx'},start,end,step,wave(50+index,index?900:160_000,index?600:120_000)),series({device,k:'tx'},start,end,step,wave(60+index,index?400:42_000,index?300:30_000))]));
 // 기록 charts: label sets the charts group by
 const by=/by \(([a-z_, ]+)\)/.exec(expr)?.[1]?.split(',').map(item=>item.trim());
 if(by?.length){
  const values:Record<string,string[]>={mode:['user','system','iowait'],mountpoint:['/','/Volumes/외장 백업 디스크 (Time Machine)'],process:['Google Chrome Helper (Renderer)','node','WindowServer','Visual Studio Code Helper (Plugin)'],kind:['input','output','cache_read'],model:['claude-opus-4-1','gpt-5'],outcome:['ok','error'],tool:['exec','read_file','web_fetch'],role:['main','coding','task'],channel:['console','discord'],provider:['anthropic'],window:['five_hour','seven_day'],project:['agentos-next','homelab'],job:['node','agentos','prometheus']};
  const first=by[0]!,names=values[first]??['a','b'];
  return result(names.map((name,index)=>series(Object.fromEntries(by.map(key=>[key,key===first?name:(values[key]?.[0]??'x')])),start,end,step,wave(70+index,10+index*5,6))));
 }
 if(/mountpoint|node_filesystem/.test(expr))return result([series({mountpoint:'/'},start,end,step,()=>78.6),series({mountpoint:'/Volumes/외장 백업 디스크 (Time Machine)'},start,end,step,()=>52.5)]);
 return result([series({},start,end,step,wave(90,expr.includes('bytes')?3*gib:20,expr.includes('bytes')?0.4*gib:10))]);
}
/** Instant queries: the volumes of the 모니터's disk view. */
export function prometheusInstant(query:URLSearchParams):PromQueryResult{
 const expr=query.get('query')??'',at=Date.now();
 if(isStatusbarQuery(expr)){const t=Math.floor(at/1000);return {resultType:'vector',truncated:false,warnings:[],series:statusbarKeys.filter(key=>statusbarValues[key]).map(key=>({labels:{k:key},points:[[at,statusbarValues[key]!(t)] as [number,number]]}))};}
 if(expr.includes('node_filesystem_size_bytes'))return {resultType:'vector',truncated:false,warnings:[],series:[
  {labels:{device:'/dev/disk3s1s1',mountpoint:'/',fstype:'apfs',k:'size'},points:[[at,994*gib]]},{labels:{device:'/dev/disk3s1s1',mountpoint:'/',fstype:'apfs',k:'avail'},points:[[at,212*gib]]},
  {labels:{device:'/dev/disk3s5',mountpoint:'/System/Volumes/Data',fstype:'apfs',k:'size'},points:[[at,994*gib]]},{labels:{device:'/dev/disk3s5',mountpoint:'/System/Volumes/Data',fstype:'apfs',k:'avail'},points:[[at,212*gib]]},
  {labels:{device:'/dev/disk5s1',mountpoint:'/Volumes/외장 백업 디스크 (Time Machine)',fstype:'apfs',k:'size'},points:[[at,4000*gib]]},{labels:{device:'/dev/disk5s1',mountpoint:'/Volumes/외장 백업 디스크 (Time Machine)',fstype:'apfs',k:'avail'},points:[[at,1900*gib]]}]};
 return {resultType:'vector',truncated:false,warnings:[],series:[{labels:{},points:[[at,1]]}]};
}
