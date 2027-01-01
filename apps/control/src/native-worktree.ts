import {randomUUID} from 'node:crypto';
import {lstat,mkdir,open,readFile,readdir,readlink,realpath,rename,rm,rmdir,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {AppError} from '@agent-os/contracts';
import type {NativeRole,NativeWorktreeInfo} from '@agent-os/contracts/native-agent';
import {worktreePool,type StorageWorktreeRepo} from '@agent-os/contracts/storage-clean';
import {openProcessPaths} from '../../../scripts/agentos-cli/process-paths.ts';
import {copyGitIndex} from './git-index-copy.ts';
import {resolveNativePath,type NativeToolContext} from './native-agent-tools.ts';
import {dropRegistration,freeFolders,giveBack,makeFolder,poolOf,poolRoot,processAlive,tidyPool,type Held,type MadeFrom,type OpenPaths} from './native-worktree-folder.ts';
import {agentIdentity,dirtyPaths,exists,git,gitOk,midOperation,ownerIdentity,repoOf,run,shortstat,withRepoLock,type Result} from './native-worktree-git.ts';
import {pathInside as inside} from './path-inside.ts';

export {midOperation,repoOf,withRepoLock};

/**
 * Worktree isolation for spawn_agent children (`isolation:"worktree"`, or chosen automatically when two coding children – or a
 * child and its parent – work in one git repository).
 *
 * git: the child gets a worktree on the new branch agentos/<slug>-<run8> in <home>/worktrees/<repo>/<run8> at <base>; its files are
 * cloned or a free folder's (native-worktree-folder.ts), and equal to what `git worktree add` writes. The base is the main
 * working tree's HEAD, or – when the main tree has uncommitted changes – a snapshot commit of exactly what the parent sees (tracked
 * edits and untracked, not ignored files), built with a temporary index: `git add -A` into a copy of the index, `write-tree`,
 * `commit-tree -p HEAD`. Nothing in the main tree changes (not its index, not its files, no stash entry); only objects are added.
 * When the child ends, what it left uncommitted is committed on its branch, and commits plus a diff stat are recorded.
 * Merging a snapshot-based branch cherry-picks only the child's own commits (base..tip), so the parent's uncommitted work is never
 * committed behind its back; otherwise the branch is merged with --no-ff.
 * Then the folder is given back (`release`) as soon as nothing would be lost; diff and merge read the branch, and a resumed child
 * gets the folder again at the same path (`reopen`). A folder that has to stay says why (`held`) and is tried again by `sweep`,
 * which also undoes what a crash left half made. The worktree tool makes such folders for any branch (`open`, kind 'manual'): the
 * same rules, but nothing is committed for it and its branch is never deleted.
 *
 * copy (not a git repository): an APFS clone (`cp -c`, reflink on Linux) of the directory, with a sidecar git directory next to it
 * (`<run8>.git`, outside the copy) holding the copy's starting state as a baseline commit, so the child's changes come out as an
 * exact git diff (new, deleted and binary files included) and `merge` can apply them to the original with `git apply --check` first.
 *
 * node_modules: never cloned (24.5 s for this repo's 1.9 GB pnpm tree); a real node_modules directory is made in the worktree whose
 * entries link to the main checkout's (milliseconds). Workspace packages (relative links into the repository, like
 * `@agent-os/contracts -> ../../packages/contracts`) are recreated with the same relative target, so they point into the worktree's
 * own sources. Build caches (.vite, .vitest-cache…) are left out so they are not shared.
 *
 * Safety: the only commands that change the main working tree are the merge/cherry-pick of `merge` and its abort on conflict.
 * Create, merge and remove hold a lock per repository; a main tree in the middle of a merge, rebase, cherry-pick or revert is
 * refused. Worktree directories pass the file tools' path checks (scope and protected AgentOS state).
 */

export const worktreeLimits={staleDays:7,copyMaxEntries:100_000,patchBytes:48*1024,toolPatchBytes:60*1024,records:500,
 /** Folders kept per repository (busy and free together) unless the owner chose another number; busy ones are never limited. */
 pool:worktreePool.default,
 /** Unused free folders go after this many days; a worktree made with the tool counts as left behind this many hours after its conversation stopped. */
 freeDays:7,leftHours:24} as const;
export type WorktreeState='active'|'finished'|'merged'|'removed';
export interface WorktreeRecord {
 /** The child's first runId; a resumed child keeps its record (runIds lists every run). */
 id:string;runIds:string[];
 /** The child's sub-session and the conversation (main session) and run that started it. */
 sessionId:string;parentSessionId:string;parentRunId:string;role:NativeRole;title:string;
 mode:'git'|'copy';
 /** Main working tree (git: its top level) or the original directory (copy). */
 repo:string;
 /** git common dir (git) or the sidecar git dir (copy). */
 gitDir:string;
 dir:string;
 /** The child's working directory: the spawn cwd mapped into the worktree. */
 cwd:string;
 branch:string|null;base:string;
 /** Main tree HEAD when the worktree was made (git). */
 head:string|null;
 snapshot:boolean;
 nodeModules:string[];
 state:WorktreeState;
 createdAt:string;finishedAt:string|null;mergedAt:string|null;removedAt:string|null;
 commits:{sha:string;subject:string}[];
 stat:{files:number;insertions:number;deletions:number}|null;
 note?:string;
 // Added in 0.1.60. An older Control reads past these fields and keeps them when it writes the file.
 /** Counts this version's changes, so an older Control's copy of the file from before them is recognised. */
 rev?:number;
 /** Made with the worktree tool for a branch, not for a child agent: its branch is never deleted, nothing is committed for it. */
 kind?:'manual';
 /** Created for a timeline-forked conversation (never automatically merged or deleted). */
 timeline?:true;
 /** The process that is making it: a record that still says so after that process died is undone. */
 making?:number;
 /** Where the files came from. */
 made?:MadeFrom;
 /** The folder was given back; the branch has everything, and the folder is made again when the child goes on. */
 releasedAt?:string;
 /** Why the folder of ended work is still there. */
 held?:Held&{at:string};
}
export interface WorktreeScope {scope:NativeToolContext['scope'];root:string;protectedRoots:readonly string[]}

const short=(sha:string|null)=>sha?sha.slice(0,8):'';
const cut=(text:string,max:number)=>text.length>max?text.slice(0,max)+'\n[... '+(text.length-max)+' more characters ...]':text;
/** Branch-safe ASCII slug of a task title; "task" when nothing ASCII is left (a Korean title). */
export function branchSlug(title:string):string{
 const slug=title.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,28).replace(/-+$/,'');
 return slug||'task';
}
const dirName=(value:string)=>value.replace(/[^A-Za-z0-9._-]+/g,'-').replace(/^[-.]+/,'').slice(0,60)||'dir';

/** The web project's checkout (not a child-run worktree; the project's session keeps it). */
export async function ensureWorkspaceProjectWorktree({root,path,branch,base}:{root:string;path:string;branch:string;base:string}){
 const registered=async()=>(await gitOk(['worktree','list','--porcelain','-z'],root)).split('\0\0')
  .some(entry=>entry.split('\0').includes('worktree '+path)&&entry.split('\0').includes('branch refs/heads/'+branch));
 if(!await registered()){
  await mkdir(dirname(path),{recursive:true});
  try{await gitOk(['-c','core.hooksPath=/dev/null','worktree','add','-q','-b',branch,path,base],root);}
  catch(error){if(!await registered())throw error;}
 }
 return {path,branch};
}
// ---- node_modules ----
const cacheEntries=new Set(['.vite','.vite-temp','.vitest-cache','.cache','.turbo','.parcel-cache','.eslintcache']);
/** node_modules directories of a checkout (not inside another node_modules or .git), at most a few levels deep. */
async function findModules(root:string,maxDepth=4,budget={dirs:5000}):Promise<string[]>{
 const found:string[]=[];
 const walk=async(dir:string,depth:number)=>{
  if(depth>maxDepth||budget.dirs--<=0)return;
  const entries=await readdir(join(root,dir),{withFileTypes:true}).catch(()=>[]);
  for(const entry of entries){
   if(!entry.isDirectory())continue;
   const rel=dir?join(dir,entry.name):entry.name;
   if(entry.name==='node_modules'){found.push(rel);continue;}
   if(entry.name==='.git'||entry.name.startsWith('.'))continue;
   await walk(rel,depth+1);
  }
 };
 await walk('',0);
 return found;
}
async function linkEntry(from:string,to:string,checkout:string,modules:string){
 const info=await lstat(from);
 if(info.isSymbolicLink()){
  const target=await readlink(from);
  // A workspace package: the same relative link, which now points into the worktree's own sources.
  if(!isAbsolute(target)){const resolved=resolve(dirname(from),target);if(inside(checkout,resolved)&&!inside(modules,resolved)){await symlink(target,to);return;}}
 }
 await symlink(from,to);
}
async function linkModules(source:string,target:string,modules:string){
 const from=join(source,modules),to=join(target,modules);
 for(const entry of await readdir(from,{withFileTypes:true})){
  if(cacheEntries.has(entry.name))continue;
  const item=join(from,entry.name),out=join(to,entry.name);
  if(entry.isDirectory()&&entry.name.startsWith('@')){
   await mkdir(out,{recursive:true});
   for(const sub of await readdir(item))await linkEntry(join(item,sub),join(out,sub),source,from);
   continue;
  }
  await linkEntry(item,out,source,from);
 }
}
/**
 * Makes the checkout's node_modules usable in the worktree (see the header). In a git worktree only where git ignores node_modules,
 * so the links never become part of the child's commits. Returns the directories linked.
 */
