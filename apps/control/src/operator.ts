import {unlink} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import type {FastifyInstance} from 'fastify';
import type {Database} from '@agent-os/db';
import {AppError} from '@agent-os/contracts';
import {parseNativeCommand} from '@agent-os/contracts/native-agent';
import {constantTimeEqual} from '@agent-os/contracts/security';
import type {PrivateStore} from './config.ts';
const markerName='operator-paused';
const TransientPause=z.object({kind:z.literal('maintenance-lease'),pid:z.number().int().positive().max(2147483647),started:z.string().min(1),reason:z.string()}).strict();
const ps=promisify(execFile);
async function processStart(pid:number){
 const {stdout}=await ps('/bin/ps',['-p',String(pid),'-o','lstart=','-o','stat='],{env:{...process.env,LC_ALL:'C',TZ:'UTC'},timeout:3000});
 const match=/^(.+?)\s+(\S+)$/.exec(stdout.trim());
 return match&&!match[2]?.startsWith('Z')?match[1]:undefined;
}
export async function transientMaintenanceMarker(reason:string){
 const started=await processStart(process.pid);
 if(!started)throw new Error('Could not identify the maintenance process');
 return JSON.stringify({kind:'maintenance-lease',pid:process.pid,started,reason});
}
export async function removeMaintenanceMarker(store:PrivateStore,expected:string){
 if(await store.get(markerName)!==expected)return;
 await unlink(join(store.dir,markerName)).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
}
/** A live cold backup may run for hours. Ignore abandoned leases, but never erase a marker on read. */
export async function activeMaintenanceMarker(store:PrivateStore){
 const value=await store.get(markerName);
 if(!value)return value;
 let parsed:unknown;try{parsed=JSON.parse(value);}catch{return value;}
 const lease=TransientPause.safeParse(parsed);
 if(!lease.success)return value;
 const {pid,started}=lease.data;
 try{process.kill(pid,0);}catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH'?undefined:value;}
 try{return await processStart(pid)===started?value:undefined;}
 catch{try{process.kill(pid,0);}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')return undefined;}return value;}
}
export interface LifecycleParticipant{pause():Promise<void>;resume():Promise<void>}
export class OperatorService{
 private accepting=false;
 private hold:{kind:'startup'|'operator'|'shutdown';expiresAt:number|null}|null={kind:'startup',expiresAt:null};
 private timer?:NodeJS.Timeout;
 private recoveryBlocked=false;
 private markerHeld=false;
 onAdmissionOpened?:()=>void;
 maintenanceMarker?:()=>Promise<string|undefined>;
 retryRecovery(){return this.exclusive(async()=>{
  if(!this.hold)return;
  if(this.hold.kind==='shutdown'||this.hold.expiresAt!==null&&Date.now()<this.hold.expiresAt||await this.maintenanceMarker?.())throw new AppError('conflict','정비가 아직 진행 중입니다. 의도적으로 정지했다면 터미널에서 agentos up 을 실행하세요.',409);
  await this.resumeOwned(this.hold.kind==='operator');
 });}
 onRecoveryError?:(error:unknown)=>void;
 maintenance(){
  if(!this.hold)return null;
  const reason=this.recoveryBlocked?'정비 후 접수를 다시 열지 못했습니다. 디스크 공간과 서비스 상태를 확인하세요.':({startup:'Control 시작 및 점검 중입니다.',operator:'운영자 정비로 새 작업 접수가 중지되었습니다.',shutdown:'Control이 종료되는 중입니다.'})[this.hold.kind];
  return {reason,expiresAt:this.recoveryBlocked?null:this.hold.expiresAt,retryable:!this.markerHeld&&this.hold.kind!=='shutdown'&&(this.hold.expiresAt===null||this.hold.expiresAt<=Date.now())};
 }
 private retry(hold:NonNullable<OperatorService['hold']>,ms:number){
  clearTimeout(this.timer);
  this.timer=setTimeout(()=>{void this.exclusive(async()=>{
   if(this.hold!==hold)return;
   try{
    this.markerHeld=Boolean(await this.maintenanceMarker?.());
    if(this.markerHeld){hold.expiresAt=null;this.retry(hold,15_000);return;}
    await this.resumeOwned(hold.kind==='operator');
   }catch(error){if(this.hold!==hold)return;this.recoveryBlocked=true;this.onRecoveryError?.(error);this.retry(hold,15_000);}
  });},ms);this.timer.unref();
 }
 private readonly participants:LifecycleParticipant[]=[];
 private cancelRun?: (id:string)=>Promise<unknown>;
 private retirementFence?:()=>Promise<void>;
 private retiredMediaFence?:()=>Promise<void>;
 private lifecycle:Promise<unknown>=Promise.resolve();
 private exclusive<T>(operation:()=>Promise<T>){const result=this.lifecycle.then(operation);this.lifecycle=result.catch(()=>undefined);return result;}
 constructor(readonly db:Database){}
 /** Host effectors (browser, computers, screen, old Docker agents, routines): in generation mode they are paused and resumed only while this Control owns them. */
 private readonly effectors=new Set<LifecycleParticipant>();
 /**
  * Generation mode (control-generation.ts EffectorFence): whether this Control owns its host effectors yet (a generation started beside
  * another leaves them alone until that one ends), and whether its own start/stop may write the installation-wide admission row
  * (only when no other generation lives: an old generation shutting down must not close admission for the new one). An explicit
  * maintenance request (/api/operator/maintenance) always writes it.
  */
 effectorsOwned:()=>boolean=()=>true;
 sharedAdmission:()=>boolean=()=>true;
 add(participant:LifecycleParticipant,options:{effector?:boolean}={}){this.participants.push(participant);if(options.effector)this.effectors.add(participant);}
 private owned(){const effectors=this.effectorsOwned();return [...new Set(this.participants)].filter(p=>effectors||!this.effectors.has(p));}
 setCancellation(cancel:(id:string)=>Promise<unknown>){this.cancelRun=cancel;}
 setRetirementFence(assertStopped:()=>Promise<void>){this.retirementFence=assertStopped;}
 setRetiredMediaFence(assertSettled:()=>Promise<void>){this.retiredMediaFence=assertSettled;}
 isAccepting(){return this.accepting;}
 private async legacyRuntime(){if(!this.retirementFence)return null;try{await this.retirementFence();return {state:'stopped' as const,reason:null};}catch{return {state:'unsettled' as const,reason:'legacy_runtime_unsettled'};}}
 private async retiredMedia(){if(!this.retiredMediaFence)return {state:'unsettled' as const,reason:'retired_media_not_checked'};try{await this.retiredMediaFence();return {state:'settled' as const,reason:null};}catch{return {state:'unsettled' as const,reason:'retired_media_unsettled'};}}
 async status(){
  const active=await this.db.sql<{id:string;state:string}[]>`SELECT id,state FROM runs WHERE state NOT IN ('queued','succeeded','failed','cancelled','interrupted') ORDER BY accepted_seq`;
  const [agents]=await this.db.sql`SELECT count(*)::int AS count,count(*) FILTER(WHERE s.desired_state='running')::int AS desired_running,count(*) FILTER(WHERE s.desired_state='running' AND s.observed_state='running' AND s.last_heartbeat_at>now()-interval '2 minutes')::int AS connected,count(*) FILTER(WHERE s.observed_state='reconciling')::int AS unresolved FROM agents a LEFT JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.lifecycle='active'`;
  const count=Number(agents?.count??0),desiredRunning=Number(agents?.desired_running??0),connected=Number(agents?.connected??0);
  return {accepting:this.accepting,maintenance:this.maintenance(),active_runs:active,legacyRuntime:await this.legacyRuntime(),retiredMedia:await this.retiredMedia(),runner:{state:!count?'no_agents':agents?.unresolved?'reconciling':connected===desiredRunning?'ready':'degraded',agents:count,desiredRunning,connected}};
 }
 private async pauseParticipants(){
  // Fence every owned participant before waiting for physical settlement.
  const results=await Promise.allSettled(this.owned().map(p=>p.pause()));
  const failure=results.find(result=>result.status==='rejected');if(failure?.status==='rejected')throw failure.reason;
 }
 quiesce(options:{explicit?:boolean;shutdown?:boolean;ttlMs?:number}={}){return this.exclusive(()=>this.quiesceOwned(options));}
 resume(options:{explicit?:boolean}={}){return this.exclusive(()=>this.resumeOwned(options.explicit===true));}
 stopActive(){return this.exclusive(()=>this.stopActiveOwned());}
 /** Generation mode: the effectors became this Control's (the other generation ended); they resume when admission is open. */
 openEffectors(){return this.exclusive(async()=>{
  if(!this.accepting)return this.status();
  try{await this.retirementFence?.();await this.retiredMediaFence?.();for(const p of [...this.effectors])await p.resume();}
  catch(error){await Promise.allSettled([...this.effectors].map(p=>p.pause()));throw error;}
  await this.writeAdmission(true);return this.status();
 });}
 private async writeAdmission(accepting:boolean){await this.db.sql`INSERT INTO settings(key,value) VALUES('admission',${this.db.sql.json({accepting})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;}
 private async quiesceOwned({explicit=false,shutdown=false,ttlMs=300_000}:{explicit?:boolean;shutdown?:boolean;ttlMs?:number}){
  if(this.hold?.kind==='shutdown'&&!shutdown)throw new AppError('conflict','Control is shutting down',409);
  this.accepting=false;this.recoveryBlocked=false;this.markerHeld=false;clearTimeout(this.timer);
  const hold=this.hold={kind:shutdown?'shutdown':explicit?'operator':'startup',expiresAt:explicit?Date.now()+ttlMs:null};
  if(explicit)this.retry(hold,ttlMs);else if(!shutdown&&this.maintenanceMarker)this.retry(hold,15_000);
  if(explicit||this.sharedAdmission())await this.writeAdmission(false);
  await this.pauseParticipants();return this.status();
 }
 private async resumeOwned(explicit=false){
  if(this.hold?.kind==='shutdown')throw new AppError('conflict','Control is shutting down',409);
  if(this.accepting)return this.status();
  try{
   if(this.effectorsOwned()){await this.retirementFence?.();await this.retiredMediaFence?.();}
   for(const p of this.owned())await p.resume();
   if(explicit||this.sharedAdmission())await this.writeAdmission(true);
  }catch(error){
   this.recoveryBlocked=true;
   await this.pauseParticipants().catch(()=>{});
   if(explicit||this.sharedAdmission())await this.writeAdmission(false).catch(()=>{});
   throw error;
  }
  this.accepting=true;this.hold=null;this.recoveryBlocked=false;this.markerHeld=false;clearTimeout(this.timer);this.onAdmissionOpened?.();return this.status();
 }
 private async stopActiveOwned(){
  await this.quiesceOwned({explicit:true});
  const status=await this.status();
  if(status.active_runs.length&&!this.cancelRun)throw new AppError('service_unavailable','Run cancellation service is unavailable; active work retained',503);
  const failures=await Promise.allSettled(status.active_runs.map(run=>this.cancelRun!(String(run.id))));
  const failed=failures.find(result=>result.status==='rejected');if(failed?.status==='rejected')throw failed.reason;return this.status();
 }
}
const externalConnection=/^\/api\/external-agents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const externalObservation=/^\/api\/external-agents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(?:connect|check|disconnect)$/i;
// Revoking an AgentOS tool grant only reduces authority, so it stays available while admission is closed. Granting does not.
const externalControlRevoke=/^\/api\/external-agents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/control$/i;
const vmLeaseRevoke=/^\/api\/vm\/sandboxes\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/leases\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const standaloneConnectionRevoke=/^\/api\/standalone-control\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function maintenanceConfiguration(method:string,path:string){return method==='POST'&&(path==='/api/external-agents'||path==='/api/external-agents/discover'||path==='/api/external-agents/connect-local-openclaw'||path==='/api/shell/screen/control'||path==='/api/shell/screen/viewer'||path==='/api/shell/state'||path==='/api/shared-desktop/presence'||path==='/internal/external/control'||externalObservation.test(path))||['PUT','DELETE'].includes(method)&&(externalConnection.test(path)||method==='DELETE'&&(path==='/api/shell/screen/viewer'||externalControlRevoke.test(path)||vmLeaseRevoke.test(path)||standaloneConnectionRevoke.test(path)));}
/** Local OS-owner authority only: never accept a proxied maintenance request. */
export function requireLocalMaintenance(request:{raw:{socket:{remoteAddress?:string}};headers:Record<string,unknown>},token:string|undefined){
 if(!token||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.raw.socket.remoteAddress??'')||Object.keys(request.headers).some(key=>key==='forwarded'||key==='x-real-ip'||key.startsWith('x-forwarded-'))||!constantTimeEqual(String(request.headers.authorization??''),'Bearer '+token))throw new AppError('forbidden','Local maintenance authorization required',403);
}
/** Continuing a stopped conversation is never refused at the door: the agent opens admission an ended maintenance left closed, or says why it cannot. */
const continueRoute=/^\/api\/(?:native-agent|cli)\/sessions\/[0-9a-f-]{36}\/resume$/i,sideRoute=/^\/api\/(?:native-agent|cli)\/side$/;
const maintenanceRefusal=()=>new AppError('service_unavailable','Control is reconciling or in maintenance; new writes are paused',503,true);
export async function registerOperatorRoutes(app:FastifyInstance,{operator,store}:{operator:OperatorService;store:PrivateStore}){const token=await store.create('maintenance-token',randomBytes(32).toString('base64url'));const authorize=(request:Parameters<typeof requireLocalMaintenance>[0])=>requireLocalMaintenance(request,token);app.get('/api/operator/status',async request=>{authorize(request);return operator.status();});app.post('/api/operator/maintenance',async request=>{authorize(request);const {action}=z.object({action:z.enum(['quiesce','resume','stop-active'])}).strict().parse(request.body);return action==='quiesce'?operator.quiesce({explicit:true}):action==='resume'?operator.resume({explicit:true}):operator.stopActive();});app.addHook('onRequest',async request=>{const path=request.url.split('?')[0]!;if(path==='/api/main'||path.startsWith('/api/main/'))throw new AppError('not_found','Managed Main runtime routes have been retired; use host connections',404);if(['GET','HEAD','OPTIONS'].includes(request.method)||request.url.startsWith('/api/auth/')||request.url.startsWith('/api/operator/')||request.url.startsWith('/api/internal/')||request.url.startsWith('/api/owner/')||request.method==='POST'&&(continueRoute.test(path)||sideRoute.test(path))||maintenanceConfiguration(request.method,path)||request.method==='POST'&&(/^\/api\/agents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/workspace\/delete$/i.test(path)))return;if(!operator.isAccepting())throw maintenanceRefusal();});
 // Side commands share one route, so which command it is shows only in the body; everything but a continuation stays paused.
 app.addHook('preHandler',async request=>{if(request.method!=='POST'||operator.isAccepting()||!sideRoute.test(request.url.split('?')[0]!))return;const body=request.body as {message?:unknown}|null|undefined,message=typeof body?.message==='string'?body.message:'';if(!['continue','resume'].includes(parseNativeCommand(message)?.name??''))throw maintenanceRefusal();});}
