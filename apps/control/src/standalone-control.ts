import {randomBytes,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,readFile,realpath,unlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,SubagentControl} from '@agent-os/contracts';
import {AgentControlCapability} from '@agent-os/contracts/agent-control';
import {constantTimeEqual,sha256} from '@agent-os/contracts/security';
import {ShellCommandInput,type ShellCommand} from '@agent-os/contracts/shell';
import {appendEvent} from '@agent-os/db';
import type {AuthService} from './auth.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {requestHeaders} from './settings.ts';
import {PrivateStore} from './config.ts';
import type {ShellService} from './shell.ts';
import type {SystemMetricsService} from './system-metrics.ts';
import {ScreenAction,ScreenReceipt} from '../../../packages/contracts/src/shell-screen.ts';
import type {ShellScreenService} from './shell-screen.ts';
import {VzAgentAction,type VzAgentAction as VmAction} from '../../../packages/contracts/src/vz-sandbox.ts';
import {RemoteAgentAction} from '@agent-os/contracts/remote-hosts';
import {MemoryAgentAction,memoryAgentMutations} from '@agent-os/contracts/memory-view';
import {SourceDevAction} from '@agent-os/contracts/source-dev';
import {BrowserAction,browserMutations} from '@agent-os/contracts/browser';
import {StandaloneActivityAction,StandaloneActivityPhase,StandaloneActivityTool} from '@agent-os/contracts/standalone-activity';

const recordName='standalone-control.json';
const Capability=AgentControlCapability;
/** grantRevision increases on every owner capability change, so approvals bound to an earlier grant can never be revived by a re-grant. */
const Connection=z.object({id:z.uuid(),label:z.string().trim().min(1).max(100),tokenHash:z.string().regex(/^[a-f0-9]{64}$/),capabilities:z.array(Capability).max(Capability.options.length),createdAt:z.iso.datetime(),grantRevision:z.number().int().positive().optional()}).strict();
type Connection=z.infer<typeof Connection>;
const Connections=z.array(Connection).max(32).superRefine((rows,ctx)=>{if(new Set(rows.map(row=>row.id)).size!==rows.length||new Set(rows.map(row=>row.tokenHash)).size!==rows.length)ctx.addIssue({code:'custom',message:'Duplicate standalone connection'});});
const Token=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const ShellInput=z.discriminatedUnion('action',[z.object({action:z.literal('state')}).strict(),ShellCommandInput.extend({action:z.literal('command'),targetId:z.uuid().optional()}).strict()]);
const RequestInput=z.discriminatedUnion('tool',[z.object({tool:z.literal('agent_os_shell'),input:ShellInput}).strict(),z.object({tool:z.literal('agent_os_resources'),input:z.object({action:z.literal('summary')}).strict()}).strict(),z.object({tool:z.literal('agent_os_screen'),input:ScreenAction}).strict(),z.object({tool:z.literal('agent_os_macos_vm'),input:VzAgentAction}).strict(),z.object({tool:z.literal('agent_os_browser'),input:BrowserAction}).strict(),z.object({tool:z.literal('agent_os_subagents'),input:SubagentControl}).strict(),z.object({tool:z.literal('agent_os_remote'),input:RemoteAgentAction}).strict(),z.object({tool:z.literal('agent_os_memory'),input:MemoryAgentAction}).strict(),z.object({tool:z.literal('agent_os_source'),input:SourceDevAction}).strict(),z.object({tool:z.literal('agent_os_connection'),input:z.object({action:z.literal('heartbeat')}).strict()}).strict()]);
/** AgentOS source development (source:develop): Main spawns snapshot-bound Pi children and proposes their patches; it can never approve or apply. */
export type StandaloneSourceTransport=(authority:{actor:{kind:'main';id:string};capabilities:readonly z.infer<typeof Capability>[];assertCurrent:()=>Promise<void>},input:SourceDevAction,signal?:AbortSignal)=>Promise<unknown>;
/** Main memory manager (memory:manage): the handler acts as delegated Main and audits every action with this connection's actor. */
export type StandaloneMemoryTransport=(authority:{actor:{kind:'main';id:string};assertCurrent:()=>Promise<void>},input:MemoryAgentAction,signal?:AbortSignal)=>Promise<unknown>;
/** AgentOS browser (browser:use): a sandboxed Chromium that needs no guest computer. Revocation is rechecked before and after every action. */
export type StandaloneBrowserTransport=(authority:{actor:{kind:'main';id:string};assertCurrent:()=>Promise<void>},input:BrowserAction,signal?:AbortSignal)=>Promise<unknown>;
/** Remote hosts/agents: SSH aliases and ssh_exec need ssh:use; candidates and proposals need agents:propose. Destinations are never agent-supplied. */
export interface StandaloneRemoteTransport {
 sshHosts():Promise<unknown>;
 sshExec(authority:{actor:{kind:'main';id:string};binding:string;assertCurrent:()=>Promise<void>},input:unknown,signal?:AbortSignal):Promise<unknown>;
 candidates():Promise<unknown>;
 propose(authority:{actor:{kind:'main';id:string};connectionId:string},input:unknown):Promise<unknown>;
}
export const standaloneControlBodyLimit=16_384;
export const standaloneControlPath='/internal/external/control';
const publicConnection=({tokenHash:_hash,grantRevision:_revision,...row}:Connection)=>row;
export const standaloneControlTokenName=(id:string)=>'standalone-control-'+z.uuid().parse(id)+'.token';
export interface StandaloneControlActor {kind:'main';id:string}
export const standaloneControlActor=(id:string):StandaloneControlActor=>({kind:'main',id:'external:'+z.uuid().parse(id)});
export type StandaloneControlVmRevoke=(actor:StandaloneControlActor)=>Promise<void>;
const vmRevocations=new Map<string,Set<string>>();
const connectionMutations=new Map<string,Promise<void>>();
/** Serialize one source's authority changes without holding the cross-source file lock during native drains. */
async function withConnectionMutation<T>(store:PrivateStore,id:string,work:()=>Promise<T>):Promise<T>{
 const key=resolve(store.dir)+':'+id,previous=connectionMutations.get(key)??Promise.resolve(),gate=Promise.withResolvers<void>(),joined=previous.then(()=>gate.promise);
 connectionMutations.set(key,joined);await previous;
 try{return await work();}finally{gate.resolve();if(connectionMutations.get(key)===joined)connectionMutations.delete(key);}
}
/** Fence new source-bound VM dispatch while existing assignments and effects are drained, through the grant write. */
async function withVmRevocation<T>(store:PrivateStore,id:string,revoke:StandaloneControlVmRevoke|undefined,work:()=>Promise<T>):Promise<T>{
 if(!revoke)return work();
 const key=resolve(store.dir),actors=vmRevocations.get(key)??new Set<string>();vmRevocations.set(key,actors);actors.add(id);
 try{await revoke(standaloneControlActor(id));return await work();}
 finally{actors.delete(id);if(!actors.size)vmRevocations.delete(key);}
}
const Activity=z.object({id:z.uuid(),tool:StandaloneActivityTool,action:StandaloneActivityAction,kind:ShellCommandInput.shape.kind.optional(),phase:StandaloneActivityPhase,startedAt:z.iso.datetime(),finishedAt:z.iso.datetime().optional()}).strict();
type Activity=z.infer<typeof Activity>;
const Observation=z.object({lastSeenAt:z.iso.datetime(),lastActivity:Activity.optional()}).strict();
const observationKey=(id:string)=>'standalone-control-observed:'+id;

