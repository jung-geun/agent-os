import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {constantTimeEqual} from '@agent-os/contracts/security';
import type {NativeAccepted,NativeRequester} from '@agent-os/contracts/native-agent';
import type {Database} from '@agent-os/db';
import type {PrivateStore} from './config.ts';

/*
 * Control generations (docs/zero-downtime-update.md): during a zero-downtime update two Control processes share the database. Each is a
 * "generation" with its own internal port; a router in front of 127.0.0.1:<controlPort> sends new connections to the active one, and
 * the old one drains (finishes the runs it owns, takes nothing new). This module holds what both sides need:
 *   - the registry (control_generations: state + heartbeat; alive = live state and a heartbeat within staleMs),
 *   - leases for single-leader resources (control_leases; a new holder gets a higher epoch),
 *   - LeaderGate: services that run only on the lease holder (chat channels, schedulers), started on acquire and stopped on release,
 *   - the internal API between generations (/api/generation/*: loopback, the private generation token, no forwarded headers), used to
 *     forward a cancel or a steer to the generation that owns a run, and by the supervisor to promote, drain and suspend.
 * Nothing here runs unless Control was started in generation mode (AGENTOS_GENERATION_ID).
 */

export type GenerationState='starting'|'standby'|'active'|'draining'|'retired'|'failed';
export const liveGenerationStates:readonly GenerationState[]=['starting','standby','active','draining'];
export const generationLimits={heartbeatMs:5_000,staleMs:30_000,leaseMs:15_000,renewMs:5_000,leaderPollMs:1_000};
export const generationTokenFile='generation-token';
export const leaderLease='leader';

export interface GenerationIdentity {id:string;version:string;root:string;port:number;pid:number}
export interface GenerationRow extends GenerationIdentity {state:GenerationState;startedAt:string;heartbeatAt:string;promotedAt:string|null;drainStartedAt:string|null;endedAt:string|null;alive:boolean}

const GenerationId=z.string().regex(/^[A-Za-z0-9._-]{8,64}$/);
/** The generation this process is, from the environment the supervisor starts it with; null outside generation mode. */
export function generationFromEnv(env:NodeJS.ProcessEnv=process.env,defaults:{version:string;root:string;port:number}):GenerationIdentity&{role:'active'|'standby'}|null{
 const id=env.AGENTOS_GENERATION_ID?.trim();
 if(!id)return null;
 if(!GenerationId.safeParse(id).success)throw new Error('AGENTOS_GENERATION_ID must be 8-64 characters of A-Z a-z 0-9 . _ -');
 const port=env.AGENTOS_GENERATION_PORT?Number(env.AGENTOS_GENERATION_PORT):defaults.port;
 if(!Number.isInteger(port)||port<1||port>65535)throw new Error('AGENTOS_GENERATION_PORT must be a TCP port');
 return {id,version:defaults.version,root:defaults.root,port,pid:process.pid,role:env.AGENTOS_GENERATION_ROLE==='standby'?'standby':'active'};
}

const iso=(ms:number)=>new Date(ms).toISOString();
const text=(value:unknown)=>value===null||value===undefined?null:String(value);

