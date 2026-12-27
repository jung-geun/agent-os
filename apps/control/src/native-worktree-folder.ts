import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,readdir,realpath,rename,rm,rmdir,stat,statfs,unlink,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {exists,git,gitOk,midOperation,run} from './native-worktree-git.ts';
import {pathInside as inside} from './path-inside.ts';

/*
 * The folders of git worktrees (native-worktree.ts keeps the records): made cheaply, given back when nothing would be lost, reused.
 *
 * Making: `git worktree add --no-checkout` registers a new folder with git data of its own; then the files come from a free folder of
 * the repository's pool, or from the checkout it was asked for in: every tracked file whose content is the wanted commit's is cloned
 * (copy-on-write: APFS clonefile, reflink on Linux), nothing else is ever read from there. Git then compares every file by content
 * with the commit and writes the ones that differ, and the result must have an empty `git status`; whatever goes wrong, or on a file
 * system without cloning, `git worktree add` makes the folder the normal way.
 *
 * Giving back: only when git can show that nothing is lost (`heldBy`). The folder moves out of the way first (a rename, so its path
 * belongs to nobody else, ever), is checked again there, and loses its git data; it is then a free folder of plain files, or deleted.
 * A free folder has no branch, index, reflog or state that could reach the next task.
 *
 * Names in the pool (`<root>/.pool/<repository>-<hash>`): `free-…` can be taken, `taken-<pid>-…` is being made into a worktree,
 * `leaving-<pid>-<record>` is being given back, `trash-…` is being deleted. Every step is one rename: of two takers one wins, also
 * across two Control generations, and after a crash the name says how far it got (`tidyPool`).
 */

export type OpenPaths=()=>Promise<string[]>;
/** Why a folder stays, and the files that would be lost (names only). */
export interface Held {why:string;files?:string[]}
const quiet=['-c','core.fsmonitor=false'];
const APFS=0x1a,copyGroup=200,parallel=4,listed=20;
const rowsOf=(text:string)=>text.split('\0').filter(Boolean);
const uses=(open:readonly string[],dir:string)=>open.some(path=>inside(dir,path));

// ---- what can be made again ----
/** Package, build and cache folders and files known by their name. */
export const regenerableName=/^(node_modules|dist|build|\.build|coverage|\.nyc_output|\.vite|\.vite-temp|\.vitest-cache|\.turbo|\.cache|\.parcel-cache|\.next|\.nuxt|\.svelte-kit|\.gradle|\.eslintcache|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.DS_Store|[^/]*\.tsbuildinfo|[^/]*\.pyc|[^/]*\.egg-info)$/;
const toolOutput='.agentos/tool-output';
async function regenerable(root:string,rel:string):Promise<boolean>{
 const path=join(root,rel),named=rel===toolOutput||regenerableName.test(basename(rel));
 // Also a Python environment, and any folder its tool marked as a cache (cargo's target …).
 return named||await lstat(join(path,'pyvenv.cfg')).then(info=>info.isFile(),()=>false)
  ||(await readFile(join(path,'CACHEDIR.TAG'),'utf8').catch(()=>'')).startsWith('Signature: 8a477f597d28d172789f06886806bc55');
}
/** Files git ignores that cannot be made again (.env, databases, logs, anything outside the known folders). */
async function irreplaceable(root:string,env:Record<string,string>):Promise<string[]>{
 const found:string[]=[],known=new Map<string,boolean>();let seen=0;
 const check=async(rel:string)=>{const value=known.get(rel)??await regenerable(root,rel);known.set(rel,value);return value;};
 const walk=async(rel:string):Promise<void>=>{
  if(found.length>=listed)return;
  if(++seen>20_000){found.push(rel);return;}
  if(await check(rel))return;
  const info=await lstat(join(root,rel));
  if(!info.isDirectory()){found.push(rel);return;}
  const names=await readdir(join(root,rel));
  if(names.includes('.git')){found.push(rel+'/ (git)');return;}
  for(const name of names)await walk(rel+'/'+name);
 };
 for(const entry of rowsOf(await gitOk([...quiet,'ls-files','-z','--others','--ignored','--exclude-standard','--directory'],root,env))){
  const rel=entry.endsWith('/')?entry.slice(0,-1):entry,parts=rel.split('/');let inKnown=false;
  for(let n=1;n<parts.length&&!inKnown;n++)inKnown=await check(parts.slice(0,n).join('/'));
  if(!inKnown)await walk(rel);
 }
 return found;
}

