import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Readable} from 'node:stream';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {SshAlias} from '@agent-os/contracts/remote-hosts';
import {sshFailure} from '../../host-bridge/src/ssh.ts';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import type {ExternalAgentService} from './external-agents.ts';
import type {RemoteHost,RemoteResult,RemoteShell} from './remote-agents-ssh.ts';
import {AGENTOS_REMOTE_INSTALL,DETECT_SCRIPT,ManageAction,PlanAction,PlanOptions,RemoteAgentKind,RemoteSessionId,configScript,emptyAgent,kindDocs,kindLabels,logNames,logsScript,manageScript,
 parseDetection,planSteps,redactConfig,redactText,sendParser,sendScript,serviceDefault,statusScript,type DetectedAgent,type HostDetection,type RemoteScript} from './remote-agents-kinds.ts';
import {CreateModelPlanInput,ModelTarget,RemotePlanAction,checkSecret,modelCandidates,modelStepScript,modelSteps,resolveTarget,scrubSecrets,secretPlaceholder,type ModelCandidate,type PlanStep,type RemoteModelSource} from './remote-agents-models.ts';

/*
 * Remote agents: OpenClaw, Hermes Agent and AgentOS installations on the owner's registered SSH servers (ssh-hosts.ts).
 *  - detect: one read-only script per server (versions, service state, config location, loopback ports).
 *  - install / update / uninstall: a plan of fixed steps (remote-agents-kinds.ts). The owner sees every step's exact shell text and approves
 *    the plan's fingerprint; nothing runs before that. Agents (remote_agent tool) only PROPOSE a plan; approval is the owner's, in the web
 *    console or on the plan's Discord card (discord-remote-approvals.ts, Discord managers, same approvePlan), and re-derives the plan so any
 *    change of server record, steps or options invalidates it (external-agents-proposals.ts pattern).
 *    Uninstall keeps data folders unless the owner ticks "also delete data" and types the server alias.
 *  - manage: start / stop / restart / status / logs (last N lines) / config (secrets masked).
 *  - send: one message to the agent's own CLI over SSH (stdin), answer back; conversations continue by session id.
 *  - model ("모델 연결"): a plan that gives the agent one API-key model connection of this Mac (remote-agents-models.ts). The key is read only
 *    after approval, right before the step that needs it, and travels as that step's SSH stdin only (never argv/env/log/audit/response).
 * Transport: SSH exec only (remote-agents-ssh.ts). No port is forwarded or opened; the agents keep listening on their loopback.
 * Registrations of the older direct-address model (external-agents.ts: Gateway/API URL + token) stay readable and usable as "직접 주소 연결 (구형)";
 * new remote agents are created only on SSH servers.
 * State: PrivateStore 'remote-agents.json' (records, last detection per server, plans, recent job summaries). Running jobs and sends live in memory.
 */

const FILE='remote-agents.json';
const PLAN_OWNER_TTL=30*60_000,PLAN_AGENT_TTL=24*60*60_000,MAX_LOG_LINES=4000,MAX_JOBS=30,MAX_QUEUED=5;
const SessionEntry=z.object({id:RemoteSessionId,title:z.string().max(120),updatedAt:z.string()});
const AgentRecord=z.object({id:z.uuid(),hostId:z.uuid(),alias:SshAlias,kind:RemoteAgentKind,createdAt:z.string(),source:z.enum(['detected','installed','attached']),sessions:z.array(SessionEntry).max(20).default([])});
type AgentRecord=z.infer<typeof AgentRecord>;
const PlanOrigin=z.union([z.object({kind:z.literal('owner'),id:z.string()}),z.object({kind:z.literal('agent'),actor:z.string(),requester:z.string(),sessionId:z.string().optional(),runId:z.string().optional()})]);
const StoredPlan=z.object({id:z.uuid(),hostId:z.uuid(),alias:SshAlias,target:z.string(),hostRevision:z.number().int(),kind:RemoteAgentKind,action:RemotePlanAction,options:z.object({service:z.boolean(),purge:z.boolean()}),hash:z.string().regex(/^[0-9a-f]{64}$/),
 /** "모델 연결" plans: which connection of this Mac and which model (metadata only, never the key). */
 model:ModelTarget.nullable().default(null),
 origin:PlanOrigin,reason:z.string().max(500).nullable(),state:z.enum(['pending','approved','rejected','expired','invalidated']),createdAt:z.string(),expiresAt:z.string(),resolvedAt:z.string().nullable(),jobId:z.uuid().nullable(),error:z.string().max(1000).nullable()});
type StoredPlan=z.infer<typeof StoredPlan>;
const JobStep=z.object({id:z.string(),label:z.string(),state:z.enum(['pending','running','ok','failed','skipped','cancelled']),startedAt:z.string().nullable(),endedAt:z.string().nullable(),exitCode:z.number().int().nullable(),note:z.string().optional()});
const JobSummary=z.object({id:z.uuid(),planId:z.uuid(),hostId:z.uuid(),alias:z.string(),kind:RemoteAgentKind,action:RemotePlanAction,state:z.enum(['queued','running','succeeded','failed','cancelled']),queuedBehind:z.string().nullable().default(null),steps:z.array(JobStep),failedStep:z.string().nullable(),error:z.string().nullable(),startedAt:z.string(),endedAt:z.string().nullable(),log:z.array(z.string()).max(400)});
type JobSummary=z.infer<typeof JobSummary>;
const State=z.object({version:z.literal(1),agents:z.array(AgentRecord).max(200),detections:z.record(z.string(),z.unknown()),plans:z.array(StoredPlan).max(200),jobs:z.array(JobSummary).max(MAX_JOBS)});
type State=z.infer<typeof State>;
const empty=():State=>({version:1,agents:[],detections:{},plans:[],jobs:[]});

const lockKey=(hostId:string,kind:RemoteAgentKind)=>hostId+':'+kind;
export const CreatePlanInput=z.object({hostId:z.uuid(),kind:RemoteAgentKind,action:PlanAction,options:PlanOptions.default({purge:false})}).strict();
const ApproveInput=z.object({hash:z.string().regex(/^[0-9a-f]{64}$/),confirm:z.string().max(100).optional()}).strict();
export const SendInput=z.object({message:z.string().trim().min(1).max(32000),sessionId:RemoteSessionId.optional(),timeoutSeconds:z.number().int().min(10).max(3600).default(600)}).strict();
const LogsQuery=z.object({lines:z.coerce.number().int().min(1).max(2000).default(200),name:z.string().max(40).optional()}).strict();

export interface RemoteAgentView {id:string;hostId:string;alias:string;kind:RemoteAgentKind;label:string;source:AgentRecord['source'];createdAt:string;detected:DetectedAgent;sessions:AgentRecord['sessions'];busy:string|null;/** Approved jobs waiting behind the running one of this agent (oldest first). */queued:string[]}
export interface JobView extends JobSummary {logStart:number;logTotal:number}
export interface SendRunView {id:string;agentId:string;alias:string;kind:RemoteAgentKind;state:'running'|'succeeded'|'failed'|'cancelled';partial:string;text:string;sessionId:string|null;error:string|null;startedAt:string;endedAt:string|null;elapsedMs:number}
/** Who an agent-side call works for (remote-agents-tool.ts checks the run's role and requester before building it). */
export interface RemoteAgentCaller {actor:string;requester:string;sessionId?:string;runId?:string}
export interface RemoteAgentServiceOptions {
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 shell:RemoteShell;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 /** Older direct-address registrations (Gateway/API URL + token), listed as "직접 주소 연결 (구형)". */
 legacy?:Pick<ExternalAgentService,'list'>;
 /** AgentOS source tree streamed to the server ('source-tar' install). Defaults to this Control's install root. */
 sourceRoot?:string;
 sourceTar?:()=>Readable;
 /** This Mac's model connections for "모델 연결" plans (ModelConnectionService; main.ts wires it with useModels once it exists). */
 models?:RemoteModelSource;
 now?:()=>number;
}
interface LiveJob {summary:JobSummary;log:string[];dropped:number;controller:AbortController;done:Promise<void>}
/** An approved job waiting for the running one of the same agent (queue per agent, in approval order). */
interface QueuedJob {job:LiveJob;plan:StoredPlan;what:string;dropped:boolean;settle:()=>void}
interface LiveSend {view:SendRunView;controller:AbortController;done:Promise<SendRunView>;startedMs:number;partial:()=>string}

