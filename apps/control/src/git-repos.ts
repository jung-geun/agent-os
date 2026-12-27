import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {basename,isAbsolute,join,resolve} from 'node:path';
import {AppError} from '@agent-os/contracts';

/*
 * 저장소 (the chat sidebar's "저장소" section, GET /api/native-agent/git/repos): the git repositories AgentOS works in — the work
 * folder, project folders, the folders conversations handed to their sub-agents, the repositories of open worktrees — and, on each
 * development computer that is switched on and reachable, the repositories under its work root. Per repository: branch (a short SHA
 * when detached), commits ahead of and behind its upstream (`git rev-list --left-right --count`), changed and untracked files, the
 * last commit, and its linked worktrees (`git worktree list --porcelain`) with the same facts; a worktree AgentOS made for a
 * sub-agent names that sub-agent's session. A folder that is not a repository but has sub-agent copies (native-worktree.ts "copy"
 * mode) is listed with those copies, read through each copy's sidecar git directory.
 *
 * Read only. Every git process goes through `readOnlyArgs`, which refuses any subcommand outside `readOnlyGitCommands` — there is
 * no fetch, so "behind" is behind what the last fetch saw. Optional locks are off (`status` does not rewrite the index), and a
 * repository cannot make git run something: fsmonitor, hooks, external diff, textconv, signature checks and its clean/smudge filters
 * are switched off for each call (a repository an agent wrote must not start a program as Control). Each call has a timeout (3 s),
 * at most four run at once, one listing has a total budget, and the answer is cached (10 s; a development computer 30 s).
 */

export const gitRepoLimits={
 timeoutMs:3000,cacheMs:10_000,concurrency:4,budgetMs:12_000,minRefreshMs:1000,
 dirs:300,repos:24,worktrees:40,copies:12,statusLines:5000,
 logCount:20,files:500,patchBytes:96*1024,outputBytes:8*1024*1024,countBytes:512*1024,countFiles:60,
 remoteTimeoutMs:8000,remoteCacheMs:30_000,remoteWaitMs:1500,remoteRepos:24,remoteWorktrees:20,dirCacheMs:60_000,
} as const;
export type GitRepoLimits={[K in keyof typeof gitRepoLimits]:number};

export interface GitResult {code:number;stdout:string;timedOut:boolean;truncated:boolean}
/** Starts one git process (argument array, never a shell). */
export type GitRun=(args:readonly string[],options:{cwd:string;env?:Record<string,string>|undefined;timeoutMs:number;maxBytes:number})=>Promise<GitResult>;
export interface GitRemoteHost {alias:string;label:string;root:string}
/** Development computers: which are switched on and reachable, and one command on one of them (an ssh argument array underneath). */
export interface GitRemote {
 hosts():Promise<GitRemoteHost[]>;
 run(alias:string,argv:readonly string[],options:{timeoutMs:number;maxBytes:number}):Promise<GitResult>;
}
export type GitRepoSourceKind='workspace'|'project'|'conversation'|'worktree'|'devhost';
export interface GitRepoSource {path:string;from:GitRepoSourceKind}
/** A sub-agent's isolated worktree or copy as AgentOS recorded it (native-worktree.ts WorktreeRecord, the fields used here). */
export interface GitWorktreeLink {
 dir:string;mode:'git'|'copy';repo:string;gitDir:string;base:string;snapshot:boolean;state:string;
 /** The sub-agent's sub-session; null when it no longer exists. */
 sessionId:string|null;parentSessionId:string;title:string;createdAt:string;
}

export interface GitAgentLink {sessionId:string|null;parentSessionId:string;title:string;state:string}
/** What `base` a diff or log of this tree is usually read against (its upstream, the main tree's branch, the commit a sub-agent started from). */
export interface GitCompare {ref:string;label:string;kind:'upstream'|'main'|'base'}
export interface GitTreeState {
 id:string;path:string;name:string;
 /** Branch name; a short SHA when detached; null for a copy or an unreadable tree. */
 branch:string|null;detached:boolean;head:string|null;upstream:string|null;
 /** Commits ahead of / behind `against`; null when there is nothing to compare with. */
 ahead:number|null;behind:number|null;against:'upstream'|'main'|'base'|null;
 /** Tracked files with uncommitted changes, and untracked (not ignored) entries; null when status could not be read in time. */
 dirty:number|null;untracked:number|null;
 compare:GitCompare|null;
 error?:string;
}
export interface GitWorktreeState extends GitTreeState {
 /** A folder copy of a directory that is not a repository (native-worktree.ts "copy"). */
 copy:boolean;
 /** git lists it but its folder is gone (`prunable`). */
 missing:boolean;
 /** Commits the main working tree's HEAD has that this tree lacks, whatever `behind` is measured against (a pushed branch: its upstream); null when unknown. */
 behindOriginal:number|null;
 agent:GitAgentLink|null;
}
export interface GitRepoState extends GitTreeState {
 host:string;
 /** false: a folder that is not a repository, listed for its sub-agent copies. */
 git:boolean;
 lastCommit:{sha:string;subject:string;at:string}|null;
 sources:GitRepoSourceKind[];
 worktrees:GitWorktreeState[];
 worktreesTruncated:boolean;
}
export interface GitHostState {id:string;label:string;kind:'local'|'dev';online:boolean;loading:boolean;error?:string}
export interface GitRepoList {generatedAt:string;hosts:GitHostState[];repos:GitRepoState[];truncated:boolean}
export interface GitDiffFile {path:string;status:'added'|'modified'|'deleted'|'untracked'|'renamed'|'changed';added:number|null;removed:number|null;binary:boolean}
export interface GitDiff {
 id:string;path:string;
 /** null: the working tree against HEAD; else against the merge base with `ref`. */
 base:{ref:string;sha:string;mergeBase:string}|null;
 files:GitDiffFile[];added:number;removed:number;truncated:boolean;
 patch?:{path:string;text:string;truncated:boolean};
}
export interface GitCommit {sha:string;subject:string;author:string;at:string;/** Not on the upstream yet. */unpushed:boolean}
export interface GitLog {id:string;path:string;base:{ref:string;sha:string}|null;commits:GitCommit[]}