async function prepareModules(source:string,target:string,ignoredBy:((rel:string)=>Promise<boolean>)|null):Promise<string[]>{
 const linked:string[]=[];
 for(const rel of await findModules(source)){
  const to=join(target,rel);
  if(!(await exists(dirname(to)))||await exists(to))continue;
  await mkdir(to);
  if(ignoredBy&&!(await ignoredBy(rel))){await rmdir(to).catch(()=>undefined);continue;}
  try{await linkModules(source,target,rel);linked.push(rel);}
  catch{await rm(to,{recursive:true,force:true}).catch(()=>undefined);}
 }
 return linked;
}

// ---- copy fallback ----
/** Omit regenerable dependency trees before cloning, including in nested projects. */
async function copyPlan(root:string,limit:number){
 let count=0;const omit=new Set<string>(),split=new Set<string>();
 const walk=async(dir:string):Promise<boolean>=>{
  let changed=false;
  for(const entry of await readdir(dir,{withFileTypes:true}).catch(()=>[])){
   if(++count>limit)break;
   const path=join(dir,entry.name);
   if(entry.name==='node_modules'||entry.isDirectory()&&entry.name==='.venv'&&(await lstat(join(path,'pyvenv.cfg')).catch(()=>null))?.isFile()){
    omit.add(path);changed=true;
   }else if(entry.isDirectory()&&await walk(path))changed=true;
  }
  if(changed)split.add(dir);
  return changed;
 };
 await walk(root);
 return {count,omit,split};
}
async function clonePlanned(source:string,target:string,plan:Awaited<ReturnType<typeof copyPlan>>){
 for(const name of await readdir(source)){
  const from=join(source,name),to=join(target,name);
  if(plan.omit.has(from))continue;
  if(plan.split.has(from)){
   const info=await lstat(from);if(!info.isDirectory())throw new Error('Copy source changed');
   await mkdir(to,{mode:info.mode&0o777});await clonePlanned(from,to,plan);
  }else await cloneInto(from,target);
 }
}
/** APFS clonefile on macOS (`cp -c`), reflink where supported elsewhere; a plain copy when cloning is not possible on this volume. */
async function cloneInto(from:string,toDir:string){
 const attempts=process.platform==='darwin'?[['-c','-R'],['-R']]:[['-R','--reflink=auto'],['-R']];
 let last:Result|undefined;
 for(const flags of attempts){
  last=await run('cp',[...flags,from,toDir+'/'],{cwd:toDir});
  if(last.code===0)return;
  await rm(join(toDir,basename(from)),{recursive:true,force:true}).catch(()=>undefined);
 }
 throw new AppError('worktree_failed','복사에 실패했습니다: '+(last?.stderr??'').trim().slice(0,300),409);
}

// ---- registry ----
const lockStaleMs=30_000,lockWaitMs=5_000;
/**
 * The worktree records, a JSON file next to the native agent's sessions; writes are serialised and atomic. During an update two
 * Controls use the file: it is read again whenever it changed, and changes take turns through a lock file. A version before 0.1.60
 * reads it once and later writes its own copy over it, so what this process knows to be newer (`rev`) is put back.
 */
class Registry {
 private records:WorktreeRecord[]=[];
 private version='';
 /** Records this process wrote and nobody removed. */
 private readonly own=new Set<string>();
 private chain:Promise<unknown>=Promise.resolve();
 constructor(private readonly file:string){}
 private async versionNow(){const info=await stat(this.file,{bigint:true}).catch(()=>null);return info?[info.ino,info.mtimeNs,info.size].join(':'):'';}
 private async load():Promise<WorktreeRecord[]>{
  const version=await this.versionNow();
  if(version===this.version)return this.records;
  let stored:WorktreeRecord[]=[];
  if(version){
   const text=await readFile(this.file,'utf8');
   try{const parsed=JSON.parse(text) as unknown;if(!Array.isArray(parsed))throw new Error('not a list');stored=parsed as WorktreeRecord[];}
   // Kept aside, never just written over: which folders hold work would be forgotten with it.
   catch{await writeFile(this.file+'.unreadable-'+Date.now(),text,{mode:0o600});stored=this.records;}
  }
  const known=new Map(this.records.map(record=>[record.id,record])),present=new Set(stored.map(record=>record.id));
  this.records=[...stored.map(record=>{const mine=known.get(record.id);return mine&&(mine.rev??0)>(record.rev??0)?mine:record;}),...this.records.filter(record=>this.own.has(record.id)&&!present.has(record.id))];
  this.version=version;
  return this.records;
 }
 async all():Promise<WorktreeRecord[]>{
  const next=this.chain.catch(()=>undefined).then(async()=>(await this.load()).map(record=>structuredClone(record)));
  this.chain=next.catch(()=>undefined);
  return next;
 }
 private async locked<T>(work:()=>Promise<T>):Promise<T>{
  const lock=this.file+'.lock',token=[process.pid,randomUUID()].join(':'),until=Date.now()+lockWaitMs,read=()=>readFile(lock,'utf8').catch(()=>'');
  let held=false;
  while(!held&&Date.now()<until){
   held=await writeFile(lock,token,{flag:'wx',mode:0o600}).then(()=>true,()=>false);
   if(held)break;
   const [text,info]=await Promise.all([read(),stat(lock).catch(()=>null)]);
   if(info&&(Date.now()-info.mtimeMs>lockStaleMs||text&&!processAlive(Number(text.split(':')[0]))))await rm(lock,{force:true});
   else await delay(20);
  }
  // Recording is never given up for the lock: a lost turn costs less than a folder nobody knows.
  try{return await work();}
  finally{if(held&&await read()===token)await rm(lock,{force:true});}
 }
 /** `change` alters the records in place; `touched` is the id it is about, whose `rev` counts up. */
 update<T>(touched:string,change:(records:WorktreeRecord[])=>T):Promise<T>{
  const next=this.chain.catch(()=>undefined).then(async()=>{
   await mkdir(dirname(this.file),{recursive:true,mode:0o700});
   return this.locked(async()=>{
    const records=await this.load(),result=change(records),record=records.find(item=>item.id===touched);
    if(record){record.rev=(record.rev??0)+1;this.own.add(touched);}else this.own.delete(touched);
    // Removed records go first when the file grows past its bound, then those whose folder is gone.
    while(records.length>worktreeLimits.records){
     const removed=records.findIndex(item=>item.state==='removed'),at=removed>=0?removed:Math.max(0,records.findIndex(item=>item.releasedAt));
     this.own.delete(records[at]!.id);records.splice(at,1);
    }
    const temporary=this.file+'.'+randomUUID()+'.tmp',handle=await open(temporary,'wx',0o600);
    try{await handle.writeFile(JSON.stringify(records,null,1));await handle.sync();}finally{await handle.close();}
    try{await rename(temporary,this.file);}catch(error){await unlink(temporary).catch(()=>undefined);throw error;}
    this.version=await this.versionNow();
    return result;
   });
  });
  this.chain=next.catch(()=>undefined);
  return next;
 }
}

export interface WorktreeCreate {
 runId:string;sessionId:string;parentSessionId:string;parentRunId:string;role:NativeRole;title:string;
 /** The directory the child was asked to work in. */
 cwd:string;
 context:WorktreeScope;
}
/** A worktree for a branch, asked for with the worktree tool. */
export interface WorktreeOpen {
 parentSessionId:string;parentRunId:string;role:NativeRole;
 /** Any folder of the repository. */
 cwd:string;
 /** Checked out when it exists, else made at `base` (default: the commit `cwd` is on). */
 branch:string;base?:string;
 context:WorktreeScope;
}
export type TimelineGitTarget={repo:string;gitDir:string;sha:string};
const localGit={GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_NO_REPLACE_OBJECTS:'1'};
const exactGit=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','submodule.recurse=false','-c','core.sparseCheckout=false','-c','checkout.workers=1'];
const exactCommit=async(cwd:string,sha:string)=>/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha)&&
 (await git([...exactGit,'rev-parse','--verify','-q','--end-of-options',sha+'^{commit}'],cwd,localGit)).stdout.trim()===sha;