/** control_generations: register, heartbeat, state changes and who is alive. */
export class GenerationRegistry {
 constructor(readonly db:Database,readonly identity:GenerationIdentity,private readonly now:()=>number=Date.now){}
 async register(state:GenerationState){
  const {id,version,root,port,pid}=this.identity,at=iso(this.now());
  await this.db.sql`INSERT INTO control_generations(id,version,root,port,pid,state,started_at,heartbeat_at) VALUES(${id},${version},${root},${port},${pid},${state},${at},${at})
   ON CONFLICT(id) DO UPDATE SET version=excluded.version,root=excluded.root,port=excluded.port,pid=excluded.pid,state=excluded.state,heartbeat_at=excluded.heartbeat_at,ended_at=NULL`;
 }
 async heartbeat(){await this.db.sql`UPDATE control_generations SET heartbeat_at=${iso(this.now())} WHERE id=${this.identity.id}`;}
 /** Rows of generations that stopped beating (a crash, a rolled-back start) are marked failed, so status lists them no longer. */
 async markStale(){const now=this.now();await this.db.sql`UPDATE control_generations SET state='failed',ended_at=${iso(now)} WHERE id<>${this.identity.id} AND state IN ('starting','standby','active','draining') AND heartbeat_at<${iso(now-generationLimits.staleMs)}`;}
 async setState(state:GenerationState,id=this.identity.id){
  const at=iso(this.now());
  await this.db.sql`UPDATE control_generations SET state=${state},heartbeat_at=CASE WHEN id=${this.identity.id} THEN ${at} ELSE heartbeat_at END,
   promoted_at=CASE WHEN ${state}='active' THEN ${at} ELSE promoted_at END,drain_started_at=CASE WHEN ${state}='draining' THEN coalesce(drain_started_at,${at}) WHEN ${state}='active' THEN NULL ELSE drain_started_at END,
   ended_at=CASE WHEN ${state} IN ('retired','failed') THEN ${at} ELSE NULL END WHERE id=${id}`;
 }
 private row(raw:Record<string,unknown>,now:number):GenerationRow{
  const state=String(raw.state) as GenerationState,heartbeatAt=String(raw.heartbeat_at);
  return {id:String(raw.id),version:String(raw.version),root:String(raw.root),port:Number(raw.port),pid:Number(raw.pid),state,startedAt:String(raw.started_at),heartbeatAt,
   promotedAt:text(raw.promoted_at),drainStartedAt:text(raw.drain_started_at),endedAt:text(raw.ended_at),alive:liveGenerationStates.includes(state)&&now-Date.parse(heartbeatAt)<generationLimits.staleMs};
 }
 async list(options:{includeEnded?:boolean}={}):Promise<GenerationRow[]>{
  const now=this.now();
  const rows=options.includeEnded?await this.db.sql`SELECT * FROM control_generations ORDER BY started_at DESC LIMIT 20`:await this.db.sql`SELECT * FROM control_generations WHERE state IN ('starting','standby','active','draining') ORDER BY started_at DESC`;
  return rows.map(row=>this.row(row,now));
 }
 async get(id:string){const [row]=await this.db.sql`SELECT * FROM control_generations WHERE id=${id}`;return row?this.row(row,this.now()):null;}
 async alive():Promise<Set<string>>{return new Set((await this.list()).filter(row=>row.alive).map(row=>row.id));}
 /** The active generation (the newest alive one in state active). */
 async active():Promise<GenerationRow|null>{return (await this.list()).find(row=>row.alive&&row.state==='active')??null;}
}

/** control_leases: one holder per name; renewals keep the epoch, every new holding (also after a release) raises it. */
export class LeaseStore {
 constructor(readonly db:Database,private readonly now:()=>number=Date.now){}
 async acquire(name:string,holder:string,ms=generationLimits.leaseMs):Promise<number|null>{
  const now=this.now(),at=iso(now),until=iso(now+ms);
  const rows=await this.db.sql`INSERT INTO control_leases(name,holder,epoch,expires_at,acquired_at) VALUES(${name},${holder},1,${until},${at})
   ON CONFLICT(name) DO UPDATE SET holder=excluded.holder,epoch=CASE WHEN control_leases.holder=excluded.holder AND control_leases.expires_at>=${at} THEN control_leases.epoch ELSE control_leases.epoch+1 END,expires_at=excluded.expires_at,
   acquired_at=CASE WHEN control_leases.holder=excluded.holder AND control_leases.expires_at>=${at} THEN control_leases.acquired_at ELSE excluded.acquired_at END
   WHERE control_leases.holder=excluded.holder OR control_leases.expires_at<${at} RETURNING epoch`;
  return rows.length?Number(rows[0]!.epoch):null;
 }
 async renew(name:string,holder:string,epoch:number,ms=generationLimits.leaseMs){
  const rows=await this.db.sql`UPDATE control_leases SET expires_at=${iso(this.now()+ms)} WHERE name=${name} AND holder=${holder} AND epoch=${epoch} AND expires_at>=${iso(this.now())} RETURNING epoch`;
  return rows.length>0;
 }
 /** Expires the lease now; the row (and its epoch) stays, so the next holder's epoch is higher. */
 async release(name:string,holder:string){await this.db.sql`UPDATE control_leases SET expires_at=${iso(0)} WHERE name=${name} AND holder=${holder}`;}
 async holder(name:string):Promise<{holder:string;epoch:number;expiresAt:string}|null>{
  const [row]=await this.db.sql`SELECT holder,epoch,expires_at FROM control_leases WHERE name=${name} AND expires_at>=${iso(this.now())}`;
  return row?{holder:String(row.holder),epoch:Number(row.epoch),expiresAt:String(row.expires_at)}:null;
 }
}

