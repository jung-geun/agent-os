import {execFile,execFileSync} from 'node:child_process';
import {createHash,generateKeyPairSync,randomUUID} from 'node:crypto';
import {chmodSync,existsSync,mkdirSync,readFileSync,readdirSync,statSync,writeFileSync} from 'node:fs';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {SSH_BINARY,SSH_KEYGEN,SSH_KEYSCAN,sshFingerprint,type ProcessResult,type SshConfigSource} from '../../apps/host-bridge/src/ssh.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {agentRoutePolicies,agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {DevHostService} from '../../apps/control/src/dev-hosts.ts';
import {GitRepoService,REMOTE_SCAN,gitGuardFlags,gitRepoLimits,gitTargetId,parseCounts,parseStatus,parseWorktrees,readOnlyArgs,readOnlyGitCommands,remoteGitArgv,runGit,type GitRemote,type GitRepoSource,type GitResult,type GitRun,type GitWorktreeLink} from '../../apps/control/src/git-repos.ts';
import {devHostGitRemote,gitRepoSources,registerGitRepoRoutes} from '../../apps/control/src/git-repos-routes.ts';
import {integrationFixture} from './fixtures.ts';

/*
 * 저장소 (git-repos.ts): the chat sidebar's repository list against real repositories made here — a bare "origin", a clone that is
 * ahead and behind it with changed and untracked files, linked worktrees (one of them a sub-agent's), a detached checkout, a folder
 * copy with a sidecar git directory — and a development computer played by a runner that executes the same argument arrays locally.
 */

const env={...process.env,GIT_AUTHOR_NAME:'Fake Author',GIT_AUTHOR_EMAIL:'author@example.test',GIT_COMMITTER_NAME:'Fake Author',GIT_COMMITTER_EMAIL:'author@example.test',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
const sh=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,env,encoding:'utf8'}).trim();
const write=(path:string,text:string)=>{mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,text);};
let root:string,origin:string,alpha:string,feature:string,agentTree:string,beta:string,plain:string,copy:string,sidecar:string,devRoot:string;
const session='00000000-0000-4000-8000-0000000000a1',parentSession='00000000-0000-4000-8000-0000000000a0';
let links:GitWorktreeLink[],dirs:GitRepoSource[];

/** A runner that records every argument array and how many ran at once. */
function recorder(inner:GitRun=runGit){
 const calls:string[][]=[];let active=0,peak=0;
 const run:GitRun=async(args,options)=>{calls.push([...args]);active++;peak=Math.max(peak,active);try{return await inner(args,options);}finally{active--;}};
 return {calls,run,peak:()=>peak};
}
const subcommand=(args:readonly string[])=>{let index=0;while(args[index]==='--no-optional-locks'||args[index]==='-c'||args[index]==='-C')index+=args[index]==='--no-optional-locks'?1:2;return args[index]!;};
/** Everything that would show a write: refs, HEAD, the index and the working tree of a repository. */
function fingerprint(repo:string,gitDir=join(repo,'.git')){
 const hash=(path:string)=>existsSync(path)?createHash('sha256').update(readFileSync(path)).digest('hex'):'-';
 const walk=(dir:string):string[]=>existsSync(dir)?readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(join(dir,entry.name)):[join(dir,entry.name)]):[];
 return JSON.stringify({head:hash(join(gitDir,'HEAD')),index:hash(join(gitDir,'index')),indexTime:existsSync(join(gitDir,'index'))?statSync(join(gitDir,'index')).mtimeMs:0,fetch:hash(join(gitDir,'FETCH_HEAD')),
  refs:walk(join(gitDir,'refs')).sort().map(path=>path.slice(gitDir.length)+'='+hash(path)),packed:hash(join(gitDir,'packed-refs')),locks:walk(gitDir).filter(path=>path.endsWith('.lock')),
  files:walk(repo).filter(path=>!path.startsWith(gitDir+'/')).sort().map(path=>path.slice(repo.length)+'='+hash(path))});
}
const treeOf=<T extends {name:string}>(repo:{worktrees:T[]},name:string):T=>repo.worktrees.find(tree=>tree.name===name)!;
const service=(options:Partial<ConstructorParameters<typeof GitRepoService>[0]>={})=>new GitRepoService({dirs:async()=>dirs,links:async()=>links,...options});