const defaultRoot=()=>fileURLToPath(new URL('../../../',import.meta.url)).replace(/\/$/,'');
function defaultTar(root:string):Readable{
 const child=spawn('tar',['-czf','-',...AGENTOS_REMOTE_INSTALL.excludes.flatMap(pattern=>['--exclude',pattern]),'-C',root,'.'],{env:{...process.env,COPYFILE_DISABLE:'1'},stdio:['ignore','pipe','ignore']});
 child.once('close',code=>{if(code)child.stdout.destroy(new Error('tar exited '+code));});
 return child.stdout;
}
const record=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const targetOf=(host:RemoteHost)=>host.user+'@'+host.host+':'+host.port;
const errorText=(error:unknown)=>error instanceof AppError?error.message:error instanceof Error?error.message:String(error);
const sshProblem=(result:RemoteResult)=>{
 if(result.timedOut)return {code:'remote_agent_timeout',message:'원격 명령이 시간 안에 끝나지 않아 중단했습니다. 원격 효과는 불확실합니다.'};
 if(result.aborted)return {code:'remote_agent_cancelled',message:'원격 명령을 취소했습니다. 원격 효과는 불확실합니다.'};
 const failure=sshFailure(result.code,result.output);return failure&&failure.effects==='none'?{code:failure.code,message:failure.message}:undefined;
};

