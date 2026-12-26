import lockfile from 'proper-lockfile';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {cpus,loadavg} from 'node:os';
import {promisify} from 'node:util';
import {readHostMemory} from './host-memory-admission.ts';

import {heavySlots} from './exec-load.ts';
export {heavySlots} from './exec-load.ts';
const execute=promisify(execFile), interval=3000;
/** A command that waited this long starts although the slots or the machine are busy, one per `overdueGapMs`: a dev server that stays
 * up (over 384 MiB, so it always holds a slot) or a machine that is never idle must not keep every later command waiting for ever. */
export const admissionLimits={maxWaitMs:10*60_000,overdueGapMs:60_000,/** With a free slot and only the CPU busy: agents' commands run at a low priority, and many only wait (ssh, sleep). */cpuWaitMs:30_000};
export function admissionCandidate(background:boolean,timeoutMs?:number){return background||(timeoutMs??0)>120000;}
/** Programs that work elsewhere or only wait and pass text on. */
const lightPrograms=new Set(['ssh','sleep','echo','printf','cat','head','tail','grep','cut','tr','wc','date','true','false','cd','test','[','kill','uptime']);
/**
 * A command made only of `lightPrograms` (`ssh host '…'`, `sleep 60; ssh host cat status`) takes no slot: its work is on another
 * computer. Anything this simple reading does not understand (substitutions, loops, here-documents) counts as heavy.
 */