beforeAll(async()=>{
 root=await realpath(await mkdtemp(join(tmpdir(),'git-repos-')));
 origin=join(root,'origin.git');alpha=join(root,'work','alpha');feature=join(root,'trees','alpha-feature');agentTree=join(root,'trees','alpha-agent');beta=join(root,'work','beta');
 plain=join(root,'work','plain');copy=join(root,'trees','plain-copy');sidecar=join(root,'trees','plain-copy.git');devRoot=join(root,'dev','agentos-work');
 mkdirSync(join(root,'work'),{recursive:true});mkdirSync(join(root,'trees'),{recursive:true});
 sh(root,'init','-q','--bare','-b','main',origin);
 sh(root,'clone','-q',origin,alpha);
 write(join(alpha,'README.md'),'alpha\n');write(join(alpha,'src','app.ts'),'export const one=1;\nexport const two=2;\n');
 sh(alpha,'add','-A');sh(alpha,'commit','-q','-m','first commit');sh(alpha,'branch','-M','main');sh(alpha,'push','-q','-u','origin','main');
 // Someone else pushes one commit: origin/main is one ahead of what alpha has once alpha fetched it (the test fetches; the service never does).
 const other=join(root,'other');sh(root,'clone','-q',origin,other);write(join(other,'OTHER.md'),'other\n');sh(other,'add','-A');sh(other,'commit','-q','-m','upstream change');sh(other,'push','-q','origin','main');
 // A linked worktree on its own branch from the first commit, one commit of its own, no upstream.
 sh(alpha,'worktree','add','-q','-b','feat/reader-membership',feature,'HEAD');
 write(join(feature,'feature.txt'),'feature\n');sh(feature,'add','-A');sh(feature,'commit','-q','-m','feature work');write(join(feature,'scratch.txt'),'not committed\n');
 // A sub-agent's worktree: base = alpha's HEAD now, two commits of its own.
 const base=sh(alpha,'rev-parse','HEAD');
 sh(alpha,'worktree','add','-q','-b','agentos/fix-login-1a2b3c4d',agentTree,base);
 write(join(agentTree,'fix.ts'),'export const fix=true;\n');sh(agentTree,'add','-A');sh(agentTree,'commit','-q','-m','fix login');
 write(join(agentTree,'fix.ts'),'export const fix=true;\nexport const more=1;\n');sh(agentTree,'commit','-q','-am','fix login again');
 // alpha goes on: two local commits (ahead 2), fetches the upstream change (behind 1), then edits a file and adds an untracked one.
 write(join(alpha,'src','app.ts'),'export const one=1;\nexport const two=22;\nexport const three=3;\n');sh(alpha,'commit','-q','-am','second commit');
 write(join(alpha,'docs','note.md'),'note\n');sh(alpha,'add','-A');sh(alpha,'commit','-q','-m','third commit');
 sh(alpha,'fetch','-q','origin');
 write(join(alpha,'README.md'),'alpha\nchanged line\n');write(join(alpha,'new file.txt'),'one\ntwo\nthree\n');
 // A detached checkout with nothing changed.
 sh(root,'clone','-q',origin,beta);sh(beta,'checkout','-q','--detach','HEAD');
 // A folder that is not a repository, and a copy of it with a sidecar git directory (native-worktree.ts "copy" mode).
 write(join(plain,'a.txt'),'a\n');write(join(copy,'a.txt'),'a\n');
 const side={...env,GIT_DIR:sidecar,GIT_WORK_TREE:copy};
 execFileSync('git',['init','-q','-b','main'],{cwd:copy,env:side});execFileSync('git',['add','-A'],{cwd:copy,env:side});execFileSync('git',['commit','-q','-m','AgentOS copy baseline'],{cwd:copy,env:side});
 const copyBase=execFileSync('git',['rev-parse','HEAD'],{cwd:copy,env:side,encoding:'utf8'}).trim();
 write(join(copy,'a.txt'),'a\nb\n');execFileSync('git',['commit','-q','-am','copy change'],{cwd:copy,env:side});write(join(copy,'c.txt'),'c\n');
 // The development computer's work root: one repository with an upstream and a worktree.
 const devRepo=join(devRoot,'afterglow');mkdirSync(devRoot,{recursive:true});sh(root,'clone','-q',origin,devRepo);sh(devRepo,'checkout','-q','-b','dev');
 write(join(devRepo,'d.txt'),'d\n');sh(devRepo,'add','-A');sh(devRepo,'commit','-q','-m','dev one');sh(devRepo,'push','-q','-u','origin','dev');
 write(join(devRepo,'e.txt'),'e\n');sh(devRepo,'add','-A');sh(devRepo,'commit','-q','-m','dev two');
 sh(devRepo,'worktree','add','-q','-b','feat/remote',join(devRoot,'afterglow-wt'),'HEAD~1');write(join(devRoot,'afterglow-wt','w.txt'),'w\n');
 dirs=[{path:join(root,'work'),from:'workspace'},{path:join(alpha,'src'),from:'project'},{path:agentTree,from:'conversation'},{path:alpha,from:'worktree'},{path:beta,from:'conversation'},{path:join(root,'missing'),from:'conversation'},{path:plain,from:'conversation'}];
 links=[
  {dir:agentTree,mode:'git',repo:alpha,gitDir:join(alpha,'.git'),base,snapshot:false,state:'finished',sessionId:session,parentSessionId:parentSession,title:'로그인 오류 고치기',createdAt:'2026-12-20T01:00:00.000Z'},
  {dir:copy,mode:'copy',repo:plain,gitDir:sidecar,base:copyBase,snapshot:false,state:'active',sessionId:null,parentSessionId:parentSession,title:'복사본 작업',createdAt:'2026-12-20T02:00:00.000Z'},
  {dir:join(root,'trees','gone'),mode:'copy',repo:plain,gitDir:join(root,'trees','gone.git'),base:copyBase,snapshot:false,state:'removed',sessionId:null,parentSessionId:parentSession,title:'지운 복사본',createdAt:'2026-12-19T02:00:00.000Z'},
 ];
},120_000);
afterAll(async()=>{await rm(root,{recursive:true,force:true});});

describe('parsing',()=>{
 it('reads the branch header and counts changed and untracked entries',()=>{
  const status=parseStatus('# branch.oid 1234567890abcdef\n# branch.head feat/x\n# branch.upstream origin/feat/x\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b README.md\n2 R. N... 100644 100644 100644 a b R100 new.ts\told.ts\nu UU N... 1 2 3 4 a b c conflict.ts\n? new file.txt\n? other/\n! ignored\n');
  expect(status).toEqual({oid:'1234567890abcdef',head:'feat/x',detached:false,upstream:'origin/feat/x',dirty:3,untracked:2,truncated:false});
  expect(parseStatus('# branch.oid (initial)\n# branch.head main\n')).toMatchObject({oid:null,head:'main',upstream:null,dirty:0});
  expect(parseStatus('# branch.oid abc\n# branch.head (detached)\n')).toMatchObject({detached:true,head:null});
  expect(parseCounts('2\t1\n')).toEqual({ahead:2,behind:1});expect(parseCounts('')).toBeNull();expect(parseCounts('fatal: no upstream')).toBeNull();
  expect(parseWorktrees('worktree /a\nHEAD 111\nbranch refs/heads/main\n\nworktree /b c\nHEAD 222\ndetached\n\nworktree /gone\nHEAD 333\nbranch refs/heads/x/y\nprunable gitdir file points to non-existent location\n\nworktree /bare\nbare\n')).toEqual([
   {path:'/a',head:'111',branch:'main',detached:false,bare:false,prunable:false},{path:'/b c',head:'222',branch:null,detached:true,bare:false,prunable:false},
   {path:'/gone',head:'333',branch:'x/y',detached:false,bare:false,prunable:true},{path:'/bare',head:null,branch:null,detached:false,bare:true,prunable:false}]);
 });
 it('lets only read-only subcommands through',()=>{
  for(const args of [['status'],['--no-optional-locks','-c','core.fsmonitor=false','rev-list','--count','a..b'],['worktree','list','--porcelain'],['config','--name-only','--get-regexp','^filter\\.'],['diff','--numstat','HEAD','--','--output=x'],['-C','/x','log','-1']])expect(readOnlyGitCommands).toContain(readOnlyArgs(args));
  for(const args of [['fetch'],['pull'],['push'],['commit','-m','x'],['checkout','main'],['reset','--hard'],['add','-A'],['stash'],['gc'],['worktree','add','/x'],['worktree','prune'],['worktree','remove','/x'],['config','user.name','x'],['config','--get-regexp','x','y'],['diff','--output=/tmp/x'],['log','--output','/tmp/x'],['-c','alias.status=!touch /tmp/x','frobnicate'],[],['branch','-D','x'],['update-ref','refs/heads/x','HEAD'],['clean','-fd']])expect(()=>readOnlyArgs(args),args.join(' ')).toThrow(AppError);
  // The script a development computer runs names no other subcommand either.
  const used=[...REMOTE_SCAN.matchAll(/\bg -C "\$[dw1]" ([a-z-]+)/g)].map(match=>match[1]!);
  expect(used.length).toBeGreaterThanOrEqual(8);
  for(const name of used)expect(readOnlyGitCommands).toContain(name);
  expect(REMOTE_SCAN).toMatch(/worktree list --porcelain/);expect(REMOTE_SCAN).not.toMatch(/\b(fetch|pull|push|commit|checkout|reset|stash|gc|remote update|worktree (add|prune|remove))\b/);
  expect(REMOTE_SCAN).toContain('--no-optional-locks');
 });
});