export class RemoteAgentService{
 private chain=Promise.resolve();private readonly jobs=new Map<string,LiveJob>();private readonly sends=new Map<string,LiveSend>();private readonly busy=new Map<string,string>();private readonly queues=new Map<string,QueuedJob[]>();private recovered:Promise<void>|undefined;private closed=false;
 private readonly sourceRoot:string;private readonly now:()=>number;private models:RemoteModelSource|undefined;
 constructor(private readonly options:RemoteAgentServiceOptions){this.sourceRoot=options.sourceRoot??defaultRoot();this.now=options.now??Date.now;this.models=options.models;}
 /** Connects this Mac's model connections (ModelConnectionService is created after this service in main.ts). */
 useModels(models:RemoteModelSource){this.models=models;this.candidateCache=null;}
 private iso(offset=0){return new Date(this.now()+offset).toISOString();}
 private async read():Promise<State>{const text=await this.options.store.get(FILE);if(!text)return empty();try{return State.parse(JSON.parse(text));}catch{throw new AppError('remote_agents_state_invalid','원격 에이전트 상태 파일을 읽지 못했습니다',500);}}
 /** Serialized read-modify-write of the state file. */
 private async mutate<T>(work:(state:State)=>T|Promise<T>):Promise<T>{
  const next=this.chain.then(async()=>{const state=await this.read(),result=await work(state);this.expire(state);await this.options.store.set(FILE,JSON.stringify(state));return result;});
  this.chain=next.then(()=>{this.changed();},()=>{});return next;
 }
 private readonly listeners=new Set<()=>void>();
 /** Called after every change of the state file and every step of a running job (the Discord approval cards follow plans with it). */
 onChange(listener:()=>void){this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};}
 private changed(){for(const listener of this.listeners){try{listener();}catch{/* an observer never breaks the service */}}}
 private expire(state:State){const now=this.iso();for(const plan of state.plans)if(plan.state==='pending'&&plan.expiresAt<=now){plan.state='expired';plan.resolvedAt=now;}state.plans=state.plans.filter(plan=>plan.state==='pending'||plan.resolvedAt!==null&&plan.resolvedAt>this.iso(-7*24*3600_000)).slice(-200);}
 private async audit(type:string,payload:Record<string,unknown>){try{await this.options.audit?.(type,payload);}catch{/* audit failure never changes the result */}}
 private async hosts(){return this.options.shell.hosts();}
 private async host(hostId:string){const host=(await this.hosts()).find(item=>item.id===z.uuid().parse(hostId));if(!host)throw new AppError('ssh_host_not_found','등록된 SSH 서버를 찾을 수 없습니다. SSH 서버 탭에서 먼저 등록하세요',404);return host;}
 private detection(state:State,hostId:string):HostDetection|null{const value=state.detections[hostId];return value?value as HostDetection:null;}
 private view(state:State,row:AgentRecord):RemoteAgentView{
  const detected=this.detection(state,row.hostId)?.agents[row.kind]??emptyAgent(row.kind);
  return {id:row.id,hostId:row.hostId,alias:row.alias,kind:row.kind,label:row.alias+' · '+kindLabels[row.kind],source:row.source,createdAt:row.createdAt,detected,sessions:row.sessions,busy:this.busy.get(lockKey(row.hostId,row.kind))??null,queued:(this.queues.get(lockKey(row.hostId,row.kind))??[]).map(item=>item.what)};
 }
 /*
  * One job per agent, not per server (2026-12-14, owner: "한번에 병렬로"): OpenClaw, Hermes and AgentOS live in their own folders
  * and services, so an install of one runs beside a model connection of another. The same agent still takes one job at a time
  * (its files and service would race). A second approved plan of the same agent is queued (MAX_QUEUED) and runs, re-verified, when the
  * running one has finished; start/stop/restart (short) still answer 409 while the agent has a job. Package managers on the server serialize themselves: apt-get waits for the dpkg lock
  * (DPkg::Lock::Timeout in the step scripts), dnf waits for its own lock.
  */
 private claim(hostId:string,kind:RemoteAgentKind,what:string){const key=lockKey(hostId,kind),current=this.busy.get(key);if(current)throw new AppError('revision_conflict','이 서버의 '+kindLabels[kind]+'에서 다른 작업이 진행 중입니다 ('+current+'). 끝난 뒤 다시 시도하세요 — 다른 에이전트의 작업은 동시에 할 수 있습니다',409);this.busy.set(key,what);return ()=>{if(this.busy.get(key)===what)this.busy.delete(key);};}
 /** What runs on a server now (every agent), or null. */
 private hostBusy(hostId:string):string|null{const items=[...this.busy].filter(([key])=>key.startsWith(hostId+':')).map(([,what])=>what);return items.length?items.join(', '):null;}
 private busyKinds(hostId:string):RemoteAgentKind[]{return [...this.busy.keys()].filter(key=>key.startsWith(hostId+':')).map(key=>key.slice(hostId.length+1) as RemoteAgentKind);}
 private async exec(hostId:string,command:RemoteScript,extra:{stdin?:string|(()=>Readable);signal?:AbortSignal;onOutput?:(chunk:string)=>void}={}){
  if(this.closed)throw new AppError('runtime_unavailable','AgentOS가 종료 중이라 원격 명령을 시작하지 않았습니다',503);
  return this.options.shell.run(hostId,{shell:command.shell,script:command.script,args:command.args,timeoutMs:command.timeoutMs,maxOutput:command.maxOutput,...extra});
 }

 // ---- overview, detection, records ---------------------------------------------------------------
 async overview(owner:Principal){
  requireOwner(owner);await this.recover();
  const [state,hosts]=await Promise.all([this.read(),this.hosts()]);this.expire(state);
  let legacy:{items:unknown[];error:string|null}={items:[],error:null};
  if(this.options.legacy){try{legacy={items:(await this.options.legacy.list(owner)).items,error:null};}catch(error){legacy={items:[],error:errorText(error)};}}
  return {
   hosts:hosts.map(host=>({id:host.id,alias:host.alias,label:host.label,target:targetOf(host),fingerprint:host.hostKey.fingerprint,auth:host.auth,detection:this.detection(state,host.id),busy:this.hostBusy(host.id),busyKinds:this.busyKinds(host.id),
    agents:state.agents.filter(row=>row.hostId===host.id).map(row=>this.view(state,row))})),
   orphaned:state.agents.filter(row=>!hosts.some(host=>host.id===row.hostId)).map(row=>this.view(state,row)),
   plans:state.plans.filter(plan=>plan.state==='pending').map(plan=>this.planSummary(plan)),
   jobs:[...this.jobs.values()].map(job=>job.summary).concat(state.jobs.filter(job=>!this.jobs.has(job.id))).sort((a,b)=>b.startedAt.localeCompare(a.startedAt)).slice(0,MAX_JOBS).map(job=>({...job,log:[]})),
   legacy,
   kinds:Object.fromEntries(RemoteAgentKind.options.map(kind=>[kind,{label:kindLabels[kind],docs:kindDocs[kind],serviceDefault:serviceDefault[kind],logs:logNames[kind]}])),
   agentosInstall:{method:AGENTOS_REMOTE_INSTALL.method,sourceDir:AGENTOS_REMOTE_INSTALL.sourceDir,sourceRoot:this.sourceRoot},
   modelConnections:await this.candidates(),
  };
 }
 /** This Mac's model connections with whether each may be given to a remote agent (metadata only; never a key). */
 private candidateCache:{at:number;value:{items:ModelCandidate[];error:string|null}}|null=null;
 /** Cached for 15 s: the web console polls the overview, and listing connections reads every connection file. Plans always read fresh. */
 private async candidates():Promise<{items:ModelCandidate[];error:string|null}>{
  if(!this.models)return {items:[],error:'이 Mac의 모델 연결 서비스가 연결되어 있지 않습니다'};
  if(this.candidateCache&&this.now()-this.candidateCache.at<15_000)return this.candidateCache.value;
  let value:{items:ModelCandidate[];error:string|null};
  try{const [connections,catalog]=await Promise.all([this.models.connections(),this.catalog()]);value={items:modelCandidates(connections.items,catalog),error:null};}
  catch(error){value={items:[],error:'모델 연결 목록을 읽지 못했습니다: '+errorText(error)};}
  this.candidateCache={at:this.now(),value};return value;
 }
 private async catalog(){if(!this.models?.catalog)return null;try{return (await this.models.catalog()).items;}catch{return null;}}
 /** Read-only probe of one server; installed agents get a record (source detected); records are never dropped by a probe. */
 async detect(owner:Principal|null,hostId:string,signal?:AbortSignal){
  if(owner)requireOwner(owner);
  const host=await this.host(hostId);
  let detection:HostDetection;
  try{
   const result=await this.exec(host.id,{shell:'sh',script:DETECT_SCRIPT,args:[],timeoutMs:90_000,maxOutput:64*1024},{...signal?{signal}:{}});
   const problem=sshProblem(result);
   detection=problem?{...parseDetection(''),ok:false,error:problem.message,checkedAt:this.iso()}:parseDetection(result.output,this.iso());
   if(!problem&&result.code!==0&&detection.ok)detection={...detection,ok:false,error:'감지 스크립트가 '+String(result.code)+'로 끝났습니다'};
  }catch(error){if(error instanceof AppError&&error.code==='ssh_host_not_found')throw error;detection={...parseDetection(''),ok:false,error:'SSH로 감지하지 못했습니다: '+errorText(error),checkedAt:this.iso()};}
  return this.mutate(state=>{
   state.detections[host.id]=detection;
   for(const kind of RemoteAgentKind.options)if(detection.agents[kind].installed&&!state.agents.some(row=>row.hostId===host.id&&row.kind===kind))state.agents.push({id:randomUUID(),hostId:host.id,alias:host.alias,kind,createdAt:this.iso(),source:'detected',sessions:[]});
   for(const row of state.agents)if(row.hostId===host.id)row.alias=host.alias;
   return {hostId:host.id,alias:host.alias,detection,agents:state.agents.filter(row=>row.hostId===host.id).map(row=>this.view(state,row))};
  });
 }
 /** Removes the listing only; the installation on the server is untouched. */
 async forget(owner:Principal,id:string){
  requireOwner(owner);
  return this.mutate(state=>{const row=state.agents.find(item=>item.id===z.uuid().parse(id));if(!row)throw new AppError('not_found','원격 에이전트를 찾을 수 없습니다',404);state.agents=state.agents.filter(item=>item.id!==row.id);return {removed:true,note:'목록에서만 뺐습니다. 서버의 설치본은 그대로입니다. 다시 감지하면 다시 나타납니다.'};});
 }
 private async find(id:string){const state=await this.read(),row=state.agents.find(item=>item.id===id);if(!row)throw new AppError('not_found','원격 에이전트를 찾을 수 없습니다',404);return {state,row};}
 /** id, "alias:kind" / "alias/kind", or an alias with exactly one agent. */
 async resolve(ref:string){
  const state=await this.read(),value=ref.trim();
  const byId=state.agents.find(row=>row.id===value);if(byId)return byId;
  const [alias,kind]=value.split(/[:/]/,2);
  const matches=state.agents.filter(row=>row.alias===alias&&(!kind||row.kind===kind));
  if(matches.length===1)return matches[0]!;
  if(matches.length>1)throw new AppError('invalid_input','이 서버에 원격 에이전트가 여러 개입니다. "'+alias+':openclaw"처럼 종류까지 주세요',422);
  throw new AppError('not_found','원격 에이전트 "'+value+'"를 찾지 못했습니다. action "list"로 확인하세요',404);
 }

 // ---- management -----------------------------------------------------------------------------------
 private async runManaged(row:AgentRecord,command:RemoteScript,what:string,mutating:boolean){
  const release=mutating?this.claim(row.hostId,row.kind,what):()=>{};
  try{
   const result=await this.exec(row.hostId,command),problem=sshProblem(result);
   if(problem)throw new AppError(problem.code==='ssh_host_key_mismatch'||problem.code==='ssh_auth_failed'?problem.code:'remote_agent_ssh_failed',problem.message,502);
   return {ok:result.code===0,exitCode:result.code,output:redactText(result.output),truncated:result.truncated};
  }finally{release();}
 }
 async status(owner:Principal|null,id:string){
  if(owner)requireOwner(owner);const {row}=await this.find(id);
  const out=await this.runManaged(row,statusScript(row.kind),'상태 확인',false);
  const detected=await this.detect(null,row.hostId).catch(()=>null);
  return {...out,agent:detected?detected.agents.find(item=>item.id===row.id)??null:null};
 }
 async logs(owner:Principal|null,id:string,query:unknown){
  if(owner)requireOwner(owner);const {row}=await this.find(id),input=LogsQuery.parse(query??{}),name=input.name??logNames[row.kind][0]!;
  if(!logNames[row.kind].includes(name))throw new AppError('invalid_input','이 종류의 로그 이름: '+logNames[row.kind].join(', '),422);
  return {name,lines:input.lines,...await this.runManaged(row,logsScript(row.kind,input.lines,name),'로그',false)};
 }
 async config(owner:Principal,id:string){
  requireOwner(owner);const {row}=await this.find(id),out=await this.runManaged(row,configScript(row.kind),'설정 보기',false);
  return {...out,output:redactConfig(out.output),masked:true};
 }
 async manage(caller:{owner:Principal}|{agent:RemoteAgentCaller},id:string,value:unknown){
  if('owner' in caller)requireOwner(caller.owner);
  const action=ManageAction.parse(record(value).action??value),{row}=await this.find(id);
  const result=await this.runManaged(row,manageScript(row.kind,action),action,true);
  await this.audit('remote.agent_managed',{agentId:row.id,alias:row.alias,kind:row.kind,action,ok:result.ok,exitCode:result.exitCode,...'owner' in caller?{owner:caller.owner.id}:{actor:caller.agent.actor,requester:caller.agent.requester}});
  const detected=await this.detect(null,row.hostId).catch(()=>null);
  return {action,...result,agent:detected?.agents.find(item=>item.id===row.id)??null};
 }

 // ---- send -------------------------------------------------------------------------------------------
 async send(caller:{owner:Principal}|{agent:RemoteAgentCaller},id:string,value:unknown):Promise<SendRunView>{
  if('owner' in caller)requireOwner(caller.owner);
  const input=SendInput.parse(value),{row}=await this.find(id);
  if([...this.sends.values()].some(item=>item.view.agentId===row.id&&item.view.state==='running'))throw new AppError('revision_conflict','이 원격 에이전트에 보낸 메시지가 아직 처리 중입니다. 끝난 뒤 보내세요',409);
  if([...this.sends.values()].filter(item=>item.view.state==='running').length>=4)throw new AppError('revision_conflict','동시에 처리 중인 원격 메시지가 너무 많습니다',409);
  if(this.closed)throw new AppError('runtime_unavailable','AgentOS가 종료 중입니다',503);
  const newSessionId=row.kind==='openclaw'?'agentos-'+randomUUID():'';
  const command=sendScript(row.kind,input.sessionId,newSessionId,input.timeoutSeconds),parser=sendParser(row.kind,input.sessionId??(row.kind==='openclaw'?newSessionId:null));
  const controller=new AbortController(),startedMs=this.now();
  const view:SendRunView={id:randomUUID(),agentId:row.id,alias:row.alias,kind:row.kind,state:'running',partial:'',text:'',sessionId:input.sessionId??null,error:null,startedAt:this.iso(),endedAt:null,elapsedMs:0};
  await this.audit('remote.agent_message_sent',{runId:view.id,agentId:row.id,alias:row.alias,kind:row.kind,bytes:Buffer.byteLength(input.message),session:input.sessionId??null,...'owner' in caller?{owner:caller.owner.id}:{actor:caller.agent.actor,requester:caller.agent.requester}});
  const done=(async()=>{
   try{
    const result=await this.exec(row.hostId,command,{stdin:input.message,signal:controller.signal,onOutput:chunk=>parser.feed(chunk)}),problem=sshProblem(result);
    if(problem){view.state=result.aborted?'cancelled':'failed';view.error=problem.message;view.text=redactText(parser.partial());}
    else{const outcome=parser.finish(result.code,result.output);view.state=outcome.ok?'succeeded':'failed';view.text=outcome.text;view.sessionId=outcome.sessionId;view.error=outcome.error?redactText(outcome.error):null;if(result.truncated)view.error=(view.error?view.error+' · ':'')+'응답이 너무 커서 잘렸습니다';}
   }catch(error){view.state='failed';view.error=errorText(error);}
   view.endedAt=this.iso();view.elapsedMs=this.now()-startedMs;view.partial='';
   if(view.sessionId){const sessionId=view.sessionId;await this.mutate(state=>{const current=state.agents.find(item=>item.id===row.id);if(!current)return;const existing=current.sessions.find(item=>item.id===sessionId);current.sessions=[{id:sessionId,title:existing?.title??input.message.replace(/\s+/g,' ').slice(0,80),updatedAt:this.iso()},...current.sessions.filter(item=>item.id!==sessionId)].slice(0,20);}).catch(()=>{});}
   await this.audit('remote.agent_message_result',{runId:view.id,agentId:row.id,state:view.state,session:view.sessionId,elapsedMs:view.elapsedMs});
   setTimeout(()=>this.sends.delete(view.id),15*60_000).unref();
   return view;
  })();
  this.sends.set(view.id,{view,controller,done,startedMs,partial:()=>parser.partial()});
  return this.sendView(view.id);
 }
 sendView(runId:string):SendRunView{
  const live=this.sends.get(z.uuid().parse(runId));if(!live)throw new AppError('not_found','메시지 실행을 찾을 수 없습니다 (15분이 지나 정리되었을 수 있습니다)',404);
  return {...live.view,partial:live.view.state==='running'?redactText(live.partial()).slice(-32000):'',elapsedMs:live.view.state==='running'?this.now()-live.startedMs:live.view.elapsedMs};
 }
 async sendWait(runId:string,signal?:AbortSignal){const live=this.sends.get(runId);if(!live)throw new AppError('not_found','메시지 실행을 찾을 수 없습니다',404);const abort=()=>live.controller.abort();signal?.addEventListener('abort',abort,{once:true});try{await live.done;}finally{signal?.removeEventListener('abort',abort);}return this.sendView(runId);}
 cancelSend(owner:Principal,runId:string){requireOwner(owner);const live=this.sends.get(z.uuid().parse(runId));if(!live)throw new AppError('not_found','메시지 실행을 찾을 수 없습니다',404);live.controller.abort();return this.sendView(runId);}

 // ---- plans (install / update / uninstall) -------------------------------------------------------------
 private stepsOf(kind:RemoteAgentKind,action:RemotePlanAction,options:{service:boolean;purge:boolean},model:ModelTarget|null):PlanStep[]{
  if(action==='model'){if(!model)throw new AppError('remote_agents_state_invalid','모델 연결 계획에 대상 연결 정보가 없습니다',500);return modelSteps(kind,model);}
  return planSteps(kind,action,options,this.sourceRoot);
 }
 private derive(host:RemoteHost,kind:RemoteAgentKind,action:RemotePlanAction,options:{service:boolean;purge:boolean},model:ModelTarget|null=null){
  const steps=this.stepsOf(kind,action,options,model);
  const hash=createHash('sha256').update(JSON.stringify({hostId:host.id,revision:host.revision,target:targetOf(host),fingerprint:host.hostKey.fingerprint,kind,action,options,...model?{model}:{},steps:steps.map(item=>({id:item.id,shell:item.shell,script:modelStepScript(item),stdin:item.stdin??null,timeoutMs:item.timeoutMs}))})).digest('hex');
  return {steps,hash};
 }
 private planSummary(plan:StoredPlan){return {...plan,kindLabel:kindLabels[plan.kind]};}
 private planDetail(plan:StoredPlan,steps:PlanStep[]){
  return {...this.planSummary(plan),steps:steps.map(item=>({id:item.id,label:item.label,shell:item.shell,script:modelStepScript(item),timeoutMs:item.timeoutMs,stdin:item.stdin==='secret'&&plan.model?secretPlaceholder(plan.model):item.stdin??null,note:item.note??null})),
   purgeConfirm:plan.action==='uninstall'&&plan.options.purge?plan.alias:null,
   warnings:plan.action==='model'&&plan.model?this.modelWarnings(plan.kind,plan.model):[...plan.action==='uninstall'?[plan.options.purge?'데이터 폴더까지 영구 삭제합니다. 승인하려면 서버 별칭을 입력해야 합니다.':'서비스 정지와 프로그램 제거만 합니다. 데이터 폴더는 남깁니다.']:[],
    ...plan.kind==='agentos'&&plan.action!=='uninstall'&&AGENTOS_REMOTE_INSTALL.method==='source-tar'?['이 AgentOS의 소스 트리('+this.sourceRoot+')를 tar로 압축해 SSH 표준입력으로 보냅니다.',
     ...existsSync(join(this.sourceRoot,'vendor'))?[]:['보낼 소스에 vendor/ 폴더가 없습니다. package.json의 file:vendor/… 의존성 때문에 원격 pnpm install이 실패할 수 있습니다.']]:[],
    '공식 설치 스크립트는 인터넷에서 내려받아 실행합니다(HTTPS). 실행 중 원격 서버의 상태가 바뀔 수 있습니다.']};
 }
 private modelWarnings(kind:RemoteAgentKind,model:ModelTarget):string[]{
  return [
   '이 Mac의 '+model.providerLabel+' API 키(연결 \''+model.label+'\')를 원격 서버에 저장합니다. 원격 서버의 같은 사용자 계정은 이 키를 쓸 수 있고, 사용료는 이 키의 계정에 청구됩니다.',
   '키는 승인 뒤 실행할 때만 읽어 해당 단계의 SSH 표준입력으로만 보냅니다. 명령줄·환경변수·로그·감사 기록에는 남기지 않으며 원격에서는 권한 600 파일로만 씁니다(임시 파일은 끝나면 삭제).',
   kind==='hermes'?'~/.hermes/.env의 '+model.envVar+' 줄만 추가·교체하고 다른 줄은 그대로 둡니다. 기본 모델은 '+model.remoteProvider+' / '+model.model+'(으)로 바뀝니다.'
    :kind==='openclaw'?'설정이 없으면 공식 비대화형 온보딩으로 만들고, 키는 openclaw models auth paste-api-key(표준입력)로 넣습니다. 기본 모델은 '+model.providerId+'/'+model.model+'(으)로 바뀝니다.'
    :'원격 AgentOS의 모델 연결로 추가하고 기본 모델을 '+model.model+'(으)로 바꿉니다. 원격 AgentOS가 이 기능 이전 버전이면 먼저 업데이트해야 합니다.',
   '구독 로그인(OAuth·가져온 로그인)은 옮기지 않습니다.',
  ];
 }
 private normalizeOptions(kind:RemoteAgentKind,action:PlanAction,options:PlanOptions){return {service:options.service??serviceDefault[kind],purge:action==='uninstall'&&options.purge};}
 /** The target of a "모델 연결" plan from this Mac's connection list; refuses subscriptions, unsupported providers and agents not installed. */
 private async modelTarget(hostId:string,kind:RemoteAgentKind,connectionId:string,model?:string):Promise<ModelTarget>{
  if(!this.models)throw new AppError('runtime_unavailable','이 Mac의 모델 연결 서비스가 연결되어 있지 않아 모델 연결 계획을 만들 수 없습니다',503);
  const [connections,catalog]=await Promise.all([this.models.connections(),this.catalog()]);
  return resolveTarget(kind,connections.items,catalog,connectionId,model);
 }
 private async createPlan(origin:StoredPlan['origin'],value:unknown,reason:string|null){
  const action=record(value).action==='model'?'model':null;
  let input:{hostId:string;kind:RemoteAgentKind;action:RemotePlanAction},options:{service:boolean;purge:boolean},model:ModelTarget|null=null;
  if(action==='model'){
   const parsed=CreateModelPlanInput.parse(value);input=parsed;options={service:false,purge:false};
   const detected=this.detection(await this.read(),parsed.hostId)?.agents[parsed.kind];
   if(!detected?.installed)throw new AppError('invalid_input','이 서버에서 '+kindLabels[parsed.kind]+'이(가) 감지되지 않았습니다. 먼저 설치하거나 다시 감지하세요',422);
   model=await this.modelTarget(parsed.hostId,parsed.kind,parsed.connectionId,parsed.model);
  }else{const parsed=CreatePlanInput.parse(value);input=parsed;options=this.normalizeOptions(parsed.kind,parsed.action,parsed.options);}
  const host=await this.host(input.hostId);
  const {steps,hash}=this.derive(host,input.kind,input.action,options,model);
  return this.mutate(state=>{
   const existing=state.plans.find(plan=>plan.state==='pending'&&plan.hash===hash&&plan.origin.kind===origin.kind);
   if(existing)return {plan:existing,steps,existing:true};
   const plan:StoredPlan={id:randomUUID(),hostId:host.id,alias:host.alias,target:targetOf(host),hostRevision:host.revision,kind:input.kind,action:input.action,options,model,hash,origin,reason,state:'pending',createdAt:this.iso(),expiresAt:this.iso(origin.kind==='agent'?PLAN_AGENT_TTL:PLAN_OWNER_TTL),resolvedAt:null,jobId:null,error:null};
   state.plans.push(plan);return {plan,steps,existing:false};
  });
 }
 /** Owner preview: the plan with every step's exact shell text. Nothing runs until approve(). */
 async preparePlan(owner:Principal,value:unknown){requireOwner(owner);const {plan,steps}=await this.createPlan({kind:'owner',id:owner.id},value,null);return this.planDetail(plan,steps);}
 async getPlan(owner:Principal,id:string){
  requireOwner(owner);const state=await this.read();this.expire(state);const plan=state.plans.find(item=>item.id===z.uuid().parse(id));if(!plan)throw new AppError('not_found','작업 계획을 찾을 수 없습니다',404);
  return this.planDetail(plan,this.stepsOf(plan.kind,plan.action,plan.options,plan.model));
 }
 async rejectPlan(owner:Principal,id:string){
  requireOwner(owner);
  const plan=await this.mutate(state=>{const plan=state.plans.find(item=>item.id===z.uuid().parse(id));if(!plan)throw new AppError('not_found','작업 계획을 찾을 수 없습니다',404);if(plan.state!=='pending')throw new AppError('stale_approval','이미 처리되었거나 만료된 계획입니다',409);plan.state='rejected';plan.resolvedAt=this.iso();return plan;});
  await this.audit('remote.agent_plan_resolved',{planId:plan.id,state:'rejected',owner:owner.id});return this.planSummary(plan);
 }
 /** Owner approval of the exact fingerprint; the plan is re-derived from the current server record first. Starts the job. */
 async approvePlan(owner:Principal,id:string,value:unknown){
  requireOwner(owner);const input=ApproveInput.parse(value);await this.recover();
  const state=await this.read();this.expire(state);
  const plan=state.plans.find(item=>item.id===z.uuid().parse(id));
  if(!plan)throw new AppError('not_found','작업 계획을 찾을 수 없습니다',404);
  if(plan.state!=='pending')throw new AppError('stale_approval','이미 처리되었거나 만료된 계획입니다',409);
  if(input.hash!==plan.hash)throw new AppError('revision_conflict','확인한 지문이 계획과 다릅니다. 미리보기를 다시 여세요',409);
  const invalidate=async(message:string)=>{await this.mutate(next=>{const item=next.plans.find(entry=>entry.id===plan.id);if(item&&item.state==='pending'){item.state='invalidated';item.resolvedAt=this.iso();item.error=message;}});await this.audit('remote.agent_plan_resolved',{planId:plan.id,state:'invalidated',owner:owner.id});return new AppError('revision_conflict',message,409);};
  const checked=await this.verify(plan);
  if('error' in checked)throw await invalidate(checked.error);
  const {steps}=checked;
  if(plan.action==='uninstall'&&plan.options.purge&&input.confirm!==plan.alias)throw new AppError('invalid_input','데이터까지 지우려면 서버 별칭('+plan.alias+')을 정확히 입력하세요',422);
  const key=lockKey(plan.hostId,plan.kind),what=this.whatOf(plan),jobId=randomUUID();
  // Decided synchronously: nothing awaits between looking at the agent's lock and taking it / joining its queue.
  const running=this.busy.get(key),queue=this.queues.get(key)??[];
  if(running&&queue.length>=MAX_QUEUED)throw new AppError('revision_conflict','이 서버의 '+kindLabels[plan.kind]+'에 대기 중인 작업이 이미 '+MAX_QUEUED+'개입니다 ('+running+' 실행 중). 끝난 뒤 다시 승인하세요 — 다른 에이전트의 작업은 동시에 할 수 있습니다',409);
  let job:LiveJob,entry:QueuedJob|undefined;
  if(running){entry=this.enqueue(key,plan,steps,jobId,what,queue.at(-1)?.what??running);job=entry.job;}
  else{this.busy.set(key,what);job=this.makeJob(jobId,plan,steps,'running',null);}
  try{
   await this.mutate(next=>{const item=next.plans.find(entry=>entry.id===plan.id);if(!item||item.state!=='pending')throw new AppError('stale_approval','이미 처리되었거나 만료된 계획입니다',409);item.state='approved';item.resolvedAt=this.iso();item.jobId=jobId;next.jobs=[{...job.summary,log:[]},...next.jobs.filter(old=>old.id!==jobId)].slice(0,MAX_JOBS);});
  }catch(error){
   if(entry){entry.dropped=true;const list=this.queues.get(key);if(list)this.queues.set(key,list.filter(item=>item!==entry));this.jobs.delete(jobId);}
   else{this.jobs.delete(jobId);this.finish(key,what);}
   throw error;
  }
  if(!entry)this.runJob(job,plan,steps,()=>this.finish(key,what));
  await this.audit('remote.agent_plan_resolved',{planId:plan.id,state:'approved',owner:owner.id,jobId,queued:Boolean(entry),alias:plan.alias,kind:plan.kind,action:plan.action,purge:plan.options.purge,...plan.model?{connectionId:plan.model.connectionId,provider:plan.model.providerId,model:plan.model.model}:{}});
  return this.jobView(jobId);
 }
 private whatOf(plan:StoredPlan){return kindLabels[plan.kind]+' '+(plan.action==='model'?'모델 연결':{install:'설치',update:'업데이트',uninstall:'제거'}[plan.action]);}
 /**
  * The plan as it would run now: server record, model connection and derived commands must still be what the owner approved.
  * Used at approval and again right before a queued job starts. Changes nothing; the caller decides what a failure means.
  */
 private async verify(plan:StoredPlan):Promise<{steps:PlanStep[]}|{error:string}>{
  const host=(await this.hosts()).find(item=>item.id===plan.hostId);
  if(!host||host.revision!==plan.hostRevision)return {error:'계획 이후 SSH 서버 등록이 바뀌었거나 제거되었습니다. 계획을 무효화했습니다'};
  let current:ModelTarget|null=null;
  if(plan.action==='model'){
   // The connection must still be the same API-key connection (provider, method, label) the owner saw.
   try{current=plan.model?await this.modelTarget(plan.hostId,plan.kind,plan.model.connectionId,plan.model.model):null;}
   catch(error){return {error:'계획 이후 이 Mac의 모델 연결이 바뀌었거나 더 이상 넣을 수 없습니다: '+errorText(error)+'. 계획을 무효화했습니다'};}
  }
  const {steps,hash}=this.derive(host,plan.kind,plan.action,plan.options,current);
  if(hash!==plan.hash)return {error:plan.action==='model'?'계획 이후 모델 연결 정보(공급자·방식·라벨) 또는 실행할 명령이 바뀌었습니다. 계획을 무효화했습니다. 새로 만들어 다시 확인하세요':'계획 이후 실행할 명령이 바뀌었습니다(AgentOS 업데이트 등). 계획을 무효화했습니다. 새로 만들어 다시 확인하세요'};
  return {steps};
 }
 private enqueue(key:string,plan:StoredPlan,steps:PlanStep[],jobId:string,what:string,behind:string):QueuedJob{
  const job=this.makeJob(jobId,plan,steps,'queued',behind);
  let settle=()=>{};job.done=new Promise<void>(resolve=>{settle=resolve;});
  const entry:QueuedJob={job,plan,what,dropped:false,settle};
  this.queues.set(key,[...this.queues.get(key)??[],entry]);return entry;
 }
 /**
  * A job of this agent ended (or never started): the lock passes straight to the next queued one, so nothing can overtake it, which
  * is verified again first. A queued job whose plan no longer holds ends alone, as invalidated; the ones behind it still go on.
  */
 private finish(key:string,what:string){
  if(this.busy.get(key)!==what)return;
  const queue=this.queues.get(key)??[];
  const next=this.closed?undefined:queue.shift();
  if(!queue.length)this.queues.delete(key);else this.queues.set(key,queue);
  if(!next){this.busy.delete(key);this.changed();return;}
  this.busy.set(key,next.what);
  void this.launch(key,next);
 }
 private async launch(key:string,next:QueuedJob){
  const {job,plan}=next;
  try{
   if(next.dropped||job.controller.signal.aborted){this.endUnstarted(job,'cancelled',job.summary.error??'대기 중 취소되었습니다');}
   else{
    const checked=await this.verify(plan);
    if('error' in checked){
     await this.mutate(state=>{const item=state.plans.find(entry=>entry.id===plan.id);if(item){item.state='invalidated';item.error=checked.error;item.resolvedAt=this.iso();}}).catch(()=>{});
     await this.audit('remote.agent_plan_resolved',{planId:plan.id,state:'invalidated',jobId:job.summary.id,phase:'before-run'});
     this.endUnstarted(job,'cancelled',checked.error);
    }else{this.runJob(job,plan,checked.steps,()=>this.finish(key,next.what));next.settle();return;}
   }
  }catch(error){this.endUnstarted(job,'failed',errorText(error));}
  await this.persistJob(job);next.settle();
  this.finish(key,next.what);
 }
 private endUnstarted(job:LiveJob,state:'cancelled'|'failed',error:string){
  const {summary}=job;summary.state=state;summary.error=error;summary.queuedBehind=null;summary.endedAt=this.iso();
  for(const step of summary.steps)step.state='cancelled';
  setTimeout(()=>this.jobs.delete(summary.id),60*60_000).unref();this.changed();
 }
 private persistJob(job:LiveJob){const {summary}=job;return this.mutate(state=>{state.jobs=[{...summary,log:job.log.slice(-300)},...state.jobs.filter(item=>item.id!==summary.id)].slice(0,MAX_JOBS);}).catch(()=>{});}
 /**
  * After a Control restart: jobs are in memory only, so a job still stored as queued/running (or an approved plan without any stored job)
  * did not finish. It ends as cancelled ("중단됨") and is never started again; the owner approves anew. Once per process, before anything else.
  */
 private recover(){
  return this.recovered??=this.mutate(state=>{
   const now=this.iso(),note='AgentOS(Control)가 재시작되어 이 작업은 끝까지 실행되지 않았습니다. 서버 상태를 확인하고 필요하면 새로 승인하세요 (자동으로 다시 실행하지 않습니다)';
   for(const job of state.jobs)if(job.state==='queued'||job.state==='running'){job.state='cancelled';job.error=note;job.queuedBehind=null;job.endedAt=now;for(const step of job.steps)if(step.state==='pending'||step.state==='running')step.state='cancelled';}
   for(const plan of state.plans)if(plan.state==='approved'&&plan.jobId&&!state.jobs.some(job=>job.id===plan.jobId)){
    const job=state.jobs.find(item=>item.planId===plan.id);
    if(!job)state.jobs.unshift({id:plan.jobId,planId:plan.id,hostId:plan.hostId,alias:plan.alias,kind:plan.kind,action:plan.action,state:'cancelled',queuedBehind:null,steps:[],failedStep:null,error:note,startedAt:plan.resolvedAt??now,endedAt:now,log:[]});
   }
   state.jobs=state.jobs.slice(0,MAX_JOBS);
  }).catch(()=>{});
 }
