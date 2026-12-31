import {ProjectRunDefaults} from '@agent-os/contracts/projects';
import {randomUUID} from 'node:crypto';
import {isAbsolute,join,parse as parsePath} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {OriginAddress,OriginAuthorize,ProjectChannelGroupList,ProjectOrigin,ProjectSidebarResolve,ProjectSidebarStart,ProjectSession,ProjectSessionCreate,ProjectSessionList,ProjectSessionOpened,ProjectSessionResume,ProjectWorkspace,
 WorkspaceLinkRequest,WorkspaceLocation,WorkspaceProjectRef,WorkspaceResolution,WorkspaceResolveRequest,originStableKey,workspaceProjectLimits,worktreeBranch,
 type HarnessId,type SessionCheckout,type SpineViewer,type UploadScope,type WorkspaceGitAdapter,type WorktreePlan} from '@agent-os/contracts/workspace-projects';
import type {Database,Sql} from '@agent-os/db';
import {pathInside as inside} from './path-inside.ts';
import {canonicalRoot,neutralPlace} from './workspace-host.ts';

/*
 * Workspace project spine (docs/workspace-projects.md; contract packages/contracts/src/workspace-projects.ts; migration 0064).
 *
 * Projects are the existing `projects` rows and are created only through ProjectService (options.projects), so a workspace project
 * is an ordinary project: orchestrator conversation, vault project, TODO board, cost. This service adds, without touching those:
 *   - workspaces: (host id, canonical root) → project. Found by ids and resolved paths only; a folder or project NAME never selects
 *     or merges anything. A folder of the Control machine that no project has gets one (once: a claim row makes it idempotent across
 *     processes); a folder of another machine is never created or read here and stays unbound until the owner links it.
 *   - conversations of a project (project_sessions) beside its orchestrator's: list, create, resume, the harness used last, and the
 *     checkout: the first conversation holds the workspace root (a lease), one that starts while it is held gets a worktree plan.
 *   - chat origins: channels authorised for a project by stable key, in durable channel groups, with their threads' conversations
 *     and a privacy rule per origin. A project's Discord link of before (projects.discord_*) is taken over on first sight, by ids.
 * native_sessions.project_id is NOT set for these conversations: it means "an orchestrator's conversation tree" to code of every
 * generation (prompt, cost, TODO membership), and that meaning is left as it is.
 */

export interface WorkspaceProjectOptions {
 db:Database;
 /** Control's own host id (workspace-host.ts localHostId). */
 hostId:()=>Promise<string>;
 /** Control's home directory, symlinks resolved. */
 home:()=>Promise<string>;
 /** Creates a project as the owner (ProjectService.create); its errors decide `neutral` (projects off, folder not allowed). */
 projects:{create(input:{name:string;workDir:string}):Promise<{id:string}>};
 /** AgentOS private folders: never a workspace. */
 protectedRoots:readonly string[];
 /** Where planned worktrees go: <worktreeRoot>/<project slug>/<session id, 12 hex>. */
 worktreeRoot:string;
 /** Makes planned worktrees real; without one they stay `planned` (docs §7). */
 git?:WorkspaceGitAdapter|undefined;
 /** Realizes only worktrees created from the web; does not change the terminal adapter. */
 webGit?:WorkspaceGitAdapter|undefined;
 /** Checks the actual path against the native agent's current scope. */
 checkWebFolder?:(path:string)=>Promise<string>;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 now?:()=>number;
}

type Row=Record<string,unknown>;
const text=(value:unknown)=>value==null?null:String(value);
/** A time column as ISO text (the database layer may hand back a Date). */
const at=(value:unknown)=>value instanceof Date?value.toISOString():String(value);
const atOrNull=(value:unknown)=>value==null?null:at(value);
const owner:SpineViewer={kind:'owner'},webKeyPrefix='web:';
const notFound=(what:string)=>new AppError('not_found',what+'을(를) 찾을 수 없습니다.',404);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A path of another machine as an identity: no file system here knows it, so only the trailing separators are dropped. */
const foreignPath=(path:string)=>path.length>1&&!/^[A-Za-z]:[\\/]$/.test(path)?path.replace(/[\\/]+$/,'')||path:path;
const foreignRoot=(path:string)=>path==='/'||/^[A-Za-z]:[\\/]?$/.test(path);
const sessionQuery=`SELECT ps.*,s.title,s.archived_at,w.host_id AS w_host,w.root AS w_root,w.root_kind AS w_kind,w.on_control AS w_control,o.stable_key AS o_key,o.group_id AS o_group,o.visibility AS o_visibility,
 (SELECT r.state FROM native_runs r WHERE r.session_id=ps.session_id AND r.role='main' ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1) AS last_state,
 (SELECT count(*) FROM native_runs r WHERE r.session_id=ps.session_id AND r.state IN ('queued','running')) AS active_runs
 FROM project_sessions ps JOIN native_sessions s ON s.id=ps.session_id LEFT JOIN project_workspaces w ON w.id=ps.workspace_id LEFT JOIN project_origins o ON o.id=ps.origin_id`;

export class WorkspaceProjectService {
 private readonly db:Database;
 private readonly chains=new Map<string,Promise<unknown>>();
 constructor(private readonly options:WorkspaceProjectOptions){this.db=options.db;}
 private now(){return this.options.now?.()??Date.now();}
 private stamp(offsetMs=0){return new Date(this.now()+offsetMs).toISOString();}
 /** One at a time per key in this process (the claim row covers other processes). */
 private serial<T>(key:string,work:()=>Promise<T>):Promise<T>{
  const next=(this.chains.get(key)??Promise.resolve()).then(work,work);
  const settled=next.catch(()=>undefined);
  this.chains.set(key,settled);
  void settled.then(()=>{if(this.chains.get(key)===settled)this.chains.delete(key);});
  return next;
 }
 private async audit(type:string,payload:Record<string,unknown>){await this.options.audit?.(type,payload).catch(()=>undefined);}