describe('the list',()=>{
 it('names each repository once with branch, ahead/behind, changed files, last commit and worktrees',async()=>{
  const record=recorder(),list=await service({run:record.run}).list();
  expect(list.hosts).toEqual([{id:'local',label:'이 컴퓨터',kind:'local',online:true,loading:false}]);
  expect(list.repos.map(repo=>repo.name)).toEqual(['alpha','beta','plain']);
  const [a,b,p]=list.repos as [typeof list.repos[0],typeof list.repos[0],typeof list.repos[0]];
  // alpha: found from a sub-folder, from a linked worktree and from itself — one row, with every source.
  expect(a).toMatchObject({path:alpha,host:'local',git:true,branch:'main',detached:false,upstream:'origin/main',ahead:2,behind:1,against:'upstream',dirty:1,untracked:1,compare:{ref:'origin/main',kind:'upstream'}});
  expect(a.sources.sort()).toEqual(['conversation','project','worktree']);
  expect(a.id).toBe(gitTargetId('local',alpha));expect(a.id).toMatch(/^[0-9a-f]{16}$/);
  expect(a.lastCommit).toMatchObject({subject:'third commit'});expect(a.lastCommit!.sha).toBe(sh(alpha,'rev-parse','HEAD').slice(0,12));expect(Number.isNaN(Date.parse(a.lastCommit!.at))).toBe(false);
  expect(a.head).toBe(sh(alpha,'rev-parse','HEAD').slice(0,8));
  // Linked worktrees in name order (git lists them in directory order).
  expect(a.worktrees.map(tree=>tree.name)).toEqual(['alpha-agent','alpha-feature']);
  const [g,f]=a.worktrees as [typeof a.worktrees[0],typeof a.worktrees[0]];
  // A plain worktree without an upstream is measured against the main tree's HEAD: 1 of its own, 2 it lacks.
  expect(f).toMatchObject({path:feature,branch:'feat/reader-membership',upstream:null,ahead:1,behind:2,against:'main',dirty:0,untracked:1,copy:false,missing:false,behindOriginal:2,agent:null,compare:{ref:'main',kind:'main'}});
  // The sub-agent's worktree: its own commits since its base, how far the main tree went on, and whose it is.
  expect(g).toMatchObject({path:agentTree,branch:'agentos/fix-login-1a2b3c4d',ahead:2,behind:2,behindOriginal:2,against:'base',dirty:0,untracked:0,agent:{sessionId:session,parentSessionId:parentSession,title:'로그인 오류 고치기',state:'finished'}});
  expect(g.compare).toMatchObject({kind:'base',ref:links[0]!.base.slice(0,12)});
  // beta: detached → a short SHA as its branch, nothing to compare with.
  expect(b).toMatchObject({path:beta,detached:true,upstream:null,ahead:null,behind:null,against:null,dirty:0,untracked:0,worktrees:[]});
  expect(b.branch).toBe(sh(beta,'rev-parse','HEAD').slice(0,8));
  // plain: not a repository; its copy is read through the sidecar git directory (the removed one is left out).
  expect(p).toMatchObject({path:plain,git:false,branch:null,ahead:null,dirty:null,lastCommit:null});
  expect(p.worktrees).toHaveLength(1);
  expect(p.worktrees[0]).toMatchObject({path:copy,copy:true,branch:null,ahead:1,behind:null,behindOriginal:null,against:'base',dirty:0,untracked:1,agent:{sessionId:null,title:'복사본 작업',state:'active'}});
  // Every process started was a read, with optional locks off and the repository unable to run anything.
  expect(record.calls.length).toBeGreaterThan(10);
  for(const args of record.calls){
   expect(readOnlyGitCommands,args.join(' ')).toContain(subcommand(args));
   expect(args.slice(0,gitGuardFlags.length)).toEqual([...gitGuardFlags]);
  }
  expect(new Set(record.calls.map(subcommand))).toEqual(new Set(['rev-parse','status','rev-list','log','worktree','config']));
  expect(record.calls.some(args=>args.join(' ').includes('rev-list --left-right --count HEAD...@{upstream}'))).toBe(true);
  expect(record.calls.some(args=>args.join(' ').includes('worktree list --porcelain'))).toBe(true);
  expect(record.peak()).toBeLessThanOrEqual(gitRepoLimits.concurrency);
 },60_000);

 it('a worktree whose branch was pushed is measured against its upstream, and still says how far its original went on',async()=>{
  const pushed=join(root,'trees','alpha-pushed');
  sh(alpha,'worktree','add','-q','-b','feat/pushed',pushed,'HEAD~2');
  write(join(pushed,'p.txt'),'p\n');sh(pushed,'add','-A');sh(pushed,'commit','-q','-m','pushed work');sh(pushed,'push','-q','-u','origin','feat/pushed');
  try{
   const tree=treeOf((await service().list()).repos[0]!,'alpha-pushed');
   expect(tree).toMatchObject({branch:'feat/pushed',upstream:'origin/feat/pushed',ahead:0,behind:0,against:'upstream',behindOriginal:2});
  }finally{sh(alpha,'worktree','remove','--force',pushed);sh(alpha,'branch','-D','feat/pushed');sh(alpha,'push','-q','origin','--delete','feat/pushed');}
 },60_000);

 it('changes nothing: refs, HEAD, index and files of every tree are the same after listing, diffing and logging',async()=>{
  const before=[fingerprint(alpha),fingerprint(beta),fingerprint(copy,sidecar),fingerprint(origin,origin)];
  const repos=service(),list=await repos.list(),a=list.repos[0]!;
  await repos.diff(a.id);await repos.diff(a.id,{base:'origin/main',path:'src/app.ts'});await repos.diff(a.id,{path:'new file.txt'});await repos.log(a.id);await repos.log(a.id,{base:'origin/main'});
  for(const tree of [...a.worktrees,...list.repos[2]!.worktrees]){await repos.diff(tree.id,tree.compare?{base:tree.compare.ref}:{});await repos.log(tree.id);}
  await repos.list(true);
  expect([fingerprint(alpha),fingerprint(beta),fingerprint(copy,sidecar),fingerprint(origin,origin)]).toEqual(before);
  // Still behind by one: nothing was fetched or merged.
  expect(sh(alpha,'rev-list','--left-right','--count','HEAD...@{upstream}')).toBe('2\t1');
 },60_000);

 it('a repository cannot make git run a program (fsmonitor, external diff, textconv, clean filter, hooks)',async()=>{
  const evil=join(root,'work','evil'),marker=join(root,'pwned'),script=join(root,'evil.sh');
  writeFileSync(script,'#!/bin/sh\necho ran >> "'+marker+'"\ncat\n');chmodSync(script,0o755);
  mkdirSync(evil,{recursive:true});sh(evil,'init','-q','-b','main');
  write(join(evil,'.gitattributes'),'*.txt filter=evil diff=evil\n');write(join(evil,'a.txt'),'one\n');
  sh(evil,'add','-A');sh(evil,'commit','-q','-m','before the trap');
  for(const [key,value] of [['core.fsmonitor',script],['diff.external',script],['diff.evil.textconv',script],['diff.evil.command',script],['filter.evil.clean',script],['filter.evil.smudge',script],['filter.evil.process',script],['core.pager',script],['log.showSignature','true'],['gpg.program',script]])sh(evil,'config',key,value);
  mkdirSync(join(evil,'.git','hooks'),{recursive:true});for(const hook of ['post-index-change','post-checkout','reference-transaction']){writeFileSync(join(evil,'.git','hooks',hook),'#!/bin/sh\necho hook >> "'+marker+'"\n');chmodSync(join(evil,'.git','hooks',hook),0o755);}
  write(join(evil,'a.txt'),'one\ntwo\n');write(join(evil,'b.txt'),'new\n');
  await rm(marker,{force:true});
  const repos=service({dirs:async()=>[{path:evil,from:'workspace'}],links:async()=>[]}),list=await repos.list(),repo=list.repos[0]!;
  expect(repo).toMatchObject({name:'evil',branch:'main',dirty:1,untracked:1});
  const diff=await repos.diff(repo.id,{path:'a.txt'});
  expect(diff.files.map(file=>[file.path,file.status])).toEqual([['a.txt','modified'],['b.txt','untracked']]);
  expect(diff.patch!.text).toContain('+two');
  expect((await repos.diff(repo.id,{path:'b.txt'})).patch!.text).toContain('+new');
  expect((await repos.log(repo.id)).commits.map(commit=>commit.subject)).toEqual(['before the trap']);
  expect(existsSync(marker)).toBe(false);
  // The trap is real: plain git in that repository does run the script.
  execFile('git',['status'],{cwd:evil,env},()=>undefined);
  await expect.poll(()=>existsSync(marker),{timeout:10_000}).toBe(true);
 },60_000);

 it('answers from the cache for 10 s, reads again after it or on request, and shares one read between callers',async()=>{
  let now=1_000_000;const record=recorder(),repos=service({run:record.run,now:()=>now});
  const [first,same]=await Promise.all([repos.list(),repos.list()]);
  expect(same).toBe(first);
  const calls=record.calls.length;expect(calls).toBeGreaterThan(0);
  now+=9_000;expect(await repos.list()).toBe(first);expect(record.calls.length).toBe(calls);
  now+=1_500;const second=await repos.list();
  expect(second).not.toBe(first);expect(record.calls.length).toBeGreaterThan(calls);expect(second.repos.map(repo=>repo.name)).toEqual(['alpha','beta','plain']);
  // Which repository a folder belongs to is remembered longer (a minute): the second read asks git less.
  expect(record.calls.length-calls).toBeLessThan(calls);
  const again=record.calls.length;
  now+=500;expect(await repos.list(true)).toBe(second);expect(record.calls.length).toBe(again);
  now+=1_000;expect(await repos.list(true)).not.toBe(second);expect(record.calls.length).toBeGreaterThan(again);
 },60_000);

 it('a git call that does not end in time is cut off and the repository says so; the others are still listed',async()=>{
  // `status` in alpha "hangs": the runner answers as the real one does after its timeout.
  const waits:number[]=[];
  const slow:GitRun=async(args,options)=>{
   if(options.cwd===alpha&&subcommand(args)==='status'){waits.push(options.timeoutMs);await new Promise(done=>setTimeout(done,options.timeoutMs));return {code:1,stdout:'',timedOut:true,truncated:false};}
   return runGit(args,options);
  };
  const started=Date.now(),list=await service({run:slow,limits:{timeoutMs:150}}).list(),took=Date.now()-started;
  expect(waits).toEqual([150]);
  const a=list.repos.find(repo=>repo.name==='alpha')!;
  expect(a.error).toMatch(/끝나지 않았습니다/);expect(a).toMatchObject({branch:'main',dirty:null,untracked:null,ahead:null});
  expect(a.worktrees.map(tree=>[tree.name,tree.dirty])).toEqual([['alpha-agent',0],['alpha-feature',0]]);
  expect(list.repos.find(repo=>repo.name==='beta')).toMatchObject({dirty:0});
  expect(took).toBeLessThan(5000);
  // The whole listing has a budget: once it is spent nothing more starts.
  let clock=0;const record=recorder(),spent=await service({run:record.run,now:()=>clock+=4000,limits:{budgetMs:1}}).list();
  expect(record.calls).toEqual([]);
  // Only the folder with a copy is still named (from AgentOS's own record), unread.
  expect(spent.repos.map(repo=>[repo.name,repo.git,repo.worktrees.map(tree=>tree.dirty)])).toEqual([['plain',false,[null]]]);
 },60_000);

 it('the real runner kills a git process at the timeout',async()=>{
  const bin=join(root,'slow-bin');mkdirSync(bin,{recursive:true});writeFileSync(join(bin,'git'),'#!/bin/sh\nexec sleep 20\n');chmodSync(join(bin,'git'),0o755);
  const path=process.env.PATH;process.env.PATH=bin+':'+path;
  try{
   const started=Date.now(),result=await runGit(['status'],{cwd:root,timeoutMs:300,maxBytes:1024});
   expect(result).toMatchObject({timedOut:true,stdout:''});expect(result.code).not.toBe(0);expect(Date.now()-started).toBeLessThan(5000);
  }finally{process.env.PATH=path;}
  expect((await runGit(['rev-parse','--is-inside-work-tree'],{cwd:alpha,timeoutMs:3000,maxBytes:1024})).stdout.trim()).toBe('true');
  // Too much output is cut, not a timeout.
  expect(await runGit(['log','--format=%H%n%B'],{cwd:alpha,timeoutMs:3000,maxBytes:20})).toMatchObject({truncated:true,timedOut:false});
 },30_000);
});

