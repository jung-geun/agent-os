import {spawn} from 'node:child_process';
import {closeSync,openSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {resolveEntry} from '../../../scripts/entry-command.ts';
import {setTimeout as delay} from 'node:timers/promises';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {constantTimeEqual,requireOwner} from '@agent-os/contracts/security';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AgentOSSettingsRouteDeps} from './agentos-settings-routes.ts';
import {requesterLabel,wasManager} from './native-requester.ts';
import {requestHeaders} from './settings.ts';

/*
 * Forced restart of the whole installation (`agentos restart`, scripts/agentos-cli/restart.ts) and its Control side.
 *
 * - The CLI asks every running Control generation to *prepare* (POST /api/operator/restart, maintenance token, loopback only): the
 *   native agent stops its runs at once (or, `graceful`, after they finished, up to waitMs) and records them with their sub-agents
 *   and the queued messages (NativeAgentService.drainForRestart, kind 'restart'). Then it stops and starts every service.
 * - The restarted Control continues them (main.ts → resumeAfterRestart): main runs with a continuation run, sub-agents in their
 *   sub-sessions as children of that continuation, queued messages after them. `resume:false` (--no-resume) records nothing to continue.
 * - The owner can ask for it from the web (POST /api/agentos/restart, owner session only) and from a conversation (`/restart confirm`,
 *   the web owner or a channel manager). Control never stops itself: it starts a detached `agentos restart` process, as the upgrade
 *   runner does (upgrade.ts detachedRunner), which then calls back to prepare. No agent tool exists for this.
 * - private/last-restart.json keeps the latest restart (who, why, when, how long, what was continued) for agentos_status.
 */

export const restartRecordFile='last-restart.json';
export const RestartSource=z.enum(['cli','web','chat']);
export type RestartSource=z.infer<typeof RestartSource>;
export const RestartRecord=z.object({
 id:z.string().min(1).max(100),
 state:z.enum(['requested','prepared','restarting','done','failed','cancelled']),
 source:RestartSource,reason:z.string().max(200),by:z.string().max(200).nullable(),
 mode:z.enum(['force','graceful']),resume:z.boolean(),
 requestedAt:z.string(),preparedAt:z.string().nullable().optional(),finishedAt:z.string().nullable().optional(),durationMs:z.number().nullable().optional(),
 suspended:z.number().int().optional(),children:z.number().int().optional(),queued:z.number().int().optional(),
 resumed:z.number().int().optional(),resumedAt:z.string().optional(),error:z.string().max(500).nullable().optional(),
}).loose();
export type RestartRecord=z.infer<typeof RestartRecord>;
export const RestartPrepare=z.object({
 action:z.literal('prepare'),id:z.string().min(1).max(100),mode:z.enum(['force','graceful']).default('force'),resume:z.boolean().default(true),
 reason:z.string().trim().min(1).max(200).default('agentos restart'),source:RestartSource.default('cli'),
 /** graceful: how long running work may take to finish before it is stopped and recorded (ms). */
 waitMs:z.number().int().min(0).max(3_600_000).optional(),
}).strict();
const RestartOperatorBody=z.discriminatedUnion('action',[RestartPrepare,z.object({action:z.literal('cancel'),id:z.string().min(1).max(100)}).strict()]);
export const RestartWebRequest=z.object({resume:z.boolean().optional(),graceful:z.boolean().optional()}).strict();

type Sql=(strings:TemplateStringsArray,...values:unknown[])=>Promise<Record<string,unknown>[]>;
/** The part of NativeAgentService a restart drives. */
export interface RestartAgent {
 drainForRestart(info:{upgradeId:string;kind:'restart';reason?:string},options:{graceMs?:number;settleMs?:number;resume?:boolean;requireWait?:boolean}):Promise<{suspended:number;queued:number;text:string;children?:number}>;
 cancelDrain(id:string):Promise<void>;
 pause(id:string,ttl:number):Promise<void>;
 isWaitingForRestart(id:string):boolean;
 liveRunCount():number;
}
export interface RestartDeps {
 agent:RestartAgent;
 db:{sql:Sql};
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 audit:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 /** Starts the detached `agentos restart` process with these arguments (default: this install's CLI, logs in private/restart.log). */
 spawnRunner:(args:string[])=>void;
 now?:()=>number;
 /** Force: how long working runs get to reach a safe point before they are stopped (default 3 s), and to record their end (default 8 s). */
 graceMs?:number;settleMs?:number;
 /** Graceful: default wait for running work (default 5 min) and how often it is looked at. */
 waitMs?:number;pollMs?:number;
 onError?:(error:unknown)=>void;
}
export interface RestartWork {running:number;children:number;queued:number}