 // ---- reading ----
 private async projectRow(ref:string,sql:Sql=this.db.sql):Promise<Row>{
  const value=ref.trim();
  const [row]=await sql`SELECT * FROM projects WHERE id=${value} OR slug=${value.toLowerCase()}`;
  if(!row)throw notFound('프로젝트');
  return row;
 }
 private workspace(row:Row):ProjectWorkspace{
  return ProjectWorkspace.parse({id:row.id,projectId:row.project_id,hostId:row.host_id,hostLabel:text(row.host_label),root:row.root,rootKind:row.root_kind,onControl:Number(row.on_control)===1,
   createdAt:at(row.created_at),lastUsedAt:at(row.last_used_at)});
 }
 private checkout(row:Row,holder:string|null=null):SessionCheckout{
  if(row.checkout==='worktree')return {kind:'worktree',path:String(row.worktree_path),branch:String(row.worktree_branch),base:'HEAD',state:(text(row.worktree_state)??'planned') as 'planned'|'ready'|'failed'};
  if(row.checkout==='root'&&row.w_root)return {kind:'root',path:String(row.w_root),leaseUntil:atOrNull(row.lease_until),shared:holder!==null,heldBy:holder};
  return {kind:'none'};
 }
 private session(row:Row,holder:string|null=null):ProjectSession{
  return ProjectSession.parse({sessionId:row.session_id,projectId:row.project_id,title:row.title,
   source:row.origin_id?{kind:'origin',originId:row.origin_id,stableKey:row.o_key,threadId:String(row.thread_id??'')}:row.workspace_id?{kind:'workspace',workspaceId:row.workspace_id,hostId:row.w_host}:{kind:'project'},
   harness:text(row.harness),checkout:this.checkout(row,holder),lastState:text(row.last_state),active:Number(row.active_runs??0)>0,archived:Boolean(row.archived_at),
   createdAt:at(row.created_at),lastUsedAt:at(row.last_used_at)});
 }
 private async sessionRows(projectId:string,sql:Sql=this.db.sql):Promise<Row[]>{
  return [...await sql.unsafe(sessionQuery+' WHERE ps.project_id=$1 ORDER BY ps.last_used_at DESC,ps.rowid DESC LIMIT '+workspaceProjectLimits.sessionListMax,[projectId])];
 }
 private async sessionRow(sessionId:string,sql:Sql=this.db.sql):Promise<Row|null>{
  const [row]=await sql.unsafe(sessionQuery+' WHERE ps.session_id=$1',[sessionId]);
  return row??null;
 }
 /** The authorised origin a channel reads as; refused when the channel is not (or no longer) authorised. */
 private async viewerOrigin(viewer:SpineViewer):Promise<Row|null>{
  if(viewer.kind==='owner')return null;
  const row=await this.originRow(viewer.address);
  if(!row)throw new AppError('origin_not_authorized','이 채널은 프로젝트에 허용되어 있지 않습니다.',403);
  return row;
 }
 /**
  * Privacy per origin: the owner sees every conversation; a channel sees its own, those of its group whose origin says `group`
  * or `project`, and those of other groups whose origin says `project`. Workspace (terminal) conversations are the owner's.
  */
 private visible(row:Row,viewer:Row|null):boolean{
  if(!viewer)return true;
  if(!row.origin_id||String(row.project_id)!==String(viewer.project_id))return false;
  if(String(row.origin_id)===String(viewer.id))return true;
  if(row.o_visibility==='project')return true;
  return row.o_visibility==='group'&&String(row.o_group)===String(viewer.group_id);
 }
 private ref(project:Row,visible:readonly Row[]):WorkspaceProjectRef{
  const last=visible.find(row=>row.harness);
  return WorkspaceProjectRef.parse({id:project.id,slug:project.slug,name:project.name,state:project.state,workDir:project.work_dir,orchestratorSessionId:project.session_id,
   lastHarness:text(last?.harness),lastSessionId:text(visible[0]?.session_id)});
 }
 /** A project as the spine shows it to the owner. */
 async project(ref:string):Promise<WorkspaceProjectRef>{
  const row=await this.projectRow(ref);
  return this.ref(row,await this.sessionRows(String(row.id)));
 }
 /**
  * The conversations of a project the reader may see, newest first (never its orchestrator's). `workspaceId`: only those started from
  * that workspace. A channel may only read the project it is authorised for.
  */
 async sessions(ref:string,viewer:SpineViewer=owner,filter:{workspaceId?:string|undefined}={}):Promise<ProjectSessionList>{
  const from=await this.viewerOrigin(viewer),project=await this.projectRow(ref).catch(error=>{if(from)throw notFound('프로젝트');throw error;});
  if(from&&String(from.project_id)!==String(project.id))throw notFound('프로젝트');
  const rows=(await this.sessionRows(String(project.id))).filter(row=>this.visible(row,from));
  const shown=filter.workspaceId?rows.filter(row=>String(row.workspace_id)===filter.workspaceId):rows;
  return ProjectSessionList.parse({project:this.ref(project,rows),items:shown.map(row=>this.session(row))});
 }
 /** The workspaces of a project (every machine). */
 async workspaces(ref:string):Promise<ProjectWorkspace[]>{
  const project=await this.projectRow(ref);
  return (await this.db.sql`SELECT * FROM project_workspaces WHERE project_id=${String(project.id)} ORDER BY last_used_at DESC`).map(row=>this.workspace(row));
 }