/** Cancellation never waits for an observation write, and callers must recheck before dispatch. */
async function observed<T>(work:Promise<T>,signal?:AbortSignal):Promise<T>{
 if(!signal)return work;
 if(signal.aborted){void work.catch(()=>{});signal.throwIfAborted();}
 const cancelled=Promise.withResolvers<never>(),abort=()=>cancelled.reject(signal.reason??new DOMException('Request cancelled','AbortError'));
 signal.addEventListener('abort',abort,{once:true});
 try{return await Promise.race([work,cancelled.promise]);}finally{signal.removeEventListener('abort',abort);}
}

async function connections(store:PrivateStore):Promise<Connection[]>{
 const text=await store.get(recordName);if(text===undefined)return [];
 try{if(Buffer.byteLength(text)>32_768)throw new Error('Oversized connection record');return Connections.parse(JSON.parse(text));}
 catch{throw new AppError('standalone_control_unavailable','Standalone control connection record is invalid',503);}
}

/** Owner-visible source records only; no credentials or activity freshness inference. */
export async function standaloneControlConnections(store:PrivateStore){return (await connections(store)).map(publicConnection);}

/** Live source authority; a retained inert removal record never authorizes collection. */
export async function standaloneControlDescriptor(store:PrivateStore,id:string){
 const row=(await connections(store)).find(item=>item.id===z.uuid().parse(id));
 if(!row)throw new AppError('not_found','제어 연결을 찾을 수 없습니다.',404);
 return {incarnation:row.id+':'+row.createdAt,enabled:row.capabilities.length>0};
}

/** Read only the exact host-owned token file; never follow symlinks or accept shared/hard-linked credentials. */
export async function readStandaloneControlToken(store:PrivateStore,id:string):Promise<string>{
 const file=await open(join(store.dir,standaloneControlTokenName(id)),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{const stat=await file.stat();if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o777)!==0o600||stat.size<43||stat.size>44)throw new AppError('forbidden','Standalone token must be an owner-owned 0600 regular file',403);return Token.parse((await file.readFile('utf8')).replace(/\n$/,''));}
 finally{await file.close();}
}