export interface WorktreeOptions {
 home:string;file?:string;
 /** Folders per repository, the owner's setting. */
 limit?:()=>Promise<number>;
 openPaths?:OpenPaths;
 /** False: make folders without copy-on-write (tests of file systems that have none). */
 clone?:boolean;
}
export interface WorktreeSweep {
 /** How long ago the work of a record ended; null while it runs, may start again by itself, or is unknown. */
 idle:(record:WorktreeRecord)=>Promise<number|null>;
 /** Disk space is short: free folders go too. */
 low?:boolean;
 before?:(record:WorktreeRecord)=>Promise<void>;
 observe?:(record:WorktreeRecord)=>Promise<void>;
}
/** Keeps a record's commits whatever happens to its branch. */
const pin=(record:Pick<WorktreeRecord,'id'>)=>'refs/agentos/saved/'+record.id;
const HOUR=3_600_000;

export class NativeWorktrees {
 private readonly registry:Registry;
 /** Records this process is making right now. */
 private readonly making=new Set<string>();
 constructor(private readonly options:WorktreeOptions){this.registry=new Registry(options.file??join(options.home,'native-agent','worktrees.json'));}

 /** Where worktrees live: under the AgentOS home, or inside the workspace for a workspace-scoped agent (the only place it may reach). */
 private async rootFor(context:WorktreeScope):Promise<string>{
  const wanted=context.scope==='host'?join(this.options.home,'worktrees'):join(context.root,'.agentos-worktrees');
  try{return await resolveNativePath(context,wanted);}
  catch(error){throw new AppError('forbidden','워크트리를 만들 수 있는 곳이 없습니다: '+wanted+' ('+(error instanceof Error?error.message:String(error))+')',403);}
 }
 /** The same checks the file tools apply, on a directory that must stay where it was computed (no symlink detours). */
 private async checked(context:WorktreeScope,path:string,what:string):Promise<string>{
  const canonical=await resolveNativePath(context,path).catch((error:unknown)=>{
   throw new AppError('forbidden',what+' 경로를 쓸 수 없습니다: '+(error instanceof Error?error.message:String(error))+(context.scope==='workspace'?' 작업 공간으로 제한된 에이전트는 작업 공간 안에서만 워크트리를 만들 수 있습니다.':''),403);
  });
  return canonical;
 }

 /** The git repository a directory belongs to (for the automatic rule), or null. Path-checked like a file tool path. */
 async repository(context:WorktreeScope,cwd:string){
  const dir=await resolveNativePath(context,cwd);
  if(!(await stat(dir).catch(()=>undefined))?.isDirectory())return null;
  return repoOf(dir);
 }

 async create(input:WorktreeCreate):Promise<WorktreeRecord>{
  const {context}=input;
  const cwd=await this.checked(context,input.cwd,'작업 디렉터리');
  if(!(await stat(cwd).catch(()=>undefined))?.isDirectory())throw new AppError('invalid_input','작업 디렉터리가 없습니다: '+cwd,422);
  const root=await this.rootFor(context),repo=await repoOf(cwd),id8=input.runId.slice(0,8);
  if(repo)return this.createGit(input,cwd,root,repo,id8);
  const record=await this.createCopy(input,cwd,root,id8);
  await this.registry.update(record.id,records=>{records.push(record);});
  return structuredClone(record);
 }
 private readonly openPaths:OpenPaths=()=>(this.options.openPaths??openProcessPaths)();
 /** Folders per repository (the owner's setting, else the default). */
 async limit():Promise<number>{return await this.options.limit?.().catch(()=>worktreeLimits.pool)??worktreeLimits.pool;}
 private poolFor(record:Pick<WorktreeRecord,'dir'|'gitDir'>){return poolOf(dirname(dirname(record.dir)),record.gitDir);}
 private folder(record:WorktreeRecord,source:string,branch:string,base:string|null){
  return makeFolder({dir:record.dir,source,commonDir:record.gitDir,branch,base,pool:this.poolFor(record),openPaths:this.openPaths,...this.options.clone===false?{clone:false}:{}});
 }
 /**
  * Makes the folder of a new record. The record is written first, so a crash on the way leaves something the next sweep can undo;
  * the caller holds the repository's lock.
  */
 private async build(record:WorktreeRecord,source:string,existingBranch=false):Promise<WorktreeRecord>{
  this.making.add(record.id);
  try{
   await this.registry.update(record.id,records=>{records.push({...record,making:process.pid});});
   try{
    const made=await this.folder(record,source,record.branch!,existingBranch?null:record.base),nodeModules=await this.furnish(record,source);
    return (await this.save(record.id,current=>{delete current.making;current.made=made;current.nodeModules=nodeModules;}))!;
   }catch(error){
    await this.undo(record).catch(()=>undefined);
    throw error;
   }
  }finally{this.making.delete(record.id);}
 }
 /** The working directory and the links to installed packages. */
 private async furnish(record:WorktreeRecord,source:string):Promise<string[]>{
  await mkdir(record.cwd,{recursive:true});
  return prepareModules(source,record.dir,async rel=>(await git(['check-ignore','-q',rel],record.dir)).code===0).catch(()=>[]);
 }
 /** Takes back a worktree nobody has worked in: the folder, a branch without commits of its own, the record. */
 private async undo(record:WorktreeRecord){
  await git(['worktree','remove','--force','--force',record.dir],record.gitDir);
  await rm(record.dir,{recursive:true,force:true});await dropRegistration(record.gitDir,record.dir);
  const tip=(await git(['rev-parse','--verify','-q','refs/heads/'+record.branch],record.gitDir)).stdout.trim();
  if(record.kind!=='manual'&&record.branch?.startsWith('agentos/')&&tip===record.base)await git(['branch','-D',record.branch],record.gitDir);
  await this.registry.update(record.id,records=>{const at=records.findIndex(item=>item.id===record.id);if(at>=0)records.splice(at,1);});
 }