 // ---- workspaces ----
 /** What a location is on its machine: neutral, or the identity (host, root) of a workspace. Only a local folder is read. */
 private async place(input:WorkspaceLocation):Promise<{neutral:'home'|'root'|'protected'}|{hostId:string;hostLabel:string|null;root:string;kind:'git'|'dir';onControl:boolean}>{
  const hostLabel=input.hostLabel||null;
  if(input.hostId!==await this.options.hostId()){
   // Another machine: its paths are names, not folders. Nothing is resolved, read or created on this one.
   const cwd=foreignPath(input.cwd),home=input.home?foreignPath(input.home):null;
   if(foreignRoot(cwd))return {neutral:'root'};
   if(home&&cwd===home)return {neutral:'home'};
   const gitRoot=input.gitRoot?foreignPath(input.gitRoot):null,useGit=gitRoot!==null&&gitRoot!==home&&!foreignRoot(gitRoot);
   return {hostId:input.hostId,hostLabel,root:useGit?gitRoot:cwd,kind:useGit?'git':'dir',onControl:false};
  }
  const found=await canonicalRoot(input.cwd);
  if(!found)throw new AppError('workspace_not_found','이 컴퓨터에 없는 폴더입니다: '+input.cwd.slice(0,200),404);
  const home=await this.options.home(),neutral=neutralPlace(found.cwd,home);
  if(neutral)return {neutral};
  // A repository that is the home directory itself (dotfiles) or the file system root is not a workspace: the folder stands for itself.
  const useGit=found.kind==='git'&&!neutralPlace(found.root,home);
  const root=useGit?found.root:found.cwd;
  for(const guarded of this.options.protectedRoots)if(guarded&&(inside(guarded,root)||inside(root,guarded)||inside(guarded,found.cwd)))return {neutral:'protected'};
  return {hostId:input.hostId,hostLabel,root,kind:useGit?'git':'dir',onControl:true};
 }
 private async bound(row:Row,created:boolean):Promise<WorkspaceResolution>{
  await this.db.sql`UPDATE project_workspaces SET last_used_at=${this.stamp()} WHERE id=${String(row.id)}`;
  const project=await this.projectRow(String(row.project_id)),rows=await this.sessionRows(String(project.id));
  return WorkspaceResolution.parse({state:'bound',created,project:this.ref(project,rows),workspace:this.workspace(row),
   sessions:rows.filter(item=>String(item.workspace_id)===String(row.id)).map(item=>this.session(item))});
 }
 /** Existing projects (not archived) whose working directory is this root on the Control machine: by resolved path, never by name. */
 private async projectsAt(root:string):Promise<Row[]>{
  const rows=await this.db.sql`SELECT * FROM projects WHERE state<>'archived' ORDER BY created_at,rowid`,home=await this.options.home(),out:Row[]=[];
  for(const row of rows){
   const found=await canonicalRoot(String(row.work_dir));
   if(!found)continue;
   const at=found.kind==='git'&&!neutralPlace(found.root,home)?found.root:found.cwd;
   if(at===root)out.push(row);
  }
  return out;
 }
 /**
  * Takes the (host, root) row for `project`: with a claim, so two Controls (or two terminals) asking at once make one workspace and
  * one project. Returns the row once it has its project.
  */
 private async claim(place:{hostId:string;hostLabel:string|null;root:string;kind:'git'|'dir';onControl:boolean},project:()=>Promise<string>):Promise<{row:Row;mine:boolean}>{
  const claim=randomUUID();
  const read=async()=>(await this.db.sql`SELECT * FROM project_workspaces WHERE host_id=${place.hostId} AND root=${place.root}`)[0]??null;
  for(let attempt=0;attempt<40;attempt++){
   await this.db.sql`INSERT INTO project_workspaces(id,project_id,host_id,host_label,root,root_kind,on_control,claim,created_at,last_used_at)
    VALUES(${randomUUID()},${null},${place.hostId},${place.hostLabel},${place.root},${place.kind},${place.onControl?1:0},${claim},${this.stamp()},${this.stamp()}) ON CONFLICT(host_id,root) DO NOTHING`;
   let row=await read();
   if(!row)continue;
   if(row.project_id)return {row,mine:false};
   if(row.claim!==claim&&Date.parse(at(row.created_at))<this.now()-workspaceProjectLimits.claimStaleSeconds*1000){
    // Whoever claimed it is gone (a Control stopped mid-way): take the claim over.
    await this.db.sql`UPDATE project_workspaces SET claim=${claim},created_at=${this.stamp()} WHERE id=${String(row.id)} AND project_id IS NULL AND claim=${text(row.claim)}`;
    row=await read();
    if(!row)continue;
    if(row.project_id)return {row,mine:false};
   }
   if(row.claim===claim){
    try{
     const projectId=await project();
     await this.db.sql`UPDATE project_workspaces SET project_id=${projectId},claim=${null},last_used_at=${this.stamp()} WHERE id=${String(row.id)} AND claim=${claim}`;
    }catch(error){
     // Only this call's own unfinished claim is withdrawn.
     await this.db.sql`DELETE FROM project_workspaces WHERE id=${String(row.id)} AND claim=${claim} AND project_id IS NULL`;
     throw error;
    }
    const done=await read();
    if(done?.project_id)return {row:done,mine:true};
    continue;
   }
   await delay(150);
  }
  throw new AppError('workspace_busy','이 폴더의 프로젝트를 다른 요청이 만들고 있습니다. 잠시 뒤 다시 시도하세요.',409);
 }
 /**
  * The project of a folder (idempotent). Home and the file system root are neutral. A folder of the Control machine is bound to the
  * one existing project whose working directory it is, else (create) gets a new project named after the folder; several such
  * projects are `ambiguous` and none is chosen. A folder of another machine is only looked up.
  */
 async resolve(input:unknown,newName?:string):Promise<WorkspaceResolution>{
  const request=WorkspaceResolveRequest.parse(input),place=await this.place(request.location);
  if('neutral' in place)return {state:'neutral',reason:place.neutral};
  return this.serial(place.hostId+'\n'+place.root,async()=>{
   const [row]=await this.db.sql`SELECT * FROM project_workspaces WHERE host_id=${place.hostId} AND root=${place.root} AND project_id IS NOT NULL`;
   if(row)return this.bound(row,false);
   if(!place.onControl)return {state:'unbound',root:place.root,rootKind:place.kind,onControl:false,reason:'remote'} as const;
   const candidates=await this.projectsAt(place.root);
   if(candidates.length>1)return WorkspaceResolution.parse({state:'ambiguous',root:place.root,candidates:await Promise.all(candidates.slice(0,workspaceProjectLimits.candidateMax).map(async item=>this.ref(item,await this.sessionRows(String(item.id)))))});
   if(!candidates.length&&!request.create)return {state:'unbound',root:place.root,rootKind:place.kind,onControl:true,reason:'lookup'} as const;
   let created=false;
   try{
    const taken=await this.claim(place,async()=>{
     if(candidates[0])return String(candidates[0].id);
     const name=newName??(parsePath(place.root).base||'workspace').slice(0,80);
     const made=await this.options.projects.create({name,workDir:place.root});
     created=true;
     return made.id;
    });
    if(created&&taken.mine)await this.audit('project.workspace_created',{projectId:String(taken.row.project_id),hostId:place.hostId,root:place.root,rootKind:place.kind});
    else if(taken.mine)await this.audit('project.workspace_linked',{projectId:String(taken.row.project_id),hostId:place.hostId,root:place.root,rootKind:place.kind,by:'work_dir'});
    return await this.bound(taken.row,created&&taken.mine);
   }catch(error){
    // ProjectService refused: projects are off, or the folder is outside what the agent may work in. The terminal stays neutral.
    if(error instanceof AppError&&error.code==='projects_disabled')return {state:'neutral',reason:'disabled',detail:error.message} as const;
    if(error instanceof AppError&&error.code==='invalid_input')return {state:'neutral',reason:'restricted',detail:error.message} as const;
    throw error;
   }
  });
 }
 /** A browser cannot supply the host identity. Its path is on the Control computer. */
 async resolveWeb(input:unknown):Promise<WorkspaceResolution>{
  const {name,cwd}=ProjectSidebarResolve.parse(input),path=cwd==='~'||cwd.startsWith('~/')?join(await this.options.home(),cwd.slice(2)):cwd;
  if(!isAbsolute(path))throw new AppError('invalid_input','작업 폴더의 절대 경로를 입력하세요.',422);
  return this.resolve({location:{hostId:await this.options.hostId(),cwd:path}},name);
 }
 /** Changes only the primary checkout. Existing workspace/session/origin links continue to refer to their original rows. */
 async connectGit(id:string,previousDir:string,previousSource:string|null,{cwd,source,repo}:{cwd:string;source:string;repo:string}){
  const folder=await this.place({hostId:await this.options.hostId(),cwd});
  if('neutral' in folder||folder.kind!=='git'||folder.root!==cwd)throw new AppError('invalid_input','프로젝트 저장소로 사용할 수 없는 폴더입니다.',422);
  await this.options.checkWebFolder?.(folder.root);
  await this.db.tx(async sql=>{
   const stamp=this.stamp();
   const [updated]=await sql`UPDATE projects SET work_dir=${folder.root},repo=${repo},git_source_id=${source},updated_at=${stamp}
    WHERE id=${id} AND state<>'archived' AND work_dir=${previousDir} AND git_source_id IS NOT DISTINCT FROM ${previousSource} RETURNING id`;
   if(!updated)throw new AppError('conflict','프로젝트 설정이 바뀌었습니다. 다시 확인해 주세요.',409);
   await sql`INSERT INTO project_workspaces(id,project_id,host_id,root,root_kind,on_control,created_at,last_used_at)
    VALUES(${randomUUID()},${id},${folder.hostId},${folder.root},'git',1,${stamp},${stamp}) ON CONFLICT(host_id,root) DO NOTHING`;
   const [workspace]=await sql`SELECT project_id FROM project_workspaces WHERE host_id=${folder.hostId} AND root=${folder.root}`;
   if(workspace?.project_id!==id)throw new AppError('conflict','이 폴더는 이미 다른 프로젝트에 연결되어 있습니다.',409);
  });
 }
 private async runDefaults(projectId:string){
  const [row]=await this.db.sql`SELECT settings FROM project_run_defaults WHERE project_id=${projectId}`;
  try{const parsed=ProjectRunDefaults.safeParse(typeof row?.settings==='string'?JSON.parse(row.settings):row?.settings);return parsed.success?parsed.data:{};}catch{return {};}
 }
 /** Opens a native session without linking an ambiguous folder or taking over another project's binding. */
 async createWebSession(ref:string,input:unknown):Promise<ProjectSessionOpened>{
  const {key}=ProjectSidebarStart.parse(input),project=await this.projectRow(ref),id=String(project.id);
  const defaults=await this.runDefaults(id),cwd=defaults.workDir??String(project.work_dir);
  if(project.state==='archived')throw new AppError('conflict','보관된 프로젝트에서는 새 대화를 시작할 수 없습니다.',409);
  const harness=defaults.preferredHarness??(defaults.allowedHarnesses&&!defaults.allowedHarnesses.includes('native')?defaults.allowedHarnesses[0]:undefined)??'native';
  const start={key:webKeyPrefix+key,harness,title:'새 대화'};
  const [prior]=await this.db.sql`SELECT workspace_id FROM project_sessions WHERE project_id=${id} AND create_key=${start.key}`;
  if(prior)return this.openWebSession(id,{...start,workspaceId:text(prior.workspace_id)??undefined});
  if(defaults.environment&&defaults.environment.kind!=='local')return this.openWebSession(id,start);
  const location={hostId:await this.options.hostId(),cwd};
  const folder=await this.place(location);
  if('neutral' in folder)throw new AppError('invalid_input','이 폴더에서는 프로젝트 대화를 시작할 수 없습니다.',422);
  const resolved=await this.resolve({location,create:false});
  const workspace=resolved.state==='bound'&&resolved.project.id===id?resolved.workspace:undefined;
  await this.options.checkWebFolder?.(workspace?.root??cwd);
  return this.openWebSession(id,{...start,workspaceId:workspace?.id});
 }
 private async openWebSession(id:string,input:unknown){
  const opened=await this.createSession(id,input);
  if(opened.session.checkout.kind==='worktree'&&opened.session.checkout.state!=='ready')throw new AppError('worktree_failed','프로젝트 작업 트리를 만들 수 없습니다.',409);
  return opened;
 }
 /** Only new web sessions opt in to native execution here. Sidebar moves never affect this lookup. */
 async webSessionFolder(sessionId:string):Promise<string|null>{
  const [row]=await this.db.sql`SELECT ps.checkout,ps.worktree_state,ps.worktree_path,p.id AS project_id,p.work_dir,w.root,w.on_control
   FROM project_sessions ps JOIN projects p ON p.id=ps.project_id LEFT JOIN project_workspaces w ON w.id=ps.workspace_id
   WHERE ps.session_id=${sessionId} AND ps.create_key LIKE ${webKeyPrefix+'%'}`;
  if(!row)return null;
  if(row.checkout==='worktree'){
   if(row.worktree_state==='ready'&&row.worktree_path)return String(row.worktree_path);
   throw new AppError('worktree_failed','프로젝트 작업 트리를 열 수 없습니다.',409);
  }
  const defaults=await this.runDefaults(String(row.project_id));
  if(defaults.environment&&defaults.environment.kind!=='local')return null;
  return row.checkout==='root'&&Number(row.on_control)===1?String(row.root):defaults.workDir??String(row.work_dir);
 }
 /**
  * Links a workspace to a project the owner named (id or slug): for an ambiguous folder, or a folder of another machine. The same
  * link again changes nothing; a workspace that belongs to another project is refused (never moved silently).
  */
 async link(input:unknown):Promise<WorkspaceResolution>{
  const request=WorkspaceLinkRequest.parse(input),place=await this.place(request.location);
  if('neutral' in place)throw new AppError('invalid_input','홈 폴더나 루트, AgentOS 비공개 폴더는 프로젝트에 연결할 수 없습니다.',422);
  const project=await this.projectRow(request.project);
  if(project.state==='archived')throw new AppError('conflict','보관된 프로젝트에는 연결할 수 없습니다.',409);
  return this.serial(place.hostId+'\n'+place.root,async()=>{
   const taken=await this.claim(place,async()=>String(project.id));
   if(String(taken.row.project_id)!==String(project.id))throw new AppError('conflict','이 폴더는 이미 다른 프로젝트에 연결되어 있습니다.',409);
   if(taken.mine)await this.audit('project.workspace_linked',{projectId:String(project.id),hostId:place.hostId,root:place.root,rootKind:place.kind,by:'owner'});
   return this.bound(taken.row,false);
  });
 }