describe('changes and history of one tree',()=>{
 it('diff: uncommitted work against HEAD, with untracked files; one file as a patch',async()=>{
  const repos=service(),a=(await repos.list()).repos[0]!;
  const diff=await repos.diff(a.id);
  expect(diff).toMatchObject({id:a.id,path:alpha,base:null,truncated:false,added:4,removed:0});
  expect(diff.files).toEqual([{path:'README.md',status:'modified',added:1,removed:0,binary:false},{path:'new file.txt',status:'untracked',added:3,removed:0,binary:false}]);
  expect(diff.patch).toBeUndefined();
  const one=await repos.diff(a.id,{path:'README.md'});
  expect(one.patch).toMatchObject({path:'README.md',truncated:false});expect(one.patch!.text).toMatch(/^diff --git a\/README\.md b\/README\.md/);expect(one.patch!.text).toContain('+changed line');
  const fresh=await repos.diff(a.id,{path:'new file.txt'});
  expect(fresh.patch!.text).toContain('+three');expect(fresh.patch!.text).toMatch(/new file mode/);
 },60_000);
 it('diff against a base: everything the branch changed since the merge base, committed or not',async()=>{
  const repos=service(),a=(await repos.list()).repos[0]!,agent=treeOf(a,'alpha-agent');
  const diff=await repos.diff(a.id,{base:'origin/main'});
  expect(diff.base).toMatchObject({ref:'origin/main',sha:sh(alpha,'rev-parse','origin/main'),mergeBase:sh(alpha,'merge-base','HEAD','origin/main')});
  expect(diff.files.map(file=>[file.path,file.status,file.added,file.removed])).toEqual([['README.md','modified',1,0],['docs/note.md','added',1,0],['src/app.ts','modified',2,1],['new file.txt','untracked',3,0]]);
  // The upstream's own change (OTHER.md) is not the branch's.
  expect(diff.files.some(file=>file.path==='OTHER.md')).toBe(false);
  const mine=await repos.diff(agent.id,{base:agent.compare!.ref,path:'fix.ts'});
  expect(mine.files).toEqual([{path:'fix.ts',status:'added',added:2,removed:0,binary:false}]);expect(mine.patch!.text).toContain('+export const more=1;');
  // A long patch is cut at the limit and says so.
  const small=service({limits:{patchBytes:80}}),id=(await small.list()).repos[0]!.id,cut=await small.diff(id,{base:'origin/main',path:'src/app.ts'});
  expect(cut.patch!.truncated).toBe(true);expect(cut.patch!.text.length).toBe(80);
 },60_000);
 it('refuses a base that is not a revision name, a path that leaves the repository, and an id it did not list',async()=>{
  const record=recorder(),repos=service({run:record.run}),a=(await repos.list()).repos[0]!,calls=record.calls.length;
  for(const base of ['--output=/tmp/x','-x','main..origin/main','a b','$(id)','@{-1}','x'.repeat(201)])await expect(repos.diff(a.id,{base}),base).rejects.toMatchObject({status:422});
  for(const path of ['../secret','/etc/passwd','a/../../b','-rf','.git/config','sub/.git/config','a\0b'])await expect(repos.diff(a.id,{path}),path).rejects.toMatchObject({status:422});
  await expect(repos.log(a.id,{base:'--all'})).rejects.toMatchObject({status:422});
  // None of those reached git.
  expect(record.calls.slice(calls).filter(args=>subcommand(args)!=='config')).toEqual([]);
  await expect(repos.diff(a.id,{base:'no-such-branch'})).rejects.toMatchObject({status:422});
  await expect(repos.diff('0123456789abcdef')).rejects.toMatchObject({status:404});
  await expect(repos.diff('../../etc')).rejects.toMatchObject({status:422});
  await expect(repos.log(gitTargetId('local','/etc'))).rejects.toMatchObject({status:404});
  // A file git does not report as untracked is never read "whole" from disk: an ignored or outside path gives an empty patch.
  write(join(alpha,'.git','info','exclude'),'secret.env\n');write(join(alpha,'secret.env'),'ignored file, never shown\n');
  const hidden=await repos.diff(a.id,{path:'secret.env'});
  expect(hidden.patch).toEqual({path:'secret.env',text:'',truncated:false});expect(hidden.files.some(file=>file.path==='secret.env')).toBe(false);
 },60_000);
 it('log: the newest 20 commits, those the upstream lacks marked, or only those a base lacks',async()=>{
  const repos=service(),list=await repos.list(),a=list.repos[0]!;
  const log=await repos.log(a.id);
  expect(log.commits.map(commit=>[commit.subject,commit.unpushed])).toEqual([['third commit',true],['second commit',true],['first commit',false]]);
  expect(log.commits[0]).toMatchObject({author:'Fake Author',sha:sh(alpha,'rev-parse','HEAD')});expect(log.base).toBeNull();
  const mine=treeOf(a,'alpha-agent'),since=await repos.log(mine.id,{base:mine.compare!.ref});
  expect(since.commits.map(commit=>commit.subject)).toEqual(['fix login again','fix login']);expect(since.base!.sha).toBe(links[0]!.base);
  const copied=await repos.log(list.repos[2]!.worktrees[0]!.id,{base:list.repos[2]!.worktrees[0]!.compare!.ref});
  expect(copied.commits.map(commit=>commit.subject)).toEqual(['copy change']);
  // Never more than the limit.
  const many=join(root,'work','many');mkdirSync(many,{recursive:true});sh(many,'init','-q','-b','main');
  for(let index=0;index<25;index++)sh(many,'commit','-q','--allow-empty','-m','commit '+index);
  const long=service({dirs:async()=>[{path:many,from:'workspace'}],links:async()=>[]}),id=(await long.list()).repos[0]!.id;
  const newest=await long.log(id);
  expect(newest.commits).toHaveLength(gitRepoLimits.logCount);expect(newest.commits[0]!.subject).toBe('commit 24');
 },60_000);
});

