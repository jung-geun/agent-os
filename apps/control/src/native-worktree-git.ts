import {execFile} from 'node:child_process';
import {lstat,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {AppError} from '@agent-os/contracts';

/** Git commands, repository facts and the per-repository lock of the worktree code (native-worktree.ts, native-worktree-folder.ts). */
export const gitTimeoutMs=120_000;
export const exists=(path:string)=>lstat(path).then(()=>true,()=>false);

// ---- git ----
export interface Result {code:number;stdout:string;stderr:string}
/** Control's environment minus anything that would point git elsewhere (GIT_DIR, GIT_INDEX_FILE…); no prompts, no optional locks. */
function gitEnv(extra:Record<string,string>={}):Record<string,string>{
 const env:Record<string,string>={};
 for(const [key,value] of Object.entries(process.env))if(value!==undefined&&!key.startsWith('GIT_'))env[key]=value;
 return {...env,GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',LC_ALL:'C',...extra};
}
export function run(file:string,args:string[],options:{cwd:string;env?:Record<string,string>}):Promise<Result>{
 return new Promise(done=>{
  execFile(file,args,{cwd:options.cwd,env:gitEnv(options.env),maxBuffer:64*1024*1024,timeout:gitTimeoutMs,encoding:'utf8'},(error,stdout,stderr)=>{
   const code=error?typeof (error as {code?:unknown}).code==='number'?(error as {code:number}).code:1:0;
   done({code,stdout:String(stdout??''),stderr:String(stderr??'')+(error&&code===1&&!stderr?String(error.message):'')});
  });
 });
}
export const git=(args:string[],cwd:string,env?:Record<string,string>)=>run('git',args,{cwd,...env?{env}:{}});
export async function gitOk(args:string[],cwd:string,env?:Record<string,string>):Promise<string>{
 const result=await git(args,cwd,env);
 if(result.code!==0)throw new AppError('worktree_failed','git '+args.slice(0,3).join(' ')+' 실패: '+(result.stderr||result.stdout).trim().slice(0,600),409);
 return result.stdout;
}
/** Commits AgentOS makes itself (snapshots, a child's leftovers, the copy baseline): its own identity, no signing prompt, no hooks. */
export const agentIdentity={GIT_AUTHOR_NAME:'AgentOS sub-agent',GIT_AUTHOR_EMAIL:'agentos@localhost',GIT_COMMITTER_NAME:'AgentOS',GIT_COMMITTER_EMAIL:'agentos@localhost'};
/** For commits in the owner's main tree (a merge): their identity when configured, else AgentOS's. */
export async function ownerIdentity(cwd:string):Promise<Record<string,string>>{
 const email=(await git(['config','user.email'],cwd)).stdout.trim();
 return email?{}:{GIT_AUTHOR_NAME:'AgentOS',GIT_AUTHOR_EMAIL:'agentos@localhost',GIT_COMMITTER_NAME:'AgentOS',GIT_COMMITTER_EMAIL:'agentos@localhost'};
}

/** The repository `dir` belongs to: its working tree top, this tree's git dir and the shared (common) git dir; null outside git. */
export async function repoOf(dir:string):Promise<{top:string;gitDir:string;commonDir:string}|null>{
 const result=await git(['rev-parse','--show-toplevel','--absolute-git-dir','--git-common-dir'],dir);
 if(result.code!==0)return null;
 const [top,gitDir,common]=result.stdout.split('\n').map(line=>line.trim());
 if(!top||!gitDir||!common)return null;
 return {top:await realpath(top),gitDir:await realpath(gitDir),commonDir:await realpath(resolve(dir,common))};
}
/** What the tree is in the middle of, from the markers git leaves in its git dir; null when it is not. */
export async function midOperation(gitDir:string):Promise<string|null>{
 for(const [marker,label] of [['MERGE_HEAD','merge'],['rebase-merge','rebase'],['rebase-apply','rebase/am'],['CHERRY_PICK_HEAD','cherry-pick'],['REVERT_HEAD','revert']] as const)if(await exists(join(gitDir,marker)))return label;
 return null;
}
/** Paths `git status` reports in a tree (tracked changes and untracked, not ignored files). */
export async function dirtyPaths(cwd:string,env?:Record<string,string>):Promise<string[]>{
 const out=await gitOk(['status','--porcelain','-z','--untracked-files=all'],cwd,env),paths:string[]=[];
 const parts=out.split('\0');
 for(let index=0;index<parts.length;index++){
  const entry=parts[index]!;if(entry.length<4)continue;
  paths.push(entry.slice(3));
  // A rename lists its source as the next entry.
  if(entry[0]==='R'||entry[0]==='C')index++;
 }
 return paths;
}
export function shortstat(text:string){
 const files=/(\d+) files? changed/.exec(text),add=/(\d+) insertions?/.exec(text),del=/(\d+) deletions?/.exec(text);
 return {files:Number(files?.[1]??0),insertions:Number(add?.[1]??0),deletions:Number(del?.[1]??0)};
}

// ---- locks ----
const repoLocks=new Map<string,Promise<unknown>>();
/** Create, finish, merge and remove of one repository run one after another, so parallel children never race in git. */
export async function withRepoLock<T>(key:string,work:()=>Promise<T>):Promise<T>{
 const before=repoLocks.get(key)??Promise.resolve();
 const mine=before.catch(()=>undefined).then(work);
 const settled=mine.catch(()=>undefined);
 repoLocks.set(key,settled);
 try{return await mine;}finally{if(repoLocks.get(key)===settled)repoLocks.delete(key);}
}

/** `git worktree add` in a command (also after `git -C <dir>` or other options), not merely the words in a quoted text. */
const worktreeAdd=/(?:^|[;&|(\n]\s*|\b(?:then|do|else|env|nice|command)\s+)(?:\w+=\S*\s+)*git(?:\s+-(?:[cC]\s+(?:"[^"]*"|'[^']*'|[^\s"']\S*)|(?![cC](?:\s|$))[\w-]+(?:=\S+)?))*\s+worktree\s+add\b/;
/** The line exec adds after such a command worked: it may run, but nothing will ever remove its folder. */
export const worktreeHint=(command:string)=>worktreeAdd.test(command)?'\n[AgentOS] Nothing removes this folder for you: git worktree remove it when done. Next time use the worktree tool (create, release).':'';