/** The key of a model plan, read when its step runs. Every failure is fixed words: the value never reaches an error. */
 private async secretFor(plan:StoredPlan):Promise<string>{
  if(!plan.model||!this.models)throw new AppError('runtime_unavailable','이 Mac의 모델 연결 서비스가 연결되어 있지 않아 키를 읽지 못했습니다',503);
  let found:{providerId:string;key:string};
  try{found=await this.models.remoteApiKey(plan.model.connectionId);}
  catch(error){throw new AppError('invalid_input','API 키를 읽지 못했습니다: '+scrubSecrets(errorText(error),[]).slice(0,300),422);}
  if(found.providerId!==plan.model.providerId)throw new AppError('revision_conflict','연결의 공급자가 계획과 달라 키를 보내지 않았습니다',409);
  return checkSecret(found.key);
 }
 private makeJob(jobId:string,plan:StoredPlan,steps:PlanStep[],state:'queued'|'running',behind:string|null):LiveJob{
  const summary:JobSummary={id:jobId,planId:plan.id,hostId:plan.hostId,alias:plan.alias,kind:plan.kind,action:plan.action,state,queuedBehind:behind,steps:steps.map(item=>({id:item.id,label:item.label,state:'pending',startedAt:null,endedAt:null,exitCode:null,...item.note?{note:item.note}:{}})),failedStep:null,error:null,startedAt:this.iso(),endedAt:null,log:[]};
  const job:LiveJob={summary,log:[],dropped:0,controller:new AbortController(),done:Promise.resolve()};
  this.jobs.set(jobId,job);
  return job;
 }
 private runJob(job:LiveJob,plan:StoredPlan,steps:PlanStep[],release:()=>void):void{
  const {summary,controller}=job,jobId=summary.id;
  summary.state='running';summary.queuedBehind=null;summary.startedAt=this.iso();this.changed();
  // Secrets this job sent (model plans): replaced wherever they would show up (log lines, the error), dropped when the job ends.
  const secrets:string[]=[];
  const push=(line:string)=>{job.log.push(redactText(scrubSecrets(line,secrets)).slice(0,4000));if(job.log.length>MAX_LOG_LINES){job.log.splice(200,1);job.dropped++;}};
  let pending='';const output=(chunk:string)=>{pending+=chunk;const lines=pending.split(/\r?\n|\r/);pending=lines.pop()??'';for(const line of lines)push(line);};
  job.done=(async()=>{
   try{
    for(const [index,item] of steps.entries()){
     const view=summary.steps[index]!;
     if(controller.signal.aborted){view.state='cancelled';continue;}
     view.state='running';view.startedAt=this.iso();push('▶ ['+item.id+'] '+item.label);this.changed();
     let result:RemoteResult;
     try{
      let stdin:string|(()=>Readable)|undefined;
      if(item.stdin==='source-tar')stdin=this.options.sourceTar??(()=>defaultTar(this.sourceRoot));
      else if(item.stdin==='secret'){const secret=await this.secretFor(plan);secrets.push(secret);stdin=secret;}
      result=await this.exec(plan.hostId,{shell:item.shell,script:modelStepScript(item),args:[],timeoutMs:item.timeoutMs,maxOutput:256*1024},{signal:controller.signal,onOutput:output,...stdin!==undefined?{stdin}:{}});
     }
     catch(error){const message=scrubSecrets(errorText(error),secrets);result={code:null,output:message,truncated:false,timedOut:false,aborted:controller.signal.aborted};push(message);}
     if(pending){push(pending);pending='';}
     view.endedAt=this.iso();view.exitCode=result.code;
     const problem=sshProblem(result);
     if(result.code===0&&!result.timedOut&&!result.aborted){view.state='ok';push('✓ ['+item.id+'] 완료');this.changed();continue;}
     view.state=result.aborted?'cancelled':'failed';summary.failedStep=item.id;
     summary.error=problem?problem.message:'「'+item.label+'」 단계가 실패했습니다 (종료 코드 '+String(result.code)+'). 아래 로그를 확인하세요.';
     push('✗ ['+item.id+'] '+summary.error);
     for(const rest of summary.steps.slice(index+1))rest.state='skipped';
     break;
    }
    summary.state=controller.signal.aborted?'cancelled':summary.failedStep?'failed':'succeeded';
   }catch(error){summary.state='failed';summary.error=scrubSecrets(errorText(error),secrets);}
   finally{
    if(summary.error)summary.error=scrubSecrets(summary.error,secrets);
    secrets.length=0;
    summary.endedAt=this.iso();release();
    await this.mutate(state=>{state.jobs=[{...summary,log:job.log.slice(-300)},...state.jobs.filter(item=>item.id!==summary.id)].slice(0,MAX_JOBS);}).catch(()=>{});
    await this.audit('remote.agent_job_finished',{jobId,planId:plan.id,alias:plan.alias,kind:plan.kind,action:plan.action,state:summary.state,failedStep:summary.failedStep});
    if(!this.closed){
     const detected=await this.detect(null,plan.hostId).catch(()=>null);
     if(detected&&summary.state==='succeeded'&&plan.action==='install')await this.mutate(state=>{const row=state.agents.find(item=>item.hostId===plan.hostId&&item.kind===plan.kind);if(row)row.source='installed';else state.agents.push({id:randomUUID(),hostId:plan.hostId,alias:plan.alias,kind:plan.kind,createdAt:this.iso(),source:'installed',sessions:[]});}).catch(()=>{});
     if(detected&&summary.state==='succeeded'&&plan.action==='uninstall'&&!detected.detection.agents[plan.kind].installed)await this.mutate(state=>{state.agents=state.agents.filter(item=>!(item.hostId===plan.hostId&&item.kind===plan.kind));}).catch(()=>{});
    }
    setTimeout(()=>this.jobs.delete(jobId),60*60_000).unref();
   }
  })();
 }
 /** Job progress for polling: `after` = number of log lines the client already has. */
 async jobView(id:string,after=0):Promise<JobView>{
  const live=this.jobs.get(z.uuid().parse(id));
  if(live){
   // The first 200 lines are kept, then the newest ones: array index i holds absolute line i (i<200) or i+dropped.
   const total=live.log.length+live.dropped,lines:string[]=[];
   for(const [index,line] of live.log.entries()){const absolute=index<200?index:index+live.dropped;if(absolute<after)continue;if(index===200&&live.dropped&&after<200+live.dropped)lines.push('… 로그 '+live.dropped+'줄 생략 …');lines.push(line);}
   return {...live.summary,log:lines.slice(-2000),logStart:after,logTotal:total};
  }
  const stored=(await this.read()).jobs.find(item=>item.id===id);if(!stored)throw new AppError('not_found','작업을 찾을 수 없습니다',404);
  return {...stored,logStart:0,logTotal:stored.log.length,log:after>0?stored.log.slice(after):stored.log};
 }
 async job(owner:Principal,id:string,query:unknown){requireOwner(owner);const after=z.object({after:z.coerce.number().int().min(0).max(10_000_000).default(0)}).strict().parse(query??{}).after;return this.jobView(id,after);}
 async cancelJob(owner:Principal,id:string){
  requireOwner(owner);const live=this.jobs.get(z.uuid().parse(id));if(!live||(live.summary.state!=='running'&&live.summary.state!=='queued'))throw new AppError('stale_approval','진행 중이거나 대기 중인 작업이 아닙니다',409);
  if(live.summary.state==='queued'){
   // Waiting jobs never ran: they leave the queue at once (the others keep their order).
   for(const [key,list] of this.queues){const entry=list.find(item=>item.job===live);if(!entry)continue;entry.dropped=true;const rest=list.filter(item=>item!==entry);if(rest.length)this.queues.set(key,rest);else this.queues.delete(key);this.endUnstarted(live,'cancelled','대기 중에 취소했습니다. 실행하지 않았습니다');await this.persistJob(live);entry.settle();break;}
  }else live.controller.abort();
  await this.audit('remote.agent_job_cancelled',{jobId:id,owner:owner.id,queued:live.summary.state!=='running'});return this.jobView(id);
 }

 /**
  * Every plan still kept (pending, and decided ones for 7 days) with its steps exactly as the owner reviews them (the key of a model plan
  * only as its placeholder) and the progress of its job. Control-internal for the Discord approval cards (discord-remote-approvals.ts);
  * never routed. Decisions go through approvePlan / rejectPlan like the web console's.
  */
 async approvalFeed(){
  await this.recover();
  const state=await this.read();this.expire(state);
  const out=[];
  for(const plan of state.plans){
   let detail:ReturnType<RemoteAgentService['planDetail']>;
   try{detail=this.planDetail(plan,this.stepsOf(plan.kind,plan.action,plan.options,plan.model));}catch{continue;}
   const job=plan.jobId?this.jobs.get(plan.jobId)?.summary??state.jobs.find(item=>item.id===plan.jobId)??null:null;
   out.push({...detail,job:job?{...job,steps:job.steps.map(step=>({...step})),log:[] as string[]}:null});
  }
  return out;
 }

 // ---- agent-facing (remote-agents-tool.ts) --------------------------------------------------------------
 async agentList(){
  const [state,hosts]=await Promise.all([this.read(),this.hosts()]);
  return hosts.map(host=>({alias:host.alias,label:host.label,target:targetOf(host),detection:this.detection(state,host.id),agents:state.agents.filter(row=>row.hostId===host.id).map(row=>this.view(state,row))}));
 }
 /** A proposal only: the owner approves it on its Discord card or in the web console (원격 에이전트 → 승인 대기). Nothing runs here. */
 async agentPropose(caller:RemoteAgentCaller,input:{alias:string;kind:RemoteAgentKind;action:PlanAction;service?:boolean;purge?:boolean;reason:string}){
  const host=(await this.hosts()).find(item=>item.alias===input.alias);
  if(!host)throw new AppError('ssh_host_not_found','등록된 SSH 서버 별칭이 아닙니다: '+input.alias+'. action "list"로 확인하세요',404);
  const {plan,steps,existing}=await this.createPlan({kind:'agent',actor:caller.actor,requester:caller.requester,...caller.sessionId?{sessionId:caller.sessionId}:{},...caller.runId?{runId:caller.runId}:{}},{hostId:host.id,kind:input.kind,action:input.action,options:{...input.service!==undefined?{service:input.service}:{},purge:input.purge??false}},input.reason.slice(0,500));
  if(!existing)await this.audit('remote.agent_plan_proposed',{planId:plan.id,actor:caller.actor,requester:caller.requester,alias:plan.alias,kind:plan.kind,action:plan.action,purge:plan.options.purge,hash:plan.hash,expiresAt:plan.expiresAt});
  return {plan:this.planSummary(plan),steps:steps.map(item=>item.label),existing};
 }
 /** API-key connections of this Mac a remote agent may get (label and provider only), and how many are never sent. */
 async agentModelCandidates(){const {items,error}=await this.candidates();return {items:items.filter(item=>item.eligible),excluded:items.filter(item=>!item.eligible).length,error};}
 /** Resolves a connection reference (id, or a label, case-insensitive) among this Mac's connections. */
 private async connectionRef(ref:string){
  const {items,error}=await this.candidates();if(error&&!items.length)throw new AppError('runtime_unavailable',error,503);
  const value=ref.trim(),byId=items.find(item=>item.id===value);if(byId)return byId;
  const matches=items.filter(item=>item.label.toLowerCase()===value.toLowerCase());
  if(matches.length===1)return matches[0]!;
  if(matches.length>1)throw new AppError('invalid_input','이 라벨의 모델 연결이 여러 개입니다. 웹 콘솔에서 고르게 하세요',422);
  throw new AppError('not_found','이 Mac에 "'+value.slice(0,80)+'" 모델 연결이 없습니다. action "list"의 API 키 연결 후보를 보세요',404);
 }
 /** A "모델 연결" proposal only: the owner approves it on its Discord card or in the web console. Nothing runs and no key is read here. */
 async agentProposeModel(caller:RemoteAgentCaller,input:{agent:string;connection:string;model?:string;reason:string}){
  const row=await this.resolve(input.agent),connection=await this.connectionRef(input.connection);
  if(!connection.eligible)throw new AppError('invalid_input',connection.reason??'이 연결은 원격에 넣을 수 없습니다',422);
  const {plan,steps,existing}=await this.createPlan({kind:'agent',actor:caller.actor,requester:caller.requester,...caller.sessionId?{sessionId:caller.sessionId}:{},...caller.runId?{runId:caller.runId}:{}},{hostId:row.hostId,kind:row.kind,action:'model',connectionId:connection.id,...input.model?{model:input.model}:{}},input.reason.slice(0,500));
  if(!existing)await this.audit('remote.agent_plan_proposed',{planId:plan.id,actor:caller.actor,requester:caller.requester,alias:plan.alias,kind:plan.kind,action:plan.action,hash:plan.hash,expiresAt:plan.expiresAt,connectionId:connection.id,provider:connection.providerId,model:plan.model?.model??null});
  return {plan:this.planSummary(plan),steps:steps.map(item=>item.label),existing};
 }
 async close(){this.closed=true;for(const list of [...this.queues.values()])for(const entry of list){entry.dropped=true;this.endUnstarted(entry.job,'cancelled','AgentOS가 종료되어 대기 중이던 작업을 실행하지 않았습니다');entry.settle();}
  this.queues.clear();for(const job of this.jobs.values())job.controller.abort();for(const send of this.sends.values())send.controller.abort();await Promise.allSettled([...[...this.jobs.values()].map(job=>job.done),...[...this.sends.values()].map(send=>send.done)]);await this.chain;}
}