// ---- may it go? ----
/** The folder's own git data (`<common>/worktrees/<name>`), when it is a linked worktree of that repository. */
export async function adminOf(dir:string,commonDir:string):Promise<string|null>{
 try{
  const file=join(dir,'.git'),info=await lstat(file),pointer=info.isFile()?/^gitdir: (.+)$/.exec((await readFile(file,'utf8')).trim())?.[1]:undefined;
  const admin=pointer?await realpath(resolve(dir,pointer)):null;
  return admin&&dirname(admin)===join(commonDir,'worktrees')?admin:null;
 }catch{return null;}
}
/**
 * Why the folder must stay, or null when everything in it is on `branch` or can be made again and nothing uses it. Anything that
 * cannot be told is a reason to stay.
 */
export async function heldBy(input:{dir:string;admin:string;branch:string;openPaths:OpenPaths}):Promise<Held|null>{
 try{return await holds(input);}
 catch(error){return {why:'상태를 확인하지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,160)};}
}
async function holds({dir,admin,branch,openPaths}:{dir:string;admin:string;branch:string;openPaths:OpenPaths}):Promise<Held|null>{
 const env={GIT_DIR:admin,GIT_WORK_TREE:dir},locked=await exists(join(admin,'locked'));
 if(locked)return {why:'git worktree lock으로 잠겨 있습니다.'};
 const busy=await midOperation(admin)??(await exists(join(admin,'BISECT_LOG'))?'bisect':null);
 if(busy)return {why:busy+' 도중입니다.'};
 const head=(await git(['symbolic-ref','-q','HEAD'],dir,env)).stdout.trim();
 if(head!=='refs/heads/'+branch)return {why:'맡은 브랜치('+branch+')가 아니라 '+(head.startsWith('refs/heads/')?head.slice(11):'브랜치 없는 커밋')+'에서 끝났습니다.'};
 const hidden=rowsOf(await gitOk([...quiet,'ls-files','-v','-z'],dir,env)).filter(row=>/^[a-zS] /.test(row));
 if(hidden.length)return {why:'git이 변경을 보지 않도록 표시된 파일이 있습니다.',files:hidden.slice(0,listed).map(row=>row.slice(2))};
 const status=rowsOf(await gitOk([...quiet,'status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignore-submodules=none'],dir,env)).map(row=>row.slice(3));
 if(status.length)return {why:'커밋하지 않은 변경이 '+status.length+'개 있습니다.',files:status.slice(0,listed)};
 // A repository inside the folder is in no commit of this one: only its commit number is.
 const nested:string[]=[];
 for(const row of rowsOf(await gitOk([...quiet,'ls-files','-s','-z'],dir,env))){
  if(!row.startsWith('160000 '))continue;
  const path=row.slice(row.indexOf('\t')+1);
  if((await readdir(join(dir,path)).catch(()=>[])).length)nested.push(path);
 }
 if(nested.length)return {why:'안에 다른 git 저장소가 있습니다.',files:nested.slice(0,listed)};
 const files=await irreplaceable(dir,env);
 if(files.length)return {why:'git이 모르는, 다시 만들 수 없는 파일이 있습니다.',files};
 const open=await openPaths().catch(()=>null);
 if(!open)return {why:'열린 파일을 확인할 수 없습니다.'};
 return uses(open,dir)?{why:'이 폴더를 쓰는 프로세스가 있습니다.'}:null;
}

// ---- pool ----
export const poolRoot='.pool';
export function poolOf(root:string,commonDir:string):string{
 const base=basename(commonDir)==='.git'?dirname(commonDir):commonDir,name=basename(base).replaceAll(/[^A-Za-z0-9._-]+/g,'-').slice(0,40)||'repo';
 return join(root,poolRoot,name+'-'+createHash('sha256').update(commonDir).digest('hex').slice(0,10));
}
interface FreeNote {at:string;locks:string;packages:string[]}
const noteOf=(folder:string)=>readFile(folder+'.json','utf8').then(text=>JSON.parse(text) as FreeNote).catch(()=>null);
const foldersIn=async(pool:string)=>(await readdir(pool,{withFileTypes:true}).catch(()=>[])).filter(entry=>entry.isDirectory()).map(entry=>entry.name);
export async function freeFolders(pool:string):Promise<string[]>{return (await foldersIn(pool)).filter(name=>name.startsWith('free-')).map(name=>join(pool,name));}
export function processAlive(pid:number):boolean{
 if(pid===process.pid)return true;
 try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}
}

const lockfile=/^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|pdm\.lock|Pipfile\.lock|requirements[^/]*\.txt)$/;
/** The lockfiles of a commit as one value; '' when it has none (then nothing installed is ever kept). */
async function locksOf(cwd:string,commit:string,env?:Record<string,string>):Promise<string>{
 const rows=rowsOf(await gitOk(['ls-tree','-r','-z',commit],cwd,env)).filter(row=>lockfile.test(basename(row.slice(row.indexOf('\t')+1))));
 return rows.length?createHash('sha256').update(rows.sort().join('\0')).digest('hex'):'';
}
/**
 * Installed packages the next task may keep: ignored node_modules and .venv folders that name their own place nowhere, because the
 * folder is about to get another path. A .venv always does (its scripts, pyvenv.cfg, .pth and editable installs), so it never stays.
 */
