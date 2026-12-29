import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {z} from 'zod';

/*
 * Switching Control generations (docs/zero-downtime-update.md §1, §5): what the supervisor does for a zero-downtime update.
 *
 *   start the new release as a standby generation on an internal port → wait for /health/ready and state standby
 *   → router: new connections to it → promote it → the old one drains (leader services stop, its lease goes back, queued runs move)
 *   → watch the new one for a moment (it dies or turns unhealthy: everything goes back to the old one = rollback)
 *   → the old one ends when it owns no work (plus a grace period); after the longest drain its runs are suspended and the new one
 *     continues them (the restart resume path).
 *
 * Process start/stop, HTTP and the router are handed in (GenerationDeps), so tests drive it with fake generations.
 */

export interface GenerationProcess {id:string;version:string;root:string;port:number;pid:number|null}
export interface GenerationStatus {id:string;state:string;ownedRuns:number;queuedRuns:number;leader:boolean;version?:string}
export interface GenerationDeps {
 /** Starts a Control generation of `root` listening on `port` (AGENTOS_GENERATION_ID/PORT/ROLE). */
 spawn(input:{id:string;version:string;root:string;port:number;role:'standby'|'active'}):Promise<GenerationProcess>;
 /** /api/generation/<path> of the generation on `port` (control-generation.ts GenerationClient). */
 call<T>(port:number,path:string,body?:unknown,timeoutMs?:number):Promise<T>;
 /** /health/ready answers 200. */
 health(port:number):Promise<boolean>;
 /** The process still runs. */
 alive(process:GenerationProcess):Promise<boolean>;
 /** Ends the process (SIGTERM, Control closes cleanly; `force` only after that failed). */
 stop(process:GenerationProcess,options?:{force?:boolean}):Promise<void>;
 router:{setTarget(target:{id:string;port:number}|null):void|Promise<void>};
 freePort():Promise<number>;
 /** private/generations.json */
 save(state:GenerationsFile):Promise<void>;
 log?(line:string):void;
 now?():number;
 sleep?(ms:number):Promise<void>;
}
/** `watchMisses`: failed health checks in a row after promotion before the switch is undone (a process that ended is undone at once). */
export const generationDefaults={healthMs:180_000,watchMs:30_000,watchMisses:5,maxDrainMs:30*60_000,graceMs:30_000,pollMs:1_000,suspendGraceMs:30_000};

const Process=z.object({id:z.string(),version:z.string(),root:z.string(),port:z.number().int(),pid:z.number().int().nullable()});
export const GenerationsFile=z.object({format:z.literal(1),active:Process.nullable(),draining:z.array(Process.extend({drainStartedAt:z.string()})),updatedAt:z.string()});
export type GenerationsFile=z.infer<typeof GenerationsFile>;
export const generationsFileName='generations.json';
/** private/generations.json, or null (no generation mode yet, or unreadable). */
export async function readGenerationsFile(privateDir:string):Promise<GenerationsFile|null>{
 try{return GenerationsFile.parse(JSON.parse(await readFile(join(privateDir,generationsFileName),'utf8')));}catch{return null;}
}

export type SwitchResult=
 |{outcome:'promoted';active:GenerationProcess;draining:GenerationProcess;moved:number}
 |{outcome:'rolled_back';reason:string;stage:'start'|'health'|'promote'|'watch'};
export type DrainResult={outcome:'retired'|'suspended'|'exited'|'reactivated';ownedAtEnd:number;resumed?:number};

export const newGenerationId=(version:string)=>('g-'+version.replace(/[^A-Za-z0-9.]/g,'-').slice(0,24)+'-'+randomBytes(4).toString('hex'));

export class GenerationSwitcher {
 constructor(private readonly deps:GenerationDeps,public state:GenerationsFile){}
 private now(){return (this.deps.now??Date.now)();}
 private wait(ms:number){return (this.deps.sleep??(value=>sleep(value)))(ms);}
 private log(line:string){this.deps.log?.(line);}
 private async status(process:GenerationProcess,timeoutMs=5_000){return this.deps.call<GenerationStatus>(process.port,'status',undefined,timeoutMs);}
 private async persist(){this.state={...this.state,updatedAt:new Date(this.now()).toISOString()};await this.deps.save(this.state);}