/** `node [--import tsx] scripts/agentos.(ts|js) restart …` of the install at `liveRoot`, detached, so it outlives the Control it restarts. */
export function detachedRestartRunner(liveRoot:string,home:string,privateDir:string):RestartDeps['spawnRunner']{
 return args=>{
  const log=openSync(join(privateDir,'restart.log'),'a',0o600);
  try{
   const child=spawn(process.execPath,[...resolveEntry(liveRoot,'scripts/agentos.ts').args,...args,'--home',home],{cwd:liveRoot,detached:true,stdio:['ignore',log,log],env:process.env});
   child.unref();
  }finally{closeSync(log);}
 };
}

export class RestartService {
 private preparing:Promise<unknown>|null=null;
 constructor(private readonly deps:RestartDeps){}
 private now(){return this.deps.now?.()??Date.now();}
 private iso(){return new Date(this.now()).toISOString();}

 /** The latest restart as recorded (null when there was none or the file is unreadable). */
 async last():Promise<RestartRecord|null>{
  const raw=await this.deps.store.get(restartRecordFile).catch(()=>undefined);
  if(!raw)return null;
  try{const parsed=RestartRecord.safeParse(JSON.parse(raw));return parsed.success?parsed.data:null;}catch{return null;}
 }
 /** Merges `patch` into the record of restart `id` (a record of another id is replaced only when `create`). */
 async record(id:string,patch:Partial<RestartRecord>,create?:Omit<RestartRecord,'id'|'state'>&{state?:RestartRecord['state']}){
  const current=await this.last();
  const base=current?.id===id?current:create?{id,state:'requested' as const,...create}:null;
  if(!base)return null;
  const next=RestartRecord.parse({...base,...patch,id});
  await this.deps.store.set(restartRecordFile,JSON.stringify(next));
  return next;
 }
 /** What a restart would stop now (and continue afterwards). */
 async work():Promise<RestartWork>{
  const rows=await this.deps.db.sql`SELECT role,state,count(*) AS n FROM native_runs WHERE state IN ('queued','running') GROUP BY role,state`;
  const count=(main:boolean,state:string)=>rows.filter(row=>(row.role==='main')===main&&row.state===state).reduce((sum,row)=>sum+Number(row.n??0),0);
  return {running:count(true,'running'),children:count(false,'running')+count(false,'queued'),queued:count(true,'queued')};
 }
 /** A restart that was asked for and has not finished (10 min at most): another request is refused meanwhile. */
 async busy():Promise<RestartRecord|null>{
  const last=await this.last();
  if(!last||!['requested','prepared','restarting'].includes(last.state))return null;
  return this.now()-Date.parse(last.requestedAt)<600_000?last:null;
 }