async function movablePackages(dir:string,path:string,linked:readonly string[],env:Record<string,string>):Promise<string[]>{
 const out:string[]=[];
 const movable=async(at:string)=>{
  if(linked.includes(at)||!/^[A-Za-z0-9@._/-]+$/.test(at))return false;
  if((await git(['check-ignore','-q',at],dir,env)).code!==0||(await gitOk(['ls-files','--',at],dir,env)))return false;
  const [mention,link]=await Promise.all([run('grep',['-rqF','--',path,at],{cwd:dir}),run('find',[at,'-type','l','-lname',path+'*','-print'],{cwd:dir})]);
  return mention.code===1&&!mention.stderr.includes('grep:')&&link.code===0&&!link.stdout;
 };
 const walk=async(rel:string,depth:number):Promise<void>=>{
  for(const entry of await readdir(join(dir,rel),{withFileTypes:true})){
   if(!entry.isDirectory()||entry.name==='.git')continue;
   const at=rel?rel+'/'+entry.name:entry.name;
   if(entry.name==='node_modules'||entry.name==='.venv'){if(await movable(at))out.push(at);}
   else if(depth<4&&!entry.name.startsWith('.'))await walk(at,depth+1);
  }
 };
 await walk('',0);
 return out;
}
async function discardFolder(pool:string,folder:string){
 const trash=join(pool,'trash-'+randomUUID());
 await rename(folder,trash);
 await rm(folder+'.json',{force:true});
 await rm(trash,{recursive:true,force:true,maxRetries:2});
}
/** Takes a free folder for this process; null when there is none. */
async function takeFree(pool:string,openPaths:OpenPaths):Promise<{folder:string;note:FreeNote|null}|null>{
 for(const from of await freeFolders(pool)){
  const folder=join(pool,'taken-'+process.pid+'-'+randomUUID()),note=await noteOf(from);
  // Of two takers only one rename finds it.
  if(!await rename(from,folder).then(()=>true,()=>false))continue;
  const open=await openPaths().catch(()=>null);
  if(!open||uses(open,folder)){await rename(folder,from).catch(()=>undefined);continue;}
  await rm(from+'.json',{force:true});
  return {folder,note};
 }
 return null;
}

