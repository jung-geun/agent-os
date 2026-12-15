import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from '@agent-os/contracts';

const OUTPUT_LIMIT=1024*1024;
/** A private, unrecorded subprocess. Never forward stdout/stderr to journals. */
export class AuthProcess {
 readonly child:ChildProcessWithoutNullStreams;
 readonly done:Promise<number|null>;
 private exited=false;
 private stopping:Promise<void>|undefined;
 private bytes=0;
 private consumer:((chunk:string)=>void)|undefined;
 private failed:((error:Error)=>void)|undefined;
 private includeStderr=false;
 private signalFailed=false;
 constructor(command:string,args:string[],cwd:string,env:Record<string,string>){
  // Positive PIDs only: OpenShell may deny negative-PGID probes with EPERM.
  // The launcher changes only PR_SET_PDEATHSIG, never UID/capabilities.
  this.child=spawn(process.platform==='linux'?'/usr/local/libexec/agent-os/native-auth-exec':command,process.platform==='linux'?[command,...args]:args,{cwd,env,stdio:['pipe','pipe','pipe'],shell:false});
  const completion=Promise.withResolvers<number|null>();this.done=completion.promise;
  this.child.once('close',code=>{this.exited=true;completion.resolve(code);});
  this.child.stdin.on('error',()=>{});
  this.child.stdout.setEncoding('utf8');this.child.stderr.setEncoding('utf8');
  this.child.stdout.on('data',(chunk:string)=>this.output(chunk,true));
  this.child.stderr.on('data',(chunk:string)=>this.output(chunk,false));
  this.child.on('error',()=>{if(this.child.pid)this.signalFailed=true;this.failed?.(new AppError(this.child.pid?'operation_uncertain':'runtime_unavailable',this.child.pid?'Native CLI signalling failed. Restart the sandbox before running.':'Native CLI could not start. Rebuild the pinned agent image.',503));});
 }
 private output(chunk:string,stdout:boolean):void{
  this.bytes+=Buffer.byteLength(chunk);
  if(this.bytes>OUTPUT_LIMIT){this.failed?.(new AppError('native_auth_failed','Native authentication exceeded its private output limit.',503));void this.stop().catch(()=>{});return;}
  if(stdout||this.includeStderr)this.consumer?.(chunk);
 }
 onOutput(consumer:(chunk:string)=>void,onError:(error:Error)=>void,includeStderr=false):void{this.consumer=consumer;this.failed=onError;this.includeStderr=includeStderr;}
 write(value:string):void{if(this.exited||!this.child.stdin.writable)throw new AppError('native_auth_failed','The native login process has ended. Start login again.',409);this.child.stdin.write(value);}
 stop():Promise<void>{return this.stopping??=this.terminate();}
 private async terminate():Promise<void>{
  if(this.signalFailed)throw new AppError('operation_uncertain','Native CLI signalling failed. Restart the sandbox before running.',503);
  const root=this.child.pid;if(!root||this.exited)return;
  const descendants=new Map<number,string>();
  const collect=async(pid:number):Promise<void>=>{
   if(process.platform!=='linux')return;
   let children:string;try{children=await readFile(`/proc/${pid}/task/${pid}/children`,'utf8');}catch{return;}
   for(const word of children.trim().split(/\s+/)){const child=Number(word);if(!Number.isSafeInteger(child)||child<=1||descendants.has(child))continue;try{const fields=(await readFile(`/proc/${child}/stat`,'utf8')).split(') ').at(-1)!.split(' ');descendants.set(child,fields[19]!);await collect(child);}catch{}}
  };
  await collect(root);
  const alive=async(pid:number,start:string):Promise<boolean>=>{try{const fields=(await readFile(`/proc/${pid}/stat`,'utf8')).split(') ').at(-1)!.split(' ');return fields[19]===start&&fields[0]!=='Z';}catch(error){if(error instanceof Error&&'code'in error&&error.code==='ENOENT')return false;return true;}};
  const signal=async(kind:NodeJS.Signals)=>{for(const [pid,start]of [...descendants].reverse())if(await alive(pid,start)){try{process.kill(pid,kind);}catch(error){if(!(error instanceof Error&&'code'in error&&error.code==='ESRCH'))throw new AppError('operation_uncertain','Native login subprocess termination could not be established.',503);}}if(!this.exited&&this.child.exitCode===null&&this.child.signalCode===null&&!this.child.kill(kind))throw new AppError('operation_uncertain','Native CLI signalling failed. Restart the sandbox before running.',503);if(this.signalFailed)throw new AppError('operation_uncertain','Native CLI signalling failed. Restart the sandbox before running.',503);};
  this.child.stdin.end();await signal('SIGTERM');
  await Promise.race([this.done,delay(1000)]);await collect(root);await signal('SIGKILL');
  const deadline=Date.now()+4000;
  while(Date.now()<deadline){if(this.exited&&(await Promise.all([...descendants].map(([pid,start])=>alive(pid,start)))).every(value=>!value))return;await delay(25);}
  throw new AppError('operation_uncertain','Native login subprocesses have not stopped. Keep this agent idle and restart its sandbox.',503);
 }
}

export async function bounded<T>(operation:Promise<T>,milliseconds=15000):Promise<T>{
 let timer:NodeJS.Timeout|undefined;const expiry=Promise.withResolvers<never>();
 timer=setTimeout(()=>expiry.reject(new AppError('native_auth_unavailable','Native account service did not respond in time. Check the sandbox network policy.',503)),milliseconds);timer.unref();
 try{return await Promise.race([operation,expiry.promise]);}finally{clearTimeout(timer);}
}
export function record(value:unknown):Record<string,unknown>|undefined{return typeof value==='object'&&value!==null&&!Array.isArray(value)?value as Record<string,unknown>:undefined;}
export function safeText(value:unknown):string|undefined{return typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,'').slice(0,256):undefined;}