describe('development computers',()=>{
 /** Plays a development computer: runs the argument array the ssh call would carry, on this machine. */
 const localRemote=(hosts:{alias:string;label:string;root:string}[],calls:{alias:string;argv:string[]}[]=[]):GitRemote=>({
  hosts:async()=>hosts,
  run:(alias,argv,options)=>new Promise<GitResult>(done=>{
   calls.push({alias,argv:[...argv]});
   execFile(argv[0]!,argv.slice(1),{env,maxBuffer:options.maxBytes,timeout:options.timeoutMs,encoding:'utf8'},(error,stdout)=>done({code:error?1:0,stdout:String(stdout??''),timedOut:false,truncated:false}));
  }),
 });
 it('lists the repositories under the work root in one connection, grouped under that computer',async()=>{
  const calls:{alias:string;argv:string[]}[]=[],repos=service({dirs:async()=>[],links:async()=>[],remote:localRemote([{alias:'devbox',label:'개발 서버',root:devRoot}],calls)});
  const list=await repos.list();
  expect(list.hosts).toEqual([{id:'local',label:'이 컴퓨터',kind:'local',online:true,loading:false},{id:'devbox',label:'개발 서버',kind:'dev',online:true,loading:false}]);
  expect(list.repos).toHaveLength(1);
  const repo=list.repos[0]!;
  expect(repo).toMatchObject({host:'devbox',name:'afterglow',path:join(devRoot,'afterglow'),git:true,branch:'dev',upstream:'origin/dev',ahead:1,behind:0,against:'upstream',dirty:0,untracked:0,sources:['devhost'],lastCommit:{subject:'dev two'}});
  expect(repo.id).toBe(gitTargetId('devbox',join(devRoot,'afterglow')));
  expect(repo.worktrees).toHaveLength(1);
  expect(repo.worktrees[0]).toMatchObject({name:'afterglow-wt',branch:'feat/remote',ahead:0,behind:1,behindOriginal:1,against:'main',dirty:0,untracked:1,compare:{ref:'dev',kind:'main'},agent:null});
  // One connection, the constant script, paths as arguments.
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({alias:'devbox',argv:['/bin/sh','-c',REMOTE_SCAN,'agentos-git-scan',devRoot,String(gitRepoLimits.remoteRepos),String(gitRepoLimits.remoteWorktrees)]});
  // Changes and history there: one guarded git argument array each.
  const diff=await repos.diff(repo.worktrees[0]!.id,{path:'w.txt'});
  expect(diff.files).toEqual([{path:'w.txt',status:'untracked',added:null,removed:null,binary:false}]);expect(diff.patch!.text).toContain('+w');
  expect((await repos.log(repo.id)).commits.map(commit=>[commit.subject,commit.unpushed])).toEqual([['dev two',true],['dev one',false],['upstream change',false],['first commit',false]]);
  for(const call of calls.slice(1)){
   expect(call.argv.slice(0,7)).toEqual(['/bin/sh','-c','exec "$@" 2>/dev/null','agentos-git','git','-C',call.argv[6]!]);
   expect([join(devRoot,'afterglow'),join(devRoot,'afterglow-wt')]).toContain(call.argv[6]);
   expect(readOnlyGitCommands).toContain(readOnlyArgs(call.argv.slice(7)));
  }
  expect(remoteGitArgv('/a b',['status'])).toEqual(['/bin/sh','-c','exec "$@" 2>/dev/null','agentos-git','git','-C','/a b','status']);
 },60_000);
 it('a computer that does not answer is shown as offline, asked again later, and never holds the list back',async()=>{
  let now=5_000_000,attempts=0;
  const dead:GitRemote={hosts:async()=>[{alias:'deadbox',label:'꺼진 서버',root:'/home/fake/agentos-work'}],run:async()=>{attempts++;return {code:255,stdout:'',timedOut:false,truncated:false};}};
  const repos=service({remote:dead,now:()=>now});
  const list=await repos.list();
  expect(list.hosts[1]).toEqual({id:'deadbox',label:'꺼진 서버',kind:'dev',online:false,loading:false,error:'연결하지 못했습니다.'});
  expect(list.repos.map(repo=>repo.name)).toEqual(['alpha','beta','plain']);
  now+=gitRepoLimits.remoteCacheMs+gitRepoLimits.cacheMs;await repos.list();expect(attempts).toBe(1);
  now+=gitRepoLimits.remoteCacheMs*4;await repos.list();expect(attempts).toBe(2);
  // Slow: the first answer comes without it (loading), the next one has it.
  let release!:()=>void;const gate=new Promise<void>(done=>{release=done;}),inner=localRemote([{alias:'slowbox',label:'느린 서버',root:devRoot}]);
  const slow:GitRemote={hosts:inner.hosts,run:async(alias,argv,options)=>{await gate;return inner.run(alias,argv,options);}};
  let clock=9_000_000;const waiting=service({dirs:async()=>[],links:async()=>[],remote:slow,now:()=>clock,limits:{remoteWaitMs:50}});
  const early=await waiting.list();
  expect(early.hosts[1]).toMatchObject({id:'slowbox',loading:true});expect(early.repos).toEqual([]);
  release();
  await expect.poll(async()=>{clock+=gitRepoLimits.cacheMs+1;return (await waiting.list()).repos.map(repo=>repo.name);},{timeout:20_000}).toEqual(['afterglow']);
 },60_000);

 it('the dev-host adapter: only switched-on, reachable computers, and one hardened ssh argument array per call',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'git-repos-dev-')));
  try{
   const {publicKey}=generateKeyPairSync('ed25519'),size=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
   const key=Buffer.concat([size(11),Buffer.from('ssh-ed25519'),size(32),publicKey.export({type:'spki',format:'der'}).subarray(-32)]).toString('base64'),fingerprint=sshFingerprint(key);
   const result=(code:number|null,output:string):ProcessResult=>({code,output,truncated:false,timedOut:false,aborted:false});
   const detect=['agentos-detect=1','os=Linux','arch=x86_64','home=/home/builder','user=builder','shell=/bin/bash','osVersion=Ubuntu 24.04 LTS','cpus=8','memKb=16000000','memAvailKb=8000000','load=0.10 0.10 0.10','diskFreeKb=1000000','tool.bash=GNU bash, version 5.2.21(1)-release','tool.git=git version 2.43.0'].join('\n');
   const calls:{program:string;args:string[];pin:string|null}[]=[];let keyChanged=false;
   const run=async(program:string,args:readonly string[]):Promise<ProcessResult>=>{
    const option=args.find(arg=>arg.startsWith('UserKnownHostsFile=')),file=option?.slice(19).replaceAll('"','')??null;
    calls.push({program,args:[...args],pin:file&&existsSync(file)?readFileSync(file,'utf8'):null});
    if(program===SSH_BINARY&&args[0]==='-G')return result(0,'user builder\nhostname 192.0.2.20\nport 22\n');
    if(program===SSH_KEYGEN)return result(0,'# Host 192.0.2.20 found\n192.0.2.20 ssh-ed25519 '+key+'\n');
    if(program===SSH_KEYSCAN)return result(0,'192.0.2.20 ssh-ed25519 '+key+'\n');
    if(program===SSH_BINARY){
     if(keyChanged)return result(255,'Host key verification failed.\n');
     const remote=args.at(-1)!;
     return remote.includes('agentos-git')?result(0,'# branch.oid abc\n# branch.head main\n'):result(0,detect);
    }
    return result(0,'');
   };
   const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
   const source:SshConfigSource={read:async path=>path==='/Users/fake-owner/.ssh/config'?'Host bigbox\n  HostName 192.0.2.20\n  User builder\nHost offbox\n  HostName 192.0.2.20\n':undefined,list:async()=>[]};
   const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:[]},locate={locate:async()=>({socket:null,source:null,rejected:[]}),invalidate:()=>{}};
   const notices:string[]=[];
   const devHosts=new DevHostService({store,privateDir:dir,home:'/Users/fake-owner',env:{HOME:'/Users/fake-owner'},run,config:source,agent:locate as never,notifyOwner:async text=>{notices.push(text);}});
   const remote=devHostGitRemote(devHosts,{run,env:{HOME:'/Users/fake-owner'},agent:locate as never});
   // Nothing switched on: no computer, and a call to an unknown alias starts nothing.
   expect(await remote.hosts()).toEqual([]);
   const before=calls.length;expect(await remote.run('bigbox',['git','status'],{timeoutMs:1000,maxBytes:1000})).toMatchObject({code:1,stdout:''});expect(calls.length).toBe(before);
   await devHosts.save(owner,'bigbox',{enabled:true,confirmFingerprint:fingerprint,label:'빌드 서버'});
   await devHosts.save(owner,'offbox',{enabled:false,label:'꺼 둔 서버'}).catch(()=>undefined);
   expect(await remote.hosts()).toEqual([{alias:'bigbox',label:'빌드 서버',root:'/home/builder/agentos-work'}]);
   calls.length=0;
   const answer=await remote.run('bigbox',remoteGitArgv("/home/builder/agentos-work/it's here",['--no-optional-locks','status','--porcelain=v2']),{timeoutMs:4321,maxBytes:1000});
   expect(answer).toEqual({code:0,stdout:'# branch.oid abc\n# branch.head main\n',timedOut:false,truncated:false});
   expect(calls).toHaveLength(1);
   const call=calls[0]!,options=call.args.flatMap((value,index)=>call.args[index-1]==='-o'?[value]:[]);
   expect(call.program).toBe(SSH_BINARY);
   for(const option of ['BatchMode=yes','StrictHostKeyChecking=yes','ConnectTimeout=5','ControlPath=none','ForwardAgent=no','PasswordAuthentication=no','GlobalKnownHostsFile=/dev/null','HostKeyAlias=agentos-dev-bigbox','HostKeyAlgorithms=ssh-ed25519'])expect(options).toContain(option);
   expect(call.args).toContain('-n');
   const at=call.args.indexOf('--');expect(call.args[at+1]).toBe('bigbox');expect(call.args.length).toBe(at+3);
   // The remote command is the argument array quoted element by element: nothing in a path is interpreted.
   expect(call.args.at(-1)).toBe("'/bin/sh' '-c' 'exec \"$@\" 2>/dev/null' 'agentos-git' 'git' '-C' '/home/builder/agentos-work/it'\\''s here' '--no-optional-locks' 'status' '--porcelain=v2'");
   // Only the pinned key, in a single-use file that is gone afterwards.
   expect(call.pin).toBe('agentos-dev-bigbox ssh-ed25519 '+key+'\n');
   expect(existsSync(options.find(option=>option.startsWith('UserKnownHostsFile='))!.slice(19).replaceAll('"',''))).toBe(false);
   // A changed host key stops the computer and tells the owner, as it does for an agent's exec.
   keyChanged=true;
   expect(await remote.run('bigbox',['git','status'],{timeoutMs:1000,maxBytes:1000})).toMatchObject({code:255,stdout:''});
   expect(devHosts.usable()).toEqual([]);expect(notices).toHaveLength(1);expect(await remote.hosts()).toEqual([]);
  }finally{await rm(dir,{recursive:true,force:true});}
 },60_000);
});

