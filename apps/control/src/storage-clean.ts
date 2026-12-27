import {defaultBudgetBytes,measureStorageHome} from './storage-inventory.ts';
import {openProcessPaths,releaseProcessUse} from '../../../scripts/agentos-cli/process-paths.ts';
import {tempProof,type TempExec,type TempProof} from './storage-tmp.ts';
import {scratchRoot,scratchSession,workspaceScratchRoot} from './native-scratch.ts';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {link,lstat,mkdir,open,readFile,readdir,realpath,rename,rm,statfs,unlink} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {basename,dirname,join,resolve,sep} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {WorktreePoolLimit,restoreDays,storageAreas,storageDefaults,StorageSettings,StorageHistoryEntry,type StorageArea,type StorageBudget,type StorageCandidate,type StorageUsage,type StorageHistoryItem,type StorageProgress,type StoragePreview,type StorageView,type StorageWorktreeRepo,type StorageWorktrees} from '@agent-os/contracts/storage-clean';
import {releaseRetentionPlan,withUpdateLock} from '../../../scripts/agentos-cli/package-release.ts';
import {withRepoLock} from './native-worktree.ts';
import {poolRoot,regenerableName} from './native-worktree-folder.ts';
import {isLeaderProcess} from './control-generation.ts';

/*
 * Storage clean-up (docs/storage.md). Three classes, safest first:
 *   A  can be made again (node_modules, build output, old downloads, tool output, temp files) in places nobody uses now: automatic.
 *   B  a finished worktree folder: only when clean, no untracked file, no run, no open process, and every commit is reachable from
 *      another ref or first saved as refs/agentos/saved/<id> in the main repository. The branch stays; restorable for 14 days.
 *   C  everything else (uncommitted work, artifacts, attachments, vault, ...): never removed here, listed with the reason.
 * Every candidate is checked again right before it is removed (`guard`), nothing follows a symlink, one lock file keeps two Control
 * generations (or the CLI) from cleaning at once, and the work is done one item at a time with a yield in between.
 */

const childAreas=['node-modules','build-cache'] as const;
const budgetAreas=new Set<StorageArea>([...childAreas,'scratch','temp','tool-output','update-cache']);
/** What an overdue run may clean while agents work: finished sub-agents' folders and closed conversations' scratch. */
const busyAreas=new Set<StorageArea>(['worktree','node-modules','build-cache','scratch']);
const outputFile=/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}\.txt$/;
const updateFile=/\.(?:tgz|tar\.gz|tar\.zst)$/;
const DAY=86_400_000,HOUR=3_600_000,GIB=1024**3;
export interface WorktreeLike {id:string;state:'active'|'finished'|'merged'|'removed';mode:'git'|'copy';repo:string;gitDir:string;dir:string;branch:string|null;sessionId?:string;parentSessionId?:string;createdAt:string;finishedAt:string|null;removedAt:string|null;runIds:string[]}
export type Source=StorageHistoryEntry['source'];
export interface StorageDeps {
 home:string;now?:()=>number;
 /** Null when unknown or a run or durable job is still active. */
 scratchFinished?:(session:string)=>Promise<number|null>;
 tempExecs?:()=>Promise<TempExec[]>;
 /** The real system temp directory; replaced only in filesystem fixtures. */
 systemTemp?:string;
 inventory?:(home:string,now:number,signal?:AbortSignal)=>Promise<StorageUsage>;
 records?:()=>Promise<WorktreeLike[]>;
 protectedPaths?:()=>Promise<string[]>;
 /** Whether a child of this record is running (Control's active runs). */
 runActive?:(record:WorktreeLike)=>boolean|Promise<boolean>;
 /** Working directories of running processes. Throwing means unknown: nothing that needs it is removed. */
 openPaths?:()=>Promise<string[]>;
 space?:()=>Promise<{free:number;total:number}>;
 idle?:()=>boolean|Promise<boolean>;leader?:()=>boolean;
 notify?:(message:string)=>Promise<void>|void;
 onError?:(error:unknown)=>void;
 git?:(args:string[],cwd?:string)=>Promise<string>;
 /** The git worktrees AgentOS keeps and those agents made with git alone (native-worktree.ts). */
 worktrees?:{limit:()=>Promise<number>;setLimit:(limit:number)=>Promise<void>;overview:()=>Promise<StorageWorktreeRepo[]>;sweep:(low:boolean)=>Promise<void>};
 /** Test hook: runs before each item is removed. */
 beforeItem?:(candidate:StorageCandidate)=>Promise<void>;
}
interface Internal {cand:StorageCandidate;fp:Record<string,string>;guard:()=>Promise<string|null>;save?:{dir:string;head:string;ref:string;gitDir:string;branch:string|null;repo:string};trees?:Record<string,string>;worktree?:WorktreeLike;managed?:boolean;externalRoot?:string;gitRemove?:string}
interface Stored {settings:StorageSettings;history:StorageHistoryEntry[];last:number|null;lastLow:number|null;lastChild:number|null;lastBudget:number|null;warned:boolean}
const fingerprint=(s:{dev:number;ino:number;mtimeMs:number;ctimeMs:number;size:number})=>[s.dev,s.ino,s.mtimeMs,s.ctimeMs,s.size].join(':');
const idOf=(...parts:string[])=>createHash('sha256').update(parts.join('\0')).digest('hex').slice(0,16);
const conflict=(text:string,code='revision_conflict')=>new AppError(code,text,409);
const yieldNow=()=>new Promise<void>(done=>setImmediate(done));
const within=(root:string,path:string)=>path===root||path.startsWith(root.endsWith(sep)?root:root+sep);

/** Snapshot an eligible subtree without following links or descending onto another device.
 * The digest detects nested edits, even when the top directory's mtime stays the same. */
