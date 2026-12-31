import {redactToolImages} from './tool-events.ts';
import {constants} from 'node:fs';
import {mkdir,open,readFile,rename,unlink} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {AppError,type AgentEvent,type ToolDescriptor} from '@agent-os/contracts';
import type {RunnerIdentity,RunnerActiveRun,RunnerRunStart,RunnerEventRecord} from '@agent-os/contracts/runtime';
export type StartCommand=RunnerRunStart&{tools?:ToolDescriptor[];profileHash?:string;credentialRef?:string;credentialEnv?:Record<string,string>};
export type ToolRequest={requestId:string;runId:string;leaseEpoch:number;name:string;args:unknown;phase:'authorize'|'execute'|'local';state:'pending'|'dispatched'|'resolved';result?:unknown;error?:{code:string;message:string}};
export type RunJournal={version:1;identity:Pick<RunnerIdentity,'agentId'|'sandboxId'|'generation'>;active:RunnerActiveRun;command:StartCommand;workerToken:string;mcpToken:string;pid?:number;pidStart?:string;pidNamespace?:string;workerReady?:boolean;events:RunnerEventRecord[];tools:ToolRequest[];modelRequestIds?:string[];modelDispatchedIds?:string[];checkpoint?:unknown;finalMessage?:Record<string,unknown>;startedAt:string};
export function secretEqual(a:string,b:string):boolean{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
export function errorBody(error:unknown){return {code:error instanceof AppError?error.code:'runner_error',message:error instanceof Error?error.message:'Runner operation failed'};}
export async function atomicJson(path:string,value:unknown):Promise<void>{await mkdir(dirname(path),{recursive:true,mode:0o700});const tmp=path+'.'+randomUUID();const file=await open(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await file.writeFile(JSON.stringify(value));await file.sync();}finally{await file.close();}try{await rename(tmp,path);const directory=await open(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY);try{await directory.sync();}finally{await directory.close();}}catch(error){await unlink(tmp).catch(()=>{});throw error;}}
export async function privateJson<T>(path:string):Promise<T>{const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const stat=await file.stat();if(!stat.isFile()||(stat.mode&0o077)!==0||stat.uid!==process.getuid?.())throw new AppError('forbidden','Runner private state ownership or permissions are invalid',403);if(stat.size>64*1024*1024)throw new AppError('invalid_input','Runner journal exceeds its storage bound');return JSON.parse(await file.readFile('utf8')) as T;}finally{await file.close();}}
export async function pidStart(pid:number):Promise<string|null>{try{const text=await readFile('/proc/'+pid+'/stat','utf8');return text.slice(text.lastIndexOf(')')+2).split(' ')[19]??null;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}}
export class JournalStore{
 private serial:Promise<unknown>=Promise.resolve();
 private readonly listeners=new Set<()=>void>();
 constructor(readonly path:string,public value:RunJournal){}
 update<T>(fn:(journal:RunJournal)=>T|Promise<T>):Promise<T>{const next=this.serial.then(async()=>{const result=await fn(this.value);await atomicJson(this.path,this.value);for(const listener of this.listeners)listener();return result;});this.serial=next.catch(()=>{});return next;}
 /** Recheck after committed writes, without a per-tool interval. */
 waitFor(predicate:()=>boolean,signal:AbortSignal):Promise<void>{
  return new Promise<void>((resolve,reject)=>{
   const cleanup=()=>{this.listeners.delete(check);signal.removeEventListener('abort',abort);};
   const abort=()=>{cleanup();reject(signal.reason);};
   const check=()=>{try{if(predicate()){cleanup();resolve();}}catch(error){cleanup();reject(error);}};
   signal.addEventListener('abort',abort,{once:true});
   if(signal.aborted){abort();return;}
   // Queue the initial check with writes too; never read a mutation mid-fsync.
   const initial=this.serial.then(()=>{if(!signal.aborted){this.listeners.add(check);check();}});
   this.serial=initial.catch(()=>{});
  });
 }
 async flush(){await this.serial;}
 async event(input:AgentEvent){const event=input.type==='tool.result'?{...input,payload:redactToolImages(input.payload) as Record<string,unknown>}:input;return this.update(j=>{const sourceSeq=++j.active.lastSourceSeq;const record={sandboxId:j.identity.sandboxId,generation:j.identity.generation,runId:j.active.runId,sourceSeq,event:{...event,timestamp:event.timestamp??new Date().toISOString()}};j.events.push(record);if(event.type==='native.session'){if(typeof event.payload.nativeSessionId==='string')j.active.nativeSessionId=event.payload.nativeSessionId;if(event.payload.checkpoint!==undefined)j.checkpoint=event.payload.checkpoint;}if(event.type==='message.final')j.finalMessage=event.payload;return record;});}
}
export function runJournalPath(stateDir:string,runId:string){if(!/^[0-9a-f-]{36}$/i.test(runId))throw new AppError('invalid_input','Invalid run ID');return join(stateDir,'runner','runs',runId+'.json');}