 private async createGit(input:WorktreeCreate,cwd:string,root:string,repo:{top:string;gitDir:string;commonDir:string},id8:string):Promise<WorktreeRecord>{
  const dir=await this.checked(input.context,join(root,dirName(basename(repo.top)),id8),'워크트리');
  if(inside(repo.top,dir))throw new AppError('forbidden','워크트리 폴더('+dir+')가 저장소 안에 생깁니다. 저장소 밖에 둘 수 없으면 isolation:"none"으로 시작하세요.',403);
  if(inside(dir,repo.top))throw new AppError('forbidden','저장소가 워크트리 폴더 안에 있습니다: '+repo.top,403);
  return withRepoLock(repo.commonDir,async()=>{
   const busy=await midOperation(repo.gitDir);
   if(busy)throw new AppError('conflict','저장소('+repo.top+')가 '+busy+' 도중입니다. 끝내거나 중단한 뒤 다시 시도하세요.',409);
   if(await exists(dir))throw new AppError('conflict','워크트리 폴더가 이미 있습니다: '+dir,409);
   const head=(await git(['rev-parse','--verify','-q','HEAD^{commit}'],repo.top)).stdout.trim();
   if(!head)throw new AppError('invalid_input','저장소('+repo.top+')에 아직 커밋이 없어 워크트리를 만들 수 없습니다. isolation:"none"으로 시작하세요.',422);
   const {base,snapshot}=await this.baseOf(repo,head,input.title);
   let branch='agentos/'+branchSlug(input.title)+'-'+id8;
   for(let n=2;(await git(['rev-parse','--verify','-q','refs/heads/'+branch],repo.top)).code===0;n++)branch='agentos/'+branchSlug(input.title)+'-'+id8+'-'+n;
   await mkdir(dirname(dir),{recursive:true});
   const real=join(await realpath(dirname(dir)),basename(dir)),now=new Date().toISOString();
   return this.build({id:input.runId,runIds:[input.runId],sessionId:input.sessionId,parentSessionId:input.parentSessionId,parentRunId:input.parentRunId,role:input.role,title:input.title,mode:'git',repo:repo.top,gitDir:repo.commonDir,dir:real,cwd:join(real,relative(repo.top,cwd)),branch,base,head,snapshot,nodeModules:[],state:'active',createdAt:now,finishedAt:null,mergedAt:null,removedAt:null,commits:[],stat:null},repo.top);
  });
 }
 /**
  * The worktree tool's `create`: a folder for a branch, kept for the conversation. The same branch again gives the same folder (made
  * again when it was given back).
  */
 async open(input:WorktreeOpen):Promise<{record:WorktreeRecord;known:boolean}>{
  const cwd=await this.checked(input.context,input.cwd,'작업 디렉터리'),repo=await stat(cwd).then(info=>info.isDirectory()?repoOf(cwd):null,()=>null);
  if(!repo)throw new AppError('invalid_input','git 저장소가 아닙니다: '+cwd,422);
  const named=await git(['check-ref-format','--branch',input.branch],repo.top);
  if(named.code!==0||named.stdout.trim()!==input.branch)throw new AppError('invalid_input','브랜치 이름으로 쓸 수 없습니다: '+input.branch,422);
  const root=await this.rootFor(input.context);
  return withRepoLock(repo.commonDir,async()=>{
   const mine=(await this.registry.all()).findLast(record=>record.kind==='manual'&&record.parentSessionId===input.parentSessionId&&record.gitDir===repo.commonDir&&record.branch===input.branch&&record.state!=='removed'&&!record.making);
   if(mine)return {record:await this.revive(mine),known:true};
   const listed=(await gitOk(['worktree','list','--porcelain','-z'],repo.top)).split('\0\0').map(entry=>entry.split('\0').filter(Boolean));
   const pathOf=(entry:string[]|undefined)=>entry?.[0]?.slice('worktree '.length);
   // Another worktree's folder may be gone tomorrow: the record names the repository's own checkout.
   const main=listed[0]?.includes('bare')?repo.top:pathOf(listed[0])??repo.top,id=randomUUID();
   const dir=await this.checked(input.context,join(root,dirName(basename(main)),id.slice(0,8)),'워크트리');
   if(inside(repo.top,dir)||inside(main,dir))throw new AppError('forbidden','워크트리 폴더('+dir+')가 저장소 안에 생깁니다.',403);
   const taken=listed.find(entry=>entry.includes('branch refs/heads/'+input.branch));
   if(taken)throw new AppError('conflict','브랜치 '+input.branch+'은(는) 이미 다른 폴더에서 열려 있습니다: '+pathOf(taken),409);
   const commit=async(name:string)=>(await git(['rev-parse','--verify','-q','--end-of-options',name+'^{commit}'],repo.top)).stdout.trim();
   const old=await commit('refs/heads/'+input.branch),base=old||await commit(input.base??'HEAD');
   if(!base)throw new AppError('invalid_input','기준 커밋을 찾을 수 없습니다: '+(input.base??'HEAD'),422);
   await mkdir(dirname(dir),{recursive:true});
   const real=join(await realpath(dirname(dir)),basename(dir)),now=new Date().toISOString();
   const record=await this.build({id,runIds:[id],sessionId:randomUUID(),parentSessionId:input.parentSessionId,parentRunId:input.parentRunId,role:input.role,title:input.branch,kind:'manual',mode:'git',repo:main,gitDir:repo.commonDir,dir:real,cwd:real,branch:input.branch,base,head:base,snapshot:false,nodeModules:[],state:'active',createdAt:now,finishedAt:null,mergedAt:null,removedAt:null,commits:[],stat:null},repo.top,!!old);
   return {record,known:false};
  });
 }
 /** Path and objects must both be local, and belong to the registry's original repository. */
 async timelineTarget(context:WorktreeScope,repoPath:string,sha:string,commonDir?:string):Promise<TimelineGitTarget|null>{
  const repo=await this.repository(context,repoPath).catch(()=>null);
  // repoOf answers with real paths: compare the real place, or a repository reached through a symlink (macOS /var) is not found.
  if(!repo||repo.top!==await realpath(repoPath).catch(()=>null)||commonDir&&repo.commonDir!==commonDir||!await exactCommit(repo.top,sha))return null;
  return {repo:repo.top,gitDir:repo.commonDir,sha};
 }

 /** A clean, new history branch: never a snapshot, never reuse an existing branch, never run checkout hooks/filters. */
 async openTimeline(context:WorktreeScope,target:TimelineGitTarget,parentSessionId:string){
  const root=await this.rootFor(context);
  return withRepoLock(target.gitDir,async()=>{
   if(!await this.timelineTarget(context,target.repo,target.sha,target.gitDir))throw new AppError('invalid_point','기준 커밋 또는 저장소가 변경되었습니다.',409);
   if(await midOperation(target.gitDir))throw new AppError('conflict','저장소에서 다른 Git 작업이 진행 중입니다.',409);
   const id=randomUUID(),branch='agentos/timeline-'+id,dir=await this.checked(context,join(root,dirName(basename(target.repo)),id),'워크트리');
   if(inside(target.repo,dir)||inside(dir,target.repo)||await exists(dir))throw new AppError('conflict','새 워크트리 경로를 사용할 수 없습니다.',409);
   const now=new Date().toISOString();
   await mkdir(dirname(dir),{recursive:true});
   const record:WorktreeRecord={id,runIds:[id],sessionId:id,parentSessionId,parentRunId:id,role:'main',title:branch,kind:'manual',timeline:true,mode:'git',
    repo:target.repo,gitDir:target.gitDir,dir,cwd:dir,branch,base:target.sha,head:target.sha,snapshot:false,nodeModules:[],state:'active',createdAt:now,
    finishedAt:null,mergedAt:null,removedAt:null,commits:[],stat:null};
   this.making.add(id);
   try{
    await this.registry.update(id,records=>{records.push({...record,making:process.pid});});
    try{
     await gitOk([...exactGit,'worktree','add','--quiet','--no-checkout','--no-track','-b',branch,'--',dir,target.sha],target.repo,localGit);
     await this.timelineCwd(context,record); // Never populate another checkout, even with an unusual core.worktree setting.
     // Read the effective configuration of the NEW tree (conditional includes may differ by gitdir).
     const config=await git([...exactGit,'config','--includes','-z','--name-only','--get-regexp','^filter\\..*\\.(clean|smudge|process|required)$'],dir,localGit);
     const keys=config.stdout.split('\0').filter(Boolean);
     if(![0,1].includes(config.code)||keys.some(key=>!/^filter\.[A-Za-z0-9_.-]+\.(clean|smudge|process|required)$/.test(key)))
      throw new AppError('worktree_failed','Git 필터를 안전하게 비활성화할 수 없습니다.',409);
     const flags=keys.flatMap(key=>['-c',key+'='+(key.endsWith('.required')?'false':'')]);
     await gitOk([...exactGit,...flags,'read-tree','-m','-u',target.sha],dir,localGit);
     await this.save(id,current=>{delete current.making;current.made='checkout';});
    }catch(error){await this.undo(record).catch(()=>undefined);throw error;}
   }finally{this.making.delete(id);}
   return {branch,path:dir,sha:target.sha};
  });
 }

 async timelineForConversation(sessionId:string):Promise<WorktreeRecord|null>{
  return (await this.registry.all()).find(record=>record.timeline&&record.parentSessionId===sessionId)??null;
 }

 async timelineCwd(context:WorktreeScope,record:WorktreeRecord){
  const repo=await this.repository(context,record.dir).catch(()=>null);
  if(!repo||repo.top!==record.dir||repo.commonDir!==record.gitDir||(await git([...exactGit,'symbolic-ref','-q','HEAD'],repo.top,localGit)).stdout.trim()!=='refs/heads/'+record.branch)
   throw new AppError('invalid_point','타임라인 작업트리가 없거나 선택한 브랜치가 아닙니다. 원본 폴더에서 대신 실행하지 않습니다.',409);
  return repo.top;
 }