async function snapshot(path:string,signal?:AbortSignal,detectGit=false,owner?:number):Promise<{stamp:string;bytes:number;git:boolean;repos:string[];caches:string[];latest:number}|null>{
 const hash=createHash('sha256');let total=0,seen=0,latest=0;const repos=new Set<string>(),caches:string[]=[];
 try{
  const device=(await lstat(path)).dev;
  const walk=async(full:string,relative:string):Promise<void>=>{
   if(signal?.aborted||++seen>300_000)throw new Error('snapshot budget');
   if(seen%200===0)await yieldNow();
   const info=await lstat(full);
   if(info.dev!==device||owner!==undefined&&info.uid!==owner)throw new Error('mount or ownership boundary');
   latest=Math.max(latest,info.mtimeMs,info.ctimeMs);
   if(detectGit&&basename(full)==='.git')repos.add(dirname(full));
   hash.update(JSON.stringify([relative,fingerprint(info),info.mode]));
   if(info.isDirectory()){
    if(await realpath(full)!==full)throw new Error('symlink ancestor');
    const entries=await readdir(full);entries.sort();
    if(detectGit&&entries.includes('HEAD')&&entries.includes('objects')&&basename(full)!=='.git')repos.add(full);
    if(owner!==undefined&&full!==path&&!relative.split('/').includes('.git')&&/^(node_modules|\.venv|dist|build|coverage|\.vite|\.turbo|\.cache|\.parcel-cache|\.next)$/.test(basename(full)))caches.push(full);
    for(const name of entries)await walk(join(full,name),relative+'/'+name);
    if(fingerprint(await lstat(full))!==fingerprint(info))throw new Error('tree changed');
   }else if(info.isFile()&&info.nlink===1)total+=info.blocks*512;
   else if(!info.isFile()&&!info.isSymbolicLink())throw new Error('special file');
  };
  await walk(path,'');return {stamp:hash.digest('hex'),bytes:total,git:repos.size>0,repos:[...repos],caches,latest};
 }catch{return null;}
}
const niceGit=existsSync('/usr/bin/nice');
function defaultGit(args:string[],cwd?:string,extraEnv?:Record<string,string>){
 const [file,all]=niceGit?['/usr/bin/nice',['-n','10','git',...args]] as const:['git',args] as const;
 return new Promise<string>((done,fail)=>execFile(file,[...all],{cwd,timeout:60_000,maxBuffer:8*1024*1024,env:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:process.env.HOME??'',LANG:'C',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0',...extraEnv}},(error,stdout,stderr)=>error?fail(new Error((stderr||error.message).trim().slice(0,300))):done(stdout)));
}
async function defaultSpace(home:string){const s=await statfs(home);return {free:Number(s.bavail)*Number(s.bsize),total:Number(s.blocks)*Number(s.bsize)};}

export class StorageCleaner {
 private progress:StorageProgress={state:'idle',done:0,total:0,bytes:0,current:null};
 private previews=new Map<string,{preview:StoragePreview;internal:Map<string,Internal>}>();
 private busy=false;private scan:AbortController|null=null;private closed=false;private abort:AbortController|null=null;private timer?:NodeJS.Timeout;private chain:Promise<unknown>=Promise.resolve();
 private readonly dir:string;
 private get canWrite(){return !this.closed&&(this.deps.leader??isLeaderProcess)();}
 private requireLeader(){if(!this.canWrite)throw conflict('다른 Control 세대가 호스트를 사용 중입니다.','busy');}
 constructor(private readonly deps:StorageDeps){this.dir=join(deps.home,'storage-clean');}
 private now(){return this.deps.now?.()??Date.now();}
 private git(args:string[],cwd?:string){return (this.deps.git??defaultGit)(args,cwd);}
 private serial<T>(work:()=>Promise<T>){const next=this.chain.then(work);this.chain=next.catch(()=>undefined);return next;}

 // ---- stored state ----
 private async load():Promise<Stored>{
  const file=join(this.dir,'state.json');
  try{
   if(await realpath(file)!==file)throw new Error('storage state link');
   const raw=JSON.parse(await readFile(file,'utf8')) as Partial<Stored>;
   return {settings:StorageSettings.parse({...storageDefaults,...raw.settings}),history:StorageHistoryEntry.array().parse(raw.history??[]),last:raw.last??null,lastLow:raw.lastLow??null,lastChild:raw.lastChild??null,lastBudget:raw.lastBudget??null,warned:raw.warned===true};
  }catch(error){
   if((error as NodeJS.ErrnoException).code!=='ENOENT')throw conflict('정리 상태를 읽을 수 없습니다. 상태 파일을 점검하세요.','storage_state_unreadable');
   return {settings:structuredClone(storageDefaults),history:[],last:null,lastLow:null,lastChild:null,lastBudget:null,warned:false};
  }
 }
 private historyOf(state:Stored,limit:number){
  const start=state.history.length-limit;
  return state.history.filter((entry,index)=>index>=start||entry.items.some(item=>(item.status==='removed'||item.status==='pending')&&item.restore&&item.restore.until>=this.now()));
 }
 private async save(state:Stored){
  await mkdir(this.dir,{recursive:true,mode:0o700});
  const temporary=join(this.dir,'state.json.'+randomUUID()+'.tmp');
  const handle=await open(temporary,'wx',0o600);
  try{await handle.writeFile(JSON.stringify(state));await handle.sync();}finally{await handle.close();}
  await rename(temporary,join(this.dir,'state.json'));
 }
 private async mutate<T>(change:(state:Stored)=>T):Promise<T>{return this.serialState(async()=>{const state=await this.load();const result=change(state);await this.save(state);return result;});}
 private stateChain:Promise<unknown>=Promise.resolve();
 private serialState<T>(work:()=>Promise<T>){const next=this.stateChain.then(work);this.stateChain=next.catch(()=>undefined);return next;}

 private async protectedPath(path:string){
  const roots=await this.deps.protectedPaths?.()??[];
  for(const root of roots){
   const lexical=resolve(root),canonical=await realpath(lexical).catch(()=>lexical);
   if([lexical,canonical].some(p=>within(p,path)||within(path,p)))return true;
  }
  return false;
 }
 private async currentRecord(record:WorktreeLike){return (await this.readRecords()).find(r=>r.id===record.id&&r.dir===record.dir&&r.state===record.state&&r.gitDir===record.gitDir&&r.repo===record.repo&&r.branch===record.branch&&r.finishedAt===record.finishedAt);}
 async settings(patch?:unknown):Promise<StorageSettings>{
  if(patch===undefined)return (await this.load()).settings;
  const parsed=StorageSettings.partial().parse(patch);
  this.requireLeader();const release=await this.lock();try{
   const settings=await this.mutate(state=>{state.settings=StorageSettings.parse({...state.settings,...parsed});return state.settings;});
   this.previews.clear();return settings;
  }finally{await release();}
 }
 async space(){
  const settings=(await this.load()).settings,{free,total}=await (this.deps.space?.()??defaultSpace(this.deps.home));
  return {free,total,low:total>0&&(free/total*100<settings.lowSpacePercent||free<settings.lowSpaceGb*GIB)};
 }
 private usage:StorageUsage|null=null;
 private attemptedUsage=-Infinity;
 private usageProbe:Promise<void>|null=null;
 private usageAbort:AbortController|null=null;
 private refreshUsage():Promise<void>{
  if(this.usageProbe)return this.usageProbe;
  const now=this.now();
  if(this.closed||now-this.attemptedUsage<30*60_000)return Promise.resolve();
  this.attemptedUsage=now;
  const abort=this.usageAbort=new AbortController();
  this.usageProbe=Promise.resolve().then(()=> (this.deps.inventory??measureStorageHome)(this.deps.home,now,abort.signal)).then(sample=>{this.usage=sample;},error=>{
   if(!abort.signal.aborted)this.deps.onError?.(error);
  }).finally(()=>{this.usageProbe=null;this.usageAbort=null;});
  return this.usageProbe;
 }
 private budgetOf(settings:StorageSettings,total:number):StorageBudget|null{
  if(!this.usage||this.now()-this.usage.at>HOUR||total<=0)return null;
  const limit=settings.budgetGb===null?defaultBudgetBytes(total):settings.budgetGb*GIB;
  return {...this.usage,limit,exceeded:this.usage.used>limit};
 }
 async budget(refresh=false):Promise<StorageBudget|null>{
  if(refresh)await this.refreshUsage();
  const [settings,space]=await Promise.all([this.settings(),this.space()]);return this.budgetOf(settings,space.total);
 }
 async view():Promise<StorageView>{
  const state=await this.load();
  const space=await this.space();
  return {settings:state.settings,space,budget:this.budgetOf(state.settings,space.total),progress:{...this.progress},history:this.historyOf(state,30).reverse(),last:state.last,next:state.settings.enabled?(state.last===null?this.now():state.last+state.settings.intervalHours*HOUR):null};
 }

 // ---- worktrees per repository ----
 private overview:{at:number;value:Promise<StorageWorktreeRepo[]>}|null=null;
 /** Read with git from every known repository, so at most every half minute; `limit` sets the number of folders first. */
 async worktrees(limit?:unknown):Promise<StorageWorktrees>{
  const {worktrees}=this.deps;
  if(!worktrees)return {limit:0,repos:[]};
  if(limit!=null){
   this.requireLeader();
   await worktrees.setLimit(WorktreePoolLimit.parse(limit));
   await worktrees.sweep(false);this.overview=null;
  }
  if(!this.overview||this.now()-this.overview.at>30_000)this.overview={at:this.now(),value:worktrees.overview()};
  try{return {limit:await worktrees.limit(),repos:await this.overview.value};}
  catch(error){this.overview=null;throw error;}
 }

 // ---- scan ----
 private async roots(){
  const home=await realpath(this.deps.home);
  return {home,worktrees:join(home,'worktrees')};
 }
 private async readRecords():Promise<WorktreeLike[]>{
  if(this.deps.records)return this.deps.records();
  try{const parsed=JSON.parse(await readFile(join(this.deps.home,'native-agent','worktrees.json'),'utf8')) as unknown;return Array.isArray(parsed)?parsed as WorktreeLike[]:[];}catch{return [];}
 }
 /** A directory that is not a symlink and whose real path stays under `root`. */
 private async safeDir(root:string,path:string):Promise<string|null>{
  try{
   const info=await lstat(path);if(info.isSymbolicLink()||!info.isDirectory())return null;
   const real=await realpath(path);return real===resolve(path)&&within(root,real)&&real!==root?real:null;
  }catch{return null;}
 }
 private async findNamed(dir:string,names:Set<string>,depth:number,out:string[]=[]):Promise<string[]>{
  let entries;try{entries=await readdir(dir,{withFileTypes:true});}catch{return out;}
  for(const entry of entries){
   if(entry.name==='.git'||!entry.isDirectory())continue;
   const full=join(dir,entry.name);
   if(names.has(entry.name)){out.push(full);continue;}
   if(depth>0&&entry.name!=='node_modules')await this.findNamed(full,names,depth-1,out);
  }
  return out;
 }
 private async tracked(dir:string,path:string,extra:string[]=[]):Promise<boolean>{
  // A directory with tracked files is source, not output: only what git ignores is a build result.
  try{await this.git([...extra,'check-ignore','-q','--',path],dir);return (await this.git([...extra,'ls-files','-z','--',path],dir))==='';}catch{return false;}
 }
 private refusal(area:StorageArea,label:string,paths:string[],refused:string,ageDays=0):StorageCandidate{
  return {id:idOf('C',area,...paths),area,class:'C',label,paths,bytes:0,ageDays,reason:refused,refused};
 }

 /** All candidates of one worktree record: [candidates, internals]. */
 private async inspectWorktree(record:WorktreeLike,ctx:{roots:{worktrees:string};open:string[]|null;settings:StorageSettings;now:number;want:ReadonlySet<StorageArea>},opts:{measureBytes:boolean;capture?:boolean;signal?:AbortSignal}):Promise<Internal[]>{
  const {settings,now}=ctx,label=basename(dirname(record.dir))+'/'+basename(record.dir);
  const root=await this.safeDir(ctx.roots.worktrees,record.dir);
  const exists=await lstat(record.dir).then(()=>true,()=>false);
  if(!exists)return [];
  const refuse=(reason:string,paths=[record.dir],age=0):Internal[]=>[{cand:this.refusal('worktree',label,paths,reason,age),fp:{},guard:async()=>reason}];
  if(!root)return refuse('AgentOS 워크트리 폴더 밖이거나 심볼릭 링크라서 건드리지 않습니다.');
  if(await this.protectedPath(root))return refuse('소유자가 선택한 프로젝트 경로라 그대로 둡니다.');
  if(!['finished','merged'].includes(record.state)||!this.deps.runActive||await this.deps.runActive(record))return refuse('실행 중이거나 이어갈 수 있는 실행이 있습니다.');
  const since=Date.parse(record.finishedAt??record.removedAt??record.createdAt),age=Number.isFinite(since)?now-since:0,ageDays=Math.floor(age/DAY);
  if(ctx.open===null)return refuse('열려 있는 프로세스를 확인할 수 없어 건너뜁니다.',[root],ageDays);
  if(ctx.open.some(path=>within(root,path)))return refuse('이 폴더를 작업 폴더로 쓰는 프로세스가 있습니다.',[root],ageDays);
  if(age<settings.moduleHours*HOUR)return refuse('끝난 지 '+Math.floor(age/HOUR)+'시간: 이어서 작업할 수 있어 기다립니다.',[root],ageDays);
  const out:Internal[]=[];
  // B first: when the whole folder can go, node_modules and build output go with it.
  let blocked='';
  if(!ctx.want.has('worktree')){/* A-only scan never inspects B. */}
  else if(record.mode!=='git')blocked='git 저장소가 아닌 복사본이라 복원할 수 없습니다.';
  else if(age<settings.worktreeDays*DAY)blocked='끝난 지 '+ageDays+'일: 폴더는 '+settings.worktreeDays+'일 뒤부터 정리합니다.';
  else {
   const verdict=await this.checkClean(record,root);
   if(typeof verdict==='string')blocked=verdict;
   // When only node_modules or build output was chosen, a clean old worktree is still handled below (never the whole folder).
   else if(ctx.want.has('worktree')){
    const tree=opts.capture===false?null:await snapshot(root,opts.signal);
    if(opts.capture!==false&&!tree)return refuse('변경된 파일·마운트 또는 점검 한도가 있어 안전하게 확인할 수 없습니다.',[root],ageDays);
    const bytes=opts.measureBytes?tree?.bytes??0:0,stamp=await lstat(root).then(fingerprint,()=>'');
    const cand:StorageCandidate={id:idOf('B',root),area:'worktree',class:'B',label,paths:[root],bytes,ageDays,reason:'끝난 지 '+ageDays+'일 · 변경 없음 · 브랜치 '+(verdict.branch??'(없음)')+' 유지'+(verdict.save?' · 현재 커밋을 별도 참조에 고정한 뒤 정리':'')+' · 14일 안에 복원 가능',saves:verdict.save||undefined};
    const fp={[root]:stamp+':'+verdict.head};
    const self:Internal={cand,fp,worktree:record,...tree?{trees:{[root]:tree.stamp}}:{},save:{dir:root,head:verdict.head,ref:'refs/agentos/saved/'+idOf(record.id,verdict.head),gitDir:record.gitDir,branch:verdict.branch,repo:record.repo},
     guard:async()=>{
      const current=await this.currentRecord(record);if(!current)return '워크트리 기록이 바뀌었습니다.';
      const again=await this.inspectWorktree(current,{...ctx,now:this.now(),open:await this.openNow()},{measureBytes:false,capture:false});
      const found=again.find(item=>item.cand.id===cand.id&&item.cand.class==='B');
      if(!found)return again.find(item=>item.cand.class==='C')?.cand.refused??'조건이 바뀌어 건너뜁니다.';
      return found.fp[root]===fp[root]?null:'미리보기 뒤 커밋이나 폴더가 바뀌었습니다.';
     }};
    return [self];
   }
  }
  if(record.mode==='git'){
   // A: node_modules and ignored build output of a finished worktree.
   const modules:string[]=[];
   for(const path of await this.findNamed(root,new Set(['node_modules']),3))if(await this.tracked(root,path))modules.push(path);
   const builds:string[]=[];
   for(const path of await this.findNamed(root,new Set(['dist','.vite','.vitest-cache','.turbo']),2))if(await this.tracked(root,path,record.mode==='git'?[]:['--git-dir='+record.gitDir,'--work-tree='+root]))builds.push(path);
   for(const [area,paths] of [['node-modules',modules],['build-cache',builds]] as const){
    if(!ctx.want.has(area)||!paths.length)continue;
    const stamps:Record<string,string>={},trees:Record<string,string>={};let bytes=0;
    for(const path of paths){
     const info=await lstat(path).catch(()=>null);if(!info?.isDirectory()||!await this.safeDir(root,path))continue;
     if(opts.capture!==false){
      const tree=await snapshot(path,opts.signal);
      if(!tree){out.push(...refuse('변경된 파일·마운트 또는 점검 한도가 있어 안전하게 확인할 수 없습니다.',[path],ageDays));continue;}
      trees[path]=tree.stamp;if(opts.measureBytes)bytes+=tree.bytes;
     }
     stamps[path]=fingerprint(info);
    }
    const real=Object.keys(stamps);if(!real.length)continue;
    const cand:StorageCandidate={id:idOf('A',area,...real),area,class:'A',label,paths:real,bytes,ageDays,reason:'끝난 지 '+ageDays+'일 · 다시 만들 수 있음'+(blocked?' · '+blocked:'')};
    out.push({cand,fp:stamps,trees,worktree:record,guard:async()=>{
     const current=await this.currentRecord(record);if(!current)return '워크트리 기록이 바뀌었습니다.';
     const again=await this.inspectWorktree(current,{...ctx,now:this.now(),open:await this.openNow()},{measureBytes:false,capture:false});
     const found=again.find(item=>item.cand.id===cand.id);
     if(!found)return again.find(item=>item.cand.class==='C')?.cand.refused??'조건이 바뀌어 건너뜁니다.';
     return Object.keys(stamps).every(path=>found.fp[path]===stamps[path])?null:'미리보기 뒤 폴더가 바뀌었습니다.';
    }});
   }
  }
  if(blocked&&age>=settings.worktreeDays*DAY)out.push(...refuse(blocked,[root],ageDays));
  return out;
 }
 private async openNow():Promise<string[]|null>{try{return await (this.deps.openPaths??openProcessPaths)();}catch{return null;}}

 /** B checks: a clean checkout whose commits survive. A string is the reason it stays. */
 private async checkClean(record:WorktreeLike,root:string):Promise<string|{head:string;branch:string|null;save:boolean}>{
  try{
   const dotGit=await lstat(join(root,'.git')).catch(()=>null);
   if(!dotGit?.isFile()||dotGit.size>4096)return '연결된 git 워크트리가 아닙니다.';
   const pointer=/^gitdir: (.+)$/.exec((await readFile(join(root,'.git'),'utf8')).trim())?.[1];
   if(!pointer||!within(join(record.gitDir,'worktrees'),resolve(root,pointer)))return 'Git 워크트리 기록이 일치하지 않습니다.';
   const gitDir=(await this.git(['rev-parse','--absolute-git-dir'],root)).trim();
   const common=(await this.git(['rev-parse','--path-format=absolute','--git-common-dir'],root)).trim();
   if(common!==record.gitDir||!within(join(common,'worktrees'),gitDir)||await realpath(gitDir)!==gitDir)return 'Git 워크트리 기록이 일치하지 않습니다.';
   for(const name of ['rebase-merge','rebase-apply','MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','BISECT_LOG','locked'])if(existsSync(join(gitDir,name)))return '병합·리베이스·체리픽 중이거나 잠겨 있습니다 ('+name+').';
   const status=(await this.git(['--no-optional-locks','status','--porcelain=v1','--untracked-files=all','--ignore-submodules=none'],root)).split('\n').filter(Boolean);
   if(status.length)return '커밋하지 않은 변경 또는 추적하지 않는 파일 '+status.length+'개 ('+status.slice(0,3).map(line=>line.slice(3)).join(', ')+')가 있어 그대로 둡니다.';
   // Ignored files are not in git either: only what can be made again (node_modules, build output, tool output) may go with the folder.
   const ignored=(await this.git(['ls-files','-z','--others','--ignored','--exclude-standard','--directory'],root)).split('\0').filter(Boolean).filter(path=>!regenerableName.test(path.replace(/\/$/,'').split('/').pop()!));
   if(ignored.length)return '.gitignore에 가려진 파일 '+ignored.length+'개 ('+ignored.slice(0,3).join(', ')+')는 다시 만들 수 없을 수 있어 그대로 둡니다.';
   const head=(await this.git(['rev-parse','HEAD'],root)).trim();
   const branch=(await this.git(['symbolic-ref','-q','--short','HEAD'],root).catch(()=>'')).trim()||null;
   if(branch!==record.branch)return 'Git 브랜치가 워크트리 기록과 일치하지 않습니다.';
   const refs=(await this.git(['for-each-ref','--contains',head,'--format=%(refname)','refs/heads','refs/remotes','refs/tags'],root)).split('\n').filter(Boolean);
   const own=refs.filter(ref=>ref!=='refs/heads/'+(branch??''));
   return {head,branch,save:own.length===0};
  }catch(error){return '상태를 확인하지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,120);}
 }

 private async fileGroup(area:'tool-output'|'update-cache'|'temp',label:string,dir:string,files:{path:string;fp:string;mtime:number;blocks:number}[],reason:(ageDays:number)=>string,now:number):Promise<Internal|null>{
  if(!files.length)return null;
  const paths=files.map(f=>f.path),fp=Object.fromEntries(files.map(f=>[f.path,f.fp])),oldest=Math.min(...files.map(f=>f.mtime));
  const bytes=files.reduce((sum,f)=>sum+f.blocks,0);
  const cand:StorageCandidate={id:idOf('A',area,dir),area,class:'A',label,paths,bytes,ageDays:Math.floor((now-oldest)/DAY),reason:reason(Math.floor((now-oldest)/DAY))};
  // Files are compared one by one when removed (fp), so the guard only needs the folder to be where it was.
  return {cand,fp,guard:async()=>{const o=await this.openNow();return o===null||o.some(p=>within(dir,p))?'사용 중인지 확인할 수 없습니다.':null;}};
 }
 private async oldFiles(dir:string,olderThan:number,{keep=0,cap=100,filter=(_name:string):boolean=>true}={}){
  const out:{path:string;fp:string;mtime:number;blocks:number}[]=[];
  let entries;try{entries=await readdir(dir,{withFileTypes:true});}catch{return out;}
  const all:typeof out=[];
  for(const entry of entries){
   if(!entry.isFile()||!filter(entry.name))continue;const path=join(dir,entry.name),info=await lstat(path).catch(()=>null);
   if(!info||!info.isFile())continue;
   all.push({path,fp:fingerprint(info),mtime:info.mtimeMs,blocks:info.nlink===1?info.blocks*512:0});
  }
  all.sort((a,b)=>b.mtime-a.mtime);
  for(const file of all.slice(keep))if(file.mtime<olderThan&&out.length<cap)out.push(file);
  return out;
 }

 private async scratchItems(home:string,settings:StorageSettings,open:string[]|null,signal:AbortSignal):Promise<Internal[]>{
  const items:Internal[]=[];
  if(!this.deps.scratchFinished)return items;
  for(const base of [scratchRoot(home),workspaceScratchRoot(home)]){
   if(!await this.safeDir(home,base))continue;
   for(const name of await readdir(base).catch(()=>[])){
    if(signal.aborted)break;
    const path=join(base,name),session=scratchSession(name);
    if(!session)continue;
    const eligible=async(paths:string[]|null,hours:number)=>{
     const ended=await this.deps.scratchFinished!(session);
     if(ended===null||this.now()-ended<hours*HOUR)return '최근 실행했거나 종료 시각을 확인할 수 없습니다.';
     const info=await lstat(path).catch(()=>null);
     if(!info?.isDirectory()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0||!await this.safeDir(home,path)||await this.protectedPath(path))return '폴더 위치나 소유권을 확인할 수 없습니다.';
     if(!paths||paths.some(p=>within(path,p)))return '프로세스가 사용 중이거나 확인할 수 없습니다.';
     return null;
    };
    const info=await lstat(path).catch(()=>null),why=await eligible(open,settings.tempHours),tree=!why&&info?await snapshot(path,signal,true):null;
    if(why||!info||!tree||tree.git){
     const cand=this.refusal('scratch',name,[path],why??(tree?.git?'Git 저장소가 있어 보존합니다.':'폴더를 확인할 수 없습니다.'));
     items.push({cand,fp:{},guard:async()=>cand.reason});continue;
    }
    const cand:StorageCandidate={id:idOf('A','scratch',path),area:'scratch',class:'A',label:name,paths:[path],bytes:tree.bytes,ageDays:Math.floor((this.now()-(await this.deps.scratchFinished(session)??this.now()))/DAY),reason:'대화 종료 후 임시 폴더 보존 기간 경과'};
    items.push({cand,fp:{[path]:fingerprint(info)},trees:{[path]:tree.stamp},managed:true,guard:async()=>eligible(await this.openNow(),(await this.settings()).tempHours)});
   }
  }
  return items;
 }

 /** These commands never write an index or invoke configured fsmonitor, hooks, or filters. */
 private async tempGit(dir:string,args:string[]){
  const checked=['-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',...args];
  return this.deps.git?this.deps.git(checked,dir):defaultGit(checked,dir,{GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'});
 }
 private async tempRepository(dir:string){
  if(await realpath(dir)!==dir||!(await lstat(dir)).isDirectory())throw new Error('Git 경로가 안전하지 않습니다.');
  const dot=await lstat(join(dir,'.git'));
  if(!dot.isFile()&&!dot.isDirectory()||dot.isSymbolicLink())throw new Error('Git 메타데이터가 일반 폴더/파일이 아닙니다.');
  if((await this.tempGit(dir,['rev-parse','--show-toplevel'])).trim()!==dir)throw new Error('Git 루트를 확인할 수 없습니다.');
  return dot;
 }
 private async tempGitWhole(dir:string):Promise<string|null>{
  const dot=await this.tempRepository(dir);
  const config=await this.tempGit(dir,['config','--null','--list']);
  if(config.split('\0').some(item=>/^filter\.|^core\.(?:worktree|attributesfile)\n/i.test(item)))throw new Error('별도 Git 필터/작업 경로 설정이 있습니다.');
  if((await this.tempGit(dir,['ls-files','-v','-z'])).split('\0').some(item=>/^[a-zS] /.test(item)))throw new Error('Git에서 변경을 숨길 수 있는 인덱스 플래그가 있습니다.');
  if(await this.tempGit(dir,['status','--porcelain=v1','--untracked-files=all','--ignored=matching']))throw new Error('변경·미추적·무시된 파일이 있습니다.');
  const count=await this.tempGit(dir,['rev-list','--count','--all','--reflog','HEAD','--not','--remotes']);
  if(count.trim()!=='0')throw new Error('원격 추적 참조에 없는 커밋이 있습니다.');
  if((await this.tempGit(dir,['fsck','--full','--no-reflogs','--unreachable'])).trim())throw new Error('도달할 수 없는 Git 객체가 있습니다.');
  const common=(await this.tempGit(dir,['rev-parse','--path-format=absolute','--git-common-dir'])).trim();
  if(!common.startsWith('/')||await realpath(common)!==common||!(await lstat(common)).isDirectory())throw new Error('Git 공용 경로가 안전하지 않습니다.');
  const list=(await this.tempGit(dir,['worktree','list','--porcelain','-z'])).split('\0');
  if(!list.includes('worktree '+dir))throw new Error('등록된 Git 워크트리가 아닙니다.');
  if(dot.isDirectory()){
   if(common!==join(dir,'.git')||list.filter(line=>line.startsWith('worktree ')).length!==1)throw new Error('다른 워크트리의 Git 메타데이터가 있습니다.');
   return null;
  }
  if(within(dir,common)||list.find(line=>line.startsWith('worktree '))==='worktree '+dir)throw new Error('공용 Git 디렉터리를 보존해야 합니다.');
  return common;
 }
 private async systemTempItems(open:string[]|null,signal:AbortSignal):Promise<Internal[]>{
  const root=this.deps.systemTemp??(process.platform==='darwin'?'/private/tmp':'/tmp'),uid=process.getuid?.(),items:Internal[]=[];
  if(uid===undefined||!this.deps.tempExecs||!this.deps.scratchFinished||await realpath(root).catch(()=>null)!==root)return items;
  const device=(await lstat(root)).dev;
  const proofs=new Map<string,TempProof[]>();
  for(const row of await this.deps.tempExecs()){
   const proof=tempProof(row);if(!proof)continue;
   const group=proofs.get(proof.name)??[];group.push(proof);proofs.set(proof.name,group);
  }
  for(const [name,group] of proofs){
   if(signal.aborted)break;
   const entry=join(root,name),info=await lstat(entry).catch(()=>null);
   if(!info?.isDirectory()||info.uid!==uid||info.dev!==device||await realpath(entry).catch(()=>null)!==entry)continue;
   // Bind the evidence to this directory instance, not just a name someone could reuse later.
   const proof=group.find(p=>info.birthtimeMs>0&&info.birthtimeMs>=p.started-1000&&info.birthtimeMs<=p.ended+1000);
   if(!proof)continue;
   const refuse=(text:string)=>{const cand=this.refusal('system-tmp',name,[entry],text);items.push({cand,fp:{},guard:async()=>text});};
   const eligible=async(paths:string[]|null)=>{
    const current=await lstat(entry).catch(()=>null);
    if(!current?.isDirectory()||current.uid!==uid||current.dev!==device||current.ino!==info.ino||current.birthtimeMs!==info.birthtimeMs||await realpath(entry).catch(()=>null)!==entry||await this.protectedPath(entry))return '임시 폴더의 위치 또는 소유권이 바뀌었습니다.';
    if(!paths||paths.some(p=>within(entry,p)))return '열린 파일 또는 현재 디렉터리 사용을 확인할 수 없습니다.';
    const ended=await this.deps.scratchFinished!(proof.session);
    if(ended===null||this.now()-ended<DAY)return '최근 실행했거나 종료 여부를 확인할 수 없습니다.';
    return null;
   };
   const why=await eligible(open);
   if(why){refuse(why);continue;}
   const tree=await snapshot(entry,signal,true,uid);
   if(!tree){refuse('내용·소유권을 확인할 수 없습니다.');continue;}
   const age=this.now()-Math.max(tree.latest,await this.deps.scratchFinished(proof.session)??this.now());
   if(age<DAY){refuse('폴더 또는 파일 변경 후 24시간이 지나지 않았습니다.');continue;}
   const cacheAllowed=async(cache:string)=>{
    const repo=tree.repos.filter(dir=>within(dir,cache)).sort((a,b)=>b.length-a.length)[0];
    if(!repo)return true;
    try{
     await this.tempRepository(repo);
     const rel=cache.slice(repo.length+1);
     if(await this.tempGit(repo,['ls-files','--',rel]))return false;
     await this.tempGit(repo,['check-ignore','--',rel]);return true;
    }catch{return false;}
   };
   const add=async(path:string,data:NonNullable<Awaited<ReturnType<typeof snapshot>>>,klass:'A'|'B',gitRemove?:string)=>{
    const file=await lstat(path).catch(()=>null);if(!file?.isDirectory())return;
    const cand:StorageCandidate={id:idOf(klass,'system-tmp',path),area:'system-tmp',class:klass,label:klass==='B'?name:path.slice(root.length+1),paths:[path],bytes:data.bytes,ageDays:Math.floor(age/DAY),reason:klass==='A'?'실행 기록으로 확인된 임시 폴더의 재생성 가능한 파일':'3일 유휴 · 실행 기록 확인 · 복원되지 않음'};
    items.push({cand,fp:{[path]:fingerprint(file)},trees:{[path]:data.stamp},externalRoot:root,gitRemove,managed:true,guard:async()=>{
     const blocked=await eligible(await this.openNow());if(blocked)return blocked;
     // Compare the whole entry, including outside a cache, so edits after preview stay safe.
     if((await snapshot(entry,this.abort?.signal,true,uid))?.stamp!==tree.stamp)return '미리보기 뒤 임시 폴더 내용이 바뀌었습니다.';
     if(klass==='A'&&!await cacheAllowed(path))return 'Git에서 캐시를 추적하는지 확인할 수 없습니다.';
     if(klass==='B'&&tree.git&&await this.tempGitWhole(entry)!==(gitRemove??null))return 'Git 상태가 바뀌었습니다.';
     return null;
    }});
   };
   if(age>=3*DAY){
    try{
     if(tree.git&&(tree.repos.length!==1||tree.repos[0]!==entry))throw new Error('내부 Git 저장소가 있어 전체 폴더를 보존합니다.');
     const common=tree.git?await this.tempGitWhole(entry):null;
     await add(entry,tree,'B',common??undefined);continue;
    }catch(error){refuse(error instanceof Error?error.message.slice(0,150):'Git 상태를 확인할 수 없습니다.');}
   }else refuse('전체 폴더 보존 기간(3일)이 지나지 않았습니다.');
   for(const cache of tree.caches){
    if(signal.aborted)break;
    if(tree.caches.some(parent=>parent!==cache&&within(parent,cache))||tree.repos.some(repo=>within(cache,repo)))continue;
    if(!await cacheAllowed(cache))continue;
    // A single item per entry avoids deleting siblings after the whole-entry fingerprint has changed.
    const data=await snapshot(cache,signal,true,uid);if(data&&!data.git){await add(cache,data,'A');break;}
   }
  }
  return items;
 }

 private async releaseItems(home:string,open:string[]|null,signal:AbortSignal):Promise<Internal[]>{
  if(await this.updateBusy(home))return [];
  const use=open?await releaseProcessUse(open).catch(()=>()=>true):()=>true;
  const rows=await releaseRetentionPlan(home,{use}).catch(()=>[]),items:Internal[]=[];
  for(const row of rows){
   if(signal.aborted)break;
   const info=await lstat(row.path).catch(()=>null);if(!info?.isDirectory())continue;
   const ageDays=Math.max(0,Math.floor((this.now()-info.mtimeMs)/DAY));
   const reason=row.reason??(await this.protectedPath(row.path)?'보호 경로입니다.':null);
   const tree=reason?null:await snapshot(row.path,signal);
   if(!tree){
    const cand=this.refusal('releases',row.version,[row.path],reason??'릴리스 내용을 확인할 수 없습니다.',ageDays);
    items.push({cand,fp:{},guard:async()=>cand.reason});continue;
   }
   const cand:StorageCandidate={id:idOf('A','releases',row.path),area:'releases',class:'A',label:row.version,paths:[row.path],bytes:tree.bytes,ageDays,reason:'보존 대상이 아닌 릴리스 · 다시 설치 가능'};
   items.push({cand,fp:{[row.path]:fingerprint(info)},trees:{[row.path]:tree.stamp},managed:true,guard:async()=>{
    const paths=await this.openNow();if(!paths)return '열린 파일을 확인할 수 없습니다.';
    const again=(await releaseRetentionPlan(home,{use:await releaseProcessUse(paths)})).find(item=>item.path===row.path);
    return !again?'릴리스 위치를 확인할 수 없습니다.':again.reason;
   }});
  }
  return items;
 }

 /** Everything that could be removed or is left alone and why. Read-only. */
 async preview(areas:readonly StorageArea[]=storageAreas,opts:{signal?:AbortSignal;measureBytes?:boolean}={}):Promise<StoragePreview>{
  if(this.busy||this.scan||this.closed)throw conflict('저장 공간을 이미 점검하거나 정리 중입니다.','busy');
  const controller=this.scan=new AbortController(),signal=opts.signal?AbortSignal.any([controller.signal,opts.signal]):controller.signal;
  this.progress={state:'scanning',done:0,total:0,bytes:0,current:null};
  try{
  const state=await this.load(),settings=state.settings,now=this.now(),roots=await this.roots(),internal=new Map<string,Internal>(),want=new Set(areas);
   const records=await this.readRecords();this.progress.total=records.length;
   const open=await this.openNow(),known=new Set<string>();
   if(want.has('releases'))for(const item of await this.releaseItems(roots.home,open,signal))internal.set(item.cand.id,item);
   if(want.has('system-tmp'))for(const item of await this.systemTempItems(open,signal))internal.set(item.cand.id,item);
   if(want.has('scratch'))for(const item of await this.scratchItems(roots.home,settings,open,signal))internal.set(item.cand.id,item);
   for(const record of records){
    if(signal.aborted)break;
    this.progress.done++;this.progress.current=basename(record.dir);await yieldNow();
    try{known.add(resolve(record.dir));}catch{/* ignore */}
    if(!['worktree','node-modules','build-cache'].some(area=>want.has(area as StorageArea)))continue;
    for(const item of await this.inspectWorktree(record,{roots,open,settings,now,want},{measureBytes:opts.measureBytes!==false,signal}))
     if(item.cand.class==='C'||want.has(item.cand.area))internal.set(item.cand.id,item);
   }
   // Class C inventory: no content is opened here (including private state and attachments).
   const protectedReasons:Record<string,string>={
    artifacts:'산출물과 프로젝트 파일입니다.',library:'라이브러리·볼트·가져온 자료입니다.',private:'비공개 설정·볼트·인증 데이터입니다.',
    'native-agent':'대화 기록·첨부·재개 상태입니다.', 'native-workspace':'에이전트 파일·커밋되지 않은 작업입니다. 오래된 전용 도구 출력만 따로 검사합니다.',
    'main-workspace':'사용 중이거나 보관된 작업 공간입니다.', releases:'현재·롤백·실행 중인 릴리스를 보존합니다. 나머지는 별도로 검사합니다.',
    s:'대화별 임시 폴더의 상위 경로입니다. 하위 폴더를 별도로 검사합니다.',deps:'패키지 관리자가 공유하는 의존성 저장소입니다.',
    current:'활성 릴리스 링크입니다.', update:'설치·롤백 상태입니다. 오래된 다운로드만 따로 검사합니다.',
    'upgrade-releases':'업그레이드/롤백 데이터입니다.', metrics:'기록 및 시스템 상태입니다.',
    browser:'브라우저 프로필 및 상태입니다. 전용 임시 폴더만 따로 검사합니다.',runtime:'런타임 데이터입니다.',
    'host-agents':'호스트 에이전트 상태입니다.','linux-computers':'컴퓨터 이미지 및 실행 데이터입니다.',vz:'가상 컴퓨터 이미지 및 상태입니다.',
   };
   if(want.size===storageAreas.length)for(const entry of await readdir(roots.home,{withFileTypes:true})){
    if(entry.name==='worktrees')continue;
    const path=join(roots.home,entry.name),reason=protectedReasons[entry.name]??'안전하게 다시 만들 수 있는 데이터인지 확인되지 않아 그대로 둡니다.';
    const item=this.refusal('worktree',entry.name,[path],entry.isSymbolicLink()?reason+' 심볼릭 링크는 따라가지 않습니다.':reason);
    internal.set(item.id,{cand:item,fp:{},guard:async()=>reason});
   }
   // Folders under worktrees/ that no record knows: never removed.
   if(want.has('worktree')&&await this.safeDir(roots.home,roots.worktrees))for(const repo of await readdir(roots.worktrees,{withFileTypes:true}).catch(()=>[])){
    // Free folders wait there for the next task (native-worktree-folder.ts); the worktree overview counts them.
    if(!repo.isDirectory()||repo.name===poolRoot)continue;
    for(const child of await readdir(join(roots.worktrees,repo.name),{withFileTypes:true}).catch(()=>[])){
     const dir=join(roots.worktrees,repo.name,child.name);if((!child.isDirectory()&&!child.isSymbolicLink())||known.has(dir))continue;
     const item=this.refusal('worktree',repo.name+'/'+child.name,[dir],'워크트리 기록에 없는 폴더라 무엇인지 알 수 없어 그대로 둡니다.');
     internal.set(item.id,{cand:item,fp:{},guard:async()=>item.refused!});
    }
   }
   const add=(item:Internal|null)=>{if(item)internal.set(item.cand.id,item);};
   if(want.has('tool-output')){
    const cut=now-settings.toolOutputDays*DAY,dirs=new Map<string,WorktreeLike|null>([[join(roots.home,'native-workspace','.agentos','tool-output'),null]]);
    for(const base of [join(roots.home,'native-workspace')])if(await this.safeDir(roots.home,base))for(const e of await readdir(base,{withFileTypes:true}).catch(()=>[]))if(e.isDirectory())dirs.set(join(base,e.name,'.agentos','tool-output'),null);
    for(const record of records){
     if(record.state==='active'||await this.deps.runActive?.(record))continue;const root=await this.safeDir(roots.worktrees,record.dir);if(root)dirs.set(join(root,'.agentos','tool-output'),record);
    }
    for(const [dir,record] of dirs){
     if(signal.aborted)break;
     // The folder itself must be a real directory inside AgentOS's own places.
     const info=await lstat(dir).catch(()=>null);if(!info||info.isSymbolicLink()||!info.isDirectory())continue;
     const real=await realpath(dir).catch(()=>'');if(real!==resolve(dir)||!within(roots.home,real)||await this.protectedPath(real)||!open||open.some(p=>within(record?.dir??real,p))||!record&&!await this.idle())continue;
     const group=await this.fileGroup('tool-output',dir.replace(roots.home+sep,'~/'),dir,await this.oldFiles(dir,cut,{filter:name=>outputFile.test(name)}),age=>'도구 출력 '+age+'일 이상 지남 · 임시 로그',now);
     if(group){const guard=group.guard;group.guard=async()=>{
      const current=record?await this.currentRecord(record):null;
      if(record?(!current||await this.deps.runActive?.(current)):!await this.idle())return '작업 공간을 다시 사용 중입니다.';
      return guard();
     };add(group);}
    }
   }
   if(want.has('update-cache')){
    const dir=join(roots.home,'update','cache'),info=await lstat(dir).catch(()=>null);
    if(info?.isDirectory()&&await this.safeDir(roots.home,dir)&&!await this.protectedPath(dir)&&!await this.updateBusy(roots.home)&&open&&!open.some(p=>within(dir,p)))add(await this.fileGroup('update-cache','update/cache',dir,await this.oldFiles(dir,now-2*DAY,{keep:settings.updateKeep,filter:name=>updateFile.test(name)}),()=>'새 버전을 받으면 다시 내려받는 업데이트 파일 · 최신 '+settings.updateKeep+'개 유지',now));
   }
   if(want.has('temp')){
    const cut=now-settings.tempHours*HOUR,uid=process.getuid?.();
    const places:{dir:string;filter:(name:string)=>boolean}[]=[{dir:join(roots.home,'browser','tmp'),filter:()=>true}];
    for(const place of places){
     if(!await this.safeDir(roots.home,place.dir))continue;
     for(const entry of await readdir(place.dir,{withFileTypes:true}).catch(()=>[])){
      if(!place.filter(entry.name))continue;
      const path=join(place.dir,entry.name),info=await lstat(path).catch(()=>null);
      if(!info||info.isSymbolicLink()||info.mtimeMs>=cut||(uid!==undefined&&info.uid!==uid))continue;
      if(!info.isDirectory()&&!info.isFile())continue;
      if(signal.aborted)break;
      if(!open||open.some(p=>within(path,p))||await this.protectedPath(path))continue;
      const tree=info.isDirectory()?await snapshot(path,signal,true):null;if(info.isDirectory()&&!tree)continue;
      const bytes=opts.measureBytes===false?0:tree?.bytes??(info.nlink===1?info.blocks*512:0),ageDays=Math.floor((now-info.mtimeMs)/DAY);
      const cand:StorageCandidate={id:idOf('A','temp',path),area:'temp',class:'A',label:entry.name,paths:[path],bytes,ageDays,reason:'임시 항목 '+Math.max(ageDays,1)+'일 이상 지남'};
      const fp={[path]:fingerprint(info)};
      internal.set(cand.id,{cand,fp,...tree?{trees:{[path]:tree.stamp}}:{},guard:async()=>{const again=await lstat(path).catch(()=>null);if(!again||again.isSymbolicLink())return '사라졌거나 링크로 바뀌었습니다.';const o=await this.openNow();if(o===null||o.some(p=>within(path,p)))return '열려 있는 프로세스가 있어 건너뜁니다.';return fp[path]===fingerprint(again)?null:'미리보기 뒤 바뀌었습니다.';}});
     }
    }
   }
  if(signal.aborted)throw conflict('미리보기를 취소했습니다.','cancelled');
  const cands=[...internal.values()].map(item=>item.cand),items=cands.filter(c=>!c.refused).sort((a,b)=>b.bytes-a.bytes),refused=cands.filter(c=>c.refused);
  const byArea=storageAreas.map(area=>({area,count:items.filter(c=>c.area===area).length,bytes:items.filter(c=>c.area===area).reduce((s,c)=>s+c.bytes,0)})).filter(row=>row.count);
  const preview:StoragePreview={id:randomUUID(),at:now,space:await this.space(),items,freeable:items.reduce((s,c)=>s+c.bytes,0),byArea,refused:refused.slice(0,300)};
  this.previews.set(preview.id,{preview,internal});
  while(this.previews.size>4)this.previews.delete(this.previews.keys().next().value!);
  return preview;
  }finally{this.scan=null;this.progress={state:'idle',done:0,total:0,bytes:0,current:null};}
 }

 // ---- apply ----
 /** True when the lock belonged to a process that no longer exists and was removed. An unreadable lock stays. */
 private async dropDeadLock(path:string):Promise<boolean>{
  const read=async(file:string)=>{try{const value=JSON.parse(await readFile(file,'utf8')) as {pid?:unknown;token?:unknown};return typeof value.pid==='number'&&Number.isSafeInteger(value.pid)&&value.pid>0&&typeof value.token==='string'?{pid:value.pid,token:value.token}:null;}catch{return null;}};
  const held=await read(path);
  if(!held)return false;
  try{process.kill(held.pid,0);return false;}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')return false;}
  const aside=path+'.'+randomUUID();
  try{await rename(path,aside);}catch{return false;}
  if((await read(aside))?.token!==held.token){await link(aside,path).catch(()=>undefined);await unlink(aside).catch(()=>undefined);return false;}
  await unlink(aside);
  return true;
 }
 private async lock(retry=true):Promise<()=>Promise<void>>{
  await mkdir(this.dir,{recursive:true,mode:0o700});
  const path=join(this.dir,'lock'),token=randomUUID();
  const parent=await realpath(dirname(this.dir));
  if(!await this.safeDir(parent,this.dir))throw conflict('정리 상태 폴더가 링크입니다.','busy');
  try{
   const handle=await open(path,'wx',0o600);
   try{await handle.writeFile(JSON.stringify({pid:process.pid,at:this.now(),token}));}finally{await handle.close();}
  }catch(error){
   if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
   // No time-based stealing. Only a lock whose process is gone is taken over (a crash or power loss while cleaning would otherwise stop
   // every later clean-up); it is moved aside first, so of two takers one wins, and put back when it turned out to be another's.
   if(retry&&await this.dropDeadLock(path))return this.lock(false);
   throw conflict('다른 Control 세대가 정리 중이거나 이전 잠금을 확인해야 합니다.','busy');
  }
  return async()=>{const cur=JSON.parse(await readFile(path,'utf8')) as {token?:string};if(cur.token===token)await unlink(path);};
 }

 cancel(){const controller=this.abort??this.scan;if(controller){controller.abort();this.progress={...this.progress,state:'cancelling'};return true;}return false;}

 /** Removes the chosen items of a preview, each after its own re-check. Frees are measured with the disk's free space. */
 async apply(previewId:string,ids:readonly string[],source:Source,opts:{limit?:number;automatic?:boolean}={}):Promise<StorageHistoryEntry>{
  this.requireLeader();
  const stored=this.previews.get(previewId);
  if(!stored||this.now()-stored.preview.at>30*60_000)throw conflict('미리보기가 오래되었습니다. 다시 미리보기를 만드세요.','preview_expired');
  if(this.busy||this.scan)throw conflict('정리가 이미 진행 중입니다.','busy');
  this.busy=true;
  let release:(()=>Promise<void>)|undefined;
  try{
   release=await this.lock();
   const controller=this.abort=new AbortController(),before=(await this.space()).free,entry:StorageHistoryEntry={id:randomUUID(),at:this.now(),source,freeBefore:before,freeAfter:before,freed:0,estimated:0,cancelled:false,items:[]};
   const chosen=[...new Set(ids)].map(id=>stored.internal.get(id)).filter((item):item is Internal=>Boolean(item)&&!item!.cand.refused&&item!.cand.class!=='C').slice(0,opts.limit??1000);
   this.progress={state:'cleaning',done:0,total:chosen.length,bytes:0,current:null};
   const roots=await this.roots();
   for(const item of chosen){
    if(controller.signal.aborted||!this.canWrite||opts.automatic&&!await this.mayRun()){entry.cancelled=true;break;}
    this.progress.current=item.cand.label;
    const record:StorageHistoryItem={id:item.cand.id,area:item.cand.area,class:item.cand.class,label:item.cand.label,paths:item.cand.paths,bytes:item.cand.bytes,status:'skipped'};
    entry.items.push(record);
    try{
     await this.deps.beforeItem?.(item.cand);
     const why=await item.guard();
     if(why)record.reason=why;
     else if(controller.signal.aborted||!this.canWrite||opts.automatic&&!await this.mayRun()){entry.cancelled=true;record.reason='정리가 중단되었습니다.';}
     else {
      const remove=()=>this.remove(item,roots,async restore=>{
       record.status='pending';record.restore=restore;
       await this.mutate(state=>this.recordHistory(state,entry));
      });
      const outcome:Awaited<ReturnType<StorageCleaner['remove']>>=item.cand.area==='update-cache'||item.cand.area==='releases'?
       await withUpdateLock(roots.home,async()=>await this.updateBusy(roots.home,false)?{removed:false,reason:'업데이트가 진행 중입니다.'}:remove()):
       item.worktree||item.gitRemove?await withRepoLock(item.worktree?.gitDir??item.gitRemove!,remove):await remove();
      record.status=outcome.removed?'removed':'skipped';record.reason=outcome.reason;
      record.restore=outcome.restore;
      if(outcome.removed){entry.estimated+=item.cand.bytes;this.progress.bytes+=item.cand.bytes;}
     }
    }catch(error){if(!record.restore)record.status='failed';record.reason=(error instanceof Error?error.message:String(error)).slice(0,200);this.deps.onError?.(error);}
    this.progress.done++;
    if(opts.automatic)await delay(100);else await yieldNow();
   }
   entry.freeAfter=(await this.space()).free;entry.freed=entry.freeAfter-entry.freeBefore;
   await this.mutate(state=>{this.recordHistory(state,entry);if(source==='budget')state.lastBudget=this.now();else if(source==='finished-child'){if(!entry.cancelled)state.lastChild=this.now();}else if(!entry.cancelled)state.last=this.now();if(source==='low-space')state.lastLow=this.now();});
   this.previews.delete(previewId);
   return entry;
  }finally{this.busy=false;this.abort=null;this.progress={state:'idle',done:0,total:0,bytes:0,current:null};await release?.();}
 }
 private recordHistory(state:Stored,entry:StorageHistoryEntry){
  state.history=[...state.history.filter(existing=>existing.id!==entry.id),entry];state.history=this.historyOf(state,100);
 }
 private async remove(item:Internal,roots:{home:string;worktrees:string},journal:(restore:NonNullable<StorageHistoryItem['restore']>)=>Promise<void>):Promise<{removed:boolean;reason?:string;restore?:StorageHistoryItem['restore']}>{
  const {cand}=item;
  const base=item.externalRoot??roots.home;
  const allowed=(path:string)=>path!==base&&within(base,path);
  if(cand.class==='B'&&!item.externalRoot){
   const save=item.save!,dir=cand.paths[0]!;
   // Re-check that the path is still a real directory in the worktree area.
   if(!await this.safeDir(roots.worktrees,dir)||await this.protectedPath(dir))return {removed:false,reason:'폴더가 바뀌었습니다.'};
   if(save.ref.startsWith('refs/')){
    await this.git(['update-ref',save.ref,save.head],dir);
    if((await this.git(['rev-parse','--verify',save.ref],dir)).trim()!==save.head)throw new Error('커밋을 저장하지 못해 폴더를 그대로 둡니다.');
   }
   if((await snapshot(dir,this.abort?.signal))?.stamp!==item.trees?.[dir])return {removed:false,reason:'미리보기 뒤 폴더 내용이 바뀌었습니다.'};
   const restore={repo:save.repo,dir,branch:save.branch,ref:save.ref,until:this.now()+restoreDays*DAY};
   await journal(restore);
   const changed=await item.guard();if(changed||!this.canWrite||this.abort?.signal.aborted)return {removed:false,reason:changed??'Control 세대가 바뀌었습니다.'};
   await this.git(['--git-dir='+save.gitDir,'worktree','remove','--',dir]);
   return {removed:true,restore};
  }
  let removed=0,skipped=0;
  for(const path of cand.paths){
   // Anything that is not exactly what the preview saw stays: symlinks, other files, other places.
   const info=await lstat(path).catch(()=>null);
   if(!info||info.isSymbolicLink()||!allowed(path)||await this.protectedPath(path)||!this.canWrite||this.abort?.signal.aborted){skipped++;continue;}
   const parent=await realpath(dirname(path)).catch(()=>'');if(parent!==dirname(path)||!within(base,parent)){skipped++;continue;}
   if(info.isDirectory()&&(!item.trees?.[path]||(await snapshot(path,this.abort?.signal))?.stamp!==item.trees[path])){skipped++;continue;}
   if(item.worktree&&info.isDirectory()){
    const current=await this.currentRecord(item.worktree),open=await this.openNow();
    if(!current||!this.deps.runActive||await this.deps.runActive(current)||!open||open.some(p=>within(current.dir,p))){skipped++;continue;}
   }
   if(!this.canWrite||this.abort?.signal.aborted||await this.protectedPath(path)||await realpath(dirname(path)).catch(()=>'')!==dirname(path)){skipped++;continue;}
   if(item.managed&&await item.guard()){skipped++;continue;}
   const want=item.fp[path],current=await lstat(path).catch(()=>null);
   if(!current||current.isSymbolicLink()||!want||want!==fingerprint(current)){skipped++;continue;}
   if(item.gitRemove)await this.git(['-c','core.hooksPath=/dev/null','--git-dir='+item.gitRemove,'worktree','remove','--',path]);
   else await rm(path,{recursive:true,force:true});
   removed++;
  }
  return {removed:removed>0,reason:skipped?skipped+'개는 미리보기 뒤 바뀌어 남겼습니다.':undefined};
 }

 // ---- restore ----
 async restore(entryId:string,itemId:string):Promise<StorageHistoryItem>{
  this.requireLeader();const release=await this.lock();try{return await this.serialState(async()=>{
   const state=await this.load(),entry=state.history.find(e=>e.id===entryId),item=entry?.items.find(i=>i.id===itemId);
   if(!entry||!item?.restore||item.status!=='removed'&&item.status!=='pending')throw new AppError('not_found','복원할 항목이 없습니다.',404);
   const {repo,dir,branch,ref,until}=item.restore;
   if(this.now()>until)throw conflict('복원 기간(14일)이 지났습니다.','expired');
   const roots=await this.roots();
   if(!within(roots.worktrees,dir)||!await this.safeDir(roots.worktrees,dirname(dir))||await this.protectedPath(dir))throw conflict('복원 경로가 안전하지 않습니다.');
   if(await lstat(dir).then(()=>true,()=>false))throw conflict('같은 이름의 폴더가 이미 있습니다.');
   const gitDir=(await this.git(['-C',repo,'rev-parse','--path-format=absolute','--git-common-dir'])).trim();
   return withRepoLock(gitDir,async()=>{
   const branchOk=branch?await this.git(['--git-dir='+gitDir,'show-ref','--verify','--quiet','refs/heads/'+branch]).then(()=>true,()=>false):false;
   const refOk=ref?await this.git(['--git-dir='+gitDir,'rev-parse','--verify',ref+'^{commit}']).then(()=>true,()=>false):false;
   if(branchOk&&refOk&&(await this.git(['--git-dir='+gitDir,'rev-parse','refs/heads/'+branch])).trim()===(await this.git(['--git-dir='+gitDir,'rev-parse',ref!])).trim())
    await this.git(['--git-dir='+gitDir,'worktree','add','--',dir,branch!]);
   else if(!branchOk&&refOk&&branch)await this.git(['--git-dir='+gitDir,'worktree','add','-b',branch,dir,ref!]);
   else if(refOk)await this.git(['--git-dir='+gitDir,'worktree','add','--detach',dir,ref!]);
   else throw conflict('브랜치와 저장된 커밋이 모두 사라져 복원할 수 없습니다.');
   item.status='restored';delete item.reason;await this.save(state);return item;
   });
  });}finally{await release();}
 }

 // ---- run with the stored rules ----
 private async updateBusy(home:string,checkLock=true){
  if(checkLock&&await lstat(join(home,'update','update.lock')).then(()=>true,e=>(e as NodeJS.ErrnoException).code!=='ENOENT'))return true;
  try{const state=JSON.parse(await readFile(join(home,'update','progress.json'),'utf8')) as {state?:string};return state.state==='running';}
  catch(e){return (e as NodeJS.ErrnoException).code!=='ENOENT';}
 }
 /** A run by the stored rules: class A and B items of the allowed areas, biggest first, a few at a time. */
 async runAutomatic(source:Source):Promise<StorageHistoryEntry|null>{
  const settings=await this.settings();
  const chosen=source==='budget'?settings.areas.filter(area=>budgetAreas.has(area)):source==='finished-child'?settings.areas.filter(area=>(childAreas as readonly string[]).includes(area)):settings.areas;
  const areas=this.overdue?chosen.filter(area=>busyAreas.has(area)):chosen;
  if((this.overdue||source==='finished-child'||source==='budget')&&!areas.length)return null;
  const preview=await this.preview(areas,{measureBytes:source==='low-space'});
  if(!this.canWrite||!await this.mayRun())return null;
  const ids=preview.items.filter(item=>source!=='budget'||item.class==='A').map(item=>item.id);
  if(!ids.length){
   const release=await this.lock();try{await this.mutate(state=>{if(source==='budget')state.lastBudget=this.now();else if(source==='finished-child')state.lastChild=this.now();else state.last=this.now();if(source==='low-space')state.lastLow=this.now();});}finally{await release();}return null;
  }
  return this.apply(preview.id,ids,source,{limit:source==='budget'?5:20,automatic:true});
 }
 /** One durable notice per low-space episode, independent of whether automatic deletion is enabled. */
 async checkSpace():Promise<boolean>{
  const space=await this.space();
  if(!this.deps.notify||!this.canWrite||(await this.load()).warned===space.low)return space.low;
  const release=await this.lock();
  try{
   if(!this.canWrite||(await this.load()).warned===space.low)return space.low;
   // Mark before delivery so a notifier error or generation switch cannot send duplicates.
   await this.mutate(state=>{state.warned=space.low;});
   if(space.low)await this.deps.notify('디스크 여유 공간이 부족합니다 ('+(space.free/GIB).toFixed(1)+' / '+(space.total/GIB).toFixed(1)+' GiB). 설정 › 정리 › AgentOS 저장 공간에서 미리보세요. 정리 추정치는 상한입니다.');
   return space.low;
  }finally{await release();}
 }
 private async idle(){return await this.deps.idle?.()??true;}
 /** An automatic run normally waits for a quiet moment. Agents that never pause would put it off for ever, so an overdue one goes on
  * beside them, for the areas whose every item is checked on its own (finished, clean, nothing open) right before it goes. */
 private overdue=false;
 private async mayRun(){return this.overdue||await this.idle();}
 async tick():Promise<void>{
  if(!this.canWrite||this.busy||this.scan)return;
  const state=await this.load(),now=this.now();
  const low=await this.checkSpace();
  // Not a matter of the clean-up rules or a quiet moment: each folder is looked at on its own, and one in use stays.
  await this.deps.worktrees?.sweep(low).catch(error=>this.deps.onError?.(error));
  if(!await this.idle()){
   const waited=(at:number|null)=>at===null?Infinity:now-at,wait=state.settings.intervalHours*HOUR;
   const source=low&&waited(state.lastLow)>=HOUR&&waited(state.last)>=HOUR?'low-space' as const:waited(state.last)>=2*wait?'scheduled' as const:null;
   if(!state.settings.enabled||!source)return;
   this.overdue=true;try{await this.runAutomatic(source);}finally{this.overdue=false;}
   return;
  }
  if(!state.settings.enabled){await this.refreshUsage();return;}
  if(low&&(state.lastLow===null||now-state.lastLow>=HOUR)){await this.runAutomatic('low-space');return;}
  const budget=await this.budget(true);
  if(budget?.exceeded&&state.settings.areas.some(area=>budgetAreas.has(area))&&(state.lastBudget===null||now-state.lastBudget>=HOUR)){await this.runAutomatic('budget');return;}
  if(state.last===null||now-state.last>=state.settings.intervalHours*HOUR){await this.runAutomatic('scheduled');return;}
  if(state.lastChild===null||now-state.lastChild>=HOUR)await this.runAutomatic('finished-child');
 }
 start(every=10*60_000){
  if(this.timer||this.closed)return;
  void this.serial(async()=>{if(this.canWrite&&await this.idle())await this.refreshUsage();}).catch(error=>this.deps.onError?.(error));
  let pending=false;
  this.timer=setInterval(()=>{
   if(pending)return;pending=true;
   void this.serial(()=>this.tick()).catch(error=>this.deps.onError?.(error)).finally(()=>{pending=false;});
  },every);this.timer.unref();
 }
 async close(){this.closed=true;clearInterval(this.timer);this.timer=undefined;this.usageAbort?.abort();this.cancel();await this.chain.catch(()=>undefined);}
 /** Test and CLI helper: a whole manual run (preview, then apply the chosen areas or all). */
 async manual(source:Source,areas?:readonly StorageArea[],dryRun=false){
  const preview=await this.preview(areas??storageAreas);
  if(dryRun||!preview.items.length)return {preview,entry:null};
  return {preview,entry:await this.apply(preview.id,preview.items.map(i=>i.id),source)};
 }
}
