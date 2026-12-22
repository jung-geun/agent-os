import {randomUUID} from 'node:crypto';
import {chmod,mkdir,unlink,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {NativeWorktreeInfo} from '@agent-os/contracts/native-agent';
import {requireOwner} from '@agent-os/contracts/security';
import {SSH_BINARY,runProcess,sshEnvironment} from '../../host-bridge/src/ssh.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {DevHostService,devSshArgv,pinnedAlias,resolveWorkRoot} from './dev-hosts.ts';
import type {registerDevHostRoutes} from './dev-hosts-routes.ts';
import {gitRepoLimits,GitRepoService,type GitRemote,type GitRepoServiceOptions,type GitRepoSource,type GitResult,type GitWorktreeLink} from './git-repos.ts';
import type {NativeAgentService} from './native-agent.ts';
import {requestHeaders} from './settings.ts';
import {SshAgentLocator} from './ssh-agent-socket.ts';

/*
 * 저장소 routes (git-repos.ts) for the chat sidebar. The owner's alone (agent-route-policy 'deny'): the list names folders and
 * branches on this computer and on development computers, and the detail routes show file contents as diffs. All three are GETs
 * and none changes anything; the only parameter that reaches git is checked there (`base` a revision name, `path` a relative
 * path, `id` one of the listed repositories or worktrees).
 */

type OwnerAuth=Parameters<typeof registerDevHostRoutes>[1]['auth'];
const failed:GitResult={code:1,stdout:'',timedOut:false,truncated:false};
/** A development computer that failed its last check is asked again after this long (the check itself is someone else's: dev-hosts.ts refresh). */
const offlineRetryMs=5*60_000;

/**
 * Development computers for the repository list: those the owner switched on (host key pinned, not stopped by a key change) that
 * were reachable at their last check, and one command on one of them — the system ssh with the same arguments every dev-host
 * connection uses (dev-hosts.ts devSshArgv: BatchMode, only the pinned key, no forwarding), the remote command an argument array
 * quoted element by element. A changed host key stops the host exactly as it does for an agent's exec.
 */
export function devHostGitRemote(devHosts:DevHostService,options:{run?:typeof runProcess;env?:NodeJS.ProcessEnv;agent?:Pick<SshAgentLocator,'locate'>;now?:()=>number}={}):GitRemote{
 const run=options.run??runProcess,env=options.env??process.env,now=options.now??Date.now;
 const agent=options.agent??new SshAgentLocator({home:env.HOME??homedir(),env,run});
 const entryOf=(alias:string)=>devHosts.usable().find(([name])=>name===alias)?.[1];
 return {
  async hosts(){
   await devHosts.reconcile();
   return devHosts.usable().flatMap(([alias,entry])=>{
    const home=entry.facts?.home,status=entry.status;
    if(!home)return [];
    if(status&&!status.online&&now()-Date.parse(status.checkedAt)<offlineRetryMs)return [];
    return [{alias,label:entry.label,root:resolveWorkRoot(entry.workRoot,home)}];
   });
  },
  async run(alias,argv,{timeoutMs,maxBytes}){
   await devHosts.reconcile();const key=entryOf(alias)?.hostKey;
   if(!key)return failed;
   const signal=devHosts.signal(alias);
   // A single-use copy of the pinned key (as dev-hosts.ts does for rsync), readable by this user only, removed after the call.
   const dir=join(tmpdir(),'agentos-dev-hosts');await mkdir(dir,{recursive:true,mode:0o700});await chmod(dir,0o700);
   const pin=join(dir,randomUUID()+'.known_hosts');await writeFile(pin,pinnedAlias(alias)+' '+key.type+' '+key.key+'\n',{mode:0o600,flag:'wx'});
   try{
    const location=await agent.locate(),{SSH_AUTH_SOCK:_inherited,...rest}=env;
    const result=await run(SSH_BINARY,devSshArgv(alias,key.type,pin,argv,{connectTimeoutSeconds:5,manual:await devHosts.manualSsh(alias)}),{env:sshEnvironment(true,location.socket?{...rest,SSH_AUTH_SOCK:location.socket}:rest),timeoutMs,maxOutput:maxBytes,signal});
    if(DevHostService.keyChanged(result.code,result.output)){await devHosts.blockForKeyChange(alias);return {...failed,code:255};}
    return {code:result.code??1,stdout:result.output,timedOut:result.timedOut,truncated:result.truncated};
   }finally{await unlink(pin).catch(()=>{});}
  },
 };
}

/**
 * Where AgentOS works, from what it already keeps: the work folder, the folders of projects that are not archived, the folders
 * conversations handed to their sub-agents ("Working directory: …" of the newest child runs) and the repositories of the worktrees
 * it made — plus those worktrees themselves, each with the sub-session of the agent working in it.
 */
export function gitRepoSources(agent:Pick<NativeAgentService,'db'|'options'|'worktrees'>):Pick<GitRepoServiceOptions,'dirs'|'links'>{
 const root=()=>resolve(agent.options.workspaceRoot);
 let talked:{at:number;dirs:string[]}|null=null;
 const conversations=async()=>{
  if(talked&&Date.now()-talked.at<60_000)return talked.dirs;
  const rows=await agent.db.sql`SELECT substr(prompt,1,4200) AS head FROM native_runs WHERE parent_run_id IS NOT NULL AND prompt LIKE 'Working directory: %' ORDER BY created_at DESC LIMIT 300`;
  const dirs=[...new Set(rows.flatMap(row=>{const dir=/^Working directory: ([^\n]+)/.exec(String(row.head))?.[1]?.trim();return dir?[resolve(root(),dir)]:[];}))];
  talked={at:Date.now(),dirs};
  return dirs;
 };
 const projects=async()=>(await agent.db.sql`SELECT work_dir FROM projects WHERE state<>'archived' ORDER BY updated_at DESC LIMIT 50`).map(row=>String(row.work_dir));
 return {
  async dirs(){
   const [projectDirs,records,conversationDirs]=await Promise.all([projects().catch(()=>[]),agent.worktrees.all().catch(()=>[]),conversations().catch(()=>[])]);
   const list:GitRepoSource[]=[{path:root(),from:'workspace'}];
   for(const path of projectDirs)list.push({path:resolve(root(),path),from:'project'});
   for(const record of records)if(record.mode==='git'&&record.state!=='removed')list.push({path:record.repo,from:'worktree'});
   for(const path of conversationDirs)list.push({path,from:'conversation'});
   return list;
  },
  async links(){
   const records=(await agent.worktrees.all()).filter(record=>record.state!=='removed');
   if(!records.length)return [];
   // A sub-session the owner deleted is not linked.
   const known=new Set((await agent.db.sql`SELECT id FROM native_sessions WHERE parent_session_id IS NOT NULL ORDER BY created_at DESC LIMIT 5000`.catch(()=>[])).map(row=>String(row.id)));
   return records.map((record):GitWorktreeLink=>({dir:record.dir,mode:record.mode,repo:record.repo,gitDir:record.gitDir,base:record.base,snapshot:record.snapshot,state:record.state,
    sessionId:known.has(record.sessionId)?record.sessionId:null,parentSessionId:record.parentSessionId,title:record.title,createdAt:record.createdAt}));
  },
 };
}

/** Resolve only server-recorded placement, never a directory supplied by the caller. */
async function sessionGit(agent:NativeAgentService,repos:GitRepoService,id:string,path?:string){
 const session=await agent.getSession(id),record=await agent.worktrees.get(id);
 // Some older sessions have only the event, not a registry entry. Never substitute the parent's checkout for a removed child.
 const [saved]=!record&&session.parentSessionId?await agent.db.sql`SELECT json_extract(payload,'$.dir') AS dir,json_extract(payload,'$.mode') AS mode,json_extract(payload,'$.state') AS state FROM native_events WHERE session_id=${id} AND type='run.worktree' ORDER BY seq DESC LIMIT 1`:[];
 const [placement]=record||saved?[]:session.parentSessionId
  ?await agent.db.sql`SELECT substr(prompt,1,4200) AS head FROM native_runs WHERE session_id=${id} AND parent_run_id IS NOT NULL AND prompt LIKE 'Working directory: %' ORDER BY created_at DESC LIMIT 1`
  :await agent.db.sql`SELECT work_dir FROM projects WHERE session_id=${id}`;
 const cwd=resolve(agent.options.workspaceRoot,String(record?.cwd??record?.dir??saved?.dir??placement?.work_dir??/^Working directory: ([^\n]+)/.exec(String(placement?.head))?.[1]??'.'));
 const removed=(record??saved)?.state==='removed',mode=(record??saved)?.mode;
 if(!removed){
  const live=await repos.sessionTree(record?.dir??cwd,mode==='copy'?record??'recorded-copy':null,path);
  if(live)return {cwd,...live};
 }
 // A removal event carries the new state, not necessarily the patch. Read the last retained diff independently.
 const [row]=await agent.db.sql`SELECT payload FROM native_events WHERE session_id=${id} AND type='run.worktree' AND (json_extract(payload,'$.stat') IS NOT NULL OR json_extract(payload,'$.patch') IS NOT NULL) ORDER BY seq DESC LIMIT 1`;
 const snapshot=NativeWorktreeInfo.safeParse(typeof row?.payload==='string'?JSON.parse(row.payload):row?.payload);
 return {kind:snapshot.success||record||saved?'recorded':'none',cwd,removed,mode,snapshot:snapshot.success?snapshot.data:null};
}

const TargetId=z.object({id:z.string().regex(/^[0-9a-f]{16}$/)});
export function registerGitRepoRoutes(app:FastifyInstance,{agent,auth,devHosts,service}:{agent:NativeAgentService;auth:OwnerAuth;devHosts?:DevHostService|undefined;/** Tests pass their own. */service?:GitRepoService}){
 // Made on first use: nothing is read, and no git process starts, until the owner's sidebar asks.
 let made=service;
 const repos=()=>made??=new GitRepoService({...gitRepoSources(agent),remote:devHosts?devHostGitRemote(devHosts):undefined,onError:error=>app.log.warn({reason:error instanceof Error?error.message:'unknown'},'Repository list: a read failed')});
 const owner=async(request:FastifyRequest)=>{
  // The real owner session only: agent keys and delegated principals never see the owner's repositories.
  const denied=()=>new AppError('forbidden','소유자만 저장소 상태를 볼 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await auth.ownerPrincipal(requestHeaders(request));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 // Bound storage (including selected patches) and coalesce concurrent header/panel reads.
 const sessions=new Map<string,{at:number;value:ReturnType<typeof sessionGit>}>();
 app.get('/api/native-agent/sessions/:id/git',async(request,reply)=>{
  await owner(request);
  const {id}=z.object({id:z.uuid()}).parse(request.params),{path}=z.object({path:z.string().min(1).max(4096).optional()}).parse(request.query??{});
  reply.header('cache-control','no-store');
  const key=JSON.stringify([id,path]),now=Date.now(),cached=sessions.get(key);
  if(cached&&now-cached.at<gitRepoLimits.cacheMs)return cached.value;
  const entry={at:now,value:sessionGit(agent,repos(),id,path)};
  if(sessions.size>=96)sessions.delete(sessions.keys().next().value!);
  sessions.set(key,entry);
  try{return await entry.value;}catch(error){if(sessions.get(key)===entry)sessions.delete(key);throw error;}
 });
 app.get('/api/native-agent/git/repos',async(request,reply)=>{
  await owner(request);
  const {refresh}=z.object({refresh:z.enum(['1','true']).optional()}).parse(request.query??{});
  reply.header('cache-control','no-store');
  return repos().list(refresh!==undefined);
 });
 app.get('/api/native-agent/git/repos/:id/diff',async(request,reply)=>{
  await owner(request);
  const {path,base}=z.object({path:z.string().min(1).max(4096).optional(),base:z.string().min(1).max(200).optional()}).parse(request.query??{});
  reply.header('cache-control','no-store');
  return repos().diff(TargetId.parse(request.params).id,{path,base});
 });
 app.get('/api/native-agent/git/repos/:id/log',async(request,reply)=>{
  await owner(request);
  const {base}=z.object({base:z.string().min(1).max(200).optional()}).parse(request.query??{});
  reply.header('cache-control','no-store');
  return repos().log(TargetId.parse(request.params).id,{base});
 });
}