 // ---- conversations ----
 /** The other conversation that holds a workspace's root now: its lease has not run out, or it has a queued or running run. */
 private async holder(sql:Sql,workspaceId:string,except:string):Promise<string|null>{
  const [row]=await sql`SELECT ps.session_id FROM project_sessions ps WHERE ps.workspace_id=${workspaceId} AND ps.checkout='root' AND ps.session_id<>${except}
   AND (ps.lease_until>${this.stamp()} OR EXISTS(SELECT 1 FROM native_runs r WHERE r.session_id=ps.session_id AND r.state IN ('queued','running'))) ORDER BY ps.last_used_at DESC LIMIT 1`;
  return row?String(row.session_id):null;
 }
 private plan(project:Row,workspace:Row,sessionId:string):WorktreePlan{
  return {sessionId,workspaceId:String(workspace.id),root:String(workspace.root),path:join(this.options.worktreeRoot,String(project.slug),sessionId.replace(/-/g,'').slice(0,12)),branch:worktreeBranch(sessionId),base:'HEAD'};
 }
 /**
  * Decides (inside a transaction) where a conversation works in its workspace and writes it: the root when no other conversation
  * holds it; else, in a git workspace, a worktree of its own; else the root, reported as shared. A worktree, once given, is kept.
  */
 private async place_(sql:Sql,project:Row,workspace:Row|null,sessionId:string,current:Row|null,leaseSeconds:number):Promise<{holder:string|null;moved:boolean}>{
  if(!workspace||Number(workspace.on_control)!==1){await sql`UPDATE project_sessions SET checkout='none',lease_until=${null} WHERE session_id=${sessionId} AND checkout<>'worktree'`;return {holder:null,moved:false};}
  if(current?.checkout==='worktree')return {holder:null,moved:false};
  const holder=await this.holder(sql,String(workspace.id),sessionId);
  if(!holder){await sql`UPDATE project_sessions SET checkout='root',lease_until=${leaseSeconds>0?this.stamp(leaseSeconds*1000):null} WHERE session_id=${sessionId}`;return {holder:null,moved:false};}
  if(workspace.root_kind!=='git'){await sql`UPDATE project_sessions SET checkout='root',lease_until=${null} WHERE session_id=${sessionId}`;return {holder,moved:false};}
  const plan=this.plan(project,workspace,sessionId);
  await sql`UPDATE project_sessions SET checkout='worktree',worktree_path=${plan.path},worktree_branch=${plan.branch},worktree_state='planned',lease_until=${null} WHERE session_id=${sessionId}`;
  return {holder:null,moved:current?.checkout==='root'};
 }
 /** Has the git adapter make a planned worktree; without an adapter (or when it fails) the plan stays for the caller to see. */
 private async realize(project:Row,sessionId:string):Promise<void>{
  const row=await this.sessionRow(sessionId);
  const git=String(row?.create_key??'').startsWith(webKeyPrefix)?this.options.webGit??this.options.git:this.options.git;
  if(!row||row.checkout!=='worktree'||row.worktree_state==='ready'||!git||!row.workspace_id)return;
  const [workspace]=await this.db.sql`SELECT * FROM project_workspaces WHERE id=${String(row.workspace_id)}`;
  if(!workspace)return;
  try{
   const made=await git.ensureWorktree({...this.plan(project,workspace,sessionId),path:String(row.worktree_path),branch:String(row.worktree_branch)});
   await this.db.sql`UPDATE project_sessions SET worktree_path=${made.path},worktree_branch=${made.branch},worktree_state='ready' WHERE session_id=${sessionId}`;
  }catch{
   await this.db.sql`UPDATE project_sessions SET worktree_state='failed' WHERE session_id=${sessionId}`;
  }
 }
 private async opened(project:Row,sessionId:string,created:boolean,moved:boolean,holder:string|null,viewer:Row|null=null):Promise<ProjectSessionOpened>{
  const row=await this.sessionRow(sessionId);
  if(!row)throw notFound('대화');
  const rows=(await this.sessionRows(String(project.id))).filter(item=>this.visible(item,viewer));
  return ProjectSessionOpened.parse({project:this.ref(project,rows),session:this.session(row,holder),created,moved});
 }
 /**
  * Starts a conversation of a project (owner): an ordinary console conversation, recorded as the project's, from a workspace of the
  * project when one is named. Never the orchestrator's conversation, and never an existing conversation of another project.
  */
 async createSession(ref:string,input:unknown):Promise<ProjectSessionOpened>{
  const value=ProjectSessionCreate.parse(input??{}),project=await this.projectRow(ref),projectId=String(project.id);
  if(project.state==='archived')throw new AppError('conflict','보관된 프로젝트에서는 새 대화를 시작할 수 없습니다.',409);
  const result=await this.serial('session\n'+projectId+'\n'+(value.workspaceId??''),()=>this.db.tx(async sql=>{
   if(value.key){
    const [same]=await sql`SELECT session_id FROM project_sessions WHERE project_id=${projectId} AND create_key=${value.key}`;
    if(same)return {sessionId:String(same.session_id),created:false,holder:null as string|null};
   }
   const workspace:Row|null=value.workspaceId?(await sql`SELECT * FROM project_workspaces WHERE id=${value.workspaceId} AND project_id=${projectId}`)[0]??null:null;
   if(value.workspaceId&&!workspace)throw notFound('이 프로젝트의 작업 폴더');
   const sessionId=randomUUID(),now=this.stamp();
   await sql`INSERT INTO native_sessions(id,title,channel,updated_at) VALUES(${sessionId},${(value.title??String(project.name)).slice(0,200)},'console',${now})`;
   await sql`INSERT INTO project_sessions(session_id,project_id,workspace_id,harness,checkout,create_key,created_at,last_used_at) VALUES(${sessionId},${projectId},${workspace?String(workspace.id):null},${value.harness??null},'none',${value.key??null},${now},${now})`;
   const placed=await this.place_(sql,project,workspace,sessionId,null,workspaceProjectLimits.leaseSeconds);
   if(workspace)await sql`UPDATE project_workspaces SET last_used_at=${now} WHERE id=${String(workspace.id)}`;
   return {sessionId,created:true,holder:placed.holder};
  }));
  await this.realize(project,result.sessionId);
  if(result.created)await this.audit('project.session_created',{projectId,sessionId:result.sessionId,workspaceId:value.workspaceId??null,harness:value.harness??null});
  return this.opened(project,result.sessionId,result.created,false,result.holder);
 }
 /**
  * Opens a conversation of a project again. The owner's terminal renews its hold of the workspace root; when another conversation
  * holds it, a git workspace moves this one to a worktree of its own (`moved`), any other reports the root as shared. A channel may
  * resume only what it may see (else: not found), and never changes a checkout.
  */
 async resume(sessionId:string,input:unknown={},viewer:SpineViewer=owner):Promise<ProjectSessionOpened>{
  const value=ProjectSessionResume.parse(input??{}),from=await this.viewerOrigin(viewer);
  const row=uuid.test(sessionId)?await this.sessionRow(sessionId):null;
  if(!row||!this.visible(row,from))throw notFound('대화');
  const project=await this.projectRow(String(row.project_id));
  const placed=await this.serial('session\n'+String(row.project_id)+'\n'+(text(row.workspace_id)??''),()=>this.db.tx(async sql=>{
   const now=this.stamp();
   if(value.harness)await sql`UPDATE project_sessions SET harness=${value.harness} WHERE session_id=${sessionId}`;
   await sql`UPDATE project_sessions SET last_used_at=${now} WHERE session_id=${sessionId}`;
   if(from||!row.workspace_id)return {holder:null as string|null,moved:false};
   const [workspace=null]=await sql`SELECT * FROM project_workspaces WHERE id=${String(row.workspace_id)}`;
   if(workspace)await sql`UPDATE project_workspaces SET last_used_at=${now} WHERE id=${String(workspace.id)}`;
   const [current=null]=await sql`SELECT * FROM project_sessions WHERE session_id=${sessionId}`;
   return this.place_(sql,project,workspace,sessionId,current,value.leaseSeconds??workspaceProjectLimits.leaseSeconds);
  }));
  if(!from)await this.realize(project,sessionId);
  return this.opened(project,sessionId,false,placed.moved,placed.holder,from);
 }
 /** Gives up a conversation's hold of its workspace root (the terminal left). Its worktree, if it has one, stays. */
 async release(sessionId:string):Promise<{released:boolean}>{
  if(!uuid.test(sessionId))throw notFound('대화');
  const rows=await this.db.sql`UPDATE project_sessions SET lease_until=${null} WHERE session_id=${sessionId} AND lease_until IS NOT NULL RETURNING session_id`;
  return {released:rows.length>0};
 }
 /**
  * Records an existing console conversation as a project's (owner): its history stays where it is. Refused for a sub-conversation, an
  * orchestrator's conversation, a chat conversation and one that already belongs to a project.
  */
 async adopt(ref:string,sessionId:string,input:{workspaceId?:string|undefined;harness?:HarnessId|undefined}={}):Promise<ProjectSessionOpened>{
  const project=await this.projectRow(ref),projectId=String(project.id);
  if(!uuid.test(sessionId))throw notFound('대화');
  await this.db.tx(async sql=>{
   const [session]=await sql`SELECT id,channel,parent_session_id,project_id FROM native_sessions WHERE id=${sessionId}`;
   if(!session)throw notFound('대화');
   const [already]=await sql`SELECT project_id FROM project_sessions WHERE session_id=${sessionId}`;
   if(already){if(String(already.project_id)===projectId)return;throw new AppError('conflict','이 대화는 이미 다른 프로젝트의 대화입니다.',409);}
   if(session.channel!=='console'||session.parent_session_id||session.project_id)throw new AppError('invalid_input','프로젝트에 넣을 수 있는 것은 어느 프로젝트에도 속하지 않은 콘솔 대화뿐입니다.',422);
   if(input.workspaceId){const [workspace]=await sql`SELECT id FROM project_workspaces WHERE id=${input.workspaceId} AND project_id=${projectId}`;if(!workspace)throw notFound('이 프로젝트의 작업 폴더');}
   const now=this.stamp();
   await sql`INSERT INTO project_sessions(session_id,project_id,workspace_id,harness,checkout,created_at,last_used_at) VALUES(${sessionId},${projectId},${input.workspaceId??null},${input.harness??null},'none',${now},${now})`;
  });
  await this.audit('project.session_adopted',{projectId,sessionId});
  return this.opened(project,sessionId,false,false,null);
 }
 /** Where a file given to a conversation belongs (upload adapters, docs §7); null: not a project conversation. */
 async uploadScope(sessionId:string):Promise<UploadScope|null>{
  const row=uuid.test(sessionId)?await this.sessionRow(sessionId):null;
  if(!row)return null;
  const checkout=this.checkout(row);
  return {projectId:String(row.project_id),sessionId,workspaceId:text(row.workspace_id),originId:text(row.origin_id),
   checkoutPath:checkout.kind==='root'?checkout.path:checkout.kind==='worktree'&&checkout.state==='ready'?checkout.path:null};
 }