 /** Makes a record active, and its folder again at the same path when it was given back. The caller holds the repository's lock. */
 private async revive(record:WorktreeRecord,runId?:string):Promise<WorktreeRecord>{
  if(record.making)await this.clearHalfMade(record);
  let branch=record.branch!,nodeModules=record.nodeModules,made=record.made;
  if(!await exists(record.dir)){
   this.making.add(record.id);
   await this.save(record.id,current=>{current.making=process.pid;current.releasedAt??=new Date().toISOString();});
   const source=await exists(record.repo)?record.repo:record.gitDir,ref=await this.tipOf(record);
   if(!ref)throw new AppError('worktree_failed','브랜치 '+branch+'이(가) 사라져 워크트리를 다시 만들 수 없습니다.',409);
   const tip=(await gitOk(['rev-parse',ref+'^{commit}'],source)).trim();
   await dropRegistration(record.gitDir,record.dir);
   const elsewhere=(await gitOk(['worktree','list','--porcelain','-z'],source)).split('\0').includes('branch refs/heads/'+branch);
   // The branch is checked out somewhere else, or gone: the work goes on where it ended, on a new branch.
   if(elsewhere)for(let n=2;branch===record.branch||(await git(['rev-parse','--verify','-q','refs/heads/'+branch],source)).code===0;n++)branch=record.branch+'-'+n;
   try{made=await this.folder(record,source,branch,elsewhere||ref===pin(record)?tip:null);nodeModules=await this.furnish(record,source);}
   catch(error){await this.clearHalfMade(record).catch(()=>undefined);throw error;}
   finally{this.making.delete(record.id);}
  }
  const merged=record.state==='merged'?(await gitOk(['rev-parse','HEAD'],record.dir)).trim():null;
  return (await this.save(record.id,current=>{
   current.state='active';current.branch=branch;current.nodeModules=nodeModules;if(made)current.made=made;delete current.releasedAt;delete current.held;delete current.making;
   if(runId&&!current.runIds.includes(runId))current.runIds.push(runId);
   // What was merged is not merged twice: the next merge takes what comes after it.
   if(merged){current.base=merged;current.mergedAt=null;}
  }))!;
 }
 /** Removes a folder that was being made again when something stopped it: nobody has worked in it, and the branch has everything. */
 private async clearHalfMade(record:WorktreeRecord){
  await git(['worktree','remove','--force','--force',record.dir],record.gitDir);
  await rm(record.dir,{recursive:true,force:true});await dropRegistration(record.gitDir,record.dir);
  await this.save(record.id,current=>{delete current.making;});
 }
 /** The ref that has a git record's work when its folder is gone: its branch, else the commit kept as the folder went. */
 private async tipOf(record:WorktreeRecord):Promise<string|null>{
  for(const ref of ['refs/heads/'+record.branch,pin(record)])if((await git(['rev-parse','--verify','-q',ref+'^{commit}'],record.gitDir)).code===0)return ref;
  return null;
 }
 /** HEAD, or a snapshot commit of the main tree's uncommitted state made with a temporary index (see the header). */
 private async baseOf(repo:{top:string;gitDir:string},head:string,title:string):Promise<{base:string;snapshot:boolean}>{
  if(!(await dirtyPaths(repo.top)).length)return {base:head,snapshot:false};
  const index=join(tmpdir(),'agentos-index-'+randomUUID());
  try{
   const real=(await gitOk(['rev-parse','--git-path','index'],repo.top)).trim();
   await copyGitIndex(resolve(repo.top,real),index).catch(()=>undefined);
   const env={GIT_INDEX_FILE:index};
   await gitOk(['add','-A','--','.'],repo.top,env);
   const tree=(await gitOk(['write-tree'],repo.top,env)).trim(),headTree=(await gitOk(['rev-parse','HEAD^{tree}'],repo.top)).trim();
   if(tree===headTree)return {base:head,snapshot:false};
   const base=(await gitOk(['commit-tree',tree,'-p',head,'-m','AgentOS snapshot: uncommitted changes of the main working tree\n\nThe base of a sub-agent worktree for "'+title.slice(0,100)+'". Not part of any branch of the main tree.'],repo.top,agentIdentity)).trim();
   return {base,snapshot:true};
  }finally{await rm(index,{force:true});await rm(index+'.lock',{force:true});}
 }

 private async createCopy(input:WorktreeCreate,cwd:string,root:string,id8:string):Promise<WorktreeRecord>{
  if(cwd===homedir()||cwd===dirname(cwd))throw new AppError('invalid_input','홈 폴더나 루트 전체는 복사해서 격리할 수 없습니다. 프로젝트 폴더를 cwd로 주세요.',422);
  const dir=await this.checked(input.context,join(root,dirName(basename(cwd)),id8),'복사본');
  if(inside(cwd,dir)||inside(dir,cwd))throw new AppError('forbidden','복사본 폴더('+dir+')가 원본('+cwd+') 안에 생깁니다. isolation:"none"으로 시작하세요.',403);
  const plan=await copyPlan(cwd,worktreeLimits.copyMaxEntries);
  if(plan.count>worktreeLimits.copyMaxEntries)throw new AppError('invalid_input','git 저장소가 아닌 폴더를 복사해 격리하려 했지만 항목이 '+worktreeLimits.copyMaxEntries+'개를 넘습니다: '+cwd+'. 더 작은 폴더를 주거나 isolation:"none"으로 시작하세요.',422);
  const sidecar=dir+'.git';
  return withRepoLock(cwd,async()=>{
   if(await exists(dir))throw new AppError('conflict','복사본 폴더가 이미 있습니다: '+dir,409);
   await mkdir(dir,{recursive:true});
   try{
    await clonePlanned(cwd,dir,plan);
    const real=await realpath(dir);
    const nodeModules=await prepareModules(cwd,real,null).catch(()=>[]);
    // The baseline: the copy as it starts, in a git dir outside it, so the child's changes are an exact diff.
    const env={GIT_DIR:sidecar,GIT_WORK_TREE:real};
    await gitOk(['init','-q'],real,env);
    await mkdir(join(sidecar,'info'),{recursive:true});
    await writeFile(join(sidecar,'info','exclude'),'node_modules\n.DS_Store\n');
    await gitOk(['add','-A','--','.'],real,env);
    await gitOk(['-c','commit.gpgsign=false','commit','-q','--no-verify','--allow-empty','-m','AgentOS copy baseline of '+cwd],real,{...env,...agentIdentity});
    const base=(await gitOk(['rev-parse','HEAD'],real,env)).trim(),now=new Date().toISOString();
    return {id:input.runId,runIds:[input.runId],sessionId:input.sessionId,parentSessionId:input.parentSessionId,parentRunId:input.parentRunId,role:input.role,title:input.title,mode:'copy' as const,repo:cwd,gitDir:sidecar,dir:real,cwd:real,branch:null,base,head:null,snapshot:false,nodeModules,state:'active' as const,createdAt:now,finishedAt:null,mergedAt:null,removedAt:null,commits:[],stat:null};
   }catch(error){await rm(dir,{recursive:true,force:true}).catch(()=>undefined);await rm(sidecar,{recursive:true,force:true}).catch(()=>undefined);throw error;}
  });
 }

 /** Commands for the worktree's own history: the worktree itself (git) or the copy with its sidecar git dir. */
 private where(record:WorktreeRecord):{cwd:string;env:Record<string,string>|undefined}{
  return record.mode==='git'?{cwd:record.dir,env:undefined}:{cwd:record.dir,env:{GIT_DIR:record.gitDir,GIT_WORK_TREE:record.dir}};
 }
 /** The same for reading its commits, which outlive the folder of a git worktree. */
 private async history(record:WorktreeRecord):Promise<{cwd:string;env:Record<string,string>|undefined;tip:string}>{
  const here=record.mode==='copy'||await exists(record.dir),tip=here?'HEAD':await this.tipOf(record);
  if(!tip)throw new AppError('not_found','워크트리 폴더와 브랜치('+record.branch+')가 모두 없습니다.',404);
  return here?{...this.where(record),tip}:{cwd:record.gitDir,env:undefined,tip};
 }
 private lockKey(record:WorktreeRecord){return record.mode==='git'?record.gitDir:record.repo;}