describe('routes and sources',()=>{
 const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:[]};
 const errors=(app:FastifyInstance)=>app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:(error as {statusCode?:number}).statusCode??(error instanceof Error&&error.name==='ZodError'?422:500)).send({error:{code:error instanceof AppError?error.code:'error',message:(error as Error).message}}));
 it('repository and session routes are the owner\'s alone (policy deny): an agent key, a guest and a delegated owner get 403',async()=>{
  for(const path of ['/api/native-agent/sessions/:id/git','/api/native-agent/git/repos','/api/native-agent/git/repos/:id/diff','/api/native-agent/git/repos/:id/log']){
   expect(agentRoutePolicy('GET',path)).toBe('deny');
   expect(agentRoutePolicies.filter(item=>item[1]===path)).toEqual([['GET',path,'deny']]);
  }
  const f=await integrationFixture(),app=Fastify();
  try{
   const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));principals.install(app);errors(app);
   const record=recorder(),repos=service({run:record.run});
   registerGitRepoRoutes(app,{agent:{} as never,auth,service:repos});
   const minted=await principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'}),headers={authorization:'Bearer '+minted.token};
   const id=gitTargetId('local',alpha);
   for(const url of ['/api/native-agent/sessions/'+session+'/git','/api/native-agent/git/repos','/api/native-agent/git/repos?refresh=1','/api/native-agent/git/repos/'+id+'/diff','/api/native-agent/git/repos/'+id+'/diff?path=README.md','/api/native-agent/git/repos/'+id+'/log']){
    const response=await app.inject({url,headers});
    expect(response.statusCode,url).toBe(403);expect(response.body).not.toContain('alpha');
   }
   // No session at all.
   expect((await app.inject({url:'/api/native-agent/git/repos'})).statusCode).toBe(401);
   // Nothing was read for any of them.
   expect(record.calls).toEqual([]);
  }finally{await app.close();await f.close();}
  for(const principal of [{id:'guest:test',kind:'guest',permissions:[],prefixes:[]},{...owner,delegated:true}] as unknown as Principal[]){
   const app=Fastify();errors(app);
   registerGitRepoRoutes(app,{agent:{} as never,auth:{ownerPrincipal:async()=>principal,requireOwnerMutation:async()=>principal} as never,service:service()});
   expect((await app.inject({url:'/api/native-agent/git/repos'})).statusCode).toBe(403);
   expect((await app.inject({url:'/api/native-agent/git/repos/'+gitTargetId('local',alpha)+'/diff'})).statusCode).toBe(403);
   await app.close();
  }
 },60_000);
 it('reads the session checkout against HEAD including staged, unstaged, deleted, renamed and untracked files; caches and isolates sessions',async()=>{
  const repo=join(root,'session-test');sh(root,'init','-q','-b','main',repo);
  for(const name of ['edit','gone','before'])write(join(repo,name),name+'\n');
  sh(repo,'add','.');sh(repo,'commit','-qm','base');sh(repo,'mv','before','after');sh(repo,'rm','gone');
  write(join(repo,'edit'),'edit\nmore\n');write(join(repo,'staged'),'staged\n');sh(repo,'add','staged');write(join(repo,'folder/new'),'hi\n');
  const app=Fastify();errors(app);const record=recorder();
  registerGitRepoRoutes(app,{agent:{options:{workspaceRoot:repo},getSession:async()=>({parentSessionId:null}),worktrees:{get:async(id:string)=>id===session?{dir:agentTree,state:'active',mode:'git'}:null},db:{sql:async()=>[]}} as never,auth:{ownerPrincipal:async()=>owner} as never,service:service({run:record.run})});
  try{
   const url='/api/native-agent/sessions/'+parentSession+'/git',answer=await app.inject({url});
   expect(answer.statusCode).toBe(200);expect(answer.json()).toMatchObject({kind:'git',tree:{branch:'main'},commits:[{subject:'base'}]});
   expect(answer.json().diff.files).toEqual(expect.arrayContaining([
    {path:'after',status:'renamed',added:0,removed:0,binary:false},{path:'gone',status:'deleted',added:0,removed:1,binary:false},
    {path:'edit',status:'modified',added:1,removed:0,binary:false},{path:'staged',status:'added',added:1,removed:0,binary:false},{path:'folder/new',status:'untracked',added:1,removed:0,binary:false},
   ]));expect(answer.json().diff.files).toHaveLength(5);
   const calls=record.calls.length;await app.inject({url});expect(record.calls).toHaveLength(calls);
   expect((await app.inject({url:url+'?path=after'})).json().diff.patch.text).toContain('rename from before');
   const child=(await app.inject({url:'/api/native-agent/sessions/'+session+'/git'})).json();expect(child.cwd).toBe(agentTree);expect(child.tree.branch).not.toBe('main');expect(child.diff.files).not.toContainEqual(expect.objectContaining({path:'fix.ts'}));
  }finally{await app.close();}
 });
 it('compares a live non-git copy to its original baseline; removed sessions read the saved patch, not the main workspace',async()=>{
  const repos=service(),link=links.find(item=>item.mode==='copy')!;
  const live=await repos.sessionTree(copy,link);expect(live?.diff.base?.ref).toBe(link.base);expect(live?.diff.files.length).toBeGreaterThan(0);
  const app=Fastify();errors(app);
  const snapshot={dir:copy,repo:plain,mode:'copy',state:'finished',branch:null,base:link.base,snapshot:false,files:1,insertions:1,deletions:0,commits:[],stat:' f | 1 +',patch:'diff --git a/f b/f\n@@ -0,0 +1 @@\n+ok'};
  const reads=recorder();registerGitRepoRoutes(app,{agent:{getSession:async()=>({parentSessionId:parentSession}),options:{workspaceRoot:alpha},worktrees:{get:async()=>null},db:{sql:async(parts:TemplateStringsArray)=>parts.join('?').includes(' AS dir')?[{dir:copy,mode:'copy',state:'removed'}]:[{payload:JSON.stringify(snapshot)}]}} as never,auth:{ownerPrincipal:async()=>owner} as never,service:service({run:reads.run})});
  try{const answer=await app.inject({url:'/api/native-agent/sessions/'+session+'/git'});expect(answer.json()).toMatchObject({kind:'recorded',cwd:copy,removed:true,snapshot});expect(reads.calls).toHaveLength(0);}finally{await app.close();}
 });
 it('the owner reads the list, a diff and a log; parameters are checked; only GET exists',async()=>{
  const app=Fastify();errors(app);
  registerGitRepoRoutes(app,{agent:{} as never,auth:{ownerPrincipal:async()=>owner,requireOwnerMutation:async()=>owner} as never,service:service()});
  const list=await app.inject({url:'/api/native-agent/git/repos'});
  expect(list.statusCode).toBe(200);expect(list.headers['cache-control']).toBe('no-store');
  const body=list.json() as {repos:{id:string;name:string;ahead:number;behind:number;worktrees:{id:string;name:string}[]}[]};
  expect(body.repos[0]).toMatchObject({name:'alpha',ahead:2,behind:1});
  const id=body.repos[0]!.id;
  const diff=await app.inject({url:'/api/native-agent/git/repos/'+id+'/diff?path='+encodeURIComponent('src/app.ts')+'&base='+encodeURIComponent('origin/main')});
  expect(diff.statusCode).toBe(200);expect(diff.json().patch.text).toContain('+export const three=3;');
  const log=await app.inject({url:'/api/native-agent/git/repos/'+treeOf(body.repos[0]!,'alpha-agent').id+'/log'});
  expect(log.statusCode).toBe(200);expect(log.json().commits[0].subject).toBe('fix login again');
  expect((await app.inject({url:'/api/native-agent/git/repos/'+id+'/diff?base='+encodeURIComponent('--output=/tmp/x')})).statusCode).toBe(422);
  expect((await app.inject({url:'/api/native-agent/git/repos/'+id+'/diff?path='+encodeURIComponent('../x')})).statusCode).toBe(422);
  expect((await app.inject({url:'/api/native-agent/git/repos/not-an-id/diff'})).statusCode).toBe(422);
  expect((await app.inject({url:'/api/native-agent/git/repos/0123456789abcdef/log'})).statusCode).toBe(404);
  for(const method of ['POST','PUT','DELETE','PATCH'] as const)expect((await app.inject({method,url:'/api/native-agent/git/repos',payload:{}})).statusCode).toBe(404);
  await app.close();
 },60_000);
 it('sources: the work folder, live project folders, sub-agent working directories and worktree repositories; deleted sub-sessions are not linked',async()=>{
  const f=await integrationFixture();
  try{
   const main=randomUUID(),sub=randomUUID(),run=randomUUID(),hash='0'.repeat(64);
   await f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${main},'main','console')`;
   await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${sub},'sub','console',${main})`;
   await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${run},${main},'main','p',${hash},'succeeded')`;
   await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,parent_run_id) VALUES(${randomUUID()},${sub},'coding',${'Working directory: '+beta+'\n\nDo the thing'},${hash},'succeeded',${run})`;
   await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,parent_run_id) VALUES(${randomUUID()},${sub},'task',${'Working directory: relative/dir\nmore'},${hash},'succeeded',${run})`;
   await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,parent_run_id) VALUES(${randomUUID()},${sub},'task','No directory here',${hash},'succeeded',${run})`;
   await f.db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES(${randomUUID()},'live-one','Live',${alpha},'proj-live-one',${main})`;
   const archived=randomUUID();
   await f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${archived},'archived','console')`;
   await f.db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id,state) VALUES(${randomUUID()},'old-one','Old',${join(root,'archived')},'proj-old-one',${archived},'archived')`;
   const record=(over:Record<string,unknown>)=>({id:randomUUID(),runIds:[],sessionId:sub,parentSessionId:main,parentRunId:run,role:'coding',title:'t',mode:'git',repo:alpha,gitDir:join(alpha,'.git'),dir:agentTree,cwd:agentTree,branch:'b',base:'abc',head:null,snapshot:false,nodeModules:[],state:'finished',createdAt:'2026-12-20T00:00:00.000Z',finishedAt:null,mergedAt:null,removedAt:null,commits:[],stat:null,...over});
   const gone=randomUUID();
   const sources=gitRepoSources({db:f.db,options:{workspaceRoot:join(root,'work')},worktrees:{all:async()=>[record({}),record({mode:'copy',repo:plain,dir:copy,gitDir:sidecar,sessionId:gone,state:'active'}),record({state:'removed',repo:join(root,'removed-repo')})]}} as never);
   const listed=await sources.dirs();
   expect(listed.slice(0,3)).toEqual([{path:join(root,'work'),from:'workspace'},{path:alpha,from:'project'},{path:alpha,from:'worktree'}]);
   expect(listed.slice(3).map(item=>item.from+' '+item.path).sort()).toEqual(['conversation '+beta,'conversation '+join(root,'work','relative/dir')].sort());
   const found=await sources.links!();
   expect(found.map(link=>[link.dir,link.mode,link.sessionId,link.state])).toEqual([[agentTree,'git',sub,'finished'],[copy,'copy',null,'active']]);
   // End to end through the service.
   const list=await new GitRepoService(sources).list();
   expect(list.repos.map(repo=>[repo.name,repo.sources.sort().join('+')])).toEqual([['alpha','project+worktree'],['beta','conversation'],['plain','worktree']]);
   expect(treeOf(list.repos[0]!,'alpha-agent').agent).toMatchObject({sessionId:sub,parentSessionId:main});
  }finally{await f.close();}
 },60_000);
});
