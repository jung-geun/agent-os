import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {TaskCommandView} from '@agent-os/contracts/task-manager';
import type {ExecLink} from './native-job-process.ts';
import {commandAdmission,groupUsage,occupied} from './exec-admission.ts';
import {maskCommand} from './task-manager-parse.ts';

const execute=promisify(execFile);
type ObservedLink=Pick<ExecLink,'identity'|'admission'>;
const entries=new Map<ObservedLink,{pid?:number;label:string;wait:string}>();
/** Retain only pre-masked text and only until the tool settles. Identity never comes from a PID lookup. */
export function observeLocal(link:ObservedLink|undefined,command:string){
 if(!link?.identity)return;
 const entry:{pid?:number;label:string;wait:string}={label:maskCommand(link.identity.mask(command),120),wait:''};entries.set(link,entry);
 return {wait:(reason:string)=>{entry.wait=reason;link.admission?.(reason);},started:(pid:number|undefined)=>{entry.pid=pid;},close:()=>{entries.delete(link);}};
}
let last:{at:number;groups:ReturnType<typeof groupUsage>}|undefined;
let cached:{at:number;values:Promise<Map<number,{cpu:number|null;rss:number;slot:string}>>}|undefined;
function metrics(pids:Set<number>){
 const at=performance.now();if(cached&&at-cached.at<1500)return cached.values;
 const values=(async()=>{const rows=await execute('/bin/ps',['-A','-o','pgid=,time=,rss='],{timeout:1800,maxBuffer:4*1024**2,env:{LC_ALL:'C'}});
  const groups=groupUsage(rows.stdout,pids),old=last;last={at,groups};
  return new Map([...groups].map(([pid,g])=>{const prev=old?.groups.get(pid),ms=at-(old?.at??0),cpu=prev&&ms>=1500&&ms<15000?Math.max(0,100000*(g.cpu-prev.cpu)/ms):null;
   const slot=cpu===null?'measuring':occupied({at,busy:false,groups:new Map([[pid,g]])},old?{...old,busy:false}:undefined)?'heavy':'light';return [pid,{cpu,rss:g.rss,slot}];}));
 })().catch(()=>new Map<number,{cpu:number|null;rss:number;slot:string}>());cached={at,values};return values;
}
export async function localCommands():Promise<TaskCommandView>{
 const pids=new Set([...entries.values()].flatMap(e=>e.pid?[e.pid]:[])),values=pids.size?await metrics(pids):new Map();
 return {limit:commandAdmission.capacity,commands:[...entries].slice(0,128).map(([link,e])=>{const id=link.identity!,m=e.pid?values.get(e.pid):null;
  return {sessionId:id.sessionId,runId:id.runId,jobId:id.jobId??null,command:e.label,state:e.wait||(e.pid?m?.slot??'running':'starting'),cpuPercent:m?.cpu??null,rssBytes:m?.rss??null};})};
}
/** Summary is also visible to managers: identifiers, not another conversation's text or paths. */
export function commandSummary(view:TaskCommandView,label?:(cmd:string)=>string){return ['Local heavy slots: '+view.limit,...view.commands.slice(0,16).map(c=>'  '+c.sessionId+' / '+(c.jobId??c.runId)+(label?' · '+label(c.command):'')+' · '+c.state+' · CPU '+(c.cpuPercent===null?'—':c.cpuPercent.toFixed(0)+'%')+' · RSS '+(c.rssBytes===null?'—':Math.round(c.rssBytes/1048576)+' MiB'))].join('\n');}