 // ---- chat origins ----
 private origin(row:Row):ProjectOrigin{
  return ProjectOrigin.parse({id:row.id,projectId:row.project_id,groupId:row.group_id,address:{platform:row.platform,connectorId:row.connector_id,teamId:row.team_id,channelId:row.channel_id},stableKey:row.stable_key,
   label:text(row.label),visibility:row.visibility,authorizedAt:at(row.authorized_at),revokedAt:atOrNull(row.revoked_at),legacy:Number(row.legacy)===1});
 }
 private async group(sql:Sql,projectId:string,name:string):Promise<string>{
  await sql`INSERT INTO project_channel_groups(id,project_id,name,created_at) VALUES(${randomUUID()},${projectId},${name},${this.stamp()}) ON CONFLICT(project_id,name) DO NOTHING`;
  const [row]=await sql`SELECT id FROM project_channel_groups WHERE project_id=${projectId} AND name=${name}`;
  return String(row!.id);
 }
 /**
  * The authorised origin of a channel, by its stable key. A Discord channel that a project was linked to before the spine
  * (projects.discord_guild_id + discord_channel_id: ids) is taken over once, under the connector that shows it first, as a private
  * (`origin`) member of the project's `default` group. Nothing is ever found by a channel or server name.
  */
 private async originRow(input:OriginAddress):Promise<Row|null>{
  const address=OriginAddress.parse(input),key=originStableKey(address);
  const [row]=await this.db.sql`SELECT * FROM project_origins WHERE stable_key=${key} AND revoked_at IS NULL`;
  if(row||address.platform!=='discord')return row??null;
  return this.serial('origin\n'+key,()=>this.db.tx(async sql=>{
   const [project]=await sql`SELECT id FROM projects WHERE discord_guild_id=${address.teamId} AND discord_channel_id=${address.channelId} AND discord_category_id IS NULL`;
   if(!project)return null;
   // Once taken over (even if revoked since, or under another connector), the old link is not taken over again.
   const [taken]=await sql`SELECT id FROM project_origins WHERE platform='discord' AND team_id=${address.teamId} AND channel_id=${address.channelId} AND legacy=1`;
   if(taken)return (await sql`SELECT * FROM project_origins WHERE stable_key=${key} AND revoked_at IS NULL`)[0]??null;
   const id=randomUUID(),groupId=await this.group(sql,String(project.id),'default');
   await sql`INSERT INTO project_origins(id,project_id,group_id,platform,connector_id,team_id,channel_id,stable_key,visibility,authorized_at,legacy)
    VALUES(${id},${String(project.id)},${groupId},'discord',${address.connectorId},${address.teamId},${address.channelId},${key},'origin',${this.stamp()},1)`;
   return (await sql`SELECT * FROM project_origins WHERE id=${id}`)[0]??null;
  }));
 }
 /** The project and origin a channel is authorised for; null: not authorised (the connector then treats it as any other channel). */
 async lookupOrigin(address:OriginAddress):Promise<{project:WorkspaceProjectRef;origin:ProjectOrigin}|null>{
  const row=await this.originRow(address);
  if(!row)return null;
  const project=await this.projectRow(String(row.project_id));
  return {project:this.ref(project,(await this.sessionRows(String(project.id))).filter(item=>this.visible(item,row))),origin:this.origin(row)};
 }
 /**
  * Authorises a channel for a project (owner): durable until revoked. A channel serves one project: one that is authorised for
  * another is refused. Authorising again (also after a revoke) keeps the same origin, so its threads' conversations stay with it.
  * `adoptExisting` (Slack): conversations this install already had in that channel ('slack:<channel>[:<thread>]') become the
  * origin's threads, with their history, unless they belong to a project already.
  */
 async authorize(ref:string,input:unknown,by:NativeRequester|null=null,options:{adoptExisting?:boolean}={}):Promise<ProjectOrigin>{
  const value=OriginAuthorize.parse(input),project=await this.projectRow(ref),projectId=String(project.id),key=originStableKey(value.address);
  if(project.state==='archived')throw new AppError('conflict','보관된 프로젝트에는 채널을 허용할 수 없습니다.',409);
  await this.originRow(value.address);   // takes an old Discord link over first, so it is not authorised twice
  const origin=await this.serial('origin\n'+key,()=>this.db.tx(async sql=>{
   const [active]=await sql`SELECT * FROM project_origins WHERE stable_key=${key} AND revoked_at IS NULL`;
   if(active&&String(active.project_id)!==projectId)throw new AppError('conflict','이 채널은 이미 다른 프로젝트에 허용되어 있습니다. 먼저 그쪽에서 해제하세요.',409);
   const groupId=await this.group(sql,projectId,value.group);
   const [own]=await sql`SELECT * FROM project_origins WHERE project_id=${projectId} AND stable_key=${key}`;
   const id=own?String(own.id):randomUUID();
   if(own)await sql`UPDATE project_origins SET group_id=${groupId},visibility=${value.visibility},label=${value.label??text(own.label)},revoked_at=${null},authorized_by=coalesce(${by?JSON.stringify(by):null},authorized_by),authorized_at=${own.revoked_at?this.stamp():at(own.authorized_at)} WHERE id=${id}`;
   else await sql`INSERT INTO project_origins(id,project_id,group_id,platform,connector_id,team_id,channel_id,stable_key,label,visibility,authorized_by,authorized_at)
    VALUES(${id},${projectId},${groupId},${value.address.platform},${value.address.connectorId},${value.address.teamId},${value.address.channelId},${key},${value.label??null},${value.visibility},${by?JSON.stringify(by):null},${this.stamp()})`;
   if(options.adoptExisting&&value.address.platform==='slack'){
    const base='slack:'+value.address.channelId;
    const rows=await sql`SELECT s.id,s.external_ref,s.created_at,s.updated_at FROM native_sessions s WHERE s.channel='discord' AND s.parent_session_id IS NULL AND s.project_id IS NULL
     AND (s.external_ref=${base} OR substr(s.external_ref,1,${base.length+1})=${base+':'}) AND NOT EXISTS(SELECT 1 FROM project_sessions ps WHERE ps.session_id=s.id)`;
    for(const row of rows){
     const thread=String(row.external_ref).slice(base.length+1).slice(0,80);
     await sql`INSERT INTO project_sessions(session_id,project_id,origin_id,thread_id,checkout,created_at,last_used_at) VALUES(${String(row.id)},${projectId},${id},${thread},'none',${at(row.created_at)},${at(row.updated_at)}) ON CONFLICT DO NOTHING`;
    }
   }
   return (await sql`SELECT * FROM project_origins WHERE id=${id}`)[0]!;
  }));
  await this.audit('project.origin_authorized',{projectId,originId:String(origin.id),stableKey:key,group:value.group,visibility:value.visibility,by});
  return this.origin(origin);
 }
 /** Ends a channel's authorisation (owner). Its conversations and their history stay with the project; the channel no longer reads them. */
 async revoke(originId:string,by:NativeRequester|null=null):Promise<ProjectOrigin>{
  if(!uuid.test(originId))throw notFound('채널');
  const [before]=await this.db.sql`SELECT * FROM project_origins WHERE id=${originId}`;
  if(!before)throw notFound('채널');
  if(!before.revoked_at){await this.db.sql`UPDATE project_origins SET revoked_at=${this.stamp()} WHERE id=${originId} AND revoked_at IS NULL`;await this.audit('project.origin_revoked',{projectId:String(before.project_id),originId,stableKey:String(before.stable_key),by});}
  return this.origin((await this.db.sql`SELECT * FROM project_origins WHERE id=${originId}`)[0]!);
 }
 /** A project's channel groups with their channels, revoked ones included (owner). */
 async groups(ref:string):Promise<z.infer<typeof ProjectChannelGroupList>>{
  const project=await this.projectRow(ref),projectId=String(project.id);
  const groups=await this.db.sql`SELECT * FROM project_channel_groups WHERE project_id=${projectId} ORDER BY created_at,rowid LIMIT ${workspaceProjectLimits.groupMax}`;
  const origins=await this.db.sql`SELECT * FROM project_origins WHERE project_id=${projectId} ORDER BY authorized_at,rowid LIMIT ${workspaceProjectLimits.originMax}`;
  return ProjectChannelGroupList.parse({project:this.ref(project,await this.sessionRows(projectId)),
   groups:groups.map(group=>({id:group.id,projectId,name:group.name,origins:origins.filter(item=>String(item.group_id)===String(group.id)).map(item=>this.origin(item))}))});
 }
 /**
  * The conversation of a thread of an authorised channel (`threadId` '': the channel itself), found or started: one per
  * (origin, thread), for good. For a channel taken over from a project's old Discord link, the channel itself is the project's
  * orchestrator conversation, as it was (`orchestrator`: it is not among the project's listed conversations).
  */
 async openThread(address:OriginAddress,threadId:string,input:{title?:string|undefined;harness?:HarnessId|undefined;/** The connector's own reference of this place (native_sessions.external_ref), when it keeps one. */externalRef?:string|undefined}={}):Promise<{project:WorkspaceProjectRef;origin:ProjectOrigin;sessionId:string;created:boolean;orchestrator:boolean}>{
  const thread=threadId.trim();
  if(thread.length>80||/[\0-\x1f]/.test(thread))throw new AppError('invalid_input','스레드 ID가 올바르지 않습니다.',422);
  const origin=await this.originRow(address);
  if(!origin)throw new AppError('origin_not_authorized','이 채널은 프로젝트에 허용되어 있지 않습니다.',403);
  const project=await this.projectRow(String(origin.project_id)),projectId=String(project.id),originId=String(origin.id);
  const done=(sessionId:string,created:boolean,orchestrator:boolean)=>this.sessionRows(projectId).then(rows=>({project:this.ref(project,rows.filter(item=>this.visible(item,origin))),origin:this.origin(origin),sessionId,created,orchestrator}));
  if(!thread&&Number(origin.legacy)===1)return done(String(project.session_id),false,true);
  const result=await this.serial('thread\n'+originId+'\n'+thread,()=>this.db.tx(async sql=>{
   const now=this.stamp();
   const [same]=await sql`SELECT session_id FROM project_sessions WHERE origin_id=${originId} AND thread_id=${thread}`;
   if(same){
    await sql`UPDATE project_sessions SET last_used_at=${now},harness=coalesce(${input.harness??null},harness) WHERE session_id=${String(same.session_id)}`;
    return {sessionId:String(same.session_id),created:false,orchestrator:false};
   }
   if(project.state==='archived')throw new AppError('conflict','보관된 프로젝트에서는 새 대화를 시작할 수 없습니다.',409);
   // The conversation the connector already keeps for this place (its own reference) stays the one conversation, with its history.
   // Without one, the new conversation's reference carries the stable key, so no other connector or team can collide with it.
   const externalRef=(input.externalRef?.trim()||'origin:'+String(origin.stable_key)+(thread?'#'+thread:'')).slice(0,400);
   const [kept]=await sql`SELECT id,project_id,parent_session_id FROM native_sessions WHERE channel='discord' AND external_ref=${externalRef}`;
   if(kept){
    if(String(kept.id)===String(project.session_id))return {sessionId:String(kept.id),created:false,orchestrator:true};
    const [other]=await sql`SELECT project_id FROM project_sessions WHERE session_id=${String(kept.id)}`;
    if(kept.project_id||kept.parent_session_id||other)throw new AppError('conflict','이 자리의 대화는 이미 다른 프로젝트나 스레드의 대화입니다.',409);
    await sql`INSERT INTO project_sessions(session_id,project_id,origin_id,thread_id,harness,checkout,created_at,last_used_at) VALUES(${String(kept.id)},${projectId},${originId},${thread},${input.harness??null},'none',${now},${now})`;
    return {sessionId:String(kept.id),created:false,orchestrator:false};
   }
   const sessionId=randomUUID();
   await sql`INSERT INTO native_sessions(id,title,channel,external_ref,updated_at) VALUES(${sessionId},${(input.title??String(project.name)).slice(0,200)},'discord',${externalRef},${now})`;
   await sql`INSERT INTO project_sessions(session_id,project_id,origin_id,thread_id,harness,checkout,created_at,last_used_at) VALUES(${sessionId},${projectId},${originId},${thread},${input.harness??null},'none',${now},${now})`;
   return {sessionId,created:true,orchestrator:false};
  }));
  if(result.created)await this.audit('project.session_created',{projectId,sessionId:result.sessionId,originId,threadId:thread});
  return done(result.sessionId,result.created,result.orchestrator);
 }
}