// ---- making ----
/** Removes what git still has registered for a folder that is gone, for exactly that folder (never `git worktree prune`). */
export async function dropRegistration(commonDir:string,dir:string){
 if(await exists(join(dir,'.git')))return;
 for(const name of await readdir(join(commonDir,'worktrees')).catch(()=>[])){
  const admin=join(commonDir,'worktrees',name),pointer=(await readFile(join(admin,'gitdir'),'utf8').catch(()=>'')).trim();
  if(pointer&&resolve(admin,pointer)===join(dir,'.git')&&!await exists(join(admin,'locked')))await rm(admin,{recursive:true,force:true});
 }
}
/** Clones the tracked files of `source` that already have the content of `commit`; false when this file system cannot clone. */
async function cloneTracked(source:string,dir:string,commit:string):Promise<boolean>{
 const mac=process.platform==='darwin';
 if(!mac&&process.platform!=='linux')return false;
 const [from,to]=await Promise.all([stat(source),stat(dir)]);
 if(from.dev!==to.dev||mac&&(await statfs(dir)).type!==APFS)return false;
 const [tree,index,flags,changed]=await Promise.all([
  gitOk(['ls-tree','-r','-z',commit],source),gitOk([...quiet,'ls-files','-s','-z'],source),
  gitOk([...quiet,'ls-files','-v','-z'],source),gitOk([...quiet,'diff','--no-ext-diff','--name-only','--no-renames','-z'],source)]);
 const wanted=new Map(rowsOf(tree).map(row=>{const tab=row.indexOf('\t'),[mode,,oid]=row.slice(0,tab).split(' ');return [row.slice(tab+1),mode+' '+oid] as const;}));
 // Files changed in the source, or that git was told not to look at there, are not the commit's.
 const skip=new Set([...rowsOf(changed),...rowsOf(flags).filter(row=>!row.startsWith('H ')).map(row=>row.slice(2))]);
 const groups=new Map<string,string[]>();
 for(const row of rowsOf(index)){
  const tab=row.indexOf('\t'),[mode,oid]=row.slice(0,tab).split(' '),path=row.slice(tab+1);
  if(mode!=='100644'&&mode!=='100755'||wanted.get(path)!==mode+' '+oid||skip.has(path)||path.includes('\ufffd'))continue;
  const at=dirname(path),group=groups.get(at);
  if(group)group.push('./'+path);else groups.set(at,['./'+path]);
 }
 const jobs=[...groups].flatMap(([at,paths])=>Array.from({length:Math.ceil(paths.length/copyGroup)},(_,n)=>({at,paths:paths.slice(n*copyGroup,(n+1)*copyGroup)})));
 if(!jobs.length)return false;
 const copy=(at:string,paths:string[])=>run('cp',[mac?'-c':'--reflink=always',...paths,join(dir,at)+'/'],{cwd:source});
 if(!mac){
  await mkdir(join(dir,jobs[0]!.at),{recursive:true});
  if((await copy(jobs[0]!.at,jobs[0]!.paths.slice(0,1))).code!==0)return false;
 }
 // `cp` runs outside Control: thousands of clones would keep its own file work waiting. A file that fails is written by git below.
 let next=0;
 await Promise.all(Array.from({length:parallel},async()=>{while(next<jobs.length){const job=jobs[next++]!;await mkdir(join(dir,job.at),{recursive:true});await copy(job.at,job.paths);}}));
 return true;
}
/** Makes the folder's files exactly the commit's: compared by content, never by a time or size left from before. */
async function settle(dir:string,packages:readonly string[]){
 await gitOk([...quiet,'read-tree','HEAD'],dir);
 // Exit 1 only says that some files differ; the reset writes them.
 await git([...quiet,'update-index','-q','--refresh'],dir);
 await gitOk([...quiet,'reset','-q','--hard','HEAD'],dir);
 await gitOk([...quiet,'clean','-ffdxq',...packages.flatMap(path=>['-e','/'+path])],dir);
 const allowed=new Set(packages.flatMap(path=>['!! '+path,'!! '+path+'/']));
 const left=rowsOf(await gitOk([...quiet,'status','--porcelain=v1','-z','--untracked-files=all','--ignored=matching','--ignore-submodules=none'],dir)).filter(row=>!allowed.has(row));
 if(left.length)throw new AppError('worktree_failed','만든 폴더가 커밋과 다릅니다: '+left.slice(0,5).join(', '),409);
}
/** Permissions as a new checkout has them: git only looks at the executable bit. */
async function plainModes(dir:string){
 const mask=process.umask(),rule=(who:string,bits:number)=>[who+(bits&4?'+':'-')+'r',who+(bits&2?'+':'-')+'w',who+(bits&1?'+X':'-x')];
 const result=await run('chmod',['-R',[...rule('u',7&~(mask>>6)),...rule('g',7&~(mask>>3)),...rule('o',7&~mask)].join(','),'.'],{cwd:dir});
 if(result.code!==0)throw new AppError('worktree_failed','폴더 권한을 되돌리지 못했습니다.',409);
}
export type MadeFrom='reused'|'cloned'|'checkout';
export interface MakeFolder {
 dir:string;
 /** The checkout it is asked for in; its unchanged tracked files are cloned. */
 source:string;
 commonDir:string;
 /** New at `base`, or the existing branch when `base` is null. */
 branch:string;base:string|null;
 pool:string;openPaths:OpenPaths;
 /** False: never clone (the tests' file system without it). */
 clone?:boolean;
}
/** Makes `dir` a worktree on `branch`. The caller holds the repository's lock and has checked the paths. */
export async function makeFolder(input:MakeFolder):Promise<MadeFrom>{
 const {dir,source,commonDir,branch,base,pool}=input,own=await exists(source),cwd=own?source:commonDir;
 await dropRegistration(commonDir,dir);
 await mkdir(dirname(dir),{recursive:true});
 const where=base?['-b',branch,dir,base]:[dir,branch];
 // A sparse checkout decides itself which files there are.
 const sparse=(await git(['config','--bool','core.sparseCheckout'],cwd)).stdout.trim()==='true',cloning=own&&input.clone!==false;
 const spare=sparse?null:await takeFree(pool,input.openPaths);
 if(spare||cloning&&!sparse){
  let registered=false,taken=spare?.folder;
  try{
   await gitOk(['worktree','add','-q','--no-checkout',...where],cwd);registered=true;
   const commit=(await gitOk(['rev-parse','HEAD'],dir)).trim();let made:MadeFrom='checkout',packages:string[]=[];
   if(spare&&taken){
    if(spare.note?.locks&&spare.note.locks===await locksOf(dir,commit))packages=spare.note.packages;
    await rm(join(taken,'.git'),{recursive:true,force:true});
    await writeFile(join(taken,'.git'),await readFile(join(dir,'.git')));
    await unlink(join(dir,'.git'));await rmdir(dir);await rename(taken,dir);taken=undefined;
    await plainModes(dir);
    made='reused';
   }else if(await cloneTracked(source,dir,commit))made='cloned';
   await settle(dir,packages);
   // `git worktree add` runs this hook itself after a normal checkout.
   await git(['hook','run','--ignore-missing','post-checkout','--','0'.repeat(commit.length),commit,'1'],dir);
   return made;
  }catch(error){
   if(!registered)throw error;
   // Whatever the shortcut stumbled over, the normal way still works.
   await git(['worktree','remove','--force','--force',dir],cwd);
   await rm(dir,{recursive:true,force:true});await dropRegistration(commonDir,dir);
  }finally{if(taken)await discardFolder(pool,taken).catch(()=>undefined);}
 }
 const made=(await git(['rev-parse','--verify','-q','refs/heads/'+branch],cwd)).code===0;
 await gitOk(['worktree','add','-q',...made?[dir,branch]:where],cwd);
 return 'checkout';
}

