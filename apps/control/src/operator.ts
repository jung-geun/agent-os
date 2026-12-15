import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import type {FastifyInstance} from 'fastify';
import type {Database} from '@agent-os/db';
import {AppError} from '@agent-os/contracts';
import {constantTimeEqual} from '@agent-os/contracts/security';
import type {PrivateStore} from './config.ts';
export interface LifecycleParticipant{pause():Promise<void>;resume():Promise<void>}
export class OperatorService{
 private accepting=false;
 private readonly participants:LifecycleParticipant[]=[];
 private cancelRun?: (id:string)=>Promise<unknown>;
 private retirementFence?:()=>Promise<void>;
 private retiredMediaFence?:()=>Promise<void>;
 private lifecycle:Promise<unknown>=Promise.resolve();
 private exclusive<T>(operation:()=>Promise<T>){const result=this.lifecycle.then(operation);this.lifecycle=result.catch(()=>undefined);return result;}
 constructor(readonly db:Database){}
 add(participant:LifecycleParticipant){this.participants.push(participant);}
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
  return {accepting:this.accepting,active_runs:active,legacyRuntime:await this.legacyRuntime(),retiredMedia:await this.retiredMedia(),runner:{state:!count?'no_agents':agents?.unresolved?'reconciling':connected===desiredRunning?'ready':'degraded',agents:count,desiredRunning,connected}};
 }
 private async pauseParticipants(){
  // Fence every owned participant before waiting for physical settlement.
  const results=await Promise.allSettled([...new Set(this.participants)].map(p=>p.pause()));
  const failure=results.find(result=>result.status==='rejected');if(failure?.status==='rejected')throw failure.reason;
 }
 quiesce(){return this.exclusive(()=>this.quiesceOwned());}
 resume(){return this.exclusive(()=>this.resumeOwned());}
 stopActive(){return this.exclusive(()=>this.stopActiveOwned());}
 private async quiesceOwned(){this.accepting=false;await this.db.sql`INSERT INTO settings(key,value) VALUES('admission',${this.db.sql.json({accepting:false})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;await this.pauseParticipants();return this.status();}
 private async resumeOwned(){if(this.accepting)return this.status();try{await this.retirementFence?.();await this.retiredMediaFence?.();for(const p of [...new Set(this.participants)])await p.resume();}catch(error){await this.pauseParticipants().catch(()=>{});throw error;}this.accepting=true;await this.db.sql`INSERT INTO settings(key,value) VALUES('admission',${this.db.sql.json({accepting:true})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;return this.status();}
 private async stopActiveOwned(){
  await this.quiesceOwned();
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
export async function registerOperatorRoutes(app:FastifyInstance,{operator,store}:{operator:OperatorService;store:PrivateStore}){const token=await store.create('maintenance-token',randomBytes(32).toString('base64url'));const authorize=(request:{raw:{socket:{remoteAddress?:string}};headers:Record<string,unknown>})=>{if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.raw.socket.remoteAddress??'')||Object.keys(request.headers).some(key=>key==='forwarded'||key==='x-real-ip'||key.startsWith('x-forwarded-'))||!constantTimeEqual(String(request.headers.authorization??''),'Bearer '+token))throw new AppError('forbidden','Local maintenance authorization required',403);};app.get('/api/operator/status',async request=>{authorize(request);return operator.status();});app.post('/api/operator/maintenance',async request=>{authorize(request);const {action}=z.object({action:z.enum(['quiesce','resume','stop-active'])}).strict().parse(request.body);return action==='quiesce'?operator.quiesce():action==='resume'?operator.resume():operator.stopActive();});app.addHook('onRequest',async request=>{const path=request.url.split('?')[0]!;if(path==='/api/main'||path.startsWith('/api/main/'))throw new AppError('not_found','Managed Main runtime routes have been retired; use host connections',404);if(['GET','HEAD','OPTIONS'].includes(request.method)||request.url.startsWith('/api/auth/')||request.url.startsWith('/api/operator/')||request.url.startsWith('/api/internal/')||request.url.startsWith('/api/owner/')||maintenanceConfiguration(request.method,path)||request.method==='POST'&&(/^\/api\/agents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/workspace\/delete$/i.test(path)))return;if(!operator.isAccepting())throw new AppError('service_unavailable','Control is reconciling or in maintenance; new writes are paused',503,true);});}