export function lightCommand(command:string):boolean{
 const bare=command.replace(/'[^']*'/g,'_').replace(/"(?:[^"\\`$]|\\.|\$(?!\())*"/g,'_');
 if(/["'`(){}]|<<|\\/.test(bare))return false;
 const parts=bare.replace(/\d*>&\d+|&>/g,' ').split(/\|\||&&|[;|&\n]/).map(part=>part.trim()).filter(Boolean);
 return parts.length>0&&parts.every(part=>lightPrograms.has(part.split(/\s+/).find(word=>!/^[A-Za-z_]\w*=/.test(word))??'true'));
}
interface Group {cpu:number;rss:number}
/** 'cpu': only the processors are busy; true: memory is short. */
type Busy=boolean|'cpu';
type Reading={at:number;groups:Map<number,Group>;busy:Busy};
/** Only numeric columns: no commands, arguments or environment leave ps. */
export function groupUsage(rows:string,roots:Set<number>){
 const groups=new Map<number,Group>();
 for(const line of rows.trim().split('\n')){
  const [p,time,r]=line.trim().split(/\s+/),pid=Number(p);if(!roots.has(pid)||!time)continue;
  const [days,clock]=time.includes('-')?time.split('-'):['0',time];
  const seconds=Number(days)*86400+clock!.split(':').reduce((sum,v)=>sum*60+Number(v),0),rss=Number(r)*1024;
  if(!Number.isFinite(seconds+rss))continue;
  const group=groups.get(pid)??{cpu:0,rss:0};group.cpu+=seconds;group.rss+=rss;groups.set(pid,group);
 }return groups;
}
const opts={timeout:2000,maxBuffer:4*1024**2,env:{LANG:'C',LC_ALL:'C'}};
const running=new Set<number>();
export function trackLocalCommand(pid:number|undefined){if(pid)running.add(pid);return ()=>{if(pid)running.delete(pid);};}
let lastCpu:{idle:number;total:number;at:number}|undefined;
/** A missed ps sample is not proof of a free slot. Known live launchers remain probes;
 * independent CPU and memory readings still apply. No process is signalled. */
export function sampledGroups(rows:string|null,roots:Set<number>){
 return rows!==null?groupUsage(rows,roots):new Map([...roots].map(pid=>[pid,{cpu:NaN,rss:0}]));
}
type Ticks={idle:number;total:number;at:number};
export function cpuSaturated(ticks:Ticks,previous:Ticks|undefined,load:number,cores:number){
 const elapsed=ticks.total-(previous?.total??0);
 if(!previous||ticks.at-previous.at>=15000||elapsed<=0)return load>cores;
 return (ticks.idle-previous.idle)/elapsed<=0.10;
}
/** Host-wide pressure is independent of the command process table. A disposable fixture can supply a stable host reading. */
export const localRunnerScan={read:()=>execute('/usr/bin/pgrep',['-f','(native-job-runner\\.mjs .*|(^|/)job-runner --aos-job=[[:alnum:]-]+) --aos-local$'],opts).then(r=>r.stdout,()=>'')};
export const commandHostPressure={read:async():Promise<Busy>=>{
 const cores=cpus(),ticks=cores.reduce((a,c)=>({idle:a.idle+c.times.idle,total:a.total+Object.values(c.times).reduce((x,y)=>x+y,0),at:a.at}),{idle:0,total:0,at:performance.now()});
 const cpu=cpuSaturated(ticks,lastCpu,loadavg()[0]!,cores.length);lastCpu=ticks;
 return ((await readHostMemory().catch(()=>null))?.level??1)>1||cpu&&'cpu';
}};
async function read():Promise<Reading>{
 const at=performance.now();
 // Also count local runners left by a draining generation/restart, without trusting a persisted PID or signalling anything.
 const [runners,rows,busy]=await Promise.all([
  localRunnerScan.read(),
  execute('/bin/ps',['-A','-o','pgid=,time=,rss='],opts).then(r=>r.stdout,()=>null),commandHostPressure.read(),
 ]);
 const roots=new Set([...running,...runners.trim().split(/\s+/).map(Number).filter(pid=>pid>1)]);
 return {at,groups:sampledGroups(rows,roots),busy};
}
export function occupied(now:Reading,old:Reading|undefined){
 let count=0;for(const [pid,group] of now.groups){const prev=old?.groups.get(pid),ms=now.at-(old?.at??0);
  // Unknown groups are probes: reserve their place until a fresh window can classify them. RSS must persist too.
  if(!prev||!Number.isFinite(group.cpu-prev.cpu)||group.cpu<prev.cpu||ms<1500||ms>15000||(group.cpu-prev.cpu)*1000/ms>=0.5||Math.min(group.rss,prev.rss)>=384*1024**2)count++;
 }return count;
}
interface Ticket {since:number;privateRoot?:string;signal?:AbortSignal;note:(reason:string)=>void;go:(release:()=>void)=>void;fail:(error:unknown)=>void}
/** One FIFO shared by every conversation in Control. No work, process, interval or timer when the queue drains. */
export class CommandAdmission {
 private queue=new Set<Ticket>();private starting=0;private active=false;private previous?:Reading;private next=0;private lastOverdue=-Infinity;
 constructor(private sample=read,private limit=heavySlots,private delay=interval,private limits=admissionLimits){}
 get capacity(){return this.limit();}
 /** Effective owner setting; used for future starts only. One admission gate per Control. */
 configure(slots:number){this.limit=()=>slots;}
 wait(signal?:AbortSignal,note:(reason:string)=>void=()=>{},privateRoot?:string):Promise<()=>void>{
  signal?.throwIfAborted();return new Promise((resolve,reject)=>{
   const abort=()=>{this.queue.delete(ticket);reject(signal?.reason);};
   const ticket={since:performance.now(),privateRoot,signal,note,fail:(error:unknown)=>{this.queue.delete(ticket);signal?.removeEventListener('abort',abort);reject(error);},go:(release:()=>void)=>{signal?.removeEventListener('abort',abort);this.starting++;let held=true;resolve(()=>{if(held){held=false;this.starting--;release();}});}};
   this.queue.add(ticket);signal?.addEventListener('abort',abort,{once:true});note('Waiting for local CPU/RAM admission');void this.pump();
  });
 }
 private async pump(){
  if(this.active)return;this.active=true;
  try{while(this.queue.size){
   const ms=this.next-performance.now();if(ms>0)await new Promise(done=>setTimeout(done,ms));if(!this.queue.size)break;
   // Cross-generation probe lease. The directory belongs to Control, never the command's cwd.
   // Hold through launcher setup; after spawn, all generations can see the runner's group.
   const root=this.queue.values().next().value?.privateRoot;
   let unlock:(()=>Promise<void>)|undefined,compromised=false;
   if(root){try{unlock=await lockfile.lock(root,{lockfilePath:join(root,'.heavy-command-probe.lock'),stale:30000,retries:0,onCompromised:()=>{compromised=true;}});}
    catch(error){if((error as NodeJS.ErrnoException).code==='ELOCKED'){
     this.next=performance.now()+this.delay;for(const t of this.queue)t.note('Waiting: another Control is admitting a local command');continue;
    }/* The lease only keeps two generations apart: without it commands still start. */}}
   let holders=1;const release=()=>{if(--holders===0)void unlock?.().catch(()=>{});};
   try{
   // Fail open on a platform without ps: observability failure must not strand the run.
   const now=await this.sample().catch(()=>({at:performance.now(),busy:false,groups:new Map<number,Group>()}));
   const slots=compromised?0:this.limit()-this.starting-occupied(now,this.previous);this.previous=now;this.next=performance.now()+this.delay;
   const head=this.queue.values().next().value,at=performance.now();
   let free=!now.busy?slots:now.busy==='cpu'&&slots>0&&head&&at-head.since>=this.limits.cpuWaitMs?1:0;
   if(free<=0&&!compromised&&!this.starting&&head&&at-head.since>=this.limits.maxWaitMs&&at-this.lastOverdue>=this.limits.overdueGapMs){free=1;this.lastOverdue=at;}
   for(const t of this.queue){if(free>0){free--;this.queue.delete(t);t.note('');holders++;t.go(release);}else t.note(now.busy?'Waiting: local CPU or memory pressure':'Waiting: local heavy-command slots occupied');}
   }finally{release();}
  }}finally{this.active=false;}
 }
}
export const commandAdmission=new CommandAdmission();