 /** Starts `root` beside the active generation and makes it active; the old one drains. Nothing changes when the new one fails. */
 async switchTo(input:{version:string;root:string},options:Partial<typeof generationDefaults>={}):Promise<SwitchResult>{
  const limits={...generationDefaults,...options},old=this.state.active;
  if(!old)throw new Error('No active generation to switch from');
  const id=newGenerationId(input.version),port=await this.deps.freePort();
  let fresh:GenerationProcess;
  try{fresh=await this.deps.spawn({id,version:input.version,root:input.root,port,role:'standby'});}
  catch(error){return {outcome:'rolled_back',stage:'start',reason:'새 세대를 시작하지 못함: '+(error instanceof Error?error.message:String(error))};}
  this.log('generation '+id+' ('+input.version+') started on port '+port);
  // 1. Health: /health/ready and the generation's own state.
  const until=this.now()+limits.healthMs;let reason='헬스 확인 시간 초과 ('+Math.round(limits.healthMs/1000)+'초)';let ready=false;
  while(this.now()<until){
   if(!await this.deps.alive(fresh)){reason='새 세대 프로세스가 끝남';break;}
   if(await this.deps.health(port).catch(()=>false)){
    const status=await this.status(fresh).catch(()=>null);
    if(status?.id===id&&status.state==='standby'){ready=true;break;}
   }
   await this.wait(limits.pollMs);
  }
  if(!ready){await this.deps.stop(fresh,{force:true}).catch(()=>undefined);this.log('generation '+id+' rolled back: '+reason);return {outcome:'rolled_back',stage:'health',reason};}
  // 2. Promote: new connections go to the new generation, it becomes active, the old one drains and hands the leader lease back.
  await this.deps.router.setTarget({id,port});
  let moved=0;
  try{
   await this.deps.call(port,'promote',{});
   moved=(await this.deps.call<{moved?:number}>(old.port,'drain',{activeId:id}).catch(error=>{this.log('old generation drain call failed: '+(error instanceof Error?error.message:String(error)));return {moved:0};})).moved??0;
  }catch(error){
   await this.rollback(old,fresh);
   return {outcome:'rolled_back',stage:'promote',reason:'승격 실패: '+(error instanceof Error?error.message:String(error))};
  }
  this.state={...this.state,active:fresh,draining:[...this.state.draining.filter(item=>item.id!==old.id),{...old,drainStartedAt:new Date(this.now()).toISOString()}]};
  await this.persist();
  // 3. Watch the new generation for a moment: a crash, or health that keeps failing, goes back to the old one, which is still alive and
  // draining. One late answer is no failure: on a busy small computer both generations answer late (2026-12-25, load 15 on 8 GB).
  const watchUntil=this.now()+limits.watchMs;let misses=0;
  while(this.now()<watchUntil||misses>0){
   await this.wait(limits.pollMs);
   const alive=await this.deps.alive(fresh);
   misses=alive&&await this.deps.health(port).catch(()=>false)?0:misses+1;
   if(!alive||misses>=limits.watchMisses){
    const back=await this.rollback(old,fresh);
    return {outcome:'rolled_back',stage:'watch',reason:'승격 뒤 새 세대가 '+(back?'응답하지 않아 이전 세대로 되돌림':'응답하지 않고 이전 세대도 다시 활성화하지 못함')};
   }
  }
  this.log('generation '+id+' active; '+old.id+' draining');
  return {outcome:'promoted',active:fresh,draining:old,moved};
 }

 /** Back to `old` (router, active state, lease), `fresh` stopped. False when the old generation could not take over again. */
 private async rollback(old:GenerationProcess,fresh:GenerationProcess){
  await this.deps.router.setTarget({id:old.id,port:old.port});
  let ok=true;
  try{await this.deps.call(old.port,'reactivate',{});}catch{ok=false;}
  await this.deps.stop(fresh,{force:true}).catch(()=>undefined);
  this.state={...this.state,active:old,draining:this.state.draining.filter(item=>item.id!==old.id&&item.id!==fresh.id)};
  await this.persist();
  this.log('rolled back to '+old.id+(ok?'':' (reactivate failed)'));
  return ok;
 }

