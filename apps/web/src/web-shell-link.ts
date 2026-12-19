import {ApiError} from './api.ts';
import type {ShellAck} from './web-shell-commands.ts';

/**
 * Transport of one rendered desktop: the `/api/shell/events` stream that registers this tab as a shell target, and the
 * `/api/shell/state` reports (presentation snapshot + command acknowledgements).
 *
 * Self-healing states are not owner problems: a report answered `stale_shell_target` (409) means the Control that answers
 * reports no longer holds this tab's registration (a zero-downtime update moved new requests to the next generation, or Control
 * restarted), so the stream is reopened and registers again on the Control that serves requests now. Short stream drops and
 * transient report failures are retried quietly. Only a condition that persists, or that the owner must act on (signed out,
 * forbidden), becomes a message, and that message says what to do.
 */
export interface ShellEventSource {readyState:number;close():void;addEventListener(type:string,listener:(event:MessageEvent<string>)=>void):void;onerror:((event:Event)=>void)|null}
export interface ShellLinkTimers {set(callback:()=>void,ms:number):unknown;clear(handle:unknown):void}
export interface ShellLinkOptions {
 clientId:string;
 /** Opens the shell event stream (production: a credentialed EventSource). */
 open(url:string):ShellEventSource;
 /** POST /api/shell/state. */
 post(body:Record<string,unknown>):Promise<unknown>;
 /** The presentation snapshot to report now (focused, windows, pins). */
 snapshot():Record<string,unknown>;
 onConnected(targetId:string):void;
 onCommand(data:string):void;
 onCancel(data:string):void;
 /** The owner-visible connection problem; '' clears it. */
 onProblem(message:string):void;
 timers?:ShellLinkTimers;
}
export const shellLinkLimits={reportDelayMs:180,firstRetryMs:250,maxReportBackoffMs:5_000,maxReopenBackoffMs:30_000,
 /** Consecutive stale answers (each followed by a fresh registration) before the owner is told. */staleReconnects:3,
 /** Consecutive transient report failures (about 8 s with the backoff) before the owner is told. */reportFailures:5,
 /** A dropped stream that has not come back within this time is shown. */streamGraceMs:15_000};
export const shellLinkMessages={
 stream:'바탕화면 연결이 끊긴 채 다시 연결되지 않고 있습니다. 자동으로 계속 다시 연결합니다 — 계속되면 AgentOS가 실행 중인지 확인하고 페이지를 새로고침하세요. 끊긴 동안의 에이전트 명령은 자동 재실행하지 않습니다.',
 stale:'바탕화면 연결을 여러 번 다시 맺었지만 서버가 이 화면을 인식하지 못합니다. 페이지를 새로고침하세요.',
 report:'바탕화면 상태를 서버에 보내지 못하고 있습니다. 자동으로 다시 시도합니다 — 계속되면 AgentOS가 실행 중인지 확인하세요.',
 signedOut:'로그인이 만료되어 바탕화면 연결을 멈췄습니다. 다시 로그인하면 이어집니다.',
 protocol:'바탕화면 연결 응답 형식을 확인하지 못했습니다. 페이지를 새로고침하세요.',
};
const CLOSED=2;
/** The Control answering reports does not hold this tab's registration (generation change or restart): register again. */
export function isStaleShellTarget(error:unknown){return error instanceof ApiError&&error.status===409&&error.code==='stale_shell_target';}
const defaultTimers:ShellLinkTimers={set:(callback,ms)=>setTimeout(callback,ms),clear:handle=>clearTimeout(handle as ReturnType<typeof setTimeout>)};