/** Agent route policy rows (agent-route-policy.ts): every remote agent route is the owner's. Agents use the remote_agent tool. */
export const remoteAgentRoutePolicies=[
 ['GET','/api/remote-agents','deny'],
 ['POST','/api/remote-agents','deny'],
 ['POST','/api/remote-agents/hosts/:hostId/detect','deny'],
 ['DELETE','/api/remote-agents/:id','deny'],
 ['GET','/api/remote-agents/:id/status','deny'],
 ['GET','/api/remote-agents/:id/logs','deny'],
 ['GET','/api/remote-agents/:id/config','deny'],
 ['POST','/api/remote-agents/:id/action','deny'],
 ['POST','/api/remote-agents/:id/send','deny'],
 ['GET','/api/remote-agents/runs/:runId','deny'],
 ['POST','/api/remote-agents/runs/:runId/cancel','deny'],
 ['POST','/api/remote-agents/plans','deny'],
 ['GET','/api/remote-agents/plans/:id','deny'],
 ['POST','/api/remote-agents/plans/:id/approve','deny'],
 ['POST','/api/remote-agents/plans/:id/reject','deny'],
 ['GET','/api/remote-agents/jobs/:id','deny'],
 ['POST','/api/remote-agents/jobs/:id/cancel','deny'],
] as const;