 /**
  * Until the draining generation owns no work: then a grace period (new runs may still appear, e.g. a child of a finishing run) and it
  * ends. After the longest drain its remaining runs are suspended (stopped at a safe point and recorded) and the active generation
  * continues them like after a restart.
  */
 async watchDrain(old:GenerationProcess,options:Partial<typeof generationDefaults>&{upgradeId?:string}={}):Promise<DrainResult>{
  const limits={...generationDefaults,...options},entry=this.state.draining.find(item=>item.id===old.id);
  const started=entry?Date.parse(entry.drainStartedAt):this.now();
  let idleSince:number|null=null,owned=0;
  for(;;){
   if(this.state.active?.id===old.id)return {outcome:'reactivated',ownedAtEnd:owned};
   if(!await this.deps.alive(old)){await this.forget(old);return {outcome:'exited',ownedAtEnd:owned};}
   const status=await this.status(old).catch(()=>null);
   if(this.state.active?.id===old.id||status?.state==='active')return {outcome:'reactivated',ownedAtEnd:owned};
   owned=status?status.ownedRuns+status.queuedRuns:owned;
   if(status&&owned===0){
    idleSince??=this.now();
    if(this.now()-idleSince>=limits.graceMs){await this.deps.stop(old);await this.forget(old);this.log(old.id+' retired (no work left)');return {outcome:'retired',ownedAtEnd:0};}
   }else idleSince=null;
   if(this.now()-started>=limits.maxDrainMs){
    this.log(old.id+' reached the longest drain with '+owned+' run(s): suspending them for '+(this.state.active?.id??'?'));
    await this.deps.call(old.port,'suspend',{upgradeId:options.upgradeId??'generation-'+old.id,graceMs:limits.suspendGraceMs},180_000).catch(error=>this.log('suspend failed: '+(error instanceof Error?error.message:String(error))));
    if(this.state.active?.id===old.id)return {outcome:'reactivated',ownedAtEnd:owned};
    let resumed=0;
    const active=this.state.active;
    if(active)resumed=(await this.deps.call<{resumed:number}>(active.port,'adopt',{result:'succeeded'},60_000).catch(()=>({resumed:0}))).resumed;
    if(this.state.active?.id===old.id)return {outcome:'reactivated',ownedAtEnd:owned};
    await this.deps.stop(old);await this.forget(old);
    return {outcome:'suspended',ownedAtEnd:owned,resumed};
   }
   await this.wait(limits.pollMs);
  }
 }
 private async forget(old:GenerationProcess){this.state={...this.state,draining:this.state.draining.filter(item=>item.id!==old.id)};await this.persist();}
}

/*
 * The update CLI asks the supervisor (which owns the router and starts generations) for a switch through two private files:
 * private/generation-request.json (written by `agentos update`) and private/generation-result.json (written by the supervisor, same id).
 * The supervisor says it can do this in supervisor-state.json (`generations: 1`) while it runs in generation mode.
 */
export const SwitchRequest=z.object({id:z.string().min(8).max(80),version:z.string().min(1).max(64),root:z.string().min(1).max(4096),at:z.string(),maxDrainMs:z.number().int().positive().optional()}).strict();
export type SwitchRequest=z.infer<typeof SwitchRequest>;
export const SwitchReply=z.object({id:z.string(),outcome:z.enum(['promoted','rolled_back','refused']),reason:z.string().nullable(),active:z.string().nullable(),draining:z.string().nullable(),ownedByDraining:z.number().int().nonnegative().default(0)});
export type SwitchReply=z.infer<typeof SwitchReply>;
export const switchRequestFile='generation-request.json',switchResultFile='generation-result.json';

/** Whether the supervisor of this home runs in generation mode (it wrote `generations: 1` into supervisor-state.json). */
export async function supervisorSupportsGenerations(privateDir:string):Promise<boolean>{
 try{const value=JSON.parse(await readFile(join(privateDir,'supervisor-state.json'),'utf8')) as {generations?:unknown;paused?:unknown};return value.generations===1&&value.paused!==true;}catch{return false;}
}
/** Writes the request and waits for the supervisor's reply with the same id. */
export async function requestSwitch(store:{set(name:string,value:string):Promise<void>;get(name:string):Promise<string|undefined>},request:SwitchRequest,timeoutMs:number,pollMs=1_000):Promise<SwitchReply>{
 await store.set(switchRequestFile,JSON.stringify(SwitchRequest.parse(request)));
 const until=Date.now()+timeoutMs;
 while(Date.now()<until){
  const raw=await store.get(switchResultFile).catch(()=>undefined);
  if(raw){try{const reply=SwitchReply.parse(JSON.parse(raw));if(reply.id===request.id)return reply;}catch{/* a partial or older reply */}}
  await sleep(pollMs);
 }
 return {id:request.id,outcome:'refused',reason:'supervisor가 '+Math.round(timeoutMs/1000)+'초 안에 답하지 않음',active:null,draining:null,ownedByDraining:0};
}