export class ShellLink {
 private readonly timers:ShellLinkTimers;
 private source:ShellEventSource|null=null;
 private connected=false;private stopped=true;private reporting=false;private dirty=true;
 private readonly acks:ShellAck[]=[];
 private reportTimer:unknown;private reopenTimer:unknown;private graceTimer:unknown;
 private reportFailures=0;private staleStreak=0;private reopenAttempts=0;private retryDelay=shellLinkLimits.firstRetryMs;
 private readonly problems={stream:'',report:''};private shown='';
 /** Streams opened so far (diagnostics and tests). */
 opened=0;
 constructor(readonly options:ShellLinkOptions){this.timers=options.timers??defaultTimers;}
 get isConnected(){return this.connected;}
 start(){if(!this.stopped)return;this.stopped=false;this.openStream();}
 stop(){
  this.stopped=true;this.connected=false;this.source?.close();this.source=null;
  for(const handle of [this.reportTimer,this.reopenTimer,this.graceTimer])if(handle!==undefined)this.timers.clear(handle);
  this.reportTimer=this.reopenTimer=this.graceTimer=undefined;
 }
 /** The snapshot changed: report it (debounced). Before the stream is registered nothing is sent; registration reports at once. */
 schedule(immediate=false){
  this.dirty=true;if(this.stopped||!this.connected)return;
  if(this.reportTimer!==undefined)this.timers.clear(this.reportTimer);
  this.reportTimer=this.timers.set(()=>{this.reportTimer=undefined;void this.report();},immediate?0:shellLinkLimits.reportDelayMs);
 }
 acknowledge(ack:ShellAck){this.acks.push(ack);this.schedule();}
 private setProblem(kind:keyof ShellLink['problems'],message:string){
  this.problems[kind]=message;const next=this.problems.report||this.problems.stream;
  if(next!==this.shown){this.shown=next;this.options.onProblem(next);}
 }
 private openStream(){
  this.source?.close();this.connected=false;this.opened++;
  const source=this.options.open('/api/shell/events?clientId='+encodeURIComponent(this.options.clientId));this.source=source;
  const current=()=>!this.stopped&&this.source===source;
  source.addEventListener('connected',event=>{
   if(!current())return;
   let targetId:unknown;try{targetId=(JSON.parse(event.data) as {targetId?:unknown}).targetId;}catch{targetId=undefined;}
   if(typeof targetId!=='string'){this.setProblem('stream',shellLinkMessages.protocol);return;}
   this.connected=true;this.reopenAttempts=0;
   if(this.graceTimer!==undefined){this.timers.clear(this.graceTimer);this.graceTimer=undefined;}
   this.setProblem('stream','');this.options.onConnected(targetId);this.schedule(true);
  });
  source.addEventListener('command',event=>{if(current())this.options.onCommand(event.data);});
  source.addEventListener('command-cancel',event=>{if(current())this.options.onCancel(event.data);});
  source.onerror=()=>{
   if(!current())return;
   // The server dropped this registration with the stream; reports wait for the next `connected`.
   this.connected=false;this.armGrace();
   // A stream the browser gave up on (an HTTP error answer) is reopened here; otherwise EventSource retries by itself.
   if(source.readyState===CLOSED)this.reopen(Math.min(shellLinkLimits.maxReopenBackoffMs,1000*2**this.reopenAttempts++));
  };
 }
 private armGrace(){
  if(this.graceTimer!==undefined)return;
  this.graceTimer=this.timers.set(()=>{this.graceTimer=undefined;if(!this.stopped&&!this.connected)this.setProblem('stream',shellLinkMessages.stream);},shellLinkLimits.streamGraceMs);
 }
 private reopen(delay:number){
  if(this.reopenTimer!==undefined)this.timers.clear(this.reopenTimer);
  this.reopenTimer=this.timers.set(()=>{this.reopenTimer=undefined;if(!this.stopped)this.openStream();},delay);
 }
 private async report(){
  if(this.stopped||this.reporting||!this.connected)return;this.reporting=true;
  try{
   while(!this.stopped&&this.connected&&(this.dirty||this.acks.length)){
    this.dirty=false;const ack=this.acks[0];
    await this.options.post({clientId:this.options.clientId,...this.options.snapshot(),...ack?{ack}:{}});
    if(ack&&this.acks[0]===ack)this.acks.shift();
    this.reportFailures=0;this.staleStreak=0;this.retryDelay=shellLinkLimits.firstRetryMs;this.setProblem('report','');
   }
  }catch(reason){if(!this.stopped){this.dirty=true;this.reportFailed(reason);}}
  finally{this.reporting=false;}
 }
 private reportFailed(reason:unknown){
  if(isStaleShellTarget(reason)){
   // Register again where requests are served now; the first time at once, repeated stale answers back off.
   this.staleStreak++;this.connected=false;this.source?.close();this.source=null;this.armGrace();
   if(this.staleStreak>=shellLinkLimits.staleReconnects)this.setProblem('report',shellLinkMessages.stale);
   this.reopen(this.staleStreak===1?0:Math.min(shellLinkLimits.maxReopenBackoffMs,1000*2**(this.staleStreak-2)));
   return;
  }
  if(reason instanceof ApiError&&reason.status===401){this.setProblem('report',shellLinkMessages.signedOut);return;}
  if(reason instanceof ApiError&&reason.status===403){this.setProblem('report',reason.message||shellLinkMessages.signedOut);return;}
  this.reportFailures++;if(this.reportFailures>=shellLinkLimits.reportFailures)this.setProblem('report',shellLinkMessages.report);
  if(this.reportTimer!==undefined)this.timers.clear(this.reportTimer);
  this.reportTimer=this.timers.set(()=>{this.reportTimer=undefined;void this.report();},this.retryDelay);
  this.retryDelay=Math.min(shellLinkLimits.maxReportBackoffMs,this.retryDelay*2);
 }
}