// ---- giving back ----
export interface GiveBack {
 dir:string;commonDir:string;branch:string;
 /** The record's id: where a folder found on its way after a crash belongs. */
 id:string;
 pool:string;
 /** node_modules folders that are only links to the main checkout's. */
 linked:readonly string[];
 openPaths:OpenPaths;keepFree:()=>Promise<boolean>;
 /** Runs once nothing holds the folder; throwing keeps it (WorktreeRemove hooks). */
 before?:()=>Promise<void>;
}
/**
 * Gives a finished folder back: into the pool while `keepFree` allows another free folder, else deleted. Held (with the reason) when
 * anything would be lost. The branch, its commits and the repository are not touched.
 */
export async function giveBack(input:GiveBack):Promise<{held:Held}|{to:'free'|'gone'}>{
 const {dir,commonDir,branch,pool,openPaths}=input,admin=await adminOf(dir,commonDir);
 if(!admin)return {held:{why:'이 저장소에 연결된 git 워크트리로 확인되지 않습니다.'}};
 const held=await heldBy({dir,admin,branch,openPaths});
 if(held)return {held};
 // The owner's hook may still refuse, or finish something in the folder: the check after the move sees that.
 const refused=await input.before?.().then(()=>null,(error:unknown)=>error instanceof Error?error.message:String(error));
 if(refused)return {held:{why:refused.slice(0,300)}};
 await mkdir(pool,{recursive:true,mode:0o700});
 const leaving=join(pool,'leaving-'+process.pid+'-'+input.id);
 await rename(dir,leaving);
 // Once more where nobody can reach it by its old path: something may have written between the check and the move.
 const late=await heldBy({dir:leaving,admin,branch,openPaths});
 if(late){await rename(leaving,dir);await git(['worktree','repair',dir],commonDir);return {held:late};}
 const env={GIT_DIR:admin,GIT_WORK_TREE:leaving};
 let note:FreeNote|null=null;
 if(await input.keepFree())try{
  const locks=await locksOf(leaving,'HEAD',env),packages=locks?await movablePackages(leaving,dir,input.linked,env):[];
  await gitOk([...quiet,'clean','-ffdxq',...packages.flatMap(path=>['-e','/'+path])],leaving,env);
  note={at:new Date().toISOString(),locks,packages};
 }catch{note=null;}
 // From here on the files are only copies of a commit; without its `.git` file a crash leaves something that may be deleted.
 await rm(join(leaving,'.git'),{force:true});
 await rm(admin,{recursive:true,force:true});
 if(!note){await discardFolder(pool,leaving);return {to:'gone'};}
 const free=join(pool,'free-'+randomUUID());
 await writeFile(free+'.json',JSON.stringify(note));
 await rename(leaving,free);
 return {to:'free'};
}