// ---- the read-only gate ----------------------------------------------------------------------------------------------------------

/** The only git subcommands this module starts; none of them changes a repository, its index or its working tree. */
export const readOnlyGitCommands=['rev-parse','status','rev-list','log','diff','worktree','config','merge-base'] as const;
/** Global options every call carries: no optional locks, and nothing the repository's own configuration could make git execute. */
export const gitGuardFlags=['--no-optional-locks','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','-c','diff.external=','-c','core.pager=cat','-c','log.showSignature=false'] as const;
const diffFlags=['--no-ext-diff','--no-textconv','--no-color','--find-renames','--ignore-submodules=all'] as const;
const emptyTree='4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** `-c` options that switch off the clean/smudge filters listed by `git config --name-only --get-regexp '^filter\\.'`. */
export function filterOffFlags(names:string):string[]{
 const drivers=new Set(names.split('\n').map(line=>/^filter\.(.+)\.[^.]+$/.exec(line.trim())?.[1]).filter((name):name is string=>!!name&&!/[\s=]/.test(name)));
 return [...drivers].flatMap(driver=>['-c','filter.'+driver+'.clean=','-c','filter.'+driver+'.smudge=','-c','filter.'+driver+'.process=','-c','filter.'+driver+'.required=false']);
}
/** The subcommand of a git argument array (after global options), checked against the read-only list; throws for anything else. */
export function readOnlyArgs(args:readonly string[]):string{
 let index=0;
 while(index<args.length){
  const arg=args[index]!;
  if(arg==='--no-optional-locks'){index++;continue;}
  if(arg==='-c'||arg==='-C'){index+=2;continue;}
  break;
 }
 const command=args[index],rest=args.slice(index+1),options=rest.includes('--')?rest.slice(0,rest.indexOf('--')):rest;
 const refuse=()=>new AppError('forbidden','git '+String(command)+': 저장소 보기에서는 읽기 전용 git 명령만 실행합니다.',403);
 if(!command||!(readOnlyGitCommands as readonly string[]).includes(command))throw refuse();
 if(command==='worktree'&&rest[0]!=='list')throw refuse();
 if(command==='config'&&!(rest.includes('--get-regexp')&&rest.includes('--name-only')))throw refuse();
 // `--output` would write a file; nothing here asks for it.
 if(options.some(arg=>arg==='--output'||arg.startsWith('--output=')||arg==='-o'))throw refuse();
 return command;
}

/** Control's environment reduced to what git needs: nothing that points it elsewhere (GIT_DIR…), no prompt, no optional locks. */
function gitEnv(extra:Record<string,string>={}):Record<string,string>{
 const env:Record<string,string>={};
 for(const key of ['PATH','HOME','USER','LANG','TMPDIR'])if(process.env[key])env[key]=process.env[key]!;
 return {...env,GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_PAGER:'cat',LC_ALL:'C',...extra};
}
export const runGit:GitRun=(args,options)=>new Promise(done=>{
 execFile('git',[...args],{cwd:options.cwd,env:gitEnv(options.env),maxBuffer:options.maxBytes,timeout:options.timeoutMs,killSignal:'SIGKILL',encoding:'utf8'},(error,stdout)=>{
  const failure=error as (Error&{code?:unknown;killed?:boolean})|null,overflow=failure?.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  done({code:failure?typeof failure.code==='number'?failure.code:1:0,stdout:String(stdout??''),timedOut:!!failure&&failure.killed===true&&!overflow,truncated:overflow});
 });
});

/** At most `max` pieces of work at once; the rest wait in order. */
class Gate {
 private active=0;private readonly waiting:(()=>void)[]=[];
 constructor(private readonly max:number){}
 async run<T>(work:()=>Promise<T>):Promise<T>{
  // A finished piece hands its slot to the first waiter, so the count never goes above `max`.
  if(this.active>=this.max)await new Promise<void>(next=>this.waiting.push(next));else this.active++;
  try{return await work();}
  finally{const next=this.waiting.shift();if(next)next();else this.active--;}
 }
}

// ---- parsing ---------------------------------------------------------------------------------------------------------------------

