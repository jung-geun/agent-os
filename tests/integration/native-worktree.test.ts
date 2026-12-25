import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstat,mkdir,mkdtemp,readFile,readlink,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeWorktrees,branchSlug,withRepoLock,worktreeReport,type WorktreeScope} from '../../apps/control/src/native-worktree.ts';

// Real git repositories made with `git init` in a temporary directory, real `git worktree`.
const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Owner',GIT_AUTHOR_EMAIL:'owner@example.com',GIT_COMMITTER_NAME:'Owner',GIT_COMMITTER_EMAIL:'owner@example.com'}});
const exists=(path:string)=>lstat(path).then(()=>true,()=>false);

describe('native worktrees (git worktree / copy isolation for child agents)',()=>{
 let base:string,home:string,repo:string,worktrees:NativeWorktrees,host:WorktreeScope;
 beforeEach(async()=>{
  base=await realpath(await mkdtemp(join(tmpdir(),'agentos-worktree-')));
  home=join(base,'home');repo=join(base,'repo');
  await mkdir(join(home,'private'),{recursive:true});await mkdir(repo);
  git(repo,'init','-q','-b','main');
  await writeFile(join(repo,'a.txt'),'one\ntwo\nthree\n');await writeFile(join(repo,'.gitignore'),'node_modules\n');
  git(repo,'add','-A');git(repo,'commit','-qm','initial');
  worktrees=new NativeWorktrees({home});
  host={scope:'host',root:join(home,'native-workspace'),protectedRoots:[join(home,'private')]};
  await mkdir(host.root,{recursive:true});
 });
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});
 const make=(title='Fix login bug',cwd=repo,context=host)=>worktrees.create({runId:randomUUID(),sessionId:randomUUID(),parentSessionId:'conv-1',parentRunId:randomUUID(),role:'coding',title,cwd,context});

 it('makes a branch worktree under the AgentOS home from HEAD and commits what the child left on its branch, main tree untouched',async()=>{
  const record=await make();
  expect(record).toMatchObject({mode:'git',repo,snapshot:false,state:'active'});
  expect(record.dir).toBe(join(home,'worktrees','repo',record.id.slice(0,8)));
  expect(record.branch).toBe('agentos/fix-login-bug-'+record.id.slice(0,8));
  expect(record.base).toBe(git(repo,'rev-parse','HEAD').trim());
  await writeFile(join(record.cwd,'a.txt'),'ONE\ntwo\nthree\n');await writeFile(join(record.cwd,'new.txt'),'new\n');
  // The main tree does not see the child's edits.
  expect(await readFile(join(repo,'a.txt'),'utf8')).toBe('one\ntwo\nthree\n');
  expect(git(repo,'status','--porcelain')).toBe('');
  const done=(await worktrees.finish(record.id,'succeeded'))!;
  expect(done.state).toBe('finished');
  expect(done.commits).toHaveLength(1);
  expect(done.commits[0]!.subject).toBe('AgentOS sub-agent: Fix login bug');
  expect(done.stat).toEqual({files:2,insertions:2,deletions:1});
  expect(git(record.dir,'status','--porcelain')).toBe('');
  expect(git(repo,'log','--format=%s','-1',record.branch!).trim()).toBe('AgentOS sub-agent: Fix login bug');
  expect(git(repo,'status','--porcelain')).toBe('');
  expect(git(repo,'rev-parse','--abbrev-ref','HEAD').trim()).toBe('main');
  expect(worktreeReport(done)).toContain('branch '+record.branch);
  expect(worktreeReport(done)).toContain('changed 2 files (+2 −1)');
  const diff=await worktrees.diff(done,true);
  expect(diff.files).toBe(2);expect(diff.patch).toContain('+ONE');expect(diff.stat).toContain('new.txt');
 });

 it('maps a subdirectory cwd into the worktree and names a Korean task "task"',async()=>{
  await mkdir(join(repo,'src','lib'),{recursive:true});await writeFile(join(repo,'src','lib','x.ts'),'x\n');git(repo,'add','-A');git(repo,'commit','-qm','src');
  const record=await make('로그인 버그 수정',join(repo,'src','lib'));
  expect(record.cwd).toBe(join(record.dir,'src','lib'));
  expect(await readFile(join(record.cwd,'x.ts'),'utf8')).toBe('x\n');
  expect(record.branch).toMatch(/^agentos\/task-[0-9a-f]{8}$/);
  expect(branchSlug('Add OAuth: GitHub & Google!!')).toBe('add-oauth-github-google');
 });

 it('bases the worktree on a snapshot of uncommitted changes (tracked and untracked) without touching the main tree, index or stash',async()=>{
  await writeFile(join(repo,'a.txt'),'one\nTWO (parent, uncommitted)\nthree\n');
  await writeFile(join(repo,'b.txt'),'staged\n');git(repo,'add','b.txt');
  await writeFile(join(repo,'untracked.txt'),'untracked\n');
  const before={status:git(repo,'status','--porcelain'),index:await readFile(join(repo,'.git','index')),head:git(repo,'rev-parse','HEAD')};
  const record=await make();
  expect(record.snapshot).toBe(true);
  expect(record.base).not.toBe(before.head.trim());
  expect(git(repo,'rev-parse',record.base+'^').trim()).toBe(before.head.trim());
  expect(await readFile(join(record.cwd,'a.txt'),'utf8')).toBe('one\nTWO (parent, uncommitted)\nthree\n');
  expect(await readFile(join(record.cwd,'b.txt'),'utf8')).toBe('staged\n');
  expect(await readFile(join(record.cwd,'untracked.txt'),'utf8')).toBe('untracked\n');
  expect(git(repo,'status','--porcelain')).toBe(before.status);
  expect(Buffer.compare(await readFile(join(repo,'.git','index')),before.index)).toBe(0);
  expect(git(repo,'rev-parse','HEAD')).toBe(before.head);
  expect(git(repo,'stash','list')).toBe('');
  // The child changes another file; merging takes only its commit (cherry-pick), the parent's work stays uncommitted.
  await writeFile(join(record.cwd,'c.txt'),'child\n');
  const done=(await worktrees.finish(record.id,'succeeded'))!;
  expect(done.stat).toEqual({files:1,insertions:1,deletions:0});
  // Staged changes in the main tree: refused plainly, nothing changes.
  await expect(worktrees.merge(done)).rejects.toMatchObject({code:'worktree_conflict',message:expect.stringContaining('b.txt')});
  expect(git(repo,'status','--porcelain')).toBe(before.status);
  git(repo,'reset','-q','b.txt');
  expect(await worktrees.merge(done)).toContain('cherry-pick');
  expect(await readFile(join(repo,'c.txt'),'utf8')).toBe('child\n');
  expect(git(repo,'log','--format=%s','-1').trim()).toBe('AgentOS sub-agent: Fix login bug');
  expect(git(repo,'show','--stat','--format=','HEAD').trim()).toContain('c.txt');
  expect(await readFile(join(repo,'a.txt'),'utf8')).toBe('one\nTWO (parent, uncommitted)\nthree\n');
  expect(git(repo,'status','--porcelain')).toContain(' M a.txt');
 });

 it('refuses to merge when files the branch changes have uncommitted changes in the main tree',async()=>{
  const record=await make();
  await writeFile(join(record.cwd,'a.txt'),'child\n');
  const done=(await worktrees.finish(record.id,'succeeded'))!;
  await writeFile(join(repo,'a.txt'),'parent edit\n');
  await expect(worktrees.merge(done)).rejects.toMatchObject({code:'worktree_conflict',message:expect.stringContaining('a.txt')});
  expect(await readFile(join(repo,'a.txt'),'utf8')).toBe('parent edit\n');
 });

 it('lets parallel children edit the same file in their own worktrees; the second merge conflicts, is aborted cleanly and names the file',async()=>{
  const first=await make('first'),second=await make('second');
  await writeFile(join(first.cwd,'a.txt'),'one\nFIRST\nthree\n');
  await writeFile(join(second.cwd,'a.txt'),'one\nSECOND\nthree\n');
  expect(await readFile(join(repo,'a.txt'),'utf8')).toBe('one\ntwo\nthree\n');
  const a=(await worktrees.finish(first.id,'succeeded'))!,b=(await worktrees.finish(second.id,'succeeded'))!;
  expect(await worktrees.merge(a)).toContain('병합했습니다');
  expect(await readFile(join(repo,'a.txt'),'utf8')).toBe('one\nFIRST\nthree\n');
  const head=git(repo,'rev-parse','HEAD');
  await expect(worktrees.merge(b)).rejects.toMatchObject({code:'worktree_conflict',message:expect.stringMatching(/충돌 파일: a\.txt.*abort/)});
  // Aborted: same HEAD, clean tree, no merge in progress.
  expect(git(repo,'rev-parse','HEAD')).toBe(head);
  expect(git(repo,'status','--porcelain')).toBe('');
  expect(await exists(join(repo,'.git','MERGE_HEAD'))).toBe(false);
  expect(await readFile(join(repo,'a.txt'),'utf8')).toBe('one\nFIRST\nthree\n');
  expect((await worktrees.get(second.id))!.state).toBe('finished');
  // Removing the merged one is fine; the unmerged one needs force.
  expect(await worktrees.remove((await worktrees.get(first.id))!)).toContain('지웠습니다');
  expect(await exists(first.dir)).toBe(false);
  expect(git(repo,'branch','--list',first.branch!)).toBe('');
  await expect(worktrees.remove((await worktrees.get(second.id))!)).rejects.toMatchObject({message:expect.stringContaining('병합되지 않은 커밋 1개')});
  expect(await exists(second.dir)).toBe(true);
  expect(await worktrees.remove((await worktrees.get(second.id))!,true)).toContain('버린 것');
  expect(await exists(second.dir)).toBe(false);
  expect(git(repo,'worktree','list').trim().split('\n')).toHaveLength(1);
 });

 it('refuses to remove a worktree whose child still works, and one holding uncommitted changes without force',async()=>{
  const record=await make();
  await expect(worktrees.remove(record)).rejects.toMatchObject({code:'conflict'});
  const done=(await worktrees.finish(record.id,'succeeded'))!;
  await writeFile(join(done.cwd,'later.txt'),'x\n');
  await expect(worktrees.remove(done)).rejects.toMatchObject({message:expect.stringContaining('커밋되지 않은 변경')});
 });

 it('refuses while the main tree is in the middle of a merge',async()=>{
  git(repo,'checkout','-qb','side');await writeFile(join(repo,'a.txt'),'side\n');git(repo,'commit','-qam','side');
  git(repo,'checkout','-q','main');await writeFile(join(repo,'a.txt'),'main\n');git(repo,'commit','-qam','main');
  expect(()=>git(repo,'merge','side')).toThrow();
  await expect(make()).rejects.toMatchObject({message:expect.stringContaining('merge 도중')});
  git(repo,'merge','--abort');
  await expect(make()).resolves.toMatchObject({mode:'git'});
 });

 it('links node_modules cheaply: third-party entries point at the main checkout, workspace packages at the worktree, caches are left out',async()=>{
  await mkdir(join(repo,'packages','lib'),{recursive:true});await writeFile(join(repo,'packages','lib','index.js'),'export const v=1;\n');
  git(repo,'add','-A');git(repo,'commit','-qm','lib');
  await mkdir(join(repo,'node_modules','left-pad'),{recursive:true});await writeFile(join(repo,'node_modules','left-pad','index.js'),'module.exports=1;\n');
  await mkdir(join(repo,'node_modules','@scope'),{recursive:true});await symlink('../../packages/lib',join(repo,'node_modules','@scope','lib'));
  await mkdir(join(repo,'node_modules','.vite'),{recursive:true});
  const started=Date.now(),record=await make();
  expect(Date.now()-started).toBeLessThan(10_000);
  expect(record.nodeModules).toEqual(['node_modules']);
  expect(await readlink(join(record.dir,'node_modules','left-pad'))).toBe(join(repo,'node_modules','left-pad'));
  expect(await readlink(join(record.dir,'node_modules','@scope','lib'))).toBe('../../packages/lib');
  expect(await realpath(join(record.dir,'node_modules','@scope','lib'))).toBe(join(record.dir,'packages','lib'));
  expect(await exists(join(record.dir,'node_modules','.vite'))).toBe(false);
  // Ignored by git, so never part of the child's commit.
  const done=(await worktrees.finish(record.id,'succeeded'))!;
  expect(done.commits).toEqual([]);
 });

 it('copies a non-git directory (clonefile) with a baseline, diffs it and applies it to the original; a changed original is refused untouched',async()=>{
  const plain=join(base,'plain');
  await mkdir(join(plain,'docs'),{recursive:true});
  await writeFile(join(plain,'notes.md'),'alpha\nbeta\n');await writeFile(join(plain,'docs','old.md'),'old\n');
  await mkdir(join(plain,'node_modules','dep'),{recursive:true});await writeFile(join(plain,'node_modules','dep','index.js'),'1\n');
  await mkdir(join(plain,'python','.venv'),{recursive:true});await writeFile(join(plain,'python','.venv','pyvenv.cfg'),'home = /usr/bin');
  await writeFile(join(plain,'python','app.py'),'print(1)');
  await mkdir(join(plain,'python','node_modules','dep'),{recursive:true});await writeFile(join(plain,'python','node_modules','dep','index.js'),'2\n');
  const record=await make('edit notes',plain);
  expect(record).toMatchObject({mode:'copy',branch:null,repo:plain});
  expect(record.dir).toBe(join(home,'worktrees','plain',record.id.slice(0,8)));
  expect(await readFile(join(record.dir,'notes.md'),'utf8')).toBe('alpha\nbeta\n');
  expect(await readlink(join(record.dir,'node_modules','dep'))).toBe(join(plain,'node_modules','dep'));
  expect(await readlink(join(record.dir,'python','node_modules','dep'))).toBe(join(plain,'python','node_modules','dep'));
  expect(await exists(join(record.dir,'python','.venv'))).toBe(false);
  expect(await exists(join(plain,'python','.venv','pyvenv.cfg'))).toBe(true);
  expect(await readFile(join(record.dir,'python','app.py'),'utf8')).toBe('print(1)');
  await writeFile(join(record.dir,'notes.md'),'alpha\nBETA\n');await writeFile(join(record.dir,'added.md'),'added\n');await rm(join(record.dir,'docs','old.md'));
  const done=(await worktrees.finish(record.id,'succeeded'))!;
  expect(done.stat).toEqual({files:3,insertions:2,deletions:2});
  const diff=await worktrees.diff(done,true);
  expect(diff.patch).toContain('+BETA');expect(diff.patch).toContain('added.md');expect(diff.patch).toContain('old.md');
  expect(await exists(join(plain,'.git'))).toBe(false);
  // A second copy whose change no longer fits the original.
  const other=await make('other',plain);
  await writeFile(join(other.dir,'notes.md'),'alpha\nGAMMA\n');
  const otherDone=(await worktrees.finish(other.id,'succeeded'))!;
  expect(await worktrees.merge(done)).toContain('적용했습니다');
  expect(await readFile(join(plain,'notes.md'),'utf8')).toBe('alpha\nBETA\n');
  expect(await readFile(join(plain,'added.md'),'utf8')).toBe('added\n');
  expect(await exists(join(plain,'docs','old.md'))).toBe(false);
  await expect(worktrees.merge(otherDone)).rejects.toMatchObject({code:'worktree_conflict',message:expect.stringContaining('notes.md')});
  expect(await readFile(join(plain,'notes.md'),'utf8')).toBe('alpha\nBETA\n');
  await expect(worktrees.remove(otherDone)).rejects.toMatchObject({code:'conflict'});
  expect(await worktrees.remove(otherDone,true)).toContain('복사본');
  expect(await exists(other.dir)).toBe(false);expect(await exists(other.dir+'.git')).toBe(false);
 });

 it('applies the file tools\' path checks: protected state and, for a workspace-scoped agent, anything outside the workspace',async()=>{
  // Workspace-scoped: a repository outside the workspace is refused with a clear message.
  const workspace:WorktreeScope={scope:'workspace',root:host.root,protectedRoots:host.protectedRoots};
  await expect(make('x',repo,workspace)).rejects.toMatchObject({code:'forbidden',message:expect.stringContaining('작업 공간')});
  // Inside the workspace it works, and the worktree stays inside the workspace too.
  const inner=join(host.root,'proj');await mkdir(inner);git(inner,'init','-q','-b','main');await writeFile(join(inner,'f.txt'),'f\n');git(inner,'add','-A');git(inner,'commit','-qm','i');
  const record=await make('x',inner,workspace);
  expect(record.dir.startsWith(join(host.root,'.agentos-worktrees')+'/')).toBe(true);
  // The workspace itself as the repository: the worktree folder would be inside it.
  git(host.root,'init','-q','-b','main');await writeFile(join(host.root,'r.txt'),'r\n');git(host.root,'add','r.txt');git(host.root,'commit','-qm','i');
  await expect(make('x',host.root,workspace)).rejects.toMatchObject({code:'forbidden',message:expect.stringContaining('저장소 안')});
  // Protected AgentOS state is never a worktree source.
  const secret=join(home,'private','repo');await mkdir(secret);
  await expect(make('x',secret)).rejects.toMatchObject({code:'forbidden'});
  // Neither the home folder nor / is copied.
  await expect(make('x','/')).rejects.toMatchObject({code:'invalid_input'});
 });

 it('serialises create per repository, so parallel children never race in git',async()=>{
  const order:string[]=[];
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const held=withRepoLock('key',async()=>{order.push('a start');await gate;order.push('a end');});
  const next=withRepoLock('key',async()=>{order.push('b');});
  const other=withRepoLock('other',async()=>{order.push('c');});
  await other;expect(order).toEqual(['a start','c']);
  release();await Promise.all([held,next]);
  expect(order).toEqual(['a start','c','a end','b']);
  const records=await Promise.all(Array.from({length:6},(_,index)=>make('parallel '+index)));
  expect(new Set(records.map(record=>record.dir)).size).toBe(6);
  expect(new Set(records.map(record=>record.branch)).size).toBe(6);
  expect(git(repo,'worktree','list').trim().split('\n')).toHaveLength(7);
  expect((await worktrees.ofConversation('conv-1'))).toHaveLength(6);
  // The doctor-like status lists old worktrees of finished conversations, and deletes nothing.
  for(const record of records)await worktrees.finish(record.id,'succeeded');
  const now=await worktrees.status(()=>false,0);
  expect(now.stale).toHaveLength(6);
  expect(await worktrees.status(()=>true,0)).toMatchObject({stale:[]});
  for(const record of records)expect(await exists(record.dir)).toBe(true);
 });
});
