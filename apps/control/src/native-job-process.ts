import {AsyncLocalStorage} from 'node:async_hooks';
import {execFile,spawn,type ChildProcess} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {accessSync,constants,statSync} from 'node:fs';
import {uptime} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {jobRunner} from '@agent-os/contracts/npm-package';
import {lowerPriority} from './exec-load.ts';

/*
 * The process side of durable background jobs (native-durable-jobs.ts): an exec of a run that keeps jobs starts under
 * job-runner (or native-job-runner.mjs). The job's record carries a random token that is also in the runner's command line, so a process found by
 * its pid after a restart is taken for the job only when the token matches: a reused pid is never adopted and never signalled.
 */

/** What exec learns of the job it runs for (AsyncLocalStorage, set by BackgroundJobs around the tool call). */
export interface ExecLink {
 identity?:{sessionId:string;runId:string;jobId?:string;mask:(command:string)=>string};
 admission?:(reason:string)=>void;
 /** Set only after the durable job opens. Commit the transition out of the queue BEFORE anything can launch. */
 queueState?:(root:string,scope:string,waiting:boolean)=>Promise<void>;
 token:string;
 /** The job's folder (output.txt, exit.json), under private state. */
 dir:string;
 /** A job from the start (background:true); a foreground call becomes one when it is handed off (`onKeep`). */
 keep:boolean;
 /** Secret values (those written in `input` too) and what is written instead of them; handed to the runner over its stdin only. */
 mask(input:string):[string,string][];
 /** More values to keep out of the saved output: what exec put into the command's environment (a Git relay's). */
 hide?:string[];
 /** An abort now is a restart: leave the process running for the next Control instead of stopping it. */
 releasing():boolean;
 /** Set by exec: tells the runner to survive Control. */
 onKeep?:()=>void;
 started(info:ProcessInfo):void;
}
export interface ProcessInfo {pid:number;root?:string;cwd?:string;scope?:string;host?:string;command:string;timeoutMs:number;remove?:Command|undefined}
export interface Command {file:string;args:string[];env:Record<string,string>}
export const execLink=new AsyncLocalStorage<ExecLink>();
/** Thrown by a call whose process or work was left for the next Control. */
export class JobReleased extends Error {constructor(){super('AgentOS is restarting; the job is continued afterwards');this.name='JobReleased';}}

const runner=fileURLToPath(new URL('./native-job-runner.mjs',import.meta.url));
const runnerBinary=fileURLToPath(new URL('../../../'+jobRunner.target,import.meta.url));
const tokenArgument=(token:string)=>'--aos-job='+token;
let warnedFallback=false;
/** Also used by doctor. A directory with its search bit set is not an executable file. */
export function jobRunnerAvailable(path=runnerBinary):boolean{
 try{accessSync(path,constants.X_OK);return statSync(path).isFile();}catch{return false;}
}
/** Tests can opt either process implementation in, including in fresh Control processes. */
function runnerLaunch(local:boolean):{file:string;prefix:string[];native:boolean}{
 const override=process.env.NODE_ENV==='test'?process.env.AGENTOS_TEST_JOB_RUNNER:undefined;
 const path=override&&override!=='node'?override:runnerBinary;
 const node={file:process.execPath,prefix:[runner],native:false};
 if(override==='node')return node;
 // Pre-Rust generations scan command lines for this marker when admitting heavy local jobs.
 // It is not a script to execute: Rust reads the command from stdin, just as the Node runner does.
 if(jobRunnerAvailable(path))return {file:path,prefix:local?['native-job-runner.mjs']:[],native:true};
 if(override)throw new Error('Test job runner is not executable: '+path);
 warnFallback(path);
 return node;
}
function warnFallback(path:string){
 if(warnedFallback)return;
 warnedFallback=true;
 process.emitWarning('Native job runner is missing or not executable; using the Node runner ('+path+')',{code:'AGENTOS_JOB_RUNNER_FALLBACK'});
}