export interface LeaderService {name:string;start():Promise<void>|void;stop():Promise<void>|void}
/**
 * Services that run on the lease holder only. `step()` is called every leaderPollMs: an eligible generation tries to take or renew
 * the lease; on taking it the services start in order (then `onLead`), on losing it (or `release()`) they stop in reverse order.
 */
export class LeaderGate {
 readonly services:LeaderService[]=[];
 #epoch:number|null=null;#stepping:Promise<void>=Promise.resolve();#lastRenew=0;
 onLead:(()=>Promise<void>|void)|undefined;
 constructor(readonly leases:LeaseStore,readonly holder:string,readonly eligible:()=>boolean,private readonly options:{now?:()=>number;onError?:(error:unknown)=>void;name?:string}={}){}
 get leader(){return this.#epoch!==null;}
 get epoch(){return this.#epoch;}
 add(service:LeaderService){this.services.push(service);if(this.leader)void Promise.resolve(service.start()).catch(error=>this.options.onError?.(error));}
 step(){const next=this.#stepping.then(()=>this.#step());this.#stepping=next.catch(error=>this.options.onError?.(error));return next;}
 async #step(){
  const name=this.options.name??leaderLease,now=(this.options.now??Date.now)();
  if(!this.eligible()){if(this.leader)await this.#lose(true);return;}
  if(this.leader){
   if(now-this.#lastRenew<generationLimits.renewMs)return;
   if(await this.leases.renew(name,this.holder,this.#epoch!)){this.#lastRenew=now;return;}
   await this.#lose(false);return;
  }
  const epoch=await this.leases.acquire(name,this.holder);
  if(epoch===null)return;
  this.#epoch=epoch;this.#lastRenew=now;
  for(const service of this.services){try{await service.start();}catch(error){this.options.onError?.(error);}}
  try{await this.onLead?.();}catch(error){this.options.onError?.(error);}
 }
 async #lose(release:boolean){
  this.#epoch=null;
  for(const service of [...this.services].reverse()){try{await service.stop();}catch(error){this.options.onError?.(error);}}
  if(release)await this.leases.release(this.options.name??leaderLease,this.holder);
 }
 /** Stops the services and hands the lease back (drain, shutdown). */
 release(){const next=this.#stepping.then(async()=>{if(this.leader)await this.#lose(true);});this.#stepping=next.catch(error=>this.options.onError?.(error));return next;}
}

/** What NativeAgentService needs from generation mode (native-agent.ts `options.generation`). */
export interface NativeGenerationHooks {
 readonly id:string;
 /** Generation ids alive now, this one included (cached for a moment). */
 alive():Promise<Set<string>>;
 /** The active generation's id (this one when it is active), or null. */
 activeId():Promise<string|null>;
 /** This generation drains: it finishes its own runs, starts nothing new and leaves new main runs to the active generation. */
 draining():boolean;
 /** Whether this generation may take unowned (NULL) queued runs: it is the active one. */
 isActive():boolean;
 forwardCancel(owner:string,runId:string):Promise<{runId:string;state:string}|null>;
 /** Steers a message into the running main run `owner` has in the conversation; null when it took none (then it is queued here). */
 forwardSteer(owner:string,input:ForwardedSteer):Promise<NativeAccepted|null>;
}
export const ForwardedSteer=z.object({sessionId:z.uuid(),message:z.string().max(64000),key:z.string().min(1).max(200),attachmentIds:z.array(z.uuid()).max(20).default([]),sender:z.string().max(200).optional(),origin:z.unknown().optional(),requester:z.unknown().optional()}).strict();
export type ForwardedSteer=z.infer<typeof ForwardedSteer>;

/** HTTP between generations: loopback, the generation token, one JSON request. */
export class GenerationClient {
 constructor(private readonly token:()=>Promise<string>,private readonly fetchImpl:typeof fetch=fetch){}
 async call<T>(port:number,path:string,body?:unknown,timeoutMs=15_000):Promise<T>{
  const send=async()=>this.fetchImpl('http://127.0.0.1:'+port+'/api/generation/'+path,{method:body===undefined?'GET':'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs),
   headers:{authorization:'Bearer '+await this.token(),...body===undefined?{}:{'content-type':'application/json'}},body:body===undefined?undefined:JSON.stringify(body)});
  // A draining generation closes every connection after its response; a pooled one it just closed fails once (found on neo,
  // 2026-12-17: the status right after drain read as "0 runs"). Only a request that never got an answer is sent again.
  const response=await send().catch(async(error:unknown)=>{if(error instanceof Error&&error.name==='TimeoutError')throw error;await delay(100);return send();});
  const value=await response.json().catch(()=>null) as T&{error?:{code?:string;message?:string}}|null;
  if(!response.ok)throw new AppError((value?.error?.code as 'conflict')??'service_unavailable',value?.error?.message??'Generation '+path+' returned '+response.status,response.status===404?404:502);
  return value as T;
 }
}

/** The generation token the supervisor and every generation share (private/generation-token, created once). */
export async function generationToken(store:PrivateStore){return (await store.create(generationTokenFile,randomBytes(32).toString('base64url'))).trim();}

/** What the internal routes drive in this process (native-agent.ts and the generation runtime). */
export interface GenerationAgent {
 cancel(runId:string,localOnly?:boolean):Promise<{runId:string;state:string}>;
 steerForwarded(input:ForwardedSteer):Promise<NativeAccepted|null>;
 ownedWork():Promise<{running:number;queued:number}>;
 /** The runs still owned are stopped at a safe point and recorded (drainForRestart); the active generation continues them. */
 suspendForHandover(info:{upgradeId:string;graceMs?:number}):Promise<{suspended:number;queued:number;text:string}>;
 cancelReleaseDrain?():Promise<void>;
 adoptSuspended(result:string):Promise<number>;
 handOverQueued(to:string):Promise<number>;
}

/**
 * The generation runtime of one Control process: registry row + heartbeat, the leader gate, the drain switch and the hooks the native
 * agent uses. `start()` registers and begins the heartbeat/leader loops; `close()` stops them and marks the row retired.
 */
export class ControlGeneration implements NativeGenerationHooks {
 readonly registry:GenerationRegistry;readonly leases:LeaseStore;readonly gate:LeaderGate;readonly client:GenerationClient;
 #state:GenerationState;#timers:NodeJS.Timeout[]=[];#alive:{at:number;ids:Set<string>}|null=null;#closed=false;
 /** Set when an HTTP server is known: draining closes idle keep-alive connections so the next request goes through the router. */
 server:{closeIdleConnections?():void}|undefined;
 agent:GenerationAgent|undefined;
 /** Called once this generation drains for `activeId` (main.ts tells its working runs: agentos-status.ts drainNote); never awaited. */
 onDrain:((activeId:string)=>Promise<void>|void)|undefined;
 /** Long-lived connections that must move to the active generation when this one drains (shell streams: shell.ts releaseTransports). */
 readonly releaseOnDrain:Array<()=>void>=[];
 constructor(readonly db:Database,readonly identity:GenerationIdentity,readonly role:'active'|'standby',readonly store:PrivateStore,private readonly options:{now?:()=>number;onError?:(error:unknown)=>void;fetch?:typeof fetch}={}){
  const now=options.now??Date.now;
  this.registry=new GenerationRegistry(db,identity,now);this.leases=new LeaseStore(db,now);
  this.#state=role==='active'?'active':'standby';
  this.gate=new LeaderGate(this.leases,identity.id,()=>this.#state==='active'&&!this.#closed,{now,onError:options.onError});
  this.client=new GenerationClient(()=>generationToken(store),options.fetch);
 }
 get id(){return this.identity.id;}
 get state(){return this.#state;}
 draining(){return this.#state==='draining';}
 isActive(){return this.#state==='active';}
 async start(){
  await this.registry.register(this.#state);
  const beat=setInterval(()=>{void this.registry.heartbeat().then(()=>this.isActive()?this.registry.markStale():undefined).catch(error=>this.options.onError?.(error));},generationLimits.heartbeatMs);beat.unref();
  const lead=setInterval(()=>{void this.gate.step().catch(()=>undefined);},generationLimits.leaderPollMs);lead.unref();
  this.#timers.push(beat,lead);
  await this.gate.step().catch(()=>undefined);
 }
 async alive(){
  const now=(this.options.now??Date.now)();
  if(this.#alive&&now-this.#alive.at<2_000)return this.#alive.ids;
  const ids=await this.registry.alive();ids.add(this.id);
  this.#alive={at:now,ids};return ids;
 }
 async activeId(){if(this.isActive())return this.id;return (await this.registry.active())?.id??null;}
 private async portOf(id:string){const row=await this.registry.get(id);if(!row?.alive)throw new AppError('not_found','Generation '+id+' is not alive',404);return row.port;}
 async forwardCancel(owner:string,runId:string){
  try{return await this.client.call<{runId:string;state:string}>(await this.portOf(owner),'cancel',{runId});}
  catch(error){if(error instanceof AppError&&error.status===404)return null;throw error;}
 }
 async forwardSteer(owner:string,input:ForwardedSteer){
  try{return (await this.client.call<{accepted:NativeAccepted|null}>(await this.portOf(owner),'steer',input)).accepted;}
  catch(error){if(error instanceof AppError&&error.status===404)return null;throw error;}
 }
 /** Supervisor: this generation becomes the active one (it takes the leader lease as soon as the old one hands it back). */
 async promote(){this.#state='active';await this.registry.setState('active');this.#alive=null;await this.gate.step().catch(()=>undefined);return this.status();}
 /** Supervisor: stop taking new work; leader services stop and the lease goes back; queued main runs move to the active generation. */
 async drain(activeId:string){
  const first=this.#state!=='draining';
  this.#state='draining';await this.registry.setState('draining');this.#alive=null;
  if(first&&this.onDrain)void Promise.resolve().then(()=>this.onDrain?.(activeId)).catch(error=>this.options.onError?.(error));
  await this.gate.release();
  const moved=await this.agent?.handOverQueued(activeId)??0;
  this.server?.closeIdleConnections?.();
  for(const release of this.releaseOnDrain){try{release();}catch(error){this.options.onError?.(error);}}
  return {...await this.status(),moved};
 }
 /** Rollback: a draining generation becomes active again (the new one failed). */
 async reactivate(){if(this.#state!=='draining'&&this.#state!=='active')throw new AppError('conflict','Generation is '+this.#state,409);try{return await this.promote();}finally{await this.agent?.cancelReleaseDrain?.().catch(error=>this.options.onError?.(error));}}
 async status(){
  const work=await this.agent?.ownedWork()??{running:0,queued:0};
  return {id:this.id,version:this.identity.version,port:this.identity.port,pid:this.identity.pid,state:this.#state,leader:this.gate.leader,epoch:this.gate.epoch,ownedRuns:work.running,queuedRuns:work.queued};
 }
 async close(final:GenerationState='retired'){
  if(this.#closed)return;this.#closed=true;
  for(const timer of this.#timers.splice(0))clearInterval(timer);
  await this.gate.release().catch(()=>undefined);
  await this.registry.setState(final).catch(error=>this.options.onError?.(error));
 }
}

/*
 * Background work that must run once per installation (cron automations, feeds, the update watcher, memory tidying, metrics and
 * activity recording) asks `isLeaderProcess()` on each tick: always true outside generation mode; in generation mode main.ts points
 * it at the leader lease, so the work moves with the lease (promote: to the new generation; rollback: back) without stopping timers.
 */
export const leadership:{isLeader:()=>boolean}={isLeader:()=>true};
export function isLeaderProcess(){try{return leadership.isLeader();}catch{return false;}}

export const effectorsPreparingMessage='AgentOS 새 버전이 준비 중입니다: 이전 버전이 진행 중인 작업을 마칠 때까지(최대 30분) 브라우저·컴퓨터·VM·화면 기능은 잠시 쓸 수 없습니다. 잠시 뒤 다시 시도하세요.';
/**
 * Route prefixes of host effectors (browser, computers, VMs, the AgentOS screen, host memory clean-up, old Docker agents).
 * `/api/standalone-control` is fenced for writes only: its GET is the owner's status read (database and private store, no host effect)
 * that the menubar polls and the notification center seeds its event stream from, so fencing it showed "호스트 연결 확인 실패" and cut
 * the owner feed for the whole handover. Revoking a connection (DELETE) and the agents' control requests stay fenced.
 */
export const effectorRoutes:readonly {prefix:string;writesOnly?:boolean}[]=[
 {prefix:'/api/browser'},{prefix:'/api/vm'},{prefix:'/api/shell/screen'},{prefix:'/api/system/memory/cleanup'},{prefix:'/api/standalone-control',writesOnly:true},{prefix:'/internal/external'},
 {prefix:'/api/agents',writesOnly:true},{prefix:'/api/runs',writesOnly:true},{prefix:'/api/terminals',writesOnly:true},{prefix:'/terminals/',writesOnly:true},{prefix:'/api/agent-routines',writesOnly:true},
];
/**
 * Host effectors of a generation that started while another generation lived (docs/zero-downtime-update.md §5, §8 Q2): the browser
 * sandbox, real Chrome (one profile), the AgentOS screen, VZ / Linux computers, old Docker agents, routines and compute admission are
 * the other generation's until it ends. Their start-up clean-up would remove what it is using, so this generation leaves them alone and
 * answers "preparing" until it is the only live generation and the leader; then main.ts runs the clean-up it skipped and opens them.
 */
export class EffectorFence {
 #ready:boolean;
 /** Whether no other generation is alive (refreshed by main.ts; true outside generation mode). */
 alone=true;
 constructor(ready=true){this.#ready=ready;}
 get ready(){return this.#ready;}
 open(){this.#ready=true;}
 assert(){if(!this.#ready)throw new AppError('service_unavailable',effectorsPreparingMessage,503,true);}
 /** The route is a host effector's and the effectors are not this generation's yet. */
 blocks(method:string,url:string){
  if(this.#ready)return false;
  const path=url.split('?')[0]!,write=!['GET','HEAD','OPTIONS'].includes(method);
  return effectorRoutes.some(route=>(path===route.prefix||path.startsWith(route.prefix.endsWith('/')?route.prefix:route.prefix+'/'))&&(write||!route.writesOnly));
 }
}

/** Waits until `check` is true or the time is up; the supervisor's and the tests' poll. */
export async function waitFor(check:()=>Promise<boolean>|boolean,timeoutMs:number,everyMs=250){
 const until=Date.now()+timeoutMs;
 for(;;){if(await check())return true;if(Date.now()>=until)return false;await delay(everyMs);}
}

/**
 * /api/generation/* — internal only. Loopback peer, no forwarded headers (a proxy in between would have rewritten them), and the
 * private generation token. Every route is 'deny' for agents in agent-route-policy.ts.
 */
export async function registerGenerationRoutes(app:FastifyInstance,{generation,store}:{generation:ControlGeneration;store:PrivateStore}){
 const token=await generationToken(store);
 const authorize=(request:FastifyRequest)=>{
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.raw.socket.remoteAddress??'')||Object.keys(request.headers).some(key=>key==='forwarded'||key==='x-real-ip'||key.startsWith('x-forwarded-'))
   ||!constantTimeEqual(String(request.headers.authorization??''),'Bearer '+token))throw new AppError('forbidden','Generation authorization required',403);
 };
 const agent=()=>{if(!generation.agent)throw new AppError('service_unavailable','The agent is not ready',503);return generation.agent;};
 app.get('/api/generation/status',async request=>{authorize(request);return generation.status();});
 app.post('/api/generation/promote',async request=>{authorize(request);return generation.promote();});
 app.post('/api/generation/drain',async request=>{authorize(request);const {activeId}=z.object({activeId:GenerationId}).strict().parse(request.body);return generation.drain(activeId);});
 app.post('/api/generation/reactivate',async request=>{authorize(request);return generation.reactivate();});
 app.post('/api/generation/cancel',async request=>{authorize(request);const {runId}=z.object({runId:z.uuid()}).strict().parse(request.body);return agent().cancel(runId,true);});
 app.post('/api/generation/steer',async request=>{authorize(request);return {accepted:await agent().steerForwarded(ForwardedSteer.parse(request.body))};});
 app.post('/api/generation/suspend',async request=>{authorize(request);if(!generation.draining())throw new AppError('conflict','Generation is not draining',409);const input=z.object({upgradeId:z.string().min(1).max(100),graceMs:z.number().int().min(0).max(600_000).optional()}).strict().parse(request.body);return agent().suspendForHandover(input);});
 app.post('/api/generation/adopt',async request=>{authorize(request);const {result}=z.object({result:z.string().max(40).default('succeeded')}).strict().parse(request.body??{});return {resumed:await agent().adoptSuspended(result)};});
 // A draining generation answers on fresh connections only once: every response closes its connection, so the client's next request
 // opens a new one and the router sends it to the active generation (docs/zero-downtime-update.md §1).
 app.addHook('onSend',async(_request,reply,payload)=>{if(generation.draining())reply.header('connection','close');return payload;});
}

export type {NativeRequester};
