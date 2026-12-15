import {join} from 'node:path';
import {lstat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {OpenShellRuntime} from '@agent-os/runtime';
import type {Database} from '@agent-os/db';
import {assertPortAvailable,type AppConfig} from './config.ts';
import {readPrivate} from './main-gateway/private-state.ts';
import {mainSandboxRecord} from './compute-budget.ts';

const blocked=():never=>{throw new AppError('legacy_runtime_unsettled','A retired managed runtime may still be live. Stop and settle it with its original owner before admitting work; AgentOS will not adopt or signal it',503);};
/** Absence checks only: historical records and recovery journals are never replayed or rewritten. */
export async function assertRetiredHostStopped(config:Pick<AppConfig,'privateDir'|'mainGatewayPort'>){
 const directory=join(config.privateDir,'main-openclaw'),text=await readPrivate(join(directory,'host-lifecycle.json'));
 if(text){
  let value:unknown;try{value=JSON.parse(text);}catch{blocked();}
  // The original writer emits this only after its owned child has joined with a clean exit.
  // PID liveness cannot invalidate that durable event: the numeric PID may since have been reused.
  const proof=z.object({phase:z.literal('stopped'),exitCode:z.literal(0),signal:z.null(),controlPid:z.number().int().positive(),launchId:z.uuid(),version:z.string().min(1),buildId:z.string().min(1),pid:z.number().int().positive().optional()}).passthrough().safeParse(value);
  // The pre-launch-identity writer also persisted stopped only from exit(0, null).
  // Its exact three-field shape is a distinct receipt, not a fallback for incomplete newer records.
  const historical=z.object({phase:z.literal('stopped'),controlPid:z.number().int().positive(),pid:z.number().int().positive()}).strict().safeParse(value);
  if(!proof.success&&!historical.success)blocked();
  return;
 }
 const archived=await readPrivate(join(config.privateDir,'retired-native-archive.json'));
 if(archived){
  let value:unknown;try{value=JSON.parse(archived);}catch{blocked();}
  const marker=z.object({backupId:z.uuid(),nativeConfigSha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict().safeParse(value),native=await readPrivate(join(directory,'openclaw.json'));
  if(!marker.success||native===undefined||createHash('sha256').update(native).digest('hex')!==marker.data.nativeConfigSha256)blocked();
  // Positive archive provenance only, never a clean-stop receipt or authority over its source daemon.
  return;
 }
 const legacy=await lstat(directory).catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;});
 if(!legacy)return;
 if(!legacy.isDirectory()||legacy.isSymbolicLink())blocked();
 // An unreceipted historical state may have a live listener; never adopt its port owner.
 try{await assertPortAvailable(config.mainGatewayPort);}catch{blocked();}
}
export class RetiredMainFence {
 private checking?:Promise<void>;
 constructor(readonly db:Database,readonly config:AppConfig,readonly runtime:Pick<OpenShellRuntime,'inspect'|'lookup'>){}
 assertStopped(){if(!this.checking)this.checking=this.inspectStopped().finally(()=>{this.checking=undefined;});return this.checking;}
 private async inspectStopped(){
  await assertRetiredHostStopped(this.config);
  const allocation=await mainSandboxRecord(this.db.sql);
  if(allocation){
   const ref=allocation.ref??await this.runtime.lookup(allocation.mainId,allocation.generation);
   if(ref){if(!['stopped','deleted'].includes((await this.runtime.inspect(ref)).state))blocked();}
   else if(allocation.desired!=='stopped')blocked();
  }
 }
}