/** Explicit host provisioning only. Does not inspect, edit, adopt or start an OpenClaw installation. */
export async function createStandaloneControlConnection(store:PrivateStore,input:{id?:string;label?:string;computer?:boolean;vm?:boolean}={}){
 const id=z.uuid().parse(input.id??randomUUID()),label=z.string().trim().min(1).max(100).parse(input.label??'Standalone OpenClaw');
 return withConnectionMutation(store,id,()=>withProvisioningLock(store,async()=>{
  const rows=await connections(store),existing=rows.find(row=>row.id===id);
  if(existing){
   const token=await readStandaloneControlToken(store,id);if(!constantTimeEqual(sha256(token),existing.tokenHash))throw new AppError('standalone_control_unavailable','Standalone token does not match its connection record',503);
   if(input.computer===true&&!existing.capabilities.includes('screen:use')){existing.capabilities.push('screen:use');await store.set(recordName,JSON.stringify(rows,null,2));}
   if(input.vm===true&&!existing.capabilities.includes('vm:use')){existing.capabilities.push('vm:use');await store.set(recordName,JSON.stringify(rows,null,2));}
   return {...publicConnection(existing),tokenFile:join(store.dir,standaloneControlTokenName(id))};
  }
  if(rows.length>=32)throw new AppError('capacity_exceeded','Standalone connection limit reached',409);
  const tokenName=standaloneControlTokenName(id),tokenPath=join(store.dir,tokenName);
  // Refuse an orphan credential instead of silently replacing or adopting it.
  try{await lstat(tokenPath);throw new AppError('revision_conflict','Standalone token already exists without a connection record',409);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const token=Token.parse(await store.create(tokenName,randomBytes(32).toString('base64url')));
  const row=Connection.parse({id,label,tokenHash:sha256(token),capabilities:['shell:read','shell:command','resources:read',...input.computer===true?['screen:use']:[],...input.vm===true?['vm:use']:[]],createdAt:new Date().toISOString()});
  await readStandaloneControlToken(store,id);await store.set(recordName,JSON.stringify([...rows,row],null,2));
  return {...publicConnection(row),tokenFile:tokenPath};
 }));
}

const lockName='standalone-control.lock';
const holderAlive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
/**
 * Cross-process provisioning lock. The holder records its PID so a crash cannot wedge later grants or revocations: a lock whose
 * holder is gone (or an unreadable legacy lock older than 30s) is replaced, and a live holder is awaited for up to 5s.
 */
const withProvisioningLock=async<T>(store:PrivateStore,work:()=>Promise<T>):Promise<T>=>{
 await store.initialize();if(await realpath(store.dir)!==resolve(store.dir))throw new AppError('forbidden','Standalone private directory must not contain symlinks',403);
 const path=join(store.dir,lockName);
 for(let attempt=0;attempt<100;attempt+=1){
  let lock;
  try{lock=await open(path,'wx',0o600);}
  catch(error){
   if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
   const holder=Number.parseInt(await readFile(path,'utf8').catch(()=>''),10),info=await lstat(path).catch(()=>undefined);
   const stale=Number.isInteger(holder)&&holder>0?!holderAlive(holder):info!==undefined&&Date.now()-info.mtimeMs>30_000;
   if(stale)await unlink(path).catch(()=>{});else await delay(50);
   continue;
  }
  try{await lock.writeFile(String(process.pid)+'\n');return await work();}
  finally{await lock.close();await unlink(path).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}
 }
 throw new AppError('revision_conflict','Standalone provisioning is already active; inspect the private lock',409);
};

/** Current owner-granted tool capabilities for one connection id; undefined when no grant exists. */
export async function standaloneControlGrant(store:PrivateStore,id:string){
 const row=(await connections(store)).find(row=>row.id===z.uuid().parse(id));
 return row?{capabilities:row.capabilities,tokenFile:join(store.dir,standaloneControlTokenName(row.id))}:undefined;
}

/** Owner-approved grant for a LOCAL agent. The capability list is replaced exactly; an existing token is preserved. An empty list revokes. */
export async function setStandaloneControlCapabilities(store:PrivateStore,input:{id:string;label:string;capabilities:readonly z.infer<typeof Capability>[]},revokeVm?:StandaloneControlVmRevoke){
 const id=z.uuid().parse(input.id),capabilities=[...new Set(z.array(Capability).max(Capability.options.length).parse(input.capabilities))];
 if(!capabilities.length)return revokeStandaloneControl(store,id,revokeVm);
 const persist=()=>withProvisioningLock(store,async()=>{
  const rows=await connections(store),existing=rows.find(row=>row.id===id),tokenPath=join(store.dir,standaloneControlTokenName(id));
  if(existing){
   const token=await readStandaloneControlToken(store,id);if(!constantTimeEqual(sha256(token),existing.tokenHash))throw new AppError('standalone_control_unavailable','Standalone token does not match its connection record',503);
   if(existing.capabilities.join()!==capabilities.join())existing.grantRevision=(existing.grantRevision??1)+1;
   existing.capabilities=capabilities;await store.set(recordName,JSON.stringify(rows,null,2));return {...publicConnection(existing),tokenFile:tokenPath};
  }
  if(rows.length>=32)throw new AppError('capacity_exceeded','Standalone connection limit reached',409);
  try{await lstat(tokenPath);throw new AppError('revision_conflict','Standalone token already exists without a connection record',409);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const token=Token.parse(await store.create(standaloneControlTokenName(id),randomBytes(32).toString('base64url')));
  const row=Connection.parse({id,label:z.string().trim().min(1).max(100).parse(input.label),tokenHash:sha256(token),capabilities,createdAt:new Date().toISOString()});
  await readStandaloneControlToken(store,id);await store.set(recordName,JSON.stringify([...rows,row],null,2));return {...publicConnection(row),tokenFile:tokenPath};
 });
 return withConnectionMutation(store,id,()=>capabilities.includes('vm:use')?persist():withVmRevocation(store,id,revokeVm,persist));
}

/** Drain VM assignments before removing source authority; a failed drain leaves the grant visible and retryable. */
export async function revokeStandaloneControl(store:PrivateStore,id:string,revokeVm?:StandaloneControlVmRevoke,confirm?:string):Promise<undefined>{
 const target=z.uuid().parse(id);
 return withConnectionMutation(store,target,async()=>{
  if(confirm!==undefined){
   const row=(await connections(store)).find(row=>row.id===target);
   if(!row)throw new AppError('not_found','제어 연결 기록을 찾을 수 없습니다',404);
   if(confirm!==row.label)throw new AppError('invalid_input','제거할 제어 연결의 이름을 정확히 입력하세요',422);
   if(!revokeVm)throw new AppError('standalone_control_unavailable','게스트 권한 회수 서비스를 확인할 수 없어 제어 연결을 제거하지 않았습니다',503);
  }
  return withVmRevocation(store,target,revokeVm,()=>withProvisioningLock(store,async()=>{
   const rows=await connections(store),existing=rows.some(row=>row.id===target);
   // Revoke bearer authority durably before touching its credential file or deleting the visible record.
   // If unlink/final persistence fails, the owner retains an inert record that can be explicitly removed again.
   if(existing)await store.set(recordName,JSON.stringify(rows.map(row=>row.id===target?{...row,tokenHash:sha256(randomBytes(32).toString('base64url')),capabilities:[]}:row),null,2));
   try{await unlink(join(store.dir,standaloneControlTokenName(target)));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
   if(existing)await store.set(recordName,JSON.stringify(rows.filter(row=>row.id!==target),null,2));
   return undefined;
  }));
 });
}

export class StandaloneControlService {
 constructor(readonly store:PrivateStore,readonly shell:ShellService,readonly metrics:Pick<SystemMetricsService,'status'>,readonly options:{revokeVmActor?:StandaloneControlVmRevoke;afterAuthorityRevoke?:(id:string)=>Promise<void>;computer?:ShellScreenService['externalComputer'];macosVm?:(authority:{actor:{kind:'main';id:string};approvalBinding:string;assertCurrent:()=>Promise<void>},input:VmAction,signal?:AbortSignal)=>Promise<unknown>;browser?:StandaloneBrowserTransport;subagents?:(authority:{actor:{kind:'main';id:string};capabilities:readonly z.infer<typeof Capability>[];assertCurrent:()=>Promise<void>},input:SubagentControl,signal?:AbortSignal)=>Promise<unknown>;remote?:StandaloneRemoteTransport;memory?:StandaloneMemoryTransport;source?:StandaloneSourceTransport}={}){}
 async status(){
  const [cursor]=await this.shell.db.sql`SELECT coalesce(max(seq),0)::text AS cursor FROM events`;
  const rows=await connections(this.store),reportedAt=new Date().toISOString(),now=Date.parse(reportedAt);
  const stored=rows.length?await this.shell.db.sql`SELECT key,value FROM settings WHERE key IN ${this.shell.db.sql(rows.map(row=>observationKey(row.id)))}`:[];
  return {reportedAt,eventCursor:String(cursor?.cursor??'0'),items:rows.map(row=>{
   const parsed=Observation.safeParse(stored.find(value=>value.key===observationKey(row.id))?.value),value=parsed.success?parsed.data:undefined;
   const lastSeenAt=value?.lastSeenAt??null,age=lastSeenAt===null?Infinity:now-Date.parse(lastSeenAt),activity=value?.lastActivity;
   // A process loss cannot turn a persisted started observation into completion.
   const lastActivity=activity?.phase==='started'&&now-Date.parse(activity.startedAt)>(activity.tool==='agent_os_macos_vm'||activity.tool==='agent_os_browser'||activity.tool==='agent_os_remote'||activity.tool==='agent_os_source'?135_000:activity.tool==='agent_os_subagents'?80_000:45_000)?{...activity,phase:'uncertain' as const}:activity??null;
   return {...publicConnection(row),lastSeenAt,status:lastSeenAt===null?'unseen' as const:age>=0&&age<=45_000?'online' as const:'stale' as const,lastActivityAt:lastActivity?.finishedAt??lastActivity?.startedAt??null,lastActivity};
  })};
 }
 async remove(id:string,input:unknown){
  const {confirm}=z.object({confirm:z.string().min(1).max(100)}).strict().parse(input);
  await revokeStandaloneControl(this.store,id,this.options.revokeVmActor,confirm);
  try{await this.options.afterAuthorityRevoke?.(id);}
  catch{throw new AppError('source_cleanup_pending','제어 권한은 회수되었습니다. 연결 증거 정리가 아직 완료되지 않았습니다.',503,false,{authorityCommitted:true,cleanupPending:true});}
  // Observation settings and immutable events deliberately remain as historical evidence.
  return {deleted:true};
 }
 private async observe(connection:Connection,at:string,activity?:Activity){
  const key=observationKey(connection.id),value={lastSeenAt:at,...activity?{lastActivity:activity}:{}};
  await this.shell.db.tx(async sql=>{
   // Merge in the same serialised transaction: keep the newest lastSeenAt and replace lastActivity only by
   // the same activity or a newer start; every other stored key is preserved.
   const [prior]=await sql`SELECT value FROM settings WHERE key=${key}`;
   const old=prior?.value as Record<string,unknown>|undefined;
   let merged:Record<string,unknown>=value;
   if(old){
    const oldSeen=typeof old.lastSeenAt==='string'?old.lastSeenAt:undefined,oldActivity=old.lastActivity as Record<string,unknown>|null|undefined;
    const replaceActivity=activity!==undefined&&(!('lastActivity' in old)||oldActivity?.id===activity.id||activity.phase==='started'&&typeof oldActivity?.startedAt==='string'&&oldActivity.startedAt<=activity.startedAt);
    merged={...old,lastSeenAt:oldSeen!==undefined&&oldSeen>at?oldSeen:at,...replaceActivity?{lastActivity:activity}:{}};
   }
   await sql`INSERT INTO settings(key,value) VALUES(${key},${sql.json(merged)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1,updated_at=now()`;
   if(activity)await appendEvent(sql,{type:'standalone.control_activity',payload:{connectionId:connection.id,label:connection.label,activityId:activity.id,tool:activity.tool,action:activity.action,...activity.kind?{kind:activity.kind}:{},phase:activity.phase,at}});
  });
 }
 async authorize(authorization:unknown):Promise<Connection>{
  if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization))throw new AppError('unauthorized','Standalone control credential required',401);
  const hash=sha256(authorization.slice(7)),row=(await connections(this.store)).find(row=>constantTimeEqual(hash,row.tokenHash));
  if(!row)throw new AppError('unauthorized','Standalone control credential is invalid',401);return row;
 }
 async invoke(connection:Connection,input:unknown,signal?:AbortSignal){
  signal?.throwIfAborted();
  const value=RequestInput.parse(input),capability=value.tool==='agent_os_connection'?undefined:value.tool==='agent_os_remote'?(value.input.action==='ssh_hosts'||value.input.action==='ssh_exec'?'ssh:use':'agents:propose'):value.tool==='agent_os_memory'?'memory:manage':value.tool==='agent_os_source'?'source:develop':value.tool==='agent_os_subagents'?'agent:spawn':value.tool==='agent_os_browser'?'browser:use':value.tool==='agent_os_macos_vm'?'vm:use':value.tool==='agent_os_screen'?'screen:use':value.tool==='agent_os_resources'?'resources:read':value.input.action==='state'?'shell:read':'shell:command';
  // A heartbeat has no execution capability: it only records this freshly authenticated source.
  const current=(await connections(this.store)).find(row=>row.id===connection.id&&constantTimeEqual(row.tokenHash,connection.tokenHash));
  if(!current)throw new AppError('forbidden','Standalone connection no longer exists',403);
  signal?.throwIfAborted();
  const at=new Date().toISOString();
  if(value.tool==='agent_os_connection'){await observed(this.observe(current,at),signal);return {accepted:true,reportedAt:at};}
  const activity:Activity={id:randomUUID(),tool:value.tool,action:value.input.action,...value.input.action==='command'?{kind:value.input.kind}:{},phase:'started',startedAt:at};
  const started=this.observe(current,at,activity);
  let phase:Activity['phase']='failed',commandAttempted=false,deadlineExpired=false;
  try{
   await observed(started,signal);signal?.throwIfAborted();
   const fresh=(await connections(this.store)).find(row=>row.id===current.id&&constantTimeEqual(row.tokenHash,current.tokenHash));
   signal?.throwIfAborted();
   if(!fresh||capability!==undefined&&!fresh.capabilities.includes(capability))throw new AppError('forbidden','Standalone connection does not grant this capability',403);
   commandAttempted=value.input.action==='command'||value.tool==='agent_os_screen'&&value.input.action!=='screenshot'||value.tool==='agent_os_macos_vm'&&['provision','exec','input','start','stop','restart'].includes(value.input.action)||value.tool==='agent_os_browser'&&(browserMutations as readonly string[]).includes(value.input.action)||value.tool==='agent_os_subagents'&&['spawn','relaunch','cancel','close','bundle'].includes(value.input.action)||value.tool==='agent_os_remote'&&['ssh_exec','propose_connection'].includes(value.input.action)||value.tool==='agent_os_memory'&&(memoryAgentMutations as readonly string[]).includes(value.input.action)||value.tool==='agent_os_source'&&['develop','propose_patch'].includes(value.input.action);
   if(value.tool==='agent_os_remote'){
    const remote=this.options.remote;if(!remote)throw new AppError('standalone_control_unavailable','Remote host transport is unavailable',503);
    const required=capability!;
    const assertCurrent=async()=>{
     const row=(await connections(this.store)).find(row=>row.id===fresh.id&&constantTimeEqual(row.tokenHash,fresh.tokenHash));
     if(!row||!row.capabilities.includes(required)||(row.grantRevision??1)!==(fresh.grantRevision??1))throw new AppError('forbidden','Standalone remote capability was revoked or changed',403);
    };
    const actor=standaloneControlActor(fresh.id),{action,...rest}=value.input;
    // The binding covers the credential AND the grant revision: dropping ssh:use and granting it again invalidates every earlier approval.
    const result=action==='ssh_hosts'?await remote.sshHosts():action==='agent_candidates'?await remote.candidates():action==='propose_connection'?await remote.propose({actor,connectionId:fresh.id},rest):await remote.sshExec({actor,binding:'external:'+fresh.id+':'+fresh.tokenHash+':'+(fresh.grantRevision??1),assertCurrent},rest,signal);
    signal?.throwIfAborted();phase='completed';return result;
   }
   if(value.tool==='agent_os_memory'){
    if(!this.options.memory)throw new AppError('standalone_control_unavailable','Main memory management is unavailable',503);
    // Revocation or token rotation before a link/promotion commit refuses it instead of completing under stale authority.
    const assertCurrent=async()=>{
     const row=(await connections(this.store)).find(row=>row.id===fresh.id&&constantTimeEqual(row.tokenHash,fresh.tokenHash));
     if(!row||!row.capabilities.includes('memory:manage'))throw new AppError('forbidden','Standalone memory capability was revoked',403);
    };
    const result=await this.options.memory({actor:standaloneControlActor(fresh.id),assertCurrent},value.input,signal);
    signal?.throwIfAborted();phase='completed';return result;
   }
   if(value.tool==='agent_os_source'){
    if(!this.options.source)throw new AppError('standalone_control_unavailable','AgentOS source development is unavailable',503);
    // Revocation or token rotation before a spawn or proposal commit refuses it instead of completing under stale authority.
    const assertCurrent=async()=>{
     const row=(await connections(this.store)).find(row=>row.id===fresh.id&&constantTimeEqual(row.tokenHash,fresh.tokenHash));
     if(!row||!row.capabilities.includes('source:develop'))throw new AppError('forbidden','Standalone source development capability was revoked',403);
    };
    const result=await this.options.source({actor:standaloneControlActor(fresh.id),capabilities:fresh.capabilities,assertCurrent},value.input,signal);
    signal?.throwIfAborted();phase='completed';return result;
   }
   if(value.tool==='agent_os_subagents'){
    if(!this.options.subagents)throw new AppError('standalone_control_unavailable','Sub-agent orchestration is unavailable',503);
    // Revocation or token rotation between admission and commit refuses the spawn/bundle instead of completing under stale authority.
    const assertCurrent=async()=>{
     const row=(await connections(this.store)).find(row=>row.id===fresh.id&&constantTimeEqual(row.tokenHash,fresh.tokenHash));
     if(!row||!row.capabilities.includes('agent:spawn'))throw new AppError('forbidden','Standalone sub-agent capability was revoked',403);
    };
    const result=await this.options.subagents({actor:standaloneControlActor(fresh.id),capabilities:fresh.capabilities,assertCurrent},value.input,signal);
    signal?.throwIfAborted();phase='completed';return result;
   }
   if(value.tool==='agent_os_macos_vm'){
    if(!this.options.macosVm)throw new AppError('standalone_control_unavailable','Guest computer transport is unavailable',503);
    const assertCurrent=async()=>{
     if(vmRevocations.get(resolve(this.store.dir))?.has(fresh.id))throw new AppError('forbidden','Standalone VM capability is being revoked',403);
     const row=(await connections(this.store)).find(row=>row.id===fresh.id&&constantTimeEqual(row.tokenHash,fresh.tokenHash));
     if(!row||!row.capabilities.includes('vm:use')||vmRevocations.get(resolve(this.store.dir))?.has(fresh.id))throw new AppError('forbidden','Standalone VM capability was revoked',403);
    };
    await assertCurrent();
    const result=await this.options.macosVm({actor:standaloneControlActor(fresh.id),approvalBinding:'external:'+fresh.id+':'+fresh.tokenHash,assertCurrent},value.input,signal);
    await assertCurrent();signal?.throwIfAborted();phase='completed';return result;
   }
   if(value.tool==='agent_os_screen'){
    if(!this.options.computer)throw new AppError('standalone_control_unavailable','Standalone computer transport is unavailable',503);
    const assertCurrent=async()=>{
     const row=(await connections(this.store)).find(row=>row.id===fresh.id&&constantTimeEqual(row.tokenHash,fresh.tokenHash));
     if(!row||!row.capabilities.includes('screen:use'))throw new AppError('forbidden','Standalone computer capability was revoked',403);
    };
    await assertCurrent();
    const result=await this.options.computer({connectionId:fresh.id,assertCurrent},value.input,signal);
    signal?.throwIfAborted();
    if(value.input.action==='screenshot')phase='completed';
    else {ScreenReceipt.parse(result.receipt);phase='dispatched';}
    return result;
   }
   if(value.tool==='agent_os_browser'){
    if(!this.options.browser)throw new AppError('standalone_control_unavailable','AgentOS browser transport is unavailable',503);
    const assertCurrent=async()=>{
     const row=(await connections(this.store)).find(row=>row.id===fresh.id&&constantTimeEqual(row.tokenHash,fresh.tokenHash));
     if(!row||!row.capabilities.includes('browser:use'))throw new AppError('forbidden','Standalone browser capability was revoked',403);
    };
    await assertCurrent();
    const result=await this.options.browser({actor:standaloneControlActor(fresh.id),assertCurrent},value.input,signal);
    await assertCurrent();signal?.throwIfAborted();
    phase=commandAttempted?'dispatched':'completed';return result;
   }
   const result=await this.execute(fresh,value,signal);
   signal?.throwIfAborted();
   phase=value.input.action==='command'&&'state' in result?z.enum(['applied','rejected','expired','uncertain']).parse(result.state):'completed';
   deadlineExpired=phase==='uncertain'&&'reason' in result&&result.reason==='ack_timeout';
   return result;
  }catch(error){phase=error instanceof AppError&&['computer_owner_approval_required','computer_owner_approval_denied','ssh_owner_approval_required','ssh_owner_approval_denied'].includes(error.code)?'rejected':signal?.aborted?(commandAttempted?'uncertain':'cancelled'):value.tool==='agent_os_macos_vm'&&commandAttempted?'uncertain':error instanceof AppError&&error.status<500?'rejected':commandAttempted?'uncertain':'failed';throw error;}
  finally{
   const finishedAt=new Date().toISOString(),finished=started.then(()=>this.observe(current,finishedAt,{...activity,phase,finishedAt}));
   // Disconnect is an execution fence and the shell deadline a response bound: neither is held behind telemetry or a
   // contended DB write (SQLite serialises every write behind any open transaction).
   if(signal?.aborted||deadlineExpired)void finished.catch(()=>{});else await observed(finished,signal);
  }
 }
 private async execute(current:Connection,value:Exclude<z.infer<typeof RequestInput>,{tool:'agent_os_connection'|'agent_os_screen'|'agent_os_macos_vm'|'agent_os_browser'|'agent_os_subagents'|'agent_os_remote'|'agent_os_memory'|'agent_os_source'}>,signal?:AbortSignal){
  signal?.throwIfAborted();
  if(value.tool==='agent_os_resources')return {...await this.metrics.status(),reportedAt:Date.now()};
  if(value.input.action==='state')return this.shell.state();
  const target=this.shell.targets.selected();
  if(!target||target.kind!=='owner')throw new AppError('no_shell_target','An authenticated owner desktop must be connected',409);
  const {action:_action,...commandInput}=value.input,actor={kind:'main' as const,id:'external:'+current.id};
  const controller=new AbortController();let issued:ShellCommand|undefined;
  const cancelled=Promise.withResolvers<never>();
  const abort=()=>{controller.abort(signal?.reason);cancelled.reject(signal?.reason??new DOMException('Standalone tool request disconnected','AbortError'));};
  if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
  const timeout=Promise.withResolvers<{command?:ShellCommand;state:'uncertain';reason:'ack_timeout'}>();
  const timer=setTimeout(()=>{timeout.resolve({...issued?{command:issued}:{},state:'uncertain',reason:'ack_timeout'});controller.abort();},15_000);
  const observe=async()=>{
   const dispatched=await this.shell.command(actor,{...commandInput,targetId:commandInput.targetId??target.id},undefined,controller.signal);issued=dispatched.command;
   controller.signal.throwIfAborted();
   // Capture the persisted dispatch connection; ACKs on a replacement SSE connection cannot settle it.
   const [dispatch]=await this.shell.db.sql`SELECT target_connection FROM shell_commands WHERE id=${dispatched.command.id} AND actor=${this.shell.db.sql.json(actor)} AND target_id=${dispatched.command.targetId}`;
   if(!dispatch)throw new AppError('standalone_control_unavailable','Shell dispatch record is unavailable; outcome uncertain',503);
   for(;;){
    controller.signal.throwIfAborted();
    await this.shell.db.sql`UPDATE shell_commands SET state='expired',reason='ack_timeout',settled_at=now() WHERE id=${dispatched.command.id} AND actor=${this.shell.db.sql.json(actor)} AND target_connection=${dispatch.target_connection} AND state='pending' AND expires_at<=now()`;
    controller.signal.throwIfAborted();
    const [observed]=await this.shell.db.sql`SELECT state,reason FROM shell_commands WHERE id=${dispatched.command.id} AND actor=${this.shell.db.sql.json(actor)} AND target_connection=${dispatch.target_connection}`;
    controller.signal.throwIfAborted();
    if(!observed)throw new AppError('standalone_control_unavailable','Shell dispatch record is unavailable; outcome uncertain',503);
    if(observed.state!=='pending')return {command:dispatched.command,state:observed.state,reason:observed.reason,shell:await this.shell.state()};
    await delay(50,undefined,{signal:controller.signal});
   }
  };
  // The whole dispatch/DB/snapshot path is bounded, not merely the polling delay.
  // Abortion fences a queued dispatch after it acquires its scheduler lock; never retry it.
  try{return await Promise.race([observe(),timeout.promise,cancelled.promise]);}finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
 }
}

export function assertStandaloneControlRequest(request:FastifyRequest,controlPort:number){
 if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.raw.socket.remoteAddress??'')||request.headers.host!=='127.0.0.1:'+controlPort||Object.keys(request.headers).some(key=>key==='origin'||key==='forwarded'||key.startsWith('x-forwarded-'))||request.raw.url!==standaloneControlPath)throw new AppError('forbidden','Standalone control requires a direct loopback request with the exact local Host',403);
}