 /**
  * Called by `agentos restart` (operator route) before it stops the services: the work in flight is stopped and recorded so the next
  * Control continues it. Force: runs stop at once (a few seconds for their current step). Graceful: new work waits, running work may
  * finish for up to waitMs, then whatever still runs is stopped and recorded the same way.
  */
 async prepare(input:z.input<typeof RestartPrepare>){
  const request=RestartPrepare.parse(input);
  if(this.preparing)throw new AppError('conflict','다시 시작 준비가 이미 진행 중입니다.',409);
  let waiting=false;
  const work=(async()=>{
   const before=await this.work().catch(()=>({running:0,children:0,queued:0}));
   if(request.mode==='graceful'){
    const waitMs=request.waitMs??this.deps.waitMs??300_000;
    await this.deps.agent.pause(request.id,waitMs+30_000);waiting=true;
    const until=this.now()+waitMs;
    while(this.deps.agent.isWaitingForRestart(request.id)&&this.deps.agent.liveRunCount()>0&&this.now()<until)await delay(this.deps.pollMs??500);
   }
   const result=await this.deps.agent.drainForRestart({upgradeId:request.id,kind:'restart',reason:request.reason},{graceMs:this.deps.graceMs??(request.mode==='graceful'?10_000:3_000),settleMs:this.deps.settleMs??8_000,resume:request.resume,requireWait:request.mode==='graceful'});
   const children=result.children??0;
   await this.record(request.id,{state:'prepared',preparedAt:this.iso(),suspended:result.suspended,children,queued:result.queued},{source:request.source,reason:request.reason,by:null,mode:request.mode,resume:request.resume,requestedAt:this.iso()}).catch(error=>this.deps.onError?.(error));
   await this.deps.audit('agentos.restart',{phase:'prepared',id:request.id,source:request.source,reason:request.reason,mode:request.mode,resume:request.resume,before,suspended:result.suspended,children,queued:result.queued}).catch(error=>this.deps.onError?.(error));
   return {id:request.id,resume:request.resume,suspended:result.suspended,children,queued:result.queued,text:result.text};
  })();
  this.preparing=work;
  try{return await work;}catch(error){if(waiting)await this.deps.agent.cancelDrain(request.id).catch(problem=>this.deps.onError?.(problem));throw error;}finally{this.preparing=null;}
 }
 /** The services were not stopped after all: the stopped work continues at once and new work is admitted again. */
 async cancel(id:string){
  await this.deps.agent.cancelDrain(id);
  await this.record(id,{state:'cancelled',finishedAt:this.iso()}).catch(error=>this.deps.onError?.(error));
  await this.deps.audit('agentos.restart',{phase:'cancelled',id}).catch(error=>this.deps.onError?.(error));
  return {id,state:'cancelled' as const};
 }
 /** After the start: the continuation runs were queued (main.ts). */
 async resumed(id:string,count:number){
  await this.record(id,{resumed:count,resumedAt:this.iso()}).catch(error=>this.deps.onError?.(error));
  await this.deps.audit('agentos.restart',{phase:'resumed',id,resumed:count}).catch(error=>this.deps.onError?.(error));
 }