/**
 * After a crash, and for the limits: puts back or deletes what was on its way, and drops free folders past `keep` or older than
 * `days`. `home` says where a record's folder belongs. The caller holds the repository's lock.
 */
export async function tidyPool(input:{pool:string;commonDir:string|null;keep:number;days:number;home:(recordId:string)=>string|null}){
 const {pool}=input;
 for(const name of await foldersIn(pool)){
  const folder=join(pool,name),[,pid='0',id='']=/^(?:taken|leaving)-(\d+)-(.+)$/.exec(name)??[];
  if(name.startsWith('trash-')){await rm(folder,{recursive:true,force:true}).catch(()=>undefined);continue;}
  // Another living Control is at work on it (a day later the number is only somebody else's); this one is not, or it would hold the lock.
  const recent=Date.now()-((await lstat(folder).catch(()=>null))?.ctimeMs??0)<86_400_000;
  if(!id||Number(pid)!==process.pid&&recent&&processAlive(Number(pid)))continue;
  if(name.startsWith('leaving-')&&await exists(join(folder,'.git'))){
   // It stopped before it was found safe: back to where it was, to be looked at again.
   const home=input.home(id);
   if(home&&!await exists(home)){await mkdir(dirname(home),{recursive:true});await rename(folder,home);if(input.commonDir)await git(['worktree','repair',home],input.commonDir);}
   continue;
  }
  await discardFolder(pool,folder).catch(()=>undefined);
 }
 const free=await Promise.all((await freeFolders(pool)).map(async folder=>({folder,at:Date.parse((await noteOf(folder))?.at??'')||0})));
 free.sort((a,b)=>b.at-a.at);
 for(const [index,item] of free.entries())if(index>=input.keep||Date.now()-item.at>input.days*86_400_000)await discardFolder(pool,item.folder).catch(()=>undefined);
 for(const entry of await readdir(pool).catch(()=>[]))if(entry.endsWith('.json')&&!await exists(join(pool,entry.slice(0,-5))))await rm(join(pool,entry),{force:true});
}