export interface RunnerCommand extends Command {local?:boolean;cwd?:string|undefined;stdin:'pipe'|'ignore';timeoutMs:number;remove?:Command|undefined}
/** The command under the runner, a process group of its own like a plain exec. */
export function spawnUnderRunner(link:ExecLink,command:RunnerCommand):ChildProcess{
 const {file,prefix,native}=runnerLaunch(command.local===true);
 const args=[tokenArgument(link.token),...command.local?['--aos-local']:[]];
 const options={env:{PATH:process.env.PATH??'/usr/bin:/bin',...process.env.TMPDIR?{TMPDIR:process.env.TMPDIR}:{}},detached:true,stdio:'pipe' as const};
 const start=(file:string,prefix:string[])=>spawn(file,[...prefix,...args],options);
 let child=start(file,prefix);
 // uv_spawn can still fail between access() and exec (e.g. the binary disappeared). No PID
 // means it never started; do not retry anything with a PID, even if it fails before reading stdin.
 if(native&&!child.pid&&!(process.env.NODE_ENV==='test'&&process.env.AGENTOS_TEST_JOB_RUNNER)){
  child.on('error',()=>{});
  warnFallback(file);child=start(process.execPath,[runner]);
 }

 // The command inherits the runner’s nice value. Set it before the header can launch it.
 if(command.local)lowerPriority(child.pid);
 const keep=link.keep;
 child.stdin!.on('error',()=>{});
 child.stdin!.write(JSON.stringify({file:command.file,args:command.args,env:command.env,cwd:command.cwd,stdin:command.stdin,timeoutMs:command.timeoutMs,remove:command.remove,dir:link.dir,keep,mask:[...(link.hide??[]).map((value):[string,string]=>[value,'⟪secret⟫']),...link.mask(command.args.join('\n'))]})+'\n');
 link.onKeep=()=>{if(child.stdin!.writable)child.stdin!.write('keep\n');};
 return child;
}
/** Lets go of a kept runner: it goes on by itself. */
export function releaseRunner(child:ChildProcess){
 child.stdin?.end();child.stdout?.destroy();child.stderr?.destroy();child.unref();
}

const exists=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
/**
 * Whether the process `pid` has `argument` on its command line; null when that cannot be told (the lookup failed or timed out).
 * Linux: /proc. macOS: pgrep, not ps, which is setuid root and cannot be started from a sandbox.
 */
async function hasArgument(pid:number,argument:string):Promise<boolean|null>{
 if(process.platform==='linux')return readFile('/proc/'+pid+'/cmdline','utf8').then(line=>line.split('\0').includes(argument),(error:NodeJS.ErrnoException)=>error.code==='ENOENT'||error.code==='ESRCH'?false:null);
 return new Promise<boolean|null>(resolve=>{
  // -a: also an ancestor of this process (a restart started by the job itself). pgrep exits with 1 when nothing matches.
  try{execFile('/usr/bin/pgrep',['-a','-f','--','(^| )'+argument+'( |$)'],{timeout:5000},(error,stdout)=>resolve(String(stdout).split('\n').includes(String(pid))?true:!error||(error.code as unknown)===1?false:null));}
  catch{resolve(null);}
 });
}
/** Whether the process `pid` is the runner of the job with this token; null when that cannot be told now. */
export async function runnerState(pid:number,token:string):Promise<boolean|null>{
 if(!Number.isInteger(pid)||pid<=1||!exists(pid))return false;
 return processLookup.argument(pid,tokenArgument(token));
}
/** Only what was verified: nothing unverified is ever adopted or signalled. */
export const runnerAlive=async(pid:number,token:string)=>await runnerState(pid,token)===true;
/** How a process's command line is looked up (tests replace it to stand for a lookup that fails). */
export const processLookup:{argument(pid:number,argument:string):Promise<boolean|null>}={argument:hasArgument};
/** Whether anything of the runner's process group still runs although the runner is gone (never true across a reboot). */
export function groupLeft(pid:number,startedAt:number):boolean{
 if(!Number.isInteger(pid)||pid<=1||startedAt<Date.now()-uptime()*1000-5000)return false;
 try{process.kill(-pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}
}
/** Stops the process group of a job's runner, only after its token was seen on that pid. */
export async function stopRunner(pid:number,token:string,remove?:Command):Promise<boolean>{
 if(!await runnerAlive(pid,token))return false;
 if(remove)spawn(remove.file,remove.args,{env:remove.env,stdio:'ignore',detached:true}).unref();
 try{process.kill(-pid,'SIGTERM');}catch{return false;}
 setTimeout(()=>{void runnerAlive(pid,token).then(alive=>{if(alive)try{process.kill(-pid,'SIGKILL');}catch{}});},3000).unref();
 return true;
}

/** Removes what a command left outside its processes (a sandbox container). A failure is left to the sandbox's stale sweep. */
export const removeLeftover=(remove:Command)=>new Promise<void>(resolve=>{
 try{execFile(remove.file,remove.args,{env:remove.env,timeout:30_000},()=>resolve());}catch{resolve();}
});

export interface ExitRecord {code:number|null;signal:string|null;timedOut:boolean;finishedAt:number;/** Ended by a signal from outside (a shutdown): the job was interrupted. */cutOff?:boolean}
const read=(dir:string,name:string)=>readFile(join(dir,name),'utf8').catch(()=>null);
const json=<T>(text:string|null):T|null=>{try{return text===null?null:JSON.parse(text) as T;}catch{return null;}};
export const readExit=async(dir:string)=>json<ExitRecord>(await read(dir,'exit.json'));
export const readPid=async(dir:string)=>json<{pid:number}>(await read(dir,'pid.json'))?.pid??null;
export const readOutput=async(dir:string)=>await read(dir,'output.txt')??'';