export interface ParsedStatus {oid:string|null;head:string|null;detached:boolean;upstream:string|null;dirty:number;untracked:number;truncated:boolean}
/** `git status --porcelain=v2 --branch`: the branch header and how many entries are tracked changes or untracked. */
export function parseStatus(text:string):ParsedStatus{
 const status:ParsedStatus={oid:null,head:null,detached:false,upstream:null,dirty:0,untracked:0,truncated:false};
 for(const line of text.split('\n')){
  if(line.startsWith('# branch.oid '))status.oid=line.slice(13).trim()==='(initial)'?null:line.slice(13).trim();
  else if(line.startsWith('# branch.head ')){const name=line.slice(14).trim();status.detached=name==='(detached)';status.head=status.detached?null:name;}
  else if(line.startsWith('# branch.upstream '))status.upstream=line.slice(18).trim()||null;
  else if(line.startsWith('1 ')||line.startsWith('2 ')||line.startsWith('u '))status.dirty++;
  else if(line.startsWith('? '))status.untracked++;
 }
 return status;
}
/** "3\t1" of `git rev-list --left-right --count A...B`: commits only in A (ahead) and only in B (behind). */
export function parseCounts(text:string):{ahead:number;behind:number}|null{
 const match=/^\s*(\d+)\s+(\d+)\s*$/.exec(text);
 return match?{ahead:Number(match[1]),behind:Number(match[2])}:null;
}
export interface ParsedWorktree {path:string;head:string|null;branch:string|null;detached:boolean;bare:boolean;prunable:boolean}
/** `git worktree list --porcelain`: the main working tree first, then the linked ones. */
export function parseWorktrees(text:string):ParsedWorktree[]{
 const list:ParsedWorktree[]=[];let current:ParsedWorktree|null=null;
 for(const line of text.split('\n')){
  if(line.startsWith('worktree ')){current={path:line.slice(9),head:null,branch:null,detached:false,bare:false,prunable:false};list.push(current);}
  else if(!current)continue;
  else if(line.startsWith('HEAD '))current.head=line.slice(5).trim();
  else if(line.startsWith('branch '))current.branch=line.slice(7).trim().replace(/^refs\/heads\//,'');
  else if(line==='detached')current.detached=true;
  else if(line==='bare')current.bare=true;
  else if(line==='prunable'||line.startsWith('prunable '))current.prunable=true;
 }
 return list;
}
const shortSha=(sha:string|null)=>sha?sha.slice(0,8):null;
const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;
export const gitTargetId=(host:string,path:string)=>createHash('sha256').update(host+'\0'+path).digest('hex').slice(0,16);
const real=(path:string)=>realpath(path).catch(()=>resolve(path));
const isDirectory=(path:string)=>lstat(path).then(info=>info.isDirectory(),()=>false);

/** A revision the owner's view may name as `base`: a branch, tag, remote branch or SHA — never an option, a range or a path. */
const Revision=/^[A-Za-z0-9_][A-Za-z0-9_./@{}^~-]{0,199}$/;
function checkedRevision(value:string):string{
 if(!Revision.test(value)||value.includes('..')||value.includes('@{-'))throw new AppError('invalid_input','base는 브랜치·태그·커밋 이름이어야 합니다.',422);
 return value;
}
/** A file inside the repository, relative, with no way out of it. */
function checkedPath(value:string):string{
 if(!value||value.length>4096||value.includes('\0')||isAbsolute(value)||value.startsWith('-')||value.split('/').some(part=>part==='..'||part==='.git'))throw new AppError('invalid_input','path는 저장소 안의 상대 경로여야 합니다.',422);
 return value;
}

// ---- development computers -------------------------------------------------------------------------------------------------------

const RS='\x1e';
/**
 * Lists the repositories under a development computer's work root in one connection (POSIX sh; `$1` the root, `$2` how many
 * repositories, `$3` how many worktrees of each). The script is constant: paths travel as arguments, never inside it. Sections start
 * with a line of U+001E and the section's name.
 */
export const REMOTE_SCAN=[
 'root=$1; max=$2; wtmax=$3',
 '[ -d "$root" ] || exit 0',
 'g() { git '+gitGuardFlags.map(flag=>flag.startsWith('-')?flag:"'"+flag+"'").join(' ')+' "$@" 2>/dev/null; }',
 'st() { g -C "$1" status --porcelain=v2 --branch --untracked-files=normal --ignore-submodules=all | head -n 2000; }',
 'find "$root" -maxdepth 3 -name .git -type d -prune 2>/dev/null | head -n "$max" | while IFS= read -r gitdir; do',
 ' d=${gitdir%/.git}',
 ' printf \'\\036repo\\n%s\\n\' "$d"',
 ' printf \'\\036status\\n\'; st "$d"',
 ' printf \'\\036upstream\\n\'; g -C "$d" rev-list --left-right --count \'HEAD...@{upstream}\'',
 ' printf \'\\036last\\n\'; g -C "$d" log -1 --no-show-signature --format=\'%H%x1f%s%x1f%cI\'',
 ' printf \'\\036worktrees\\n\'; g -C "$d" worktree list --porcelain',
 ' main=$(g -C "$d" rev-parse --verify --quiet HEAD)',
 ' g -C "$d" worktree list --porcelain | sed -n \'s/^worktree //p\' | sed 1d | head -n "$wtmax" | while IFS= read -r w; do',
 '  [ -d "$w" ] || continue',
 '  printf \'\\036wt\\n%s\\n\' "$w"',
 '  printf \'\\036status\\n\'; st "$w"',
 '  printf \'\\036upstream\\n\'; g -C "$w" rev-list --left-right --count \'HEAD...@{upstream}\'',
 '  if [ -n "$main" ]; then printf \'\\036main\\n\'; g -C "$w" rev-list --left-right --count "HEAD...$main"; fi',
 ' done',
 'done',
 'exit 0',
].join('\n');
/** One git command on a development computer: `git -C <path> …` with stderr dropped (the runner merges the two streams). */
export const remoteGitArgv=(path:string,args:readonly string[])=>['/bin/sh','-c','exec "$@" 2>/dev/null','agentos-git','git','-C',path,...args];

// ---- the service -----------------------------------------------------------------------------------------------------------------

export interface GitRepoServiceOptions {
 /** Folders AgentOS works in (not yet resolved to repositories). */
 dirs:()=>Promise<GitRepoSource[]>;
 /** Sub-agent worktrees and copies AgentOS keeps. */
 links?:()=>Promise<GitWorktreeLink[]>;
 remote?:GitRemote|undefined;
 run?:GitRun;
 /** The name of this computer's group. */
 localLabel?:string;
 now?:()=>number;
 limits?:Partial<GitRepoLimits>;
 onError?:(error:unknown)=>void;
}
interface Target {id:string;host:string;path:string;cwd:string;env?:Record<string,string>|undefined;upstream:string|null}
type Git=(args:readonly string[],maxBytes?:number)=>Promise<GitResult>;
const failed:GitResult={code:1,stdout:'',timedOut:true,truncated:false};
const LOCAL='local';

export class GitRepoService {
 private readonly limits:GitRepoLimits;private readonly runner:GitRun;private readonly gate:Gate;
 private cached:{at:number;value:GitRepoList}|null=null;private pending:Promise<GitRepoList>|null=null;
 private targets=new Map<string,Target>();
 private readonly tops=new Map<string,{at:number;value:string|null}>();
 private readonly remoteCache=new Map<string,{at:number;ttl:number;host:GitHostState;repos:GitRepoState[];targets:Target[]}>();
 private readonly remotePending=new Map<string,Promise<void>>();
 /** Development computers have their own queue, so one that does not answer never holds this computer's reads back. */
 private readonly remoteGate=new Gate(2);
 constructor(private readonly options:GitRepoServiceOptions){
  this.limits={...gitRepoLimits,...options.limits};this.runner=options.run??runGit;this.gate=new Gate(Math.max(1,this.limits.concurrency));
 }
 private now(){return this.options.now?.()??Date.now();}

 /** One guarded git call in a local tree; after `deadline` it answers as a timeout without starting anything. */
 private local(cwd:string,env:Record<string,string>|undefined,flags:readonly string[],deadline:number):Git{
  return (args,maxBytes=this.limits.outputBytes)=>{
   const full=[...gitGuardFlags,...flags,...args];
   readOnlyArgs(full);
   return this.gate.run(async()=>{
    if(this.now()>=deadline)return failed;
    return this.runner(full,{cwd,env,timeoutMs:this.limits.timeoutMs,maxBytes}).catch(error=>{this.options.onError?.(error);return failed;});
   });
  };
 }
 /**
  * The same on a development computer. Its repositories' clean/smudge filters are not switched off there (that would cost a second
  * connection per call): those repositories are under the work root, where agents already run commands as the same remote user.
  */
 private remote(alias:string,path:string):Git{
  return (args,maxBytes=this.limits.outputBytes)=>{
   const full=[...gitGuardFlags,...args];
   readOnlyArgs(full);
   return this.remoteGate.run(()=>this.options.remote!.run(alias,remoteGitArgv(path,full),{timeoutMs:this.limits.remoteTimeoutMs,maxBytes}).catch(error=>{this.options.onError?.(error);return failed;}));
  };
 }
 /** `-c` options that switch off the clean/smudge filters the repository configures (a diff against the working tree runs them). */
 private async filtersOff(git:Git):Promise<string[]>{
  const listed=await git(['config','--name-only','--get-regexp','^filter\\.']);
  return filterOffFlags(listed.stdout);
 }
 private async guarded(cwd:string,env:Record<string,string>|undefined,deadline:number):Promise<Git>{
  return this.local(cwd,env,await this.filtersOff(this.local(cwd,env,[],deadline)),deadline);
 }

 /** The repositories now. Answers from the cache while it is fresh (10 s); `force` reads again (at most once a second). */
 async list(force=false):Promise<GitRepoList>{
  const age=this.cached?this.now()-this.cached.at:Infinity;
  if(this.cached&&age<(force?this.limits.minRefreshMs:this.limits.cacheMs))return this.cached.value;
  // Asked for by the owner: development computers are read again too, and a folder that became a repository is noticed now.
  if(force){for(const entry of this.remoteCache.values())entry.at=0;this.tops.clear();}
  return this.pending??=this.collect().then(value=>{this.cached={at:this.now(),value};return value;}).finally(()=>{this.pending=null;});
 }

 /** The main working tree of the repository `dir` belongs to; null outside git or for a bare repository. Remembered for a minute. */
 private async top(dir:string,deadline:number):Promise<string|null>{
  const known=this.tops.get(dir);
  if(known&&this.now()-known.at<this.limits.dirCacheMs)return known.value;
  let value:string|null=null;
  if(await isDirectory(dir)){
   const git=this.local(dir,undefined,[],deadline),result=await git(['rev-parse','--show-toplevel','--absolute-git-dir','--git-common-dir']);
   if(result.timedOut)return null;
   const [top,gitDir,common]=result.code===0?result.stdout.split('\n').map(line=>line.trim()):[];
   if(top&&gitDir&&common){
    const [own,shared]=await Promise.all([real(gitDir),real(resolve(dir,common))]);
    if(own===shared)value=await real(top);
    else{
     // A linked worktree: the repository is its main working tree (the first of the list).
     const main=parseWorktrees((await git(['worktree','list','--porcelain'])).stdout)[0];
     value=main&&!main.bare?await real(main.path):null;
    }
   }
  }
  if(this.tops.size>2000)this.tops.clear();
  this.tops.set(dir,{at:this.now(),value});
  return value;
 }

 private async collect():Promise<GitRepoList>{
  const deadline=this.now()+this.limits.budgetMs,targets:Target[]=[];
  const [dirs,links]=await Promise.all([this.options.dirs().catch(error=>{this.options.onError?.(error);return [] as GitRepoSource[];}),this.options.links?.().catch(error=>{this.options.onError?.(error);return [] as GitWorktreeLink[];})??[]]);
  const remote=this.remoteHosts();
  // Folders → repositories, in the order given (the work folder first), each once.
  const found=new Map<string,Set<GitRepoSourceKind>>();let truncated=dirs.length>this.limits.dirs;
  const tops=await Promise.all(dirs.slice(0,this.limits.dirs).map(async source=>({source,top:await this.top(resolve(source.path),deadline)})));
  for(const {source,top} of tops){
   if(!top)continue;
   const kinds=found.get(top);
   if(kinds)kinds.add(source.from);
   else if(found.size<this.limits.repos)found.set(top,new Set([source.from]));
   else truncated=true;
  }
  const active=links.filter(link=>link.state!=='removed');
  const linkPaths=new Map<string,GitWorktreeLink>();
  await Promise.all(active.filter(link=>link.mode==='git').map(async link=>{linkPaths.set(await real(link.dir),link);}));
  const repos=await Promise.all([...found].map(([top,kinds])=>this.repository(top,[...kinds],linkPaths,deadline,targets)));
  // Folders that are not repositories but have sub-agent copies.
  const copies=new Map<string,GitWorktreeLink[]>();
  for(const link of active)if(link.mode==='copy'&&!found.has(link.repo))copies.set(link.repo,[...copies.get(link.repo)??[],link]);
  const folders=await Promise.all([...copies].slice(0,Math.max(0,this.limits.repos-repos.length)).map(([path,list])=>this.copies(path,list,deadline,targets)));
  const hosts:GitHostState[]=[{id:LOCAL,label:this.options.localLabel??'이 컴퓨터',kind:'local',online:true,loading:false}];
  const all=[...repos,...folders.filter((repo):repo is GitRepoState=>repo!==null)];
  for(const entry of await remote){hosts.push(entry.host);all.push(...entry.repos);targets.push(...entry.targets);}
  this.targets=new Map(targets.map(target=>[target.id,target]));
  return {generatedAt:new Date(this.now()).toISOString(),hosts,repos:all,truncated};
 }

 /** Branch, upstream counts and file counts of one working tree. */
 private async tree(git:Git,path:string,host:string):Promise<{state:GitTreeState;status:ParsedStatus|null}>{
  const id=gitTargetId(host,path),state:GitTreeState={id,path,name:basename(path)||path,branch:null,detached:false,head:null,upstream:null,ahead:null,behind:null,against:null,dirty:null,untracked:null,compare:null};
  const result=await git(['status','--porcelain=v2','--branch','--untracked-files=normal','--ignore-submodules=all']);
  if(result.code!==0&&!result.truncated){
   state.error=result.timedOut?'git status가 '+Math.round(this.limits.timeoutMs/1000)+'초 안에 끝나지 않았습니다 (큰 저장소).':'git status를 읽지 못했습니다.';
   // Still say where it is: the branch costs almost nothing.
   const head=await git(['rev-parse','--abbrev-ref','HEAD']);
   if(head.code===0&&head.stdout.trim()&&head.stdout.trim()!=='HEAD')state.branch=head.stdout.trim();
   return {state,status:null};
  }
  const status=parseStatus(result.stdout);
  state.head=shortSha(status.oid);state.detached=status.detached;state.branch=status.detached?shortSha(status.oid):status.head;state.upstream=status.upstream;
  state.dirty=status.dirty;state.untracked=status.untracked;
  if(status.upstream&&status.oid){
   const counts=parseCounts((await git(['rev-list','--left-right','--count','HEAD...@{upstream}'])).stdout);
   if(counts){state.ahead=counts.ahead;state.behind=counts.behind;state.against='upstream';state.compare={ref:status.upstream,label:status.upstream,kind:'upstream'};}
  }
  return {state,status};
 }

 private async repository(top:string,sources:GitRepoSourceKind[],links:ReadonlyMap<string,GitWorktreeLink>,deadline:number,targets:Target[]):Promise<GitRepoState>{
  const git=await this.guarded(top,undefined,deadline);
  const [{state,status},last,listed]=await Promise.all([this.tree(git,top,LOCAL),git(['log','-1','--no-show-signature','--format=%H%x1f%s%x1f%cI']),git(['worktree','list','--porcelain'])]);
  targets.push({id:state.id,host:LOCAL,path:top,cwd:top,upstream:state.upstream});
  const [sha,subject,at]=last.code===0?last.stdout.trim().split('\x1f'):[];
  const linked=parseWorktrees(listed.stdout).slice(1).filter(entry=>!entry.bare),mainOid=status?.oid??null,mainName=status?.head??shortSha(mainOid);
  const worktrees=await Promise.all(linked.slice(0,this.limits.worktrees).map(async(entry):Promise<GitWorktreeState>=>{
   const path=await real(entry.path),link=links.get(path)??null;
   const agent=link?{sessionId:link.sessionId,parentSessionId:link.parentSessionId,title:clip(link.title,200),state:link.state}:null;
   if(entry.prunable||!(await isDirectory(path)))return {id:gitTargetId(LOCAL,path),path,name:basename(path),branch:entry.branch??shortSha(entry.head),detached:entry.detached,head:shortSha(entry.head),upstream:null,ahead:null,behind:null,against:null,dirty:null,untracked:null,compare:null,copy:false,missing:true,behindOriginal:null,agent};
   // Linked worktrees share the repository's configuration, so the same filters are off.
   const own=this.local(path,undefined,await this.filtersOff(this.local(path,undefined,[],deadline)),deadline),tree=await this.tree(own,path,LOCAL),wt=tree.state;
   let behindOriginal:number|null=null;
   const counts=tree.status?.oid&&mainOid?parseCounts((await own(['rev-list','--left-right','--count','HEAD...'+mainOid])).stdout):null;
   if(counts&&mainOid){
    behindOriginal=counts.behind;
    // No upstream (a sub-agent's branch, a local feature branch): against the main working tree's HEAD.
    if(wt.against===null){
     wt.ahead=counts.ahead;wt.behind=counts.behind;wt.against='main';wt.compare={ref:mainName??mainOid,label:mainName??mainOid.slice(0,8),kind:'main'};
     if(link){
      // The sub-agent's own commits, counted from the commit it started from (a snapshot commit of the parent's uncommitted work is not its).
      const mine=/^\s*(\d+)\s*$/.exec((await own(['rev-list','--count',link.base+'..HEAD'])).stdout);
      if(mine){wt.ahead=Number(mine[1]);wt.against='base';wt.compare={ref:link.base.slice(0,12),label:'기준 '+link.base.slice(0,7),kind:'base'};}
     }
    }
   }
   targets.push({id:wt.id,host:LOCAL,path,cwd:path,upstream:wt.upstream});
   return {...wt,copy:false,missing:false,behindOriginal,agent};
  }));
  // git lists linked worktrees in directory order: by name here, so the rows keep their places.
  worktrees.sort((one,two)=>one.name.localeCompare(two.name)||one.path.localeCompare(two.path));
  return {...state,host:LOCAL,git:true,lastCommit:sha&&at?{sha:sha.slice(0,12),subject:clip(subject??'',200),at}:null,sources,worktrees,worktreesTruncated:linked.length>this.limits.worktrees};
 }

 /** A folder that is not a repository, with the copies sub-agents work in (each read through its sidecar git directory). */
 private async copies(path:string,links:GitWorktreeLink[],deadline:number,targets:Target[]):Promise<GitRepoState|null>{
  const newest=[...links].sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)),present:GitWorktreeLink[]=[];
  for(const link of newest){if(present.length>=this.limits.copies)break;if(await isDirectory(link.dir)&&await isDirectory(link.gitDir))present.push(link);}
  if(!present.length)return null;
  const worktrees=await Promise.all(present.map(async(link):Promise<GitWorktreeState>=>{
   const env={GIT_DIR:link.gitDir,GIT_WORK_TREE:link.dir},git=await this.guarded(link.dir,env,deadline),{state}=await this.tree(git,link.dir,LOCAL);
   const mine=/^\s*(\d+)\s*$/.exec((await git(['rev-list','--count',link.base+'..HEAD'])).stdout);
   targets.push({id:state.id,host:LOCAL,path:link.dir,cwd:link.dir,env,upstream:null});
   return {...state,branch:null,detached:false,upstream:null,ahead:mine?Number(mine[1]):null,behind:null,against:mine?'base':null,compare:{ref:link.base.slice(0,12),label:'복사 시점',kind:'base'},copy:true,missing:false,behindOriginal:null,
    agent:{sessionId:link.sessionId,parentSessionId:link.parentSessionId,title:clip(link.title,200),state:link.state}};
  }));
  return {id:gitTargetId(LOCAL,path),path,name:basename(path)||path,host:LOCAL,git:false,branch:null,detached:false,head:null,upstream:null,ahead:null,behind:null,against:null,dirty:null,untracked:null,compare:null,
   lastCommit:null,sources:['worktree'],worktrees,worktreesTruncated:links.length>present.length};
 }

 // -- development computers
 private async remoteHosts():Promise<{host:GitHostState;repos:GitRepoState[];targets:Target[]}[]>{
  const remote=this.options.remote;
  if(!remote)return [];
  const hosts=await remote.hosts().catch(error=>{this.options.onError?.(error);return [] as GitRemoteHost[];});
  for(const alias of this.remoteCache.keys())if(!hosts.some(host=>host.alias===alias))this.remoteCache.delete(alias);
  return Promise.all(hosts.map(async host=>{
   const known=this.remoteCache.get(host.alias);
   if(!known||this.now()-known.at>=known.ttl){
    // Read in the background: a slow or unreachable computer never holds the list back for longer than `remoteWaitMs`.
    let scan=this.remotePending.get(host.alias);
    if(!scan){scan=this.scan(remote,host).finally(()=>this.remotePending.delete(host.alias));this.remotePending.set(host.alias,scan);}
    await Promise.race([scan,new Promise<void>(done=>setTimeout(done,this.limits.remoteWaitMs).unref())]);
   }
   const now=this.remoteCache.get(host.alias);
   return now?{host:{...now.host,loading:this.remotePending.has(host.alias)},repos:now.repos,targets:now.targets}:{host:{id:host.alias,label:host.label,kind:'dev' as const,online:true,loading:true},repos:[],targets:[]};
  }));
 }
 private async scan(remote:GitRemote,host:GitRemoteHost):Promise<void>{
  const state:GitHostState={id:host.alias,label:host.label,kind:'dev',online:true,loading:false},repos:GitRepoState[]=[],targets:Target[]=[];
  const result=await this.remoteGate.run(()=>remote.run(host.alias,['/bin/sh','-c',REMOTE_SCAN,'agentos-git-scan',host.root,String(this.limits.remoteRepos),String(this.limits.remoteWorktrees)],{timeoutMs:this.limits.remoteTimeoutMs,maxBytes:this.limits.outputBytes})).catch(error=>{this.options.onError?.(error);return failed;});
  if(result.code!==0){state.online=false;state.error=result.timedOut?'연결 시간이 초과되었습니다.':'연결하지 못했습니다.';}
  else{
   let repo:GitRepoState|null=null,tree:GitTreeState|null=null,linked:GitWorktreeState|null=null,mainName:string|null=null;
   for(const section of result.stdout.split('\n'+RS).map((part,index)=>index===0?part.replace(RS,''):part)){
    const cut=section.indexOf('\n'),name=cut<0?section.trim():section.slice(0,cut),body=cut<0?'':section.slice(cut+1);
    if(name==='repo'||name==='wt'){
     const path=body.trim();
     if(!path.startsWith('/'))continue;
     const base:GitTreeState={id:gitTargetId(host.alias,path),path,name:basename(path)||path,branch:null,detached:false,head:null,upstream:null,ahead:null,behind:null,against:null,dirty:null,untracked:null,compare:null};
     if(name==='repo'){repo={...base,host:host.alias,git:true,lastCommit:null,sources:['devhost'],worktrees:[],worktreesTruncated:false};repos.push(repo);tree=repo;linked=null;mainName=null;}
     else if(repo){const wt:GitWorktreeState={...base,copy:false,missing:false,behindOriginal:null,agent:null};repo.worktrees.push(wt);tree=wt;linked=wt;}
     if(tree)targets.push({id:tree.id,host:host.alias,path,cwd:path,upstream:null});
    }else if(!tree||!repo)continue;
    else if(name==='status'){
     const status=parseStatus(body);
     tree.head=shortSha(status.oid);tree.detached=status.detached;tree.branch=status.detached?shortSha(status.oid):status.head;tree.upstream=status.upstream;tree.dirty=status.dirty;tree.untracked=status.untracked;
     if(tree===repo)mainName=status.head??shortSha(status.oid);
     const target=targets.find(item=>item.id===tree!.id);if(target)target.upstream=status.upstream;
    }else if(name==='upstream'){
     const counts=parseCounts(body);
     if(counts&&tree.upstream){tree.ahead=counts.ahead;tree.behind=counts.behind;tree.against='upstream';tree.compare={ref:tree.upstream,label:tree.upstream,kind:'upstream'};}
    }else if(name==='main'){
     const counts=parseCounts(body);
     if(counts&&linked&&tree===linked)linked.behindOriginal=counts.behind;
     if(counts&&tree.against===null&&mainName){tree.ahead=counts.ahead;tree.behind=counts.behind;tree.against='main';tree.compare={ref:mainName,label:mainName,kind:'main'};}
    }else if(name==='last'&&tree===repo){
     const [sha,subject,at]=body.trim().split('\x1f');
     if(sha&&at)repo.lastCommit={sha:sha.slice(0,12),subject:clip(subject??'',200),at};
    }else if(name==='worktrees'&&tree===repo)repo.worktreesTruncated=parseWorktrees(body).length-1>this.limits.remoteWorktrees;
   }
  }
  // An unreachable computer is asked again four times less often.
  this.remoteCache.set(host.alias,{at:this.now(),ttl:this.limits.remoteCacheMs*(state.online?1:4),host:state,repos,targets});
 }

 // -- one repository's changes and history
 private async target(id:string):Promise<{target:Target;git:Git}>{
  if(!/^[0-9a-f]{16}$/.test(id))throw new AppError('invalid_input','저장소 id가 올바르지 않습니다.',422);
  if(!this.targets.has(id))await this.list();
  const target=this.targets.get(id);
  if(!target)throw new AppError('not_found','목록에 없는 저장소입니다. 새로 고친 뒤 다시 여세요.',404);
  const deadline=this.now()+this.limits.budgetMs;
  return {target,git:target.host===LOCAL?await this.guarded(target.cwd,target.env,deadline):this.remote(target.host,target.path)};
 }
 private async revision(git:Git,ref:string):Promise<string>{
  const result=await git(['rev-parse','--verify','--quiet','--end-of-options',checkedRevision(ref)+'^{commit}']),sha=result.stdout.trim();
  if(result.code!==0||!/^[0-9a-f]{40,64}$/.test(sha))throw new AppError('invalid_input','이 저장소에 없는 기준입니다: '+ref,422);
  return sha;
 }

 /**
  * What changed in a working tree: against HEAD (uncommitted work, untracked files included) or, with `base`, against the merge
  * base with it (everything the branch changed, committed or not). With `path`, that file's patch too, cut at `patchBytes`.
  */
 async diff(id:string,input:{path?:string|undefined;base?:string|undefined}={}):Promise<GitDiff>{
  const {target,git}=await this.target(id);
  return this.treeDiff(target,git,input);
 }
 private async treeDiff(target:Target,git:Git,input:{path?:string|undefined;base?:string|undefined}):Promise<GitDiff>{
  const id=target.id,path=input.path===undefined?undefined:checkedPath(input.path);
  let base:GitDiff['base']=null,from='HEAD';
  if(input.base!==undefined){
   const sha=await this.revision(git,input.base),merged=(await git(['merge-base','HEAD',sha])).stdout.trim();
   base={ref:input.base,sha,mergeBase:/^[0-9a-f]{40,64}$/.test(merged)?merged:sha};from=base.mergeBase;
  }else if((await git(['rev-parse','--verify','--quiet','HEAD^{commit}'])).code!==0)from=emptyTree;
  const [numstat,names,status]=await Promise.all([
   git(['diff',...diffFlags,'--numstat','-z',from,'--']),git(['diff',...diffFlags,'--name-status','-z',from,'--']),
   git(['status','--porcelain=v2','-z','--untracked-files=all','--ignore-submodules=all']),
  ]);
  if(numstat.code!==0&&!numstat.truncated)throw new AppError('git_failed',numstat.timedOut?'git diff가 시간 안에 끝나지 않았습니다.':'git diff를 읽지 못했습니다.',numstat.timedOut?504:409);
  for(const read of [names,status])if(read.code!==0&&!read.truncated)throw new AppError('git_failed','변경 파일을 읽지 못했습니다.',read.timedOut?504:409);
  const kinds=new Map<string,GitDiffFile['status']>(),renamed=new Map<string,string>(),letters=names.stdout.split('\0');
  for(let i=0;i+1<letters.length;){
   const kind=letters[i++]!,name=letters[i++]!;
   if(kind.startsWith('R')){const to=letters[i++];if(to){renamed.set(to,name);kinds.set(to,'renamed');}}
   else kinds.set(name,kind==='A'?'added':kind==='D'?'deleted':kind==='M'?'modified':'changed');
  }
  const files:GitDiffFile[]=[],records=numstat.stdout.split('\0');
  for(let i=0;i<records.length;i++){
   const match=/^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(records[i]!);
   if(!match)continue;
   // A rename's numstat has an empty path followed by NUL-delimited old and new names.
   const name=match[3]||records[i+=2];
   if(name)files.push({path:name,status:kinds.get(name)??'changed',added:match[1]==='-'?null:Number(match[1]),removed:match[2]==='-'?null:Number(match[2]),binary:match[1]==='-'});
  }
  const untracked:string[]=[],entries=status.stdout.split('\0');
  for(let i=0;i<entries.length;i++){const entry=entries[i]!;if(entry.startsWith('? '))untracked.push(entry.slice(2));else if(entry.startsWith('2 '))i++;}
  let counted=0;
  for(const name of untracked){
   // Lines of a new file, for the first few small ones on this computer (a count only; the content is read on request).
   let added:number|null=null,binary=false;
   if(target.host===LOCAL&&counted<this.limits.countFiles&&files.length<this.limits.files){
    counted++;
    const file=join(target.cwd,name),info=await lstat(file).catch(()=>null);
    if(info?.isFile()&&info.size<=this.limits.countBytes){const data=await readFile(file).catch(()=>null);if(data){binary=data.includes(0);if(!binary)added=data.length?data.toString('utf8').split('\n').length-(data.at(-1)===10?1:0):0;}}
   }
   files.push({path:name,status:'untracked',added,removed:added===null?null:0,binary});
  }
  const truncated=numstat.truncated||status.truncated||files.length>this.limits.files,shown=files.slice(0,this.limits.files);
  const result:GitDiff={id,path:target.path,base,files:shown,added:shown.reduce((sum,file)=>sum+(file.added??0),0),removed:shown.reduce((sum,file)=>sum+(file.removed??0),0),truncated};
  if(path!==undefined){
   const max=this.limits.patchBytes;
   // An untracked file has no index entry to diff against: it is shown whole, and only when git itself reports it as untracked.
   const patch=untracked.includes(path)?await git(['diff','--no-index',...diffFlags,'--','/dev/null',path],max*4):await git(['diff',...diffFlags,from,'--',...renamed.has(path)?[':(literal)'+renamed.get(path)]:[],':(literal)'+path],max*4);
   result.patch={path,text:patch.stdout.length>max?patch.stdout.slice(0,max):patch.stdout,truncated:patch.truncated||patch.stdout.length>max};
  }
  return result;
 }

 /** Read exactly this working tree, not the main checkout a linked tree belongs to. A folder copy uses its private sidecar and original baseline. */
 async sessionTree(dir:string,copy:Pick<GitWorktreeLink,'gitDir'|'base'>|'recorded-copy'|null,path?:string){
  // A copy may have become a standalone repo. Never mistake an enclosing repository for the copy's own.
  const hasOwnGit=copy&&await lstat(join(dir,'.git')).then(info=>info.isDirectory()||info.isFile(),()=>false);
  if(copy==='recorded-copy'&&!hasOwnGit)return null;
  const sidecar=copy&&copy!=='recorded-copy'&&!hasOwnGit?copy:null,kind=sidecar?'copy' as const:'git' as const;
  const deadline=this.now()+this.limits.budgetMs,env=sidecar?{GIT_DIR:sidecar.gitDir,GIT_WORK_TREE:dir}:undefined;
  const top=await this.local(dir,env,[],deadline)(['rev-parse','--show-toplevel']);
  if(top.timedOut)throw new AppError('git_failed','작업 폴더를 읽는 시간이 초과되었습니다.',504);
  if(top.code!==0)return null;
  const cwd=top.stdout.trimEnd(),git=await this.guarded(cwd,env,deadline),target={id:gitTargetId(LOCAL,cwd),host:LOCAL,cwd,path:cwd,upstream:null};
  const diff=await this.treeDiff(target,git,{path,base:sidecar?.base});
  if(path!==undefined)return {kind,diff};
  const [{state},listed]=await Promise.all([this.tree(git,cwd,LOCAL),git(['worktree','list','--porcelain'])]);
  const trees=parseWorktrees(listed.stdout),main=trees[0];
  if(!state.upstream&&main?.head&&main.path!==cwd){
   const counts=parseCounts((await git(['rev-list','--left-right','--count','HEAD...'+main.head])).stdout);
   if(counts)Object.assign(state,counts,{against:'main',compare:{ref:main.head,label:main.branch??main.head.slice(0,7),kind:'main'}});
  }
  const log=await this.treeLog({...target,upstream:state.upstream},git,{});
  return {kind,diff,tree:state,commits:log.commits,worktrees:trees.slice(0,this.limits.worktrees).map(({path,branch})=>({path,branch}))};
 }

 /** The newest commits of a tree (20), or with `base` the commits it has that `base` lacks; each says whether its upstream has it. */
 async log(id:string,input:{base?:string|undefined}={}):Promise<GitLog>{
  const {target,git}=await this.target(id);
  return this.treeLog(target,git,input);
 }
 private async treeLog(target:Target,git:Git,input:{base?:string|undefined}):Promise<GitLog>{
  const id=target.id;
  let base:GitLog['base']=null;
  if(input.base!==undefined)base={ref:input.base,sha:await this.revision(git,input.base)};
  const [log,ahead]=await Promise.all([
   git(['log','-n',String(this.limits.logCount),'--no-show-signature','--format=%H%x1f%an%x1f%cI%x1f%s%x1e',...base?[base.sha+'..HEAD']:[]]),
   target.upstream?git(['rev-list','-n','500','@{upstream}..HEAD']):Promise.resolve(null),
  ]);
  const unpushed=new Set(ahead&&ahead.code===0?ahead.stdout.split('\n').map(line=>line.trim()).filter(Boolean):[]);
  const commits=log.code===0?log.stdout.split(RS).map(record=>record.replace(/^\n/,'')).filter(Boolean).flatMap((record):GitCommit[]=>{
   const [sha,author,at,...subject]=record.split('\x1f');
   return sha&&at?[{sha,author:clip(author??'',120),at,subject:clip(subject.join('\x1f'),300),unpushed:unpushed.has(sha)}]:[];
  }):[];
  return {id,path:target.path,base,commits};
 }
}

