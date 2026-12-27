import {worktreeHint} from '../../apps/control/src/native-worktree-git.ts';
import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,statfs,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeWorktrees,worktreeReport,type WorktreeOptions,type WorktreeRecord,type WorktreeScope} from '../../apps/control/src/native-worktree.ts';
import {freeFolders,makeFolder,poolOf} from '../../apps/control/src/native-worktree-folder.ts';

const identity={GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@example.invalid',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@example.invalid',GIT_CONFIG_GLOBAL:'/dev/null'};
const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8',env:{...process.env,...identity},stdio:['ignore','pipe','pipe']});
const exists=(path:string)=>lstat(path).then(()=>true,()=>false);
const put=async(path:string,text='x\n')=>{await mkdir(dirname(path),{recursive:true});await writeFile(path,text);};
/** A process number nothing has: that of a child that ended. */
const deadPid=()=>Number(execFileSync('/bin/sh',['-c','echo $$'],{encoding:'utf8'}).trim());
/** Every path below a folder with its kind, permissions and content, without git's own file. */
async function contents(root:string,dir=''):Promise<string[]>{
 const out:string[]=[];
 for(const entry of (await readdir(join(root,dir),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
  const rel=dir?dir+'/'+entry.name:entry.name;if(rel==='.git')continue;
  const info=await lstat(join(root,rel));
  if(entry.isDirectory())out.push(rel+'/',...await contents(root,rel));
  else out.push(rel+' '+(info.mode&0o777).toString(8)+' '+(entry.isSymbolicLink()?'link':await readFile(join(root,rel),'utf8')));
 }
 return out;
}

describe('worktree folders: given back, reused, cloned',()=>{
 let base:string,home:string,repo:string,scope:WorktreeScope,open:string[],worktrees:NativeWorktrees;
 const service=(options:Partial<WorktreeOptions>={})=>new NativeWorktrees({home,openPaths:async()=>open,...options});
 beforeEach(async()=>{
  base=await realpath(await mkdtemp(join(tmpdir(),'tarsus-worktree-')));home=join(base,'home');repo=join(base,'repo');open=[];
  await mkdir(join(home,'native-workspace'),{recursive:true});await mkdir(repo);
  git(repo,'init','-q','-b','main');
  await put(join(repo,'a.txt'),'one\n');await put(join(repo,'src/deep/b.txt'),'two\n');await put(join(repo,'run.sh'),'#!/bin/sh\n');await chmod(join(repo,'run.sh'),0o755);
  await symlink('a.txt',join(repo,'link'));await put(join(repo,'.gitignore'),'node_modules\n.venv\n__pycache__\ndist\n.env\n*.db\n.agentos\nprivate/\n');
  git(repo,'add','-A');git(repo,'commit','-qm','initial');
  worktrees=service();
  scope={scope:'host',root:join(home,'native-workspace'),protectedRoots:[]};
 });
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});
 const make=(title='Fix login bug',on=worktrees,cwd=repo)=>on.create({runId:randomUUID(),sessionId:randomUUID(),parentSessionId:'conv-1',parentRunId:randomUUID(),role:'coding',title,cwd,context:scope});
 const manual=(branch:string,more:{base?:string;cwd?:string}={},on=worktrees)=>on.open({parentSessionId:'conv-1',parentRunId:randomUUID(),role:'main',cwd:repo,branch,context:scope,...more});
 const done=async(record:WorktreeRecord,on=worktrees)=>{await on.finish(record.id,'succeeded');return (await on.release(record.id))!;};
 const pool=()=>poolOf(join(home,'worktrees'),join(repo,'.git'));
 const registered=()=>git(repo,'worktree','list','--porcelain').split('\n').filter(line=>line.startsWith('worktree ')).length-1;

 describe('removed when done',()=>{
  it('gives the folder back once everything is on the branch: unpushed commits stay, diff and merge work without the folder',async()=>{
   const record=await make();
   await put(join(record.dir,'a.txt'),'child\n');git(record.dir,'commit','-qam','child commit');
   await put(join(record.dir,'new.txt'),'left uncommitted\n');await put(join(record.dir,'dist/out.js'));await put(join(record.dir,'.agentos/tool-output/x.txt'));
   const after=await done(record);
   expect(after.held).toBeUndefined();expect(after).toMatchObject({state:'finished',releasedAt:expect.any(String)});
   expect(await exists(record.dir)).toBe(false);expect(registered()).toBe(0);
   expect(git(repo,'show',record.branch+':new.txt')).toBe('left uncommitted\n');expect(git(repo,'log','--format=%s',record.base+'..'+record.branch).trim().split('\n')).toHaveLength(2);
   expect(worktreeReport(after)).toContain('everything is on the branch');
   const diff=await worktrees.diff(after,true);expect(diff.files).toBe(2);expect(diff.patch).toContain('+child');
   expect(await worktrees.merge(after)).toContain('병합했습니다');expect(await readFile(join(repo,'new.txt'),'utf8')).toBe('left uncommitted\n');
  });
  it.each<[string,(dir:string)=>Promise<unknown>,RegExp,string|undefined]>([
   ['uncommitted work',dir=>put(join(dir,'a.txt'),'later\n'),/커밋하지 않은 변경/,'a.txt'],
   ['an untracked file',dir=>put(join(dir,'note.md')),/커밋하지 않은 변경/,'note.md'],
   ['.env',dir=>put(join(dir,'.env'),'KEY=1\n'),/다시 만들 수 없는 파일/,'.env'],
   ['a database in an ignored folder',dir=>put(join(dir,'private/data/app.db')),/다시 만들 수 없는 파일/,'private/data/app.db'],
   ['a .venv that is not a Python environment',dir=>put(join(dir,'.venv/notes.txt')),/다시 만들 수 없는 파일/,'.venv/notes.txt'],
   ['another branch',async dir=>git(dir,'checkout','-qb','elsewhere'),/맡은 브랜치/,undefined],
   ['a detached commit',async dir=>git(dir,'checkout','-q','--detach'),/맡은 브랜치/,undefined],
   ['a lock',async dir=>git(dir,'worktree','lock',dir),/잠겨/,undefined],
   ['a change git was told not to see',async dir=>{git(dir,'update-index','--assume-unchanged','a.txt');await put(join(dir,'a.txt'),'hidden\n');},/보지 않도록/,'a.txt'],
   ['a repository inside',async dir=>{const inner=join(dir,'inner');await mkdir(inner);git(inner,'init','-q');await put(join(inner,'f'));git(inner,'add','-A');git(inner,'commit','-qm','i');git(dir,'add','-A');git(dir,'commit','-qm','inner');},/다른 git 저장소/,'inner'],
  ])('keeps a folder with %s and says so',async(_name,change,why,file)=>{
   const record=await make();await worktrees.finish(record.id,'succeeded');await change(record.dir);
   const before=await contents(record.dir),after=(await worktrees.release(record.id))!;
   expect(after.held?.why).toMatch(why);if(file)expect(after.held?.files).toContain(file);
   expect(after.releasedAt).toBeUndefined();expect(await contents(record.dir)).toEqual(before);
   expect(worktreeReport(after)).toContain('folder kept: ');
  });
  it('keeps a folder a process works in (real lsof), and gives it back when the process is gone',async()=>{
   const real=new NativeWorktrees({home}),record=await make('Long job',real);
   const child=spawn('/bin/sleep',['60'],{cwd:record.dir,stdio:'ignore'});
   try{
    const after=await done(record,real);
    expect(after.held?.why).toContain('프로세스');expect(await exists(join(record.dir,'a.txt'))).toBe(true);
   }finally{const ended=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGKILL');await ended;}
   expect((await real.release(record.id))?.releasedAt).toBeTruthy();expect(await exists(record.dir)).toBe(false);
  });
  it('keeps the folder when the open files cannot be told, while the child works, and when a hook refuses',async()=>{
   const blind=service({openPaths:async()=>{throw new Error('no lsof');}}),record=await make('Blind',blind);
   expect((await blind.release(record.id))?.state).toBe('active');
   expect((await done(record,blind)).held?.why).toContain('확인할 수 없습니다');
   expect((await worktrees.release(record.id,async()=>{throw new Error('hook says no');}))?.held?.why).toBe('hook says no');
   expect(await exists(join(record.dir,'a.txt'))).toBe(true);
  });
  it('moves the folder back when something reaches into it at the last moment',async()=>{
   const record=await make('Late');await worktrees.finish(record.id,'succeeded');
   // The second look happens after the folder moved out of the way.
   let looks=0;const late=service({openPaths:async()=>++looks===2?[join(pool(),(await readdir(pool())).find(name=>name.startsWith('leaving-'))!,'a.txt')]:[]});
   const after=await late.release(record.id);
   expect(looks).toBe(2);expect(after?.held?.why).toContain('프로세스');expect(git(record.dir,'status','--porcelain')).toBe('');expect(registered()).toBe(1);
  });
 });

 describe('resume after removal',()=>{
  it('makes the folder again at the same path with the child\'s commits, and gives it back again',async()=>{
   const record=await make();await put(join(record.dir,'work.txt'),'v1\n');await done(record);
   expect(await exists(record.dir)).toBe(false);
   const runId=randomUUID(),again=(await worktrees.reopen(record.sessionId,runId))!;
   expect(again).toMatchObject({id:record.id,dir:record.dir,cwd:record.cwd,branch:record.branch,state:'active'});expect(again.runIds).toContain(runId);expect(again.releasedAt).toBeUndefined();
   expect(await readFile(join(record.dir,'work.txt'),'utf8')).toBe('v1\n');expect(git(record.dir,'status','--porcelain','--ignored')).toBe('');
   await put(join(record.dir,'work.txt'),'v2\n');
   const last=await done(again);expect(last.releasedAt).toBeTruthy();expect(last.commits).toHaveLength(2);expect(git(repo,'show',record.branch+':work.txt')).toBe('v2\n');
  });
  it('goes on from the last commit when the branch is open elsewhere or was deleted, and never in the main tree',async()=>{
   const first=await make('One');await put(join(first.dir,'one.txt'));await done(first);
   git(repo,'checkout','-q',first.branch!);
   const moved=(await worktrees.reopen(first.sessionId,randomUUID()))!;
   expect(moved.branch).toBe(first.branch+'-2');expect(git(moved.dir,'symbolic-ref','--short','HEAD').trim()).toBe(moved.branch);expect(await exists(join(moved.dir,'one.txt'))).toBe(true);
   git(repo,'checkout','-q','main');
   const second=await make('Two');await put(join(second.dir,'two.txt'));await done(second);
   git(repo,'branch','-D',second.branch!);
   const back=(await worktrees.reopen(second.sessionId,randomUUID()))!;
   expect(back.branch).toBe(second.branch);expect(await exists(join(back.dir,'two.txt'))).toBe(true);expect(git(repo,'status','--porcelain')).toBe('');
  });
  it('after a merge only the new commits are merged',async()=>{
   await put(join(repo,'main.txt'),'uncommitted in the main tree\n');
   const record=await make();expect(record.snapshot).toBe(true);
   await put(join(record.dir,'work.txt'),'v1\n');await worktrees.merge(await done(record));
   const again=(await worktrees.reopen(record.sessionId,randomUUID()))!;await put(join(again.dir,'more.txt'),'v2\n');
   const last=await done(again);expect(last.commits).toHaveLength(1);
   await worktrees.merge(last);expect(await readFile(join(repo,'more.txt'),'utf8')).toBe('v2\n');expect(git(repo,'log','--format=%s').trim().split('\n')).toHaveLength(3);
  });
  it('an explicit remove still protects work whose folder is gone',async()=>{
   const record=await make();await put(join(record.dir,'work.txt'));const after=await done(record);
   await expect(worktrees.remove(after)).rejects.toMatchObject({code:'conflict',message:expect.stringContaining('병합되지 않은 커밋 1개')});
   expect(git(repo,'rev-parse','--verify',record.branch!)).toBeTruthy();
   await worktrees.remove(after,true);expect(git(repo,'branch','--list',record.branch!)).toBe('');expect(git(repo,'for-each-ref','refs/agentos')).toBe('');
  });
 });

 describe('reuse',()=>{
  it('hands a free folder to the next child with nothing left of the last one, equal to a normal worktree',async()=>{
   const first=await make('First');
   await put(join(first.dir,'a.txt'),'changed by the first\n');await put(join(first.dir,'src/deep/only-first.txt'));await put(join(first.dir,'extra/dir/f.txt'));await rm(join(first.dir,'link'));
   git(first.dir,'add','-A');git(first.dir,'commit','-qm','first');
   await put(join(first.dir,'dist/old.js'));await mkdir(join(first.dir,'empty/deep'),{recursive:true});await chmod(join(first.dir,'src/deep/b.txt'),0o600);
   git(first.dir,'update-ref','refs/worktree/mark','HEAD');git(first.dir,'config','extensions.worktreeConfig','true');git(first.dir,'config','--worktree','user.name','First');
   const inode=(await stat(join(first.dir,'src/deep/b.txt'))).ino;
   expect((await done(first)).releasedAt).toBeTruthy();
   const [free]=await freeFolders(pool());
   expect(await contents(free!)).not.toContain('dist/');expect(await exists(join(free!,'.git'))).toBe(false);
   await put(join(repo,'c.txt'),'new base\n');git(repo,'add','-A');git(repo,'commit','-qm','move on');
   const second=await make('Second');
   expect(second.made).toBe('reused');expect((await stat(join(second.dir,'src/deep/b.txt'))).ino).toBe(inode);expect(await freeFolders(pool())).toEqual([]);
   git(repo,'worktree','add','-q','--detach',join(base,'normal'));
   expect(await contents(second.dir)).toEqual(await contents(join(base,'normal')));
   expect(git(second.dir,'status','--porcelain','--ignored')).toBe('');expect(git(second.dir,'rev-parse','HEAD')).toBe(git(repo,'rev-parse','main'));
   expect(()=>git(second.dir,'rev-parse','--verify','-q','refs/worktree/mark')).toThrow();expect(()=>git(second.dir,'config','--worktree','user.name')).toThrow();
   expect(git(second.dir,'reflog','HEAD').trim().split('\n').length).toBeLessThanOrEqual(2);expect(git(second.dir,'reflog','HEAD')).not.toContain('first');
   expect(git(repo,'show',first.branch+':a.txt')).toBe('changed by the first\n');
  });
  it('finds a change that keeps size and time: files are compared by content',async()=>{
   const first=await make('First');await done(first);
   const [free]=await freeFolders(pool()),file=join(free!,'a.txt'),{atime,mtime}=await stat(file);
   await writeFile(file,'0ne\n');const {utimes}=await import('node:fs/promises');await utimes(file,atime,mtime);
   const second=await make('Second');expect(second.made).toBe('reused');expect(await readFile(join(second.dir,'a.txt'),'utf8')).toBe('one\n');
  });
  it('keeps installed packages only with identical lockfiles, and never what names its old place',async()=>{
   await put(join(repo,'package-lock.json'),'{"v":1}\n');git(repo,'add','-A');git(repo,'commit','-qm','lock');
   const install=async(dir:string)=>{
    await put(join(dir,'node_modules/dep/index.js'),'1\n');await put(join(dir,'src/node_modules/shim'),'exec '+dir+'/src/node_modules/x\n');
    await put(join(dir,'.venv/pyvenv.cfg'),'home = /usr/bin\n');await put(join(dir,'.venv/bin/tool'),'#!'+dir+'/.venv/bin/python\n');
   };
   const first=await make('First');await install(first.dir);expect((await done(first)).releasedAt).toBeTruthy();
   const second=await make('Second');expect(second.made).toBe('reused');
   expect(await exists(join(second.dir,'node_modules/dep/index.js'))).toBe(true);expect(await exists(join(second.dir,'src/node_modules'))).toBe(false);expect(await exists(join(second.dir,'.venv'))).toBe(false);
   await done(second);await put(join(repo,'package-lock.json'),'{"v":2}\n');git(repo,'commit','-qam','lock 2');
   const third=await make('Third');expect(third.made).toBe('reused');expect(await exists(join(third.dir,'node_modules'))).toBe(false);
  });
  it('gives one free folder to one of two children, with and without the lock of this process',async()=>{
   await done(await make('First'));
   const [a,b]=await Promise.all([make('A'),make('B')]);
   expect([a.made,b.made].filter(made=>made==='reused')).toHaveLength(1);expect(a.dir).not.toBe(b.dir);
   for(const record of [a,b])expect(git(record.dir,'status','--porcelain')).toBe('');
   await done(a);
   // Two Controls share no lock in memory: the rename decides.
   const direct=(name:string)=>makeFolder({dir:join(home,'worktrees/repo',name),source:repo,commonDir:join(repo,'.git'),branch:'race-'+name,base:git(repo,'rev-parse','main').trim(),pool:pool(),openPaths:async()=>[]});
   const made=await Promise.all([direct('x'),direct('y')]);
   expect(made.filter(how=>how==='reused')).toHaveLength(1);
   for(const name of ['x','y'])expect(git(join(home,'worktrees/repo',name),'status','--porcelain')).toBe('');
  });
  it('never takes a free folder a process is in, and never blocks at the limit',async()=>{
   const small=service({limit:async()=>1}),first=await make('First',small);
   const more=await Promise.all([make('Second',small),make('Third',small)]);
   expect(more.every(record=>record.made!=='reused')).toBe(true);expect(registered()).toBe(3);
   // Two others are busy: this one is over the limit and goes for good.
   await done(first,small);expect(await freeFolders(pool())).toEqual([]);expect(await exists(first.dir)).toBe(false);
   await done(more[0]!,small);await done(more[1]!,small);
   const [free]=await freeFolders(pool());expect(await freeFolders(pool())).toHaveLength(1);
   open=[pool()+'/anything'];const busy=service({openPaths:async()=>(await readdir(pool())).filter(name=>!name.endsWith('.json')).map(name=>join(pool(),name,'a.txt'))});
   expect((await make('Fourth',busy)).made).not.toBe('reused');expect(await freeFolders(pool())).toEqual([free]);
   open=[];await service({limit:async()=>0}).tidy();expect(await readdir(pool())).toEqual([]);
  });
 });

 describe('a crash midway',()=>{
  const idle=async()=>24*3600_000;
  const edit=async(change:(records:WorktreeRecord[])=>void)=>{const file=join(home,'native-agent/worktrees.json'),records=JSON.parse(await readFile(file,'utf8')) as WorktreeRecord[];change(records);await writeFile(file,JSON.stringify(records));};
  it('through creation: the half-made folder, its registration and its empty branch go, nothing else',async()=>{
   const good=await make('Good'),half=await make('Half');await rm(join(half.dir,'a.txt'));
   await edit(records=>{records.find(record=>record.id===half.id)!.making=deadPid();});
   const taken=join(pool(),'taken-'+deadPid()+'-x');await put(join(taken,'a.txt'));
   const next=service();await next.sweep({idle:async()=>null});
   expect(await exists(half.dir)).toBe(false);expect(git(repo,'branch','--list',half.branch!)).toBe('');expect(await next.get(half.id)).toBeNull();expect(registered()).toBe(1);
   expect(await exists(taken)).toBe(false);expect(await exists(join(good.dir,'a.txt'))).toBe(true);expect((await next.get(good.id))?.state).toBe('active');
  });
  it('through removal: before the last check the folder comes back, after it only copies are deleted',async()=>{
   const one=await make('One'),two=await make('Two');
   for(const record of [one,two]){await put(join(record.dir,'w.txt'));await worktrees.finish(record.id,'succeeded');}
   await mkdir(pool(),{recursive:true});
   await put(join(one.dir,'.env'),'KEY=1\n');await rename(one.dir,join(pool(),'leaving-'+deadPid()+'-'+one.id));
   const gone=join(pool(),'leaving-'+deadPid()+'-'+two.id);await rename(two.dir,gone);await rm(join(gone,'.git'));
   const next=service();await next.sweep({idle});
   expect(await readFile(join(one.dir,'.env'),'utf8')).toBe('KEY=1\n');expect(git(one.dir,'status','--porcelain')).toBe('');expect(await exists(gone)).toBe(false);
   await next.sweep({idle});expect((await next.get(one.id))?.held?.files).toEqual(['.env']);
   // The other's path is still registered with git; the child can go on there all the same.
   expect((await next.reopen(two.sessionId,randomUUID()))?.dir).toBe(two.dir);expect(await exists(join(two.dir,'w.txt'))).toBe(true);
  });
  it('through making a folder again: the half-made one is not taken for the child\'s work',async()=>{
   const record=await make();await put(join(record.dir,'w.txt'));await done(record);
   git(repo,'worktree','add','-q','--no-checkout',record.dir,record.branch!);
   await edit(records=>{records[0]!.making=deadPid();});
   const next=service(),again=(await next.reopen(record.sessionId,randomUUID()))!;
   expect(again.making).toBeUndefined();expect(git(record.dir,'status','--porcelain')).toBe('');expect(await exists(join(record.dir,'w.txt'))).toBe(true);
  });
  it('the sweep closes what a dead child left, tries kept folders again and leaves running or unknown ones',async()=>{
   const dead=await make('Dead'),running=await make('Running'),kept=await make('Kept');
   await put(join(dead.dir,'w.txt'),'unsaved\n');await put(join(kept.dir,'.env'));await done(kept);
   const sweep={idle:async(record:WorktreeRecord)=>record.id===running.id?null:24*3600_000};
   await worktrees.sweep(sweep);
   expect(await exists(dead.dir)).toBe(false);expect(git(repo,'show',dead.branch+':w.txt')).toBe('unsaved\n');
   expect(await exists(running.dir)).toBe(true);expect(await exists(join(kept.dir,'.env'))).toBe(true);
   await rm(join(kept.dir,'.env'));await edit(records=>{const held=records.find(record=>record.id===kept.id)!;held.held!.at=new Date(0).toISOString();held.rev!++;});
   await worktrees.sweep(sweep);expect(await exists(kept.dir)).toBe(false);
  });
  it('the sweep leaves a folder whose child goes on in the other Control just before it moves',async()=>{
   const record=await make('Again');await worktrees.finish(record.id,'failed');
   let asked=0;await worktrees.sweep({idle:async()=>++asked===1?24*3600_000:null});
   expect(asked).toBe(2);expect(await exists(join(record.dir,'a.txt'))).toBe(true);expect((await worktrees.get(record.id))?.held?.why).toContain('다시 시작');
  });
 });

 describe('copy-on-write',()=>{
  const apfs=process.platform==='darwin';
  it('clones tracked files only, equal to a normal worktree; secrets, ignored, untracked and changed files of the source stay behind',async()=>{
   await put(join(repo,'.env'),'SECRET=1\n');await put(join(repo,'src/app.db'),'rows\n');await put(join(repo,'untracked.txt'),'mine\n');await put(join(repo,'a.txt'),'secret edit\n');
   await put(join(repo,'src/deep/b.txt'),'hidden edit\n');git(repo,'update-index','--assume-unchanged','src/deep/b.txt');
   const {record}=await manual('feature/x');
   if(apfs&&(await statfs(base)).type===0x1a)expect(record.made).toBe('cloned');
   git(repo,'worktree','add','-q','--detach',join(base,'normal'));
   expect(await contents(record.dir)).toEqual(await contents(join(base,'normal')));
   expect(git(record.dir,'status','--porcelain','--ignored')).toBe('');expect(git(record.dir,'ls-files','-s')).toBe(git(join(base,'normal'),'ls-files','-s'));
   expect(await readFile(join(record.dir,'a.txt'),'utf8')).toBe('one\n');expect((await lstat(join(record.dir,'link'))).isSymbolicLink()).toBe(true);
   // A clone is a copy: neither side sees the other's edits.
   await writeFile(join(record.dir,'run.sh'),'changed\n');expect(await readFile(join(repo,'run.sh'),'utf8')).toBe('#!/bin/sh\n');
  });
  it('brings the clone to another commit',async()=>{
   git(repo,'checkout','-qb','old');await put(join(repo,'only-old.txt'));await rm(join(repo,'a.txt'));git(repo,'add','-A');git(repo,'commit','-qm','old');git(repo,'checkout','-q','main');
   const {record}=await manual('old');
   expect(git(record.dir,'status','--porcelain')).toBe('');expect(await exists(join(record.dir,'only-old.txt'))).toBe(true);expect(await exists(join(record.dir,'a.txt'))).toBe(false);
  });
  it('makes the folder the normal way where files cannot be cloned',async()=>{
   const plain=service({clone:false}),record=await make('Plain',plain);
   expect(record.made).toBe('checkout');expect(git(record.dir,'status','--porcelain')).toBe('');
   expect(await contents(record.dir)).toEqual(await contents(repo));
  });
  it.runIf(apfs)('falls back by itself on a real HFS+ volume',async()=>{
   const image=join(base,'hfs.dmg'),volume=join(base,'hfs');await mkdir(volume);
   execFileSync('hdiutil',['create','-quiet','-size','40m','-fs','HFS+','-volname','tarsus-worktree',image]);
   execFileSync('hdiutil',['attach','-quiet','-nobrowse','-mountpoint',volume,image]);
   try{
    const there=join(volume,'repo');git(base,'clone','-q',repo,there);
    const other=new NativeWorktrees({home:join(volume,'home'),openPaths:async()=>[]}),record=await make('On HFS',other,there);
    expect(record.made).toBe('checkout');expect(git(record.dir,'status','--porcelain')).toBe('');expect(await readFile(join(record.dir,'a.txt'),'utf8')).toBe('one\n');
    await done(record,other);expect((await make('Again',other,there)).made).toBe('reused');
   }finally{execFileSync('hdiutil',['detach','-quiet','-force',volume]);}
  },60_000);
  it('never imports from the source: a Python environment is not cloned, and nothing in the clone names the source',async()=>{
   await put(join(repo,'pkg/__init__.py'),'');git(repo,'add','-A');git(repo,'commit','-qm','pkg');
   execFileSync('python3',['-m','venv','--without-pip',join(repo,'.venv')]);
   const site=execFileSync(join(repo,'.venv/bin/python'),['-c','import site;print(site.getsitepackages()[0])'],{encoding:'utf8'}).trim();
   await writeFile(join(site,'editable.pth'),repo+'\n');
   const where=(python:string,cwd:string)=>execFileSync(python,['-c','import pkg;print(pkg.__file__)'],{cwd,encoding:'utf8'}).trim();
   expect(await realpath(where(join(repo,'.venv/bin/python'),tmpdir()))).toBe(join(repo,'pkg/__init__.py'));
   const record=await make();
   expect(await exists(join(record.dir,'.venv'))).toBe(false);
   expect((()=>{try{return execFileSync('grep',['-rl','--exclude=.git',repo+'/',record.dir],{encoding:'utf8'});}catch{return '';}})()).toBe('');
   expect(await realpath(where('python3',record.dir))).toBe(join(record.dir,'pkg/__init__.py'));
   // An environment the child makes is its own, and does not go on to the next child, whose folder has another path.
   execFileSync('python3',['-m','venv','--without-pip',join(record.dir,'.venv')]);await done(record);
   const next=await make('Next');expect(next.made).toBe('reused');expect(await exists(join(next.dir,'.venv'))).toBe(false);
  },60_000);
 });

 describe('worktrees for a branch (the tool)',()=>{
  it('creates once per branch, keeps work, gives back on release and opens again; the branch is never deleted',async()=>{
   const {record,known}=await manual('topic');expect(known).toBe(false);expect(record).toMatchObject({kind:'manual',branch:'topic',repo,parentSessionId:'conv-1'});
   expect((await manual('topic')).record.id).toBe(record.id);
   await put(join(record.dir,'t.txt'));
   const kept=(await done(record))!;expect(kept.held?.files).toEqual(['t.txt']);expect(git(repo,'log','--format=%s','-1','topic').trim()).toBe('initial');
   git(record.dir,'add','-A');git(record.dir,'commit','-qm','topic work');
   const gone=(await worktrees.release(record.id))!;expect(gone.releasedAt).toBeTruthy();expect(await exists(record.dir)).toBe(false);
   const again=await manual('topic');expect(again).toMatchObject({known:true,record:{id:record.id,dir:record.dir}});expect(await exists(join(record.dir,'t.txt'))).toBe(true);
   await done(again.record);await worktrees.remove((await worktrees.get(record.id))!,true);expect(git(repo,'branch','--list','topic')).toContain('topic');
  });
  it('refuses a branch that is open elsewhere, a bad name and an unknown base; from inside a worktree it records the main checkout',async()=>{
   await expect(manual('main')).rejects.toMatchObject({code:'conflict',message:expect.stringContaining(repo)});
   await expect(manual('--force')).rejects.toMatchObject({code:'invalid_input'});await expect(manual('x',{base:'nope'})).rejects.toMatchObject({code:'invalid_input'});
   const child=await make();expect((await manual('from-child',{cwd:child.dir})).record.repo).toBe(repo);
  });
 });

 describe('two Controls during an update',()=>{
  const file=()=>join(home,'native-agent/worktrees.json');
  it('reads what the other wrote, and writes nothing the older version cannot read',async()=>{
   const other=service(),a=await make('A'),b=await make('B',other);
   expect((await worktrees.all()).map(record=>record.id)).toEqual([a.id,b.id]);
   await Promise.all(Array.from({length:6},(_,n)=>make('N'+n,n%2?other:worktrees)));
   expect(await worktrees.all()).toHaveLength(8);expect(await other.all()).toEqual(await worktrees.all());
   await done(a);
   for(const record of JSON.parse(await readFile(file(),'utf8')) as WorktreeRecord[]){
    expect(['active','finished','merged','removed']).toContain(record.state);
    expect(record).toMatchObject({runIds:expect.any(Array),dir:expect.any(String),cwd:expect.any(String),base:expect.any(String),nodeModules:expect.any(Array),commits:expect.any(Array)});
   }
   expect(await exists(file()+'.lock')).toBe(false);
  });
  it('puts back what an older version wrote over, and takes its newer facts',async()=>{
   const a=await make('A'),old=await readFile(file(),'utf8');
   const b=await make('B');await done(a);
   // 0.1.59 keeps the list it once read and writes all of it.
   const stale=JSON.parse(old) as WorktreeRecord[];await writeFile(file(),JSON.stringify([...stale,{...stale[0],id:'old-one',runIds:['old-one'],sessionId:'s-old',rev:undefined}]));
   const all=await worktrees.all();
   expect(all.find(record=>record.id===a.id)?.releasedAt).toBeTruthy();expect(all.map(record=>record.id).sort()).toEqual([a.id,b.id,'old-one'].sort());
  });
  it('gives back folders an older version recorded, and keeps an unreadable file aside',async()=>{
   const dir=join(home,'worktrees/repo/0ld');git(repo,'worktree','add','-q','-b','agentos/old-1',dir);
   const at=new Date(Date.now()-48*3600_000).toISOString();
   await put(file(),JSON.stringify([{id:'old-1',runIds:['old-1'],sessionId:'s',parentSessionId:'c',parentRunId:'r',role:'coding',title:'old',mode:'git',repo,gitDir:join(repo,'.git'),dir,cwd:dir,branch:'agentos/old-1',base:git(repo,'rev-parse','HEAD').trim(),head:null,snapshot:false,nodeModules:[],state:'finished',createdAt:at,finishedAt:at,mergedAt:null,removedAt:null,commits:[],stat:null}]));
   await worktrees.sweep({idle:async()=>48*3600_000});
   expect(await exists(dir)).toBe(false);expect(git(repo,'branch','--list','agentos/old-1')).toContain('old-1');
   await writeFile(file(),'{broken');const fresh=service();await make('After',fresh);
   expect(await fresh.all()).toHaveLength(1);expect((await readdir(dirname(file()))).some(name=>name.includes('.unreadable-'))).toBe(true);
  });
 });

 it('shows the owner per repository what is busy, free, kept and why, and what git alone made',async()=>{
  await done(await make('Free'));const busy=await make('Busy'),{record:second}=await manual('second'),kept=await make('Kept');
  await put(join(kept.dir,'.env'));await done(kept);
  const temp=join(base,'temp'),loose=join(temp,'loose');await mkdir(temp);git(repo,'worktree','add','-q','-b','loose',loose);
  const lone=join(base,'lone');git(base,'clone','-q',repo,lone);git(lone,'worktree','add','-q','-b','other',join(temp,'other'));
  const rows=await worktrees.overview({temp:[temp]});
  expect(rows.map(row=>row.repo)).toEqual([repo,lone]);
  expect(rows[0]).toEqual({repo,busy:2,free:0,kept:[{path:kept.dir,branch:kept.branch,why:expect.stringContaining('다시 만들 수 없는'),files:['.env']}],unmanaged:[{path:loose,branch:'loose'}]});
  expect(rows[1]).toMatchObject({busy:0,free:0,kept:[],unmanaged:[{path:join(temp,'other'),branch:'other'}]});
  expect(await exists(busy.dir)&&await exists(second.dir)&&await exists(loose)).toBe(true);
 });
});

it('tarsus-redos: the worktree hint reads hostile option lists at once and still knows the usual forms',()=>{
 for(const command of ['git worktree add ../x','git -C "/a b" -c core.hooksPath=/dev/null worktree add x','cd r && git --no-pager -C . worktree add -b y x'])expect(worktreeHint(command),command).not.toBe('');
 for(const command of ['echo "git worktree add"','git status'])expect(worktreeHint(command),command).toBe('');
 const started=performance.now();
 for(const part of [' -c -c',' --a',' -c "a"'," -C 'a'",' -x=1'])expect(worktreeHint('git'+part.repeat(5000)+' !')).toBe('');
 expect(performance.now()-started).toBeLessThan(1000);
});