 /**
  * The child ended (any state): what it left uncommitted is committed on its branch (so nothing is lost and the diff is complete),
  * and its commits and diff stat are recorded. Never throws: a worktree that cannot be read is recorded with a note.
  */
 async finish(id:string,state:string):Promise<WorktreeRecord|null>{
  const record=await this.get(id);
  if(!record||record.state==='removed')return record;
  let note:string|undefined;
  try{
   await withRepoLock(this.lockKey(record),async()=>{
    const {cwd,env}=this.where(record);
    if(record.kind==='manual'||!await exists(cwd))return;
    // A folder that lost its git data would commit into whatever repository is around it.
    if(record.mode==='git'&&(await repoOf(cwd))?.top!==cwd)throw new AppError('worktree_failed','연결된 git 워크트리가 아닙니다.',409);
    if((await dirtyPaths(cwd,env)).length){
     await gitOk(['add','-A','--','.'],cwd,env);
     await gitOk(['-c','commit.gpgsign=false','commit','-q','--no-verify','-m','AgentOS sub-agent: '+record.title.slice(0,100)+'\n\nChanges the sub-agent left uncommitted when its run ended ('+state+', run '+record.runIds.at(-1)+').'],cwd,{...env,...agentIdentity});
    }
   });
  }catch(error){note='종료 시 커밋하지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,300);}
  const facts=await this.facts(record).catch(()=>null);
  return this.save(id,current=>{current.state=current.state==='merged'?'merged':'finished';current.finishedAt=new Date().toISOString();if(facts){current.commits=facts.commits;current.stat=facts.stat;}if(note)current.note=note;else delete current.note;});
 }
 /** Commits since the base and the diff stat of the worktree's history. */
 private async facts(record:WorktreeRecord){
  const {cwd,env,tip}=await this.history(record);
  const log=await gitOk(['log','--format=%H%x09%s','-n','50',record.base+'..'+tip],cwd,env);
  const commits=log.split('\n').filter(Boolean).map(line=>{const [sha,...subject]=line.split('\t');return {sha:sha!,subject:subject.join('\t').slice(0,200)};});
  const stat=shortstat(await gitOk(['diff','--shortstat',record.base,tip],cwd,env));
  return {commits,stat};
 }
 /** A resumed child works on in its worktree again; the folder is made again when it was given back. */
 async reopen(sessionId:string,runId:string):Promise<WorktreeRecord|null>{
  const record=(await this.registry.all()).findLast(item=>item.sessionId===sessionId&&item.kind!=='manual'&&item.state!=='removed');
  if(!record)return null;
  if(record.mode==='git')return withRepoLock(this.lockKey(record),async()=>this.revive(await this.get(record.id)??record,runId));
  if(record.state==='merged'||!await exists(record.dir))return null;
  return this.save(record.id,current=>{current.state='active';if(!current.runIds.includes(runId))current.runIds.push(runId);});
 }
 /**
  * Gives the folder of ended work back (native-worktree-folder.ts): the branch and its commits stay. When something would be lost,
  * is in use or cannot be told, the folder stays and the record says why. Never throws.
  */
 async release(id:string,before?:(record:WorktreeRecord)=>Promise<void>):Promise<WorktreeRecord|null>{
  const ended=(record:WorktreeRecord|null)=>record?.mode==='git'&&!!record.branch&&(record.state==='finished'||record.state==='merged');
  const record=await this.get(id);
  if(!record||!ended(record))return record;
  return withRepoLock(this.lockKey(record),async()=>{
   const now=await this.get(id),at=new Date().toISOString();
   if(!now||!ended(now))return now;
   if(!await exists(now.dir))return now.releasedAt?now:this.save(id,current=>{current.releasedAt=at;delete current.held;});
   // An older Control deletes the branch of a record whose folder is gone without asking; this ref keeps the commits even then.
   const saved=await git(['update-ref',pin(now),'refs/heads/'+now.branch],now.gitDir),pool=this.poolFor(now);
   const result=saved.code!==0?{held:{why:'브랜치 '+now.branch+'을(를) 찾을 수 없습니다.'}}
    :await giveBack({dir:now.dir,commonDir:now.gitDir,branch:now.branch!,id,pool,linked:now.nodeModules,openPaths:this.openPaths,...before?{before:()=>before(now)}:{},
     keepFree:async()=>await this.busy(now.gitDir,id)+(await freeFolders(pool)).length<await this.limit()});
   return this.save(id,current=>{if('held' in result)current.held={...result.held,at};else{delete current.held;current.releasedAt=at;}});
  }).catch((error:unknown)=>this.save(id,current=>{current.held={why:'정리하지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,200),at:new Date().toISOString()};}));
 }
 /** Folders of a repository that exist and are not free. */
 private async busy(gitDir:string,except?:string):Promise<number>{
  let count=0;
  for(const record of await this.registry.all())if(record.mode==='git'&&record.gitDir===gitDir&&record.id!==except&&record.state!=='removed'&&await exists(record.dir))count++;
  return count;
 }
 /**
  * Now and then: undoes what a crash left half made, closes records whose child is gone, gives back the folders that had to stay
  * until now, and trims the pools. What cannot be told stays as it is.
  */
 async sweep({idle,low=false,before,observe}:WorktreeSweep):Promise<void>{
  for(const record of await this.registry.all()){
   if(record.mode!=='git'||record.state==='removed')continue;
   if(record.making){
    if(!this.making.has(record.id)&&(record.making===process.pid||!processAlive(record.making)))await withRepoLock(this.lockKey(record),()=>record.releasedAt?this.clearHalfMade(record):this.undo(record)).catch(()=>undefined);
    continue;
   }
   if(record.state==='active'||!record.releasedAt)await observe?.(record);
   if(!await exists(record.dir)||record.held&&Date.now()-Date.parse(record.held.at)<HOUR)continue;
   const since=await idle(record).catch(()=>null);
   if(since===null)continue;
   if(record.state==='active'){
    if(since<(record.kind==='manual'?worktreeLimits.leftHours:1)*HOUR)continue;
    const finished=await this.finish(record.id,'interrupted');
    if(finished)await observe?.(finished);
   }
   // Asked again right before the folder moves: another Control may have let the child go on meanwhile.
   await this.release(record.id,async item=>{
    if(await idle(item).catch(()=>null)===null)throw new AppError('conflict','작업이 다시 시작되었습니다.',409);
    await before?.(item);
   });
  }
  await this.tidy(low);
 }
 /** Repairs and trims the pools (also right after the owner chose a smaller number). */
 async tidy(low=false):Promise<void>{
  const records=(await this.registry.all()).filter(record=>record.mode==='git'),limit=await this.limit();
  const pools=new Map(records.map(record=>[this.poolFor(record),record.gitDir] as const)),roots=new Set([join(this.options.home,'worktrees'),...records.map(record=>dirname(dirname(record.dir)))]);
  for(const root of roots)for(const name of await readdir(join(root,poolRoot)).catch(()=>[])){
   const pool=join(root,poolRoot,name),commonDir=pools.get(pool)??null;
   await withRepoLock(commonDir??pool,async()=>tidyPool({pool,commonDir,keep:low?0:Math.max(0,limit-(commonDir?await this.busy(commonDir):0)),days:worktreeLimits.freeDays,
    home:id=>records.find(record=>record.id===id&&record.state!=='removed')?.dir??null})).catch(()=>undefined);
  }
 }
 /**
  * Per repository, for the owner: how many folders are in use and free, which had to stay and why, and the worktrees somebody made
  * with git alone. `near` names folders of repositories to look at besides the recorded ones; `temp` folders whose entries may be such
  * worktrees. Reads only.
  */
 async overview({near=[],temp=[]}:{near?:readonly string[];temp?:readonly string[]}={}):Promise<StorageWorktreeRepo[]>{
  const records=(await this.registry.all()).filter(record=>record.mode==='git'&&record.state!=='removed'),repos=new Map<string,WorktreeRecord[]>(),home=join(this.options.home,'worktrees');
  for(const record of records)repos.set(record.gitDir,[...repos.get(record.gitDir)??[],record]);
  const add=(gitDir:string|undefined)=>{if(gitDir&&!repos.has(gitDir))repos.set(gitDir,[]);};
  for(const dir of new Set(near))if(await exists(dir))add((await repoOf(dir).catch(()=>null))?.commonDir);
  for(const parent of new Set(temp))for(const entry of await readdir(parent,{withFileTypes:true}).catch(()=>[])){
   if(!entry.isDirectory())continue;
   const file=join(parent,entry.name,'.git'),info=await lstat(file).catch(()=>null);
   if(!info?.isFile()||info.size>4096)continue;
   const common=/^gitdir: (\/.+)\/worktrees\/[^/]+$/.exec((await readFile(file,'utf8').catch(()=>'')).trim())?.[1];
   if(common)add(await realpath(common).catch(()=>undefined));
  }
  const out:StorageWorktreeRepo[]=[],real=await realpath(home).catch(()=>home);
  for(const [gitDir,mine] of repos){
   const listed=(await git(['worktree','list','--porcelain','-z'],gitDir)).stdout.split('\0\0').map(entry=>entry.split('\0').filter(Boolean));
   const main=listed[0]?.[0]?.slice('worktree '.length)??gitDir,roots=new Set([real,...mine.map(record=>dirname(dirname(record.dir)))]),kept:StorageWorktreeRepo['kept']=[],unmanaged:StorageWorktreeRepo['unmanaged']=[];
   let busy=0,free=0;
   for(const record of mine){
    if(!await exists(record.dir))continue;
    if(record.state==='active')busy++;
    else kept.push({path:record.dir,branch:record.branch,why:record.held?.why??'곧 확인합니다.',files:record.held?.files??[]});
   }
   for(const pool of new Set([...roots].map(root=>poolOf(root,gitDir))))free+=(await freeFolders(pool)).length;
   for(const entry of listed.slice(1)){
    const path=entry[0]?.slice('worktree '.length);
    if(path&&![...roots].some(root=>inside(root,path))&&await exists(path))unmanaged.push({path,branch:entry.find(line=>line.startsWith('branch '))?.slice('branch refs/heads/'.length)??null});
   }
   if(busy+free+kept.length+unmanaged.length)out.push({repo:basename(main)==='.git'?dirname(main):main,busy,free,kept,unmanaged});
  }
  const size=(row:StorageWorktreeRepo)=>row.busy+row.free+row.kept.length+row.unmanaged.length;
  return out.sort((a,b)=>size(b)-size(a)||a.repo.localeCompare(b.repo));
 }
 private async save(id:string,change:(record:WorktreeRecord)=>void):Promise<WorktreeRecord|null>{
  return this.registry.update(id,records=>{const record=records.find(item=>item.id===id);if(!record)return null;change(record);return structuredClone(record);});
 }
 async get(id:string):Promise<WorktreeRecord|null>{return (await this.registry.all()).find(record=>record.id===id||record.runIds.includes(id)||record.sessionId===id)??null;}
 async ofConversation(parentSessionId:string):Promise<WorktreeRecord[]>{return (await this.registry.all()).filter(record=>record.parentSessionId===parentSessionId);}
 async all():Promise<WorktreeRecord[]>{return this.registry.all();}
 /** Discards a worktree whose child never started (spawn failed after it was made). */
 async discard(id:string){
  const record=await this.get(id);
  if(!record)return;
  await this.removeNow(record).catch(()=>undefined);
  await this.registry.update(id,records=>{const at=records.findIndex(item=>item.id===id);if(at>=0)records.splice(at,1);});
 }

 /** The stat, or the full patch (bounded), of the child's changes; for a child still working, including what it has not committed. */
 async diff(record:WorktreeRecord,full:boolean,maxBytes:number=worktreeLimits.toolPatchBytes):Promise<{stat:string;patch:string;truncated:boolean;files:number}>{
  const {cwd,env,tip}=await this.history(record).catch(()=>({...this.where(record),tip:''}));
  if(!tip||record.mode==='copy'&&!(await exists(record.dir)))return {stat:'(워크트리 폴더도 브랜치도 없습니다)',patch:'',truncated:false,files:0};
  const live=record.state==='active'&&tip==='HEAD';
  // Untracked files of a running child show up through an intent-to-add in a throwaway index.
  const index=live?join(tmpdir(),'agentos-diff-index-'+randomUUID()):null;
  try{
   let diffEnv=env;
   if(index){
    const real=(await gitOk(['rev-parse','--git-path','index'],cwd,env)).trim();
    await copyGitIndex(resolve(cwd,real),index).catch(()=>undefined);
    diffEnv={...env,GIT_INDEX_FILE:index};
    await git(['add','-A','-N','--','.'],cwd,diffEnv);
   }
   const range=live?[record.base]:[record.base,tip];
   const stat=(await gitOk(['diff','--stat=160','--stat-count=200',...range],cwd,diffEnv)).trimEnd();
   const files=(await gitOk(['diff','--name-only',...range],cwd,diffEnv)).split('\n').filter(Boolean).length;
   if(!full)return {stat,patch:'',truncated:false,files};
   const patch=await gitOk(['diff','--binary',...range],cwd,diffEnv);
   return {stat,patch:patch.length>maxBytes?patch.slice(0,maxBytes):patch,truncated:patch.length>maxBytes,files};
  }finally{if(index){await rm(index,{force:true});await rm(index+'.lock',{force:true});}}
 }

 /**
  * Brings the child's work into the main working tree (git) or the original directory (copy). On a conflict nothing is left
  * behind: the merge/cherry-pick is aborted and the conflicting files are reported (AppError code `worktree_conflict`).
  */
 async merge(record:WorktreeRecord,input:{strategy?:'merge'|'cherry-pick'}={}):Promise<string>{
  if(record.state==='active')throw new AppError('conflict','하위 에이전트가 아직 이 워크트리에서 일하고 있습니다. wait_agent로 끝난 것을 확인한 뒤 병합하세요.',409);
  if(record.state==='removed')throw new AppError('conflict','이미 제거된 워크트리입니다.',409);
  if(record.state==='merged')return '이미 병합되었습니다: '+(record.branch??record.dir);
  return record.mode==='git'?this.mergeGit(record,input.strategy):this.mergeCopy(record);
 }
 private async mergeGit(record:WorktreeRecord,wanted:'merge'|'cherry-pick'|undefined):Promise<string>{
  return withRepoLock(record.gitDir,async()=>{
   const main=await repoOf(record.repo);
   if(!main||main.commonDir!==record.gitDir)throw new AppError('conflict','원래 저장소를 찾을 수 없습니다: '+record.repo,409);
   const busy=await midOperation(main.gitDir);
   if(busy)throw new AppError('conflict','메인 작업 트리('+record.repo+')가 '+busy+' 도중이라 병합하지 않았습니다. 먼저 끝내거나 중단하세요.',409);
   const tip=(await gitOk(['rev-parse','refs/heads/'+record.branch],record.repo)).trim();
   if(tip===record.base){await this.save(record.id,current=>{current.state='merged';current.mergedAt=new Date().toISOString();});return '병합할 변경이 없습니다(브랜치 '+record.branch+'에 새 커밋 없음).';}
   const changed=(await gitOk(['diff','--name-only',record.base,tip],record.repo)).split('\n').filter(Boolean);
   const dirty=new Set(await dirtyPaths(record.repo)),overlap=changed.filter(path=>dirty.has(path));
   if(overlap.length)throw new AppError('worktree_conflict','메인 작업 트리에 커밋되지 않은 변경이 있는 파일을 이 브랜치도 바꿉니다: '+overlap.slice(0,30).join(', ')+'. 그 파일들을 먼저 커밋(또는 정리)한 뒤 다시 merge 하세요. 메인 작업 트리는 그대로입니다.',409);
   // git refuses to merge or cherry-pick onto staged changes; said plainly instead of as git's error.
   if((await git(['diff','--cached','--quiet'],record.repo)).code!==0)throw new AppError('worktree_conflict','메인 작업 트리에 스테이징된(git add) 변경이 있어 병합하지 않았습니다: '+(await gitOk(['diff','--cached','--name-only'],record.repo)).split('\n').filter(Boolean).slice(0,30).join(', ')+'. 커밋하거나 unstage 한 뒤 다시 merge 하세요. 메인 작업 트리는 그대로입니다.',409);
   // A branch on a snapshot carries the parent's uncommitted work in its first commit: only the child's own commits are taken.
   const strategy=record.snapshot?'cherry-pick':wanted??'merge';
   const identity=await ownerIdentity(record.repo);
   const result=strategy==='merge'
    ?await git(['merge','--no-ff','--no-edit','-m','Merge AgentOS sub-agent branch '+record.branch+': '+record.title.slice(0,100),'refs/heads/'+record.branch],record.repo,identity)
    :await git(['cherry-pick','--allow-empty',record.base+'..'+tip],record.repo,identity);
   if(result.code!==0){
    const conflicts=(await git(['diff','--name-only','--diff-filter=U'],record.repo)).stdout.split('\n').filter(Boolean);
    const abort=await git([strategy==='merge'?'merge':'cherry-pick','--abort'],record.repo);
    const still=await midOperation(main.gitDir);
    throw new AppError('worktree_conflict',(conflicts.length?'충돌로 병합을 멈췄습니다. 충돌 파일: '+conflicts.join(', '):'병합하지 못했습니다: '+(result.stderr||result.stdout).trim().slice(0,400))+'. '+(abort.code===0&&!still?'메인 작업 트리는 병합 전 상태로 되돌렸습니다(abort).':'abort가 완전하지 않았습니다('+(still??'?')+'): '+(abort.stderr||'').trim().slice(0,200)+' — 메인 작업 트리를 확인하세요.')+' 충돌을 직접 풀거나, 하위 에이전트에게 브랜치 '+record.branch+'에서 메인의 최신 상태를 반영하게 맡긴 뒤 다시 merge 하세요.',409);
   }
   const after=(await gitOk(['rev-parse','HEAD'],record.repo)).trim();
   await this.save(record.id,current=>{current.state='merged';current.mergedAt=new Date().toISOString();});
   return (strategy==='merge'?'브랜치 '+record.branch+'을(를) 병합했습니다':'브랜치 '+record.branch+'의 커밋 '+record.base.slice(0,8)+'..'+tip.slice(0,8)+'을(를) cherry-pick 했습니다'+(record.snapshot?' (기준이 커밋되지 않은 변경의 스냅샷이라 하위 에이전트의 커밋만 가져왔습니다)':''))+'. '+record.repo+' HEAD는 이제 '+short(after)+'입니다.';
  });
 }
 private async mergeCopy(record:WorktreeRecord):Promise<string>{
  return withRepoLock(record.repo,async()=>{
   const {cwd,env}=this.where(record);
   const patch=await gitOk(['diff','--binary',record.base,'HEAD'],cwd,env);
   if(!patch.trim()){await this.save(record.id,current=>{current.state='merged';current.mergedAt=new Date().toISOString();});return '원본에 적용할 변경이 없습니다.';}
   const file=join(tmpdir(),'agentos-copy-'+randomUUID()+'.patch');
   await writeFile(file,patch,{mode:0o600});
   try{
    // Checked first, so a patch that does not fit changes nothing; outside a repository `git apply` works on the files only.
    const check=await run('git',['apply','--check','--whitespace=nowarn',file],{cwd:record.repo,env:{GIT_CEILING_DIRECTORIES:dirname(record.repo)}});
    if(check.code!==0){
     const files=[...new Set([...check.stderr.matchAll(/error: (?:patch failed: )?([^:\n]+?)(?::\d+)?(?:: | already exists| does not exist|$)/gm)].map(match=>match[1]!.trim()).filter(name=>!name.startsWith('No valid patches')))];
     throw new AppError('worktree_conflict','원본이 그 사이 바뀌어 변경을 적용하지 못했습니다'+(files.length?': '+files.slice(0,30).join(', '):'')+'. 원본은 그대로입니다. diff를 보고 직접 반영하세요.',409);
    }
    const applied=await run('git',['apply','--whitespace=nowarn',file],{cwd:record.repo,env:{GIT_CEILING_DIRECTORIES:dirname(record.repo)}});
    if(applied.code!==0)throw new AppError('worktree_failed','적용에 실패했습니다: '+applied.stderr.trim().slice(0,400),409);
   }finally{await rm(file,{force:true});}
   await this.save(record.id,current=>{current.state='merged';current.mergedAt=new Date().toISOString();});
   return '복사본의 변경을 원본 '+record.repo+'에 적용했습니다.';
  });
 }

 /** Whether removing the worktree would lose work: commits not in the main tree, or uncommitted changes in the worktree. */
 private async unmerged(record:WorktreeRecord):Promise<string|null>{
  const here=await exists(record.dir);
  if(!here&&record.mode==='copy')return null;
  const {cwd,env,tip:ref}=await this.history(record).catch(()=>({...this.where(record),tip:''}));
  if(!ref)return null;
  const dirty=here?await dirtyPaths(cwd,env).catch(()=>[]):[];
  if(dirty.length)return '커밋되지 않은 변경 '+dirty.length+'개';
  if(record.state==='merged')return null;
  const tip=(await git(['rev-parse',ref],cwd,env)).stdout.trim();
  if(!tip||tip===record.base)return null;
  if(record.mode==='git'&&(await git(['merge-base','--is-ancestor',tip,'HEAD'],record.repo)).code===0)return null;
  const count=(await git(['rev-list','--count',record.base+'..'+tip],cwd,env)).stdout.trim();
  return '병합되지 않은 커밋 '+count+'개';
 }
 /** `before` runs once the removal is settled and may still refuse it by throwing (WorktreeRemove hooks). */
 async remove(record:WorktreeRecord,force=false,before?:()=>Promise<void>):Promise<string>{
  if(record.state==='active')throw new AppError('conflict','하위 에이전트가 아직 이 워크트리에서 일하고 있어 지울 수 없습니다.',409);
  if(record.state==='removed')return '이미 제거되었습니다.';
  const lost=await this.unmerged(record);
  if(lost&&!force)throw new AppError('conflict','지우면 작업이 사라집니다('+lost+'). 먼저 merge 하거나, 정말 버릴 때만 force:true로 다시 요청하세요.',409);
  await before?.();
  await withRepoLock(this.lockKey(record),()=>this.removeNow(record));
  await this.save(record.id,current=>{current.state='removed';current.removedAt=new Date().toISOString();});
  return (record.mode==='git'?'워크트리 '+record.dir+(record.kind==='manual'?'':'와 브랜치 '+record.branch):'복사본 '+record.dir)+'을(를) 지웠습니다'+(lost?' (버린 것: '+lost+')':'')+'.';
 }
 private async removeNow(record:WorktreeRecord){
  if(record.mode==='git'){
   if(await exists(record.dir))await gitOk(['worktree','remove','--force',record.dir],record.repo);
   else await dropRegistration(record.gitDir,record.dir);
   // Only branches AgentOS made for a child are ever deleted.
   if(record.kind==='manual')return;
   await git(['update-ref','-d',pin(record)],record.repo);
   if(record.branch?.startsWith('agentos/')&&(await git(['rev-parse','--verify','-q','refs/heads/'+record.branch],record.repo)).code===0)await gitOk(['branch','-D',record.branch],record.repo);
  }else{
   await rm(record.dir,{recursive:true,force:true});
   await rm(record.gitDir,{recursive:true,force:true});
  }
 }

 /**
  * Doctor-like overview of every worktree AgentOS keeps: counts by state, and those of finished conversations older than `days`
  * (candidates for `remove`; nothing is deleted automatically). `running` says whether a conversation still has work in progress.
  */
 async status(running:(parentSessionId:string)=>boolean,days:number=worktreeLimits.staleDays):Promise<{counts:Record<WorktreeState,number>;stale:WorktreeRecord[];missing:WorktreeRecord[]}>{
  const records=await this.registry.all(),counts={active:0,finished:0,merged:0,removed:0} as Record<WorktreeState,number>;
  const stale:WorktreeRecord[]=[],missing:WorktreeRecord[]=[],limit=Date.now()-days*24*3600_000;
  for(const record of records){
   counts[record.state]++;
   if(record.state==='removed')continue;
   if(!(await exists(record.dir))){if(!record.releasedAt)missing.push(record);continue;}
   if(!running(record.parentSessionId)&&Date.parse(record.finishedAt??record.createdAt)<limit)stale.push(record);
  }
  return {counts,stale,missing};
 }
}

/** What the conversation shows for a child's worktree (the `run.worktree` event payload). */
export function worktreeInfo(record:WorktreeRecord,diff?:{stat:string;patch:string;truncated:boolean;files:number}):NativeWorktreeInfo{
 return {
  mode:record.mode,state:record.state,branch:record.branch,dir:record.dir,repo:record.repo,base:record.base.slice(0,12),snapshot:record.snapshot,
  files:diff?.files??record.stat?.files??0,insertions:record.stat?.insertions??0,deletions:record.stat?.deletions??0,
  commits:record.commits.slice(0,20).map(commit=>({sha:commit.sha.slice(0,12),subject:commit.subject.slice(0,200)})),
  ...diff?{stat:cut(diff.stat,8000),patch:diff.patch,truncated:diff.truncated}:{},
 };
}
/** The lines wait_agent adds for a child that worked in a worktree. */
export function worktreeReport(record:WorktreeRecord):string{
 const stat=record.stat,where=record.mode==='git'?'worktree '+record.dir+' · branch '+record.branch+' · base '+short(record.base)+(record.snapshot?' (snapshot of the main tree\'s uncommitted changes)':''):'copy '+record.dir+' of '+record.repo+' (not a git repository)';
 const commits=record.commits.length?'\ncommits: '+record.commits.slice(0,10).map(commit=>short(commit.sha)+' '+commit.subject.split('\n')[0]).join('; ')+(record.commits.length>10?'; …':''):'\ncommits: none';
 return where+' · state '+record.state+(stat?' · changed '+stat.files+' files (+'+stat.insertions+' −'+stat.deletions+')':'')+commits+(record.note?'\nnote: '+record.note:'')+(record.releasedAt?'\nfolder: given back; everything is on the branch (read it with worktree "diff" or git show '+record.branch+':<path>; resume_agent makes the folder again)':record.held?'\nfolder kept: '+record.held.why+(record.held.files?.length?' '+record.held.files.slice(0,10).join(', '):''):'')
  +'\nNext: worktree action "diff" to review, "merge" to bring it into '+record.repo+', "remove" when done.';
}
/** The note a worktree child gets at the end of its task. */
export function worktreePrompt(record:WorktreeRecord,original:string):string{
 return '\n\n[AgentOS] You work in an isolated '+(record.mode==='git'?'git worktree '+record.dir+' on branch '+record.branch+' (a separate checkout of '+record.repo+(record.snapshot?', including the uncommitted changes it had when you started':'')+')':'copy '+record.dir+' of '+record.repo)+', so other agents working in '+record.repo+' do not collide with you. Paths under '+original+' in this task mean the same files under '+record.cwd+': read and edit them there, never in '+record.repo+'.'+(record.nodeModules.length?' node_modules is linked to the main checkout\'s: do not run package installs here.':'')+' You may commit on your branch; whatever you leave uncommitted is committed for you when you finish. Your parent reviews and merges the result.';
}