 /** The web button and `/restart confirm`: starts the detached restart (which calls prepare back) and answers at once. */
 async request(input:{source:'web'|'chat';by:string;resume:boolean;graceful:boolean;reason?:string}){
  const running=await this.busy();
  if(running)throw new AppError('conflict','AgentOS가 이미 다시 시작하는 중입니다 ('+running.source+', '+running.requestedAt+').',409);
  const id=randomUUID(),reason=input.reason??(input.source==='web'?'웹 설정에서 다시 시작':'/restart (채팅)'),work=await this.work();
  await this.record(id,{},{state:'requested',source:input.source,reason,by:input.by,mode:input.graceful?'graceful':'force',resume:input.resume,requestedAt:this.iso()});
  await this.deps.audit('agentos.restart',{phase:'requested',id,source:input.source,by:input.by,reason,resume:input.resume,graceful:input.graceful,work}).catch(error=>this.deps.onError?.(error));
  try{this.deps.spawnRunner(['restart','--yes','--id',id,'--source',input.source,'--reason',reason,'--by',input.by,...input.resume?[]:['--no-resume'],...input.graceful?['--graceful']:[]]);}
  catch(error){
   await this.record(id,{state:'failed',finishedAt:this.iso(),error:'재시작 프로세스를 시작하지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,300)}).catch(()=>undefined);
   throw new AppError('service_unavailable','재시작 프로세스를 시작하지 못했습니다. 터미널에서 agentos restart 를 실행하세요.',503);
  }
  return {id,work,resume:input.resume,graceful:input.graceful};
 }

 /** `/restart [confirm] [no-resume]` in a conversation: the web owner or a channel manager; without confirm it only explains. */
 async command(input:{args:string;requester:NativeRequester|null}):Promise<string>{
  const requester=input.requester;
  if(!requester||!wasManager(requester))return '`/restart`는 소유자(웹 콘솔)와 채널 관리자만 쓸 수 있습니다.';
  const words=input.args.toLowerCase().split(/\s+/).filter(Boolean);
  const unknown=words.filter(word=>!['confirm','확인','no-resume','--no-resume','graceful','--graceful'].includes(word));
  if(unknown.length)return '알 수 없는 인수: '+unknown.join(' ')+'. 사용법: `/restart` (안내) · `/restart confirm` · `/restart confirm no-resume` · `/restart confirm graceful`';
  const confirm=words.includes('confirm')||words.includes('확인'),resume=!words.some(word=>word.endsWith('no-resume')),graceful=words.some(word=>word.endsWith('graceful'));
  const work=await this.work(),busy=await this.busy();
  if(busy)return 'AgentOS가 이미 다시 시작하는 중입니다 ('+busy.requestedAt.slice(0,19).replace('T',' ')+' 요청). 잠시 뒤 다시 연결됩니다.';
  const summary='진행 중 메인 작업 '+work.running+'개 · 하위 에이전트 '+work.children+'개 · 대기 메시지 '+work.queued+'개';
  if(!confirm)return '⚠️ **AgentOS 전체 다시 시작** (supervisor·Control·host-bridge·채널, 1~2분 응답 없음)\n'+summary+(resume?' — 재시작 뒤 자동으로 이어서 실행됩니다.':' — 이어서 실행하지 않습니다.')
   +'\n\n확인: `/restart confirm` · 이어서 실행 없이: `/restart confirm no-resume` · 작업이 끝나길 기다렸다가: `/restart confirm graceful`';
  const started=await this.request({source:'chat',by:requesterLabel(requester),resume,graceful});
  return '🔄 AgentOS를 다시 시작합니다 ('+started.id.slice(0,8)+'). '+summary+(resume?' — 재시작 뒤 이어서 실행합니다.':' — 이어서 실행하지 않습니다.')+(graceful?' 진행 중 작업이 끝나길 최대 5분 기다립니다.':'')+' 1~2분 뒤 다시 연결됩니다.';
 }
}

/**
 * GET/POST /api/agentos/restart (web console owner only; agents are denied in agent-route-policy.ts) and POST /api/operator/restart
 * (the `agentos restart` process: loopback and the maintenance token, like /api/operator/maintenance).
 */
export function registerRestartRoutes(app:FastifyInstance,{restart,auth,store}:{restart:RestartService;auth:AgentOSSettingsRouteDeps['auth'];store:{get(name:string):Promise<string|undefined>}}){
 const owner=async(request:FastifyRequest,reply:FastifyReply,mutation:boolean)=>{
  reply.header('cache-control','no-store');
  const denied=()=>new AppError('forbidden','AgentOS 다시 시작은 웹 콘솔 소유자만 할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.get('/api/agentos/restart',async(request,reply)=>{await owner(request,reply,false);return {work:await restart.work(),last:await restart.last(),busy:Boolean(await restart.busy())};});
 app.post('/api/agentos/restart',async(request,reply)=>{
  await owner(request,reply,true);
  const body=RestartWebRequest.parse(request.body??{});
  reply.code(202);
  return restart.request({source:'web',by:'웹 콘솔 소유자',resume:body.resume??true,graceful:body.graceful??false});
 });
 app.post('/api/operator/restart',async request=>{
  const token=await store.get('maintenance-token');
  if(!token||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.raw.socket.remoteAddress??'')||Object.keys(request.headers).some(key=>key==='forwarded'||key==='x-real-ip'||key.startsWith('x-forwarded-'))||!constantTimeEqual(String(request.headers.authorization??''),'Bearer '+token))throw new AppError('forbidden','Local maintenance authorization required',403);
  const body=RestartOperatorBody.parse(request.body);
  return body.action==='prepare'?restart.prepare(body):restart.cancel(body.id);
 });
}