export function registerStandaloneControlRoutes(app:FastifyInstance,{control,controlPort,auth}:{control:StandaloneControlService;controlPort:number;auth?:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 app.get('/api/standalone-control',async(request,reply)=>{
  reply.header('cache-control','no-store');
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','Only the owner can inspect standalone connections',403);
  if(!auth)throw new AppError('unauthorized','Owner authentication required',401);
  await auth.ownerPrincipal(requestHeaders(request));return control.status();
 });
 app.delete<{Params:{id:string}}>('/api/standalone-control/:id',async(request,reply)=>{
  reply.header('cache-control','no-store');
  if(currentAgentAuthority())throw new AppError('agent_forbidden_account_scope','Only the owner can remove standalone connections',403);
  if(!auth)throw new AppError('unauthorized','Owner authentication required',401);
  await auth.requireOwnerMutation(requestHeaders(request));return control.remove(request.params.id,request.body);
 });
 app.post(standaloneControlPath,{bodyLimit:standaloneControlBodyLimit,onRequest:async(request,reply)=>{reply.header('cache-control','no-store');assertStandaloneControlRequest(request,controlPort);await control.authorize(request.headers.authorization);}},async(request,reply)=>{
  const disconnected=new AbortController(),abort=()=>disconnected.abort(),close=()=>{if(!reply.raw.writableFinished)abort();};
  request.raw.once('aborted',abort);reply.raw.once('close',close);
  if(request.raw.aborted||reply.raw.destroyed)abort();
  try{return await control.invoke(await control.authorize(request.headers.authorization),request.body,disconnected.signal);}
  finally{request.raw.off('aborted',abort);reply.raw.off('close',close);}
 });
}