/** Owner-only routes (session; changes need the CSRF-checked owner mutation). Agent credentials and delegated principals are refused. */
export function registerRemoteAgentRoutes(app:FastifyInstance,{remoteAgents,auth}:{remoteAgents:RemoteAgentService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','원격 에이전트 관리는 실제 소유자만 사용할 수 있습니다',403);
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);if(principal.delegated)throw new AppError('forbidden','위임된 주체는 원격 에이전트를 보거나 바꿀 수 없습니다',403);return principal;
 };
 const id=(request:FastifyRequest,key='id')=>z.uuid().parse((request.params as Record<string,unknown>)[key]);
 app.addHook('onRequest',async(request,reply)=>{if(request.url.split('?')[0]?.startsWith('/api/remote-agents'))reply.header('cache-control','no-store');});
 const quiet={logLevel:'warn' as const,bodyLimit:128*1024};
 app.get('/api/remote-agents',quiet,async request=>remoteAgents.overview(await owner(request)));
 app.post('/api/remote-agents',quiet,async request=>{const principal=await owner(request,true),input=z.object({hostId:z.uuid()}).strict().parse(request.body);return remoteAgents.detect(principal,input.hostId);});
 app.post('/api/remote-agents/hosts/:hostId/detect',quiet,async request=>remoteAgents.detect(await owner(request,true),id(request,'hostId')));
 app.delete('/api/remote-agents/:id',quiet,async request=>remoteAgents.forget(await owner(request,true),id(request)));
 app.get('/api/remote-agents/:id/status',quiet,async request=>remoteAgents.status(await owner(request),id(request)));
 app.get('/api/remote-agents/:id/logs',quiet,async request=>remoteAgents.logs(await owner(request),id(request),request.query));
 app.get('/api/remote-agents/:id/config',quiet,async request=>remoteAgents.config(await owner(request),id(request)));
 app.post('/api/remote-agents/:id/action',quiet,async request=>{const principal=await owner(request,true);return remoteAgents.manage({owner:principal},id(request),request.body);});
 app.post('/api/remote-agents/:id/send',quiet,async request=>{const principal=await owner(request,true);return remoteAgents.send({owner:principal},id(request),request.body);});
 app.get('/api/remote-agents/runs/:runId',quiet,async request=>{await owner(request);return remoteAgents.sendView(id(request,'runId'));});
 app.post('/api/remote-agents/runs/:runId/cancel',quiet,async request=>remoteAgents.cancelSend(await owner(request,true),id(request,'runId')));
 app.post('/api/remote-agents/plans',quiet,async request=>remoteAgents.preparePlan(await owner(request,true),request.body));
 app.get('/api/remote-agents/plans/:id',quiet,async request=>remoteAgents.getPlan(await owner(request),id(request)));
 app.post('/api/remote-agents/plans/:id/approve',quiet,async request=>remoteAgents.approvePlan(await owner(request,true),id(request),request.body));
 app.post('/api/remote-agents/plans/:id/reject',quiet,async request=>remoteAgents.rejectPlan(await owner(request,true),id(request)));
 app.get('/api/remote-agents/jobs/:id',quiet,async request=>remoteAgents.job(await owner(request),id(request),request.query));
 app.post('/api/remote-agents/jobs/:id/cancel',quiet,async request=>remoteAgents.cancelJob(await owner(request,true),id(request)));
}
